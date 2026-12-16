"""Scanned PDFs: synthetic pages whose text is only a picture."""

import io
import zlib

import pytest
from PIL import Image

from profitguard import ocr_sandbox
from profitguard.document import SourceLine, read_document
from profitguard.rules import read_fields
from tests.pdf_files import build, pdf, stream
from tests.test_document import PDF, refused
from tests.test_photo import ROWS, TEXT, draw, encode


def picture(image: Image.Image, width: int | None = None) -> bytes:
    data = encode(image)
    return (
        b"<</Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB"
        b" /BitsPerComponent 8 /Filter /DCTDecode /Length %d>>\nstream\n%s\nendstream"
        % (width or image.width, image.height, len(data), data)
    )


def scan(
    pictures: list[bytes],
    pages: list[tuple[str, list[int]]],
    rotate: int = 0,
) -> bytes:
    """Each page has stamp text and the pictures it shows. Every page lists all pictures, as some scanners do."""
    first = 4 + 2 * len(pages)
    names = b" ".join(
        b"/Im%d %d 0 R" % (index, first + index) for index in range(len(pictures))
    )
    kids = b" ".join(b"%d 0 R" % (4 + 2 * index) for index in range(len(pages)))
    objects = [
        b"<</Type /Catalog /Pages 2 0 R>>",
        b"<</Type /Pages /Kids [%s] /Count %d>>" % (kids, len(pages)),
        b"<</Type /Font /Subtype /Type1 /BaseFont /Helvetica>>",
    ]
    for index, (stamp, shown) in enumerate(pages):
        objects.append(
            b"<</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents %d 0 R /Rotate %d"
            b" /Resources <</Font <</F1 3 0 R>> /XObject <<%s>>>>>>"
            % (5 + 2 * index, rotate, names)
        )
        draws = b"".join(b"q 612 0 0 792 0 0 cm /Im%d Do Q\n" % name for name in shown)
        text = b"BT /F1 8 Tf 20 20 Td (%s) Tj ET" % stamp.encode()
        objects.append(stream(draws + text))
    return build(objects + pictures)


def texts(data: bytes) -> list[str]:
    return [line.text for line in read_document(PDF, data)]


def saved(images: list[Image.Image], **options: object) -> bytes:
    file = io.BytesIO()
    images[0].save(file, "PDF", save_all=True, append_images=images[1:], **options)
    return file.getvalue()


def test_reads_each_scanned_page_under_its_own_number() -> None:
    lines = read_document(PDF, saved([draw(ROWS[:3]), draw(ROWS[3:])]))
    assert [line.text for line in lines] == TEXT
    assert [line.id for line in lines] == [
        "p1-l1",
        "p1-l2",
        "p1-l3",
        "p2-l1",
        "p2-l2",
        "p2-l3",
    ]
    assert all(line.picture for line in lines)
    draft = read_fields(lines).draft
    assert (draft.invoiceNumber, draft.total) == ("2041-7", "62.50")


@pytest.mark.parametrize("mode", ["1", "L", "CMYK"])
def test_reads_the_picture_types_scanners_write(mode: str) -> None:
    # Black and white is stored as a fax picture, the others as JPEG or packed pixels.
    assert texts(saved([draw().convert(mode)])) == TEXT


@pytest.mark.parametrize(
    ("dark", "palette"),
    [
        (1, b"<FFFFFF102040>"),
        # A leading zero looks like UTF-16 to the PDF library, which then needs that codec inside the lock.
        (0, rb"(\000\020\040\377\377\377)"),
    ],
)
def test_reads_a_picture_with_a_palette(dark: int, palette: bytes) -> None:
    image = draw().convert("L").point([dark] * 128 + [1 - dark] * 128)
    page = zlib.compress(image.tobytes())
    stored = (
        b"<</Type /XObject /Subtype /Image /Width %d /Height %d /BitsPerComponent 8"
        b" /ColorSpace [/Indexed /DeviceRGB 1 %s] /Filter /FlateDecode /Length %d>>\n"
        b"stream\n%s\nendstream" % (image.width, image.height, palette, len(page), page)
    )
    assert texts(scan([stored], [("", [0])])) == TEXT


