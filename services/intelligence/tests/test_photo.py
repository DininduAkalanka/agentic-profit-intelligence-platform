"""Reading photos: synthetic pictures only, drawn here, through the real locked process."""

import io
import struct
import subprocess
import sys
import zlib
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

from profitguard.document import DocumentError, read_document
from profitguard.extraction import ExtractionRequest, run_extraction
from profitguard.ocr_sandbox import READ_PIXELS, Box, decode, rows
from profitguard.rules import RulesProvider
from tests.test_document import ATTACKS

SOURCE = Path(__file__).parents[1] / "src"
ROWS = [
    ["Synthetic Foods Ltd"],
    ["Invoice No: 2041-7"],
    ["Date: 2026-11-03"],
    ["Rice", "25", "12.50"],
    ["Flour", "40", "50.00"],
    ["Total", "USD 62.50"],
]
TEXT = ["  ".join(row) for row in ROWS]


def draw(table: list[list[str]] = ROWS) -> Image.Image:
    image = Image.new("RGB", (1000, 120 + 90 * len(table)), "white")
    pen, font = ImageDraw.Draw(image), ImageFont.load_default(34)
    for index, row in enumerate(table):
        for x, cell in zip((60, 420, 700), row):
            pen.text((x, 60 + 90 * index), cell, font=font, fill="black")
    return image


def encode(image: Image.Image, kind: str = "JPEG", turned: int | None = None) -> bytes:
    file, exif = io.BytesIO(), Image.Exif()
    if turned:
        exif[0x0112] = turned
    image.save(file, kind, exif=exif)
    return file.getvalue()


def read(data: bytes, media_type: str = "image/jpeg") -> list[str]:
    return [line.text for line in read_document(media_type, data)]


def test_reads_a_photo_into_numbered_rows() -> None:
    lines = read_document("image/png", encode(draw(), "PNG"))
    assert [line.text for line in lines] == TEXT
    assert [line.id for line in lines] == [f"p1-l{n}" for n in range(1, 7)]


@pytest.mark.parametrize("degrees", [90, 180, 270, 5, -5])
def test_turns_a_page_upright(degrees: int) -> None:
    picture = draw().rotate(degrees, expand=True, fillcolor=(200, 195, 185))
    assert read(encode(picture)) == TEXT


def test_follows_the_direction_the_camera_recorded() -> None:
    # Orientation 6: the sensor was on its side, and viewers turn the picture clockwise.
    assert read(encode(draw().rotate(90, expand=True), turned=6)) == TEXT
    picture = decode(encode(draw().rotate(90, expand=True), turned=6))
    assert picture is not None and picture.width > picture.height


def test_proposes_values_from_a_photo_with_their_lines() -> None:
    data = encode(draw())
    request = ExtractionRequest(
        "job", "image/jpeg", len(data), lines=read_document("image/jpeg", data)
    )
    proposal = run_extraction(RulesProvider(), request).proposal
    assert proposal is not None
    draft = proposal.draft
    assert (draft.invoiceNumber, draft.date) == ("2041-7", "2026-11-03")
    assert (draft.currency, draft.total) == ("USD", "62.50")
    assert proposal.evidence[0].text == "Invoice No: 2041-7"


def test_a_picture_without_text_gives_no_lines() -> None:
    assert read(encode(Image.new("RGB", (800, 600), "white"))) == []


def test_transparent_pictures_are_read_on_white() -> None:
    clear = Image.new("RGBA", (400, 300), (0, 0, 0, 0))
    picture = decode(encode(clear, "PNG"))
    assert picture is not None and picture.getpixel((5, 5)) == (255, 255, 255)


def test_a_long_receipt_keeps_its_width() -> None:
    picture = decode(encode(Image.new("RGB", (900, 9000), "white")))
    assert picture is not None
    assert picture.width * picture.height <= READ_PIXELS * 1.01
    assert picture.width > 500


def bomb(width: int, height: int) -> bytes:
    def chunk(kind: bytes, body: bytes) -> bytes:
        check = struct.pack(">I", zlib.crc32(kind + body))
        return struct.pack(">I", len(body)) + kind + body + check

    head = struct.pack(">IIBBBBB", width, height, 1, 0, 0, 0, 0)
    body = zlib.compress(bytes((width // 8 + 2) * height))
    start = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", head)
    return start + chunk(b"IDAT", body) + chunk(b"IEND", b"")


def test_refuses_hostile_and_damaged_pictures_and_survives() -> None:
    photo = encode(draw())
    gif = encode(Image.new("RGB", (20, 20)), "GIF")
    for data, reason in (
        (b"", "unreadable"),
        (photo[: len(photo) // 2], "unreadable"),
        (gif, "unreadable"),
        (bomb(9000, 9000), "too_large"),
        (bomb(16, 2_000_000), "too_complex"),
    ):
        with pytest.raises(DocumentError) as raised:
            read(data)
        assert (raised.value.code, raised.value.reason) == (
            "unsupported_document",
            reason,
        )
    assert read(photo) == TEXT


def test_every_thread_of_the_reader_is_locked(tmp_path: Path) -> None:
    """The reader has helper threads before it locks itself, so a flaw could run on any of them."""
    probe = tmp_path / "probe.py"
    probe.write_text(
        f"""
import json, os, socket, sys, threading
sys.path.insert(0, {str(SOURCE)!r})
from profitguard import ocr_sandbox as ocr
engine = ocr._engine()
ocr.warm_up(engine)
go, done, found = threading.Event(), threading.Event(), []
def attack(where):
    for name, code in {ATTACKS!r}.items():
        try:
            eval(code)
            found.append(where + ' ' + name + ' ALLOWED')
        except PermissionError:
            found.append(where + ' ' + name + ' refused')
def helper():
    go.wait()
    attack('helper')
    done.set()
threading.Thread(target=helper, daemon=True).start()
ocr.lock_down(ocr.MEMORY_BYTES, ocr.CPU_SECONDS)
go.set()
done.wait()
attack('main')
sys.stdout.write(json.dumps({{'status': 'ok', 'pages': ['\\n'.join(found)]}}))
sys.stdout.flush()
os._exit(0)
""",
        encoding="utf-8",
    )
    lines = [line.text for line in read_document("image/png", b"", parser=probe)]
    assert lines == [
        f"{where} {name} refused" for where in ("helper", "main") for name in ATTACKS
    ]


def test_the_models_library_reports_nothing_to_its_maker(tmp_path: Path) -> None:
    """With reporting on, ONNX Runtime writes a device ID and a queue of events to disk before it sends them."""
    code = (
        f"import sys, time; sys.path.insert(0, {str(SOURCE)!r})\n"
        "from profitguard import ocr_sandbox as ocr\n"
        "ocr.warm_up(ocr._engine()); time.sleep(2)"
    )
    # An empty environment, as the worker gives it, so only the reader's own setting can turn reporting off.
    subprocess.run(
        [sys.executable, "-I", "-c", code],
        env={"HOME": str(tmp_path), "TMPDIR": str(tmp_path)},
        check=True,
        timeout=60,
    )
    assert list(tmp_path.rglob("*")) == []


def test_rows_follow_the_tilt_of_the_page() -> None:
    def box(x: float, y: float, text: str, width: float = 100) -> Box:
        # A page that falls one step in ten.
        return Box((x, y + x / 10), (x + width, y + (x + width) / 10), 20, text, 0.99)

    page = [
        box(600, 0, "12.50"),
        box(0, 0, "Rice"),
        box(0, 40, "Total"),
        box(110, 40, "due"),
    ]
    assert rows(page) == "Rice  12.50\nTotal due"
    assert rows([]) == ""
