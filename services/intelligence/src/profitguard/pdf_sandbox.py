"""The PDF text parser, run only as a separate process (docs/09, docs/16).

An uploaded PDF is hostile input, so this process gives up its powers before it looks at one. It loads everything it
needs, caps its memory and CPU time, then installs a seccomp filter that allows only computing and the pipes it already
holds. After that the kernel refuses to open a file, use the network or start a program, so a flaw in the parser cannot
reach the worker's secret, the API or the disk. If the filter cannot be installed, nothing is parsed.

The file comes in on standard input and one JSON object goes out. The worker checks that answer and trusts none of it.
"""

import ctypes
import importlib
import io
import json
import os
import pkgutil
import platform
import resource
import struct
import sys
from typing import Any

from pypdf import PageObject, PdfReader
from pypdf.generic import ContentStream, DictionaryObject, StreamObject

MAX_PAGES = 10
MAX_SOURCE_BYTES = 10 * 1024 * 1024
MAX_TEXT = 200_000
MEMORY_BYTES = 512 * 1024 * 1024
CPU_SECONDS = 15
# A page is a scan when it shows a picture of at least this size and has little text, such as a scanner's stamp.
SCAN_PIXELS = 100_000
SCAN_LETTERS = 100

# An allowlist by system call number: read, write, close, fstat, lseek, mmap, mprotect, munmap, brk, rt_sigaction,
# rt_sigprocmask, rt_sigreturn, mremap, madvise, getpid, exit, gettid, futex, clock_gettime, exit_group, getrandom,
# sched_yield, sigaltstack.
_X86_64 = (
    *(0, 1, 3, 5, 8, 9, 10, 11, 12, 13, 14, 15, 25, 28, 39, 60, 186, 202, 228, 231),
    *(318, 24, 131),
)
_AARCH64 = (
    *(63, 64, 57, 80, 62, 222, 226, 215, 214, 134, 135, 139, 216, 233, 172, 93),
    *(178, 98, 113, 94, 278, 124, 132),
)
# The last number is seccomp itself, called once to install the filter.
_SYSCALLS = {
    "x86_64": (0xC000003E, _X86_64, 317),
    "aarch64": (0xC00000B7, _AARCH64, 277),
}


class _Program(ctypes.Structure):
    _fields_ = [("len", ctypes.c_ushort), ("filter", ctypes.c_void_p)]


def _filter(audit_arch: int, allowed: tuple[int, ...]) -> bytes:
    load, equal, answer = 0x20, 0x15, 0x06  # BPF_LD|W|ABS, BPF_JMP|JEQ|K, BPF_RET|K
    allow, refuse, kill = 0x7FFF0000, 0x00050001, 0x80000000  # REFUSE answers EPERM
    code = [
        (load, 0, 0, 4),  # the architecture of the call
        (equal, 1, 0, audit_arch),
        (answer, 0, 0, kill),
        (load, 0, 0, 0),  # the system call number
    ]
    for index, number in enumerate(allowed):
        code.append((equal, len(allowed) - index, 0, number))
    code += [(answer, 0, 0, refuse), (answer, 0, 0, allow)]
    return b"".join(struct.pack("=HBBI", *entry) for entry in code)


