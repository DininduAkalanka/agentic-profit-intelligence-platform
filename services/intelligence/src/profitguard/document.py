"""Text of an uploaded file, as numbered lines that a proposal can cite (docs/05, engineering context rules).

A file is read only in a locked-down process: pdf_sandbox for a PDF, ocr_sandbox for a photo. The answer is checked here
as untrusted data: limits are enforced again, and a document over budget is refused rather than silently cut short.
"""

import subprocess
import sys
import threading
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

# The script that reads each type, and how long it may take.
READERS = {
    "application/pdf": (Path(__file__).with_name("pdf_sandbox.py"), 20.0),
    "image/jpeg": (Path(__file__).with_name("ocr_sandbox.py"), 45.0),
    "image/png": (Path(__file__).with_name("ocr_sandbox.py"), 45.0),
}
MAX_PAGES = 10
MAX_TEXT = 200_000
MAX_LINES = 2_000
MAX_LINE = 1_000
# JSON may escape each character as six, plus the wrapper.
MAX_ANSWER = MAX_TEXT * 6 + 4_096


class DocumentError(Exception):
    """The file cannot be read automatically. `code` is the API's failure code; `reason` is safe to log."""

    def __init__(
        self, code: Literal["unsupported_document", "timeout"], reason: str
    ) -> None:
        super().__init__(reason)
        self.code: Literal["unsupported_document", "timeout"] = code
        self.reason = reason


class ParserUnavailable(Exception):
    """The sandbox did not start or gave no valid answer. A fault here, not in the document."""


@dataclass(frozen=True)
class SourceLine:
    id: str
    page: int
    text: str


class _Strict(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid")


class _Pages(_Strict):
    status: Literal["ok"]
    pages: Annotated[list[str], Field(min_length=1, max_length=MAX_PAGES)]


class _Refused(_Strict):
    status: Literal["unsupported"]
    reason: Literal[
        "encrypted",
        "no_pages",
        "too_many_pages",
        "too_much_text",
        "too_large",
        "too_complex",
        "unreadable",
    ]


_ANSWER: TypeAdapter[_Pages | _Refused] = TypeAdapter(
    Annotated[_Pages | _Refused, Field(discriminator="status")]
)


def _clean(line: str) -> str:
    # Invisible format characters can hide or reorder text. They are removed, not spaced, so a number stays whole.
    # Other control characters become spaces. A wide gap separates table cells.
    kinds = ((char, unicodedata.category(char)) for char in line)
    visible = "".join(
        " " if kind[0] == "C" else char for char, kind in kinds if kind != "Cf"
    )
    cells = (" ".join(cell.split()) for cell in visible.split("  "))
    return "  ".join(cell for cell in cells if cell)


def numbered_lines(pages: list[str]) -> tuple[SourceLine, ...]:
    if sum(map(len, pages)) > MAX_TEXT:
        raise DocumentError("unsupported_document", "too_much_text")
    lines: list[SourceLine] = []
    for page, text in enumerate(pages, start=1):
        number = 0
        for raw in text.splitlines():
            line = _clean(raw)
            if not line:
                continue
            number += 1
            if len(line) > MAX_LINE or len(lines) >= MAX_LINES:
                raise DocumentError("unsupported_document", "too_much_text")
            lines.append(SourceLine(id=f"p{page}-l{number}", page=page, text=line))
    return tuple(lines)


def _run_parser(data: bytes, seconds: float, parser: Path) -> bytes:
    # -I ignores the environment and the current folder, and the empty environment holds nothing to leak.
    with subprocess.Popen(
        [sys.executable, "-I", str(parser)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env={},
        cwd="/",
    ) as process:
        expired = threading.Event()

        def stop() -> None:
            expired.set()
            process.kill()

        timer = threading.Timer(seconds, stop)
        timer.start()
        try:
            assert process.stdin is not None and process.stdout is not None
            try:
                process.stdin.write(data)
                process.stdin.close()
            except BrokenPipeError:
                pass
            answer = process.stdout.read(MAX_ANSWER + 1)
            if len(answer) > MAX_ANSWER:
                process.kill()
            process.wait()
        finally:
            timer.cancel()
            process.kill()
    # The kernel also stops a parser that used up its CPU time.
    if expired.is_set() or process.returncode < 0 and not answer:
        raise DocumentError("timeout", "parser_stopped")
    if process.returncode != 0 or len(answer) > MAX_ANSWER:
        raise ParserUnavailable
    return answer


def read_document(
    media_type: str,
    data: bytes,
    *,
    seconds: float | None = None,
    parser: Path | None = None,
) -> tuple[SourceLine, ...]:
    """The text lines of a PDF or a photo. Empty for a scanned PDF, whose pages are pictures."""
    if media_type not in READERS:
        raise DocumentError("unsupported_document", "unknown_type")
    default_parser, default_seconds = READERS[media_type]
    try:
        answer = _ANSWER.validate_json(
            _run_parser(data, seconds or default_seconds, parser or default_parser)
        )
    except ValidationError:
        raise ParserUnavailable from None
    if isinstance(answer, _Refused):
        raise DocumentError("unsupported_document", answer.reason)
    return numbered_lines(answer.pages)