def test_a_scanners_stamp_does_not_hide_the_page() -> None:
    page = scan([picture(draw())], [("Scanned by Demo", [0])])
    assert texts(page) == [*TEXT, "Scanned by Demo"]


def test_each_page_uses_only_the_picture_it_shows() -> None:
    pictures = [picture(draw(ROWS[:3])), picture(draw(ROWS[3:]))]
    assert texts(scan(pictures, [("", [0]), ("", [1])])) == TEXT


@pytest.mark.parametrize("rotate", [0, 90])
def test_follows_the_direction_of_the_pages(rotate: int) -> None:
    # Fed sideways. With a stated turn the page shows upright; without one the reader finds out itself.
    sideways = picture(draw().rotate(90, expand=True))
    assert texts(scan([sideways], [("", [0]), ("", [0])], rotate)) == TEXT * 2


def test_finds_a_scan_inside_a_drawing() -> None:
    # Page objects: 1 to 3 are shared, 4 and 5 the page, 6 the drawing, 7 the picture.
    drawing = (
        b"<</Type /XObject /Subtype /Form /BBox [0 0 612 792] /Length 7"
        b" /Resources <</XObject <</Im1 7 0 R>>>>>>\nstream\n/Im1 Do\nendstream"
    )
    assert texts(scan([drawing, picture(draw())], [("", [0])])) == TEXT


def test_starts_with_the_turn_the_file_states(monkeypatch: pytest.MonkeyPatch) -> None:
    tried: list[int] = []

    def clear(engine: object, shown: object, turns: int) -> list[ocr_sandbox.Box]:
        tried.append(turns)
        return [ocr_sandbox.Box((0, 0), (100, 0), 20, "Total", 0.99)]

    monkeypatch.setattr(ocr_sandbox, "_read", clear)
    page = scan([picture(draw())], [("", [0])], rotate=90)
    assert ocr_sandbox.read_scans(None, page, [1]) == ["Total"]
    # One clockwise turn is three the other way, and a clear page is read only once.
    assert tried == [3]


def test_a_text_page_beside_a_scan_stays_exact() -> None:
    logo = picture(draw(ROWS[:1] * 3))
    words = "Plain text of a normal page. " * 5
    lines = read_document(PDF, scan([logo], [(words, [0]), ("", [0])]))
    assert lines[0] == SourceLine("p1-l1", 1, words.strip())
    assert {line.page for line in lines if line.picture} == {2}


def test_refuses_a_page_cut_into_strips() -> None:
    strips = [picture(draw(ROWS[:3])), picture(draw(ROWS[3:]))]
    assert refused(scan(strips, [("", [0, 1])])).reason == "split_scan"


def test_refuses_hostile_and_damaged_scans() -> None:
    huge = picture(draw(), width=100_000)
    assert refused(scan([huge], [("", [0])])).reason == "too_large"
    broken = picture(draw()).replace(b"\xff\xda", b"\x00\x00")
    assert refused(scan([broken], [("", [0])])).code == "unsupported_document"
    # A drawing that contains itself must end, not loop.
    loop = (
        b"<</Type /XObject /Subtype /Form /BBox [0 0 9 9] /Length 7>>\n"
        b"stream\n/Im0 Do\nendstream"
    )
    assert read_document(PDF, scan([loop], [("", [0])])) == ()


def test_a_small_picture_is_not_a_scan() -> None:
    assert texts(scan([picture(Image.new("RGB", (90, 90)))], [("Note", [0])])) == [
        "Note"
    ]


def test_a_blank_page_has_no_lines() -> None:
    assert read_document(PDF, pdf([[]])) == ()