def lock_down(memory: int | None = None, cpu: int | None = None) -> None:
    """Give up every power, for all threads of this process. The limits default to those for a PDF."""
    audit_arch, allowed, seccomp = _SYSCALLS[platform.machine()]
    for limit, value in (
        (resource.RLIMIT_AS, memory or MEMORY_BYTES),
        (resource.RLIMIT_CPU, cpu or CPU_SECONDS),
        (resource.RLIMIT_FSIZE, 0),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(limit, (value, value))
    libc = ctypes.CDLL(None, use_errno=True)
    code = _filter(audit_arch, allowed)
    buffer = ctypes.create_string_buffer(code, len(code))
    program = _Program(len(code) // 8, ctypes.addressof(buffer))
    unsigned = ctypes.c_ulong
    # PR_SET_NO_NEW_PRIVS lets an unprivileged process install a filter.
    if libc.prctl(38, unsigned(1), unsigned(0), unsigned(0), unsigned(0)) != 0:
        raise OSError(ctypes.get_errno(), "no_new_privs failed")
    # SECCOMP_SET_MODE_FILTER with the TSYNC flag covers threads that already run. Without it they would stay free.
    if libc.syscall(seccomp, unsigned(1), unsigned(1), ctypes.byref(program)) != 0:
        raise OSError(ctypes.get_errno(), "seccomp failed")


def verify_locked() -> None:
    """Prove the filter works before any hostile byte is parsed."""
    try:
        os.close(os.open("/dev/null", os.O_RDONLY))
    except PermissionError:
        return
    raise RuntimeError("the sandbox is not active")


def pixels(picture: Any) -> int:
    """The size a picture claims to have."""
    return int(picture["/Width"]) * int(picture["/Height"])


def shown_pictures(page: PageObject) -> list[StreamObject]:
    """The large pictures a page really draws. Pages often share one list of pictures, so being listed means nothing."""
    found: list[StreamObject] = []
    nothing = DictionaryObject()

    def walk(content: Any, resources: Any, depth: int) -> None:
        listed = resources.get("/XObject", nothing).get_object()
        for operands, operator in content.operations:
            if operator != b"Do" or operands[0] not in listed:
                continue
            item = listed[operands[0]].get_object()
            if item.get("/Subtype") == "/Image":
                if pixels(item) >= SCAN_PIXELS:
                    found.append(item)
            elif item.get("/Subtype") == "/Form" and depth < 3:
                inner = item.get("/Resources", resources).get_object()
                walk(ContentStream(item, page.pdf), inner, depth + 1)

    content = page.get_contents()
    if content is not None:
        walk(content, page.get("/Resources", nothing).get_object(), 0)
    return found


def parse(data: bytes) -> dict[str, object]:
    reader = PdfReader(io.BytesIO(data), strict=False)
    if reader.is_encrypted:
        return {"status": "unsupported", "reason": "encrypted"}
    count = len(reader.pages)
    if count < 1:
        return {"status": "unsupported", "reason": "no_pages"}
    if count > MAX_PAGES:
        return {"status": "unsupported", "reason": "too_many_pages"}
    pages: list[str] = []
    scans: list[int] = []
    for number, page in enumerate(reader.pages, start=1):
        # Layout mode keeps the cells of one table row on one line.
        pages.append(page.extract_text(extraction_mode="layout"))
        if sum(map(len, pages)) > MAX_TEXT:
            return {"status": "unsupported", "reason": "too_much_text"}
        if sum(map(str.isalnum, pages[-1])) < SCAN_LETTERS:
            pictures = len(shown_pictures(page))
            # Strips of one page would cut through its rows, so a figure could be misread.
            if pictures > 1:
                return {"status": "unsupported", "reason": "split_scan"}
            if pictures:
                scans.append(number)
    return {"status": "ok", "pages": pages, "scans": scans}


def load_codecs() -> None:
    """Text codecs load lazily, which the filter forbids later."""
    import encodings

    for module in pkgutil.iter_modules(encodings.__path__):
        try:
            importlib.import_module("encodings." + module.name)
        except ImportError:
            pass  # Windows-only codecs


def _warm_up() -> None:
    # Other modules load lazily too: parse a trusted page first.
    load_codecs()
    text = b"BT /F1 12 Tf 72 720 Td (ready) Tj ET"
    parse(
        b"%%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
        b"2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n"
        b"3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R"
        b"/Resources<</Font<</F1 5 0 R>>>>>>endobj\n"
        b"4 0 obj<</Length %d>>stream\n%s\nendstream endobj\n"
        b"5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n"
        b"trailer<</Root 1 0 R/Size 6>>\nstartxref\n0\n%%%%EOF\n" % (len(text), text)
    )


def main() -> None:
    _warm_up()
    lock_down()
    verify_locked()
    data = sys.stdin.buffer.read(MAX_SOURCE_BYTES + 1)
    try:
        if len(data) > MAX_SOURCE_BYTES:
            answer: dict[str, object] = {"status": "unsupported", "reason": "too_large"}
        else:
            answer = parse(data)
    except MemoryError:
        answer = {"status": "unsupported", "reason": "too_complex"}
    except Exception:  # noqa: BLE001 - any parser fault means the file cannot be read; the detail may quote it
        answer = {"status": "unsupported", "reason": "unreadable"}
    sys.stdout.write(json.dumps(answer))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
