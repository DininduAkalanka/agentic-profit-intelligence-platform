"""Reads the text in a photo or in the scanned pages of a PDF, run only as a separate process (docs/09, docs/16).

A photo is hostile input like a PDF, so this process takes the same lock before it looks at one: no files, no network,
no programs, for any of its threads. The models ship inside the RapidOCR package and run on this machine.

The file comes in on standard input and one JSON object goes out, in the form pdf_sandbox uses. For a PDF, the arguments
name the pages to read.
"""

import io
import json
import math
import os
import statistics
import sys
from itertools import pairwise
from pathlib import Path
from typing import Any, NamedTuple, cast

# ONNX Runtime reports usage to Microsoft unless this is set before it loads. The lock would block that anyway.
os.environ["ORT_DISABLE_TELEMETRY"] = "1"
# The parent starts this file with -I, which leaves the package off the path.
sys.path.insert(0, str(Path(__file__).parents[1]))

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps
from pypdf import PdfReader

from profitguard.pdf_sandbox import (
    MAX_SOURCE_BYTES,
    load_codecs,
    lock_down,
    pixels,
    shown_pictures,
    verify_locked,
)

# Reserved address space, of which under 1 GB is really used.
MEMORY_BYTES = 3 * 1024 * 1024 * 1024
CPU_SECONDS = 90
SCAN_CPU_SECONDS = 240
THREADS = 2
# The API refuses larger images before they are stored.
MAX_PIXELS = 40_000_000
# Larger photos are scaled down to this area. Area, not the longest side, so a long receipt stays readable.
READ_PIXELS = 3_200_000
# The reader enlarges the short side, so a thin strip would cost far more than its size suggests.
MAX_SHAPE = 12
# Upright text reads with more certainty than this; below it, the page may be upside down.
UPRIGHT_SCORE = 0.85

type Point = tuple[float, float]


class Box(NamedTuple):
    """One piece of text: the middle of its left and right edges, its height, and how certain the reading is."""

    left: Point
    right: Point
    height: float
    text: str
    score: float


def _engine() -> Any:
    from rapidocr import RapidOCR  # pyright: ignore[reportMissingTypeStubs]

    return cast(Any, RapidOCR)(
        params={
            "Global.log_level": "error",
            # Pages are turned here as a whole, so lines are not turned one by one.
            "Global.use_cls": False,
            "Global.max_side_len": 20_000,
            "EngineConfig.onnxruntime.intra_op_num_threads": THREADS,
            "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        }
    )


def decode(data: bytes) -> Image.Image | None:
    """The picture as a person sees it: turned as the camera recorded, on white. None when it is too large."""
    return prepare(Image.open(io.BytesIO(data), formats=("JPEG", "PNG")))


def prepare(image: Image.Image) -> Image.Image | None:
    """Upright as recorded, on white, and no larger than the reader needs."""
    if image.width * image.height > MAX_PIXELS:
        return None
    scale = min(1.0, math.sqrt(READ_PIXELS / (image.width * image.height)))
    size = (max(1, round(image.width * scale)), max(1, round(image.height * scale)))
    # A JPEG can be decoded at a fraction of its size, which saves time and memory.
    image.draft("RGB", size)
    if image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info:
        layer = image.convert("RGBA")
        flat = Image.new("RGB", layer.size, "white")
        flat.paste(layer, mask=layer.getchannel("A"))
        flat.info = image.info
    else:
        flat = image.convert("RGB")
    return ImageOps.exif_transpose(flat if flat.size == size else flat.resize(size))


def _read(engine: Any, picture: Any, turns: int) -> list[Box]:
    result = engine(np.ascontiguousarray(np.rot90(picture, turns)))
    if result.boxes is None:
        return []

    def middle(a: list[float], b: list[float]) -> Point:
        return (a[0] + b[0]) / 2, (a[1] + b[1]) / 2

    return [
        Box(middle(p[0], p[3]), middle(p[1], p[2]), math.dist(p[0], p[3]), text, score)
        for p, text, score in zip(result.boxes.tolist(), result.txts, result.scores)
    ]


def _certainty(boxes: list[Box]) -> float:
    letters = sum(len(box.text) for box in boxes)
    return sum(len(box.text) * box.score for box in boxes) / letters if letters else 0.0


def _is_sideways(box: Box) -> bool:
    return box.height > 1.5 * math.dist(box.left, box.right)


def read_page(engine: Any, picture: Any, first: int = 0) -> tuple[list[Box], int]:
    """Read the page upright, starting at `first` quarter turns. A page that looks sideways or upside down is turned
    again, and the clearest reading wins. Returns the turns used, which later pages of a scan often need too."""

    def turned(more: int) -> tuple[list[Box], int]:
        turns = (first + more) % 4
        return _read(engine, picture, turns), turns

    upright = turned(0)
    boxes = upright[0]
    if not boxes:
        return upright
    if sum(map(_is_sideways, boxes)) > len(boxes) / 2:
        tries = [turned(more) for more in (1, 3)]
    elif _certainty(boxes) < UPRIGHT_SCORE:
        tries = [upright, turned(2)]
    else:
        return upright
    return max(tries, key=lambda found: _certainty(found[0]))


def rows(boxes: list[Box]) -> str:
    """One text line for each printed row, with two spaces between cells, as the PDF reader writes a table."""
    if not boxes:
        return ""
    # The widest boxes show best how far the page is tilted.
    wide = sorted(boxes, key=lambda box: -math.dist(box.left, box.right))
    tilt = statistics.median(
        math.atan2(box.right[1] - box.left[1], box.right[0] - box.left[0])
        for box in wide[: max(3, len(wide) // 3)]
    )
    cos, sin = math.cos(tilt), math.sin(tilt)

    def level(point: Point) -> Point:
        return point[0] * cos + point[1] * sin, point[1] * cos - point[0] * sin

    flat = [box._replace(left=level(box.left), right=level(box.right)) for box in boxes]

    def center(box: Box) -> float:
        return (box.left[1] + box.right[1]) / 2

    found: list[list[Box]] = []
    for box in sorted(flat, key=center):
        if found:
            row = found[-1]
            near = min(box.height, statistics.median(other.height for other in row)) / 2
            if abs(center(box) - statistics.mean(map(center, row))) < near:
                row.append(box)
                continue
        found.append([box])
    lines: list[str] = []
    for row in found:
        row.sort(key=lambda box: box.left[0])
        line = row[0].text
        for before, box in pairwise(row):
            gap = box.left[0] - before.right[0]
            line += ("  " if gap > 1.2 * box.height else " ") + box.text
        lines.append(line)
    return "\n".join(lines)


class _Refused(Exception):
    """The file cannot be read. The message is a reason that document.py knows."""


def _picture(image: Image.Image | None) -> Any:
    if image is None:
        raise _Refused("too_large")
    if max(image.size) > MAX_SHAPE * min(image.size):
        raise _Refused("too_complex")
    # RapidOCR expects blue, green, red.
    return np.asarray(image)[:, :, ::-1]


def read_scans(engine: Any, data: bytes, numbers: list[int]) -> list[str]:
    """The text of the pages with these numbers, each of which shows one picture."""
    reader = PdfReader(io.BytesIO(data), strict=False)
    pages: list[str] = []
    extra = 0
    for number in numbers:
        page = reader.pages[number - 1]
        (shown,) = shown_pictures(page)
        # Checked before decoding. The file may lie about the size, so Pillow and prepare check the real one.
        if pixels(shown) > MAX_PIXELS:
            raise _Refused("too_large")
        picture = _picture(prepare(shown.decode_as_image()))
        # A PDF turns a page clockwise and NumPy the other way. A scanner often turns every page alike.
        stated = page.rotation // 90
        boxes, turns = read_page(engine, picture, (extra - stated) % 4)
        extra = (turns + stated) % 4
        pages.append(rows(boxes))
    return pages


def read(engine: Any, data: bytes, numbers: list[int]) -> dict[str, object]:
    try:
        if numbers:
            pages = read_scans(engine, data, numbers)
        else:
            pages = [rows(read_page(engine, _picture(decode(data)))[0])]
    except _Refused as refused:
        return {"status": "unsupported", "reason": str(refused)}
    except Image.DecompressionBombError:
        return {"status": "unsupported", "reason": "too_large"}
    return {"status": "ok", "pages": pages}


def warm_up(engine: Any) -> None:
    # Everything loads lazily, which the filter forbids later: decode trusted pictures of both types and read one first.
    image = Image.new("RGB", (400, 400), "white")
    ImageDraw.Draw(image).text(
        (60, 160), "Ready 12.50", font=ImageFont.load_default(44), fill="black"
    )
    exif = Image.Exif()
    exif[0x0112] = 3  # upside down, as the turned picture is
    for kind in ("JPEG", "PNG"):
        file = io.BytesIO()
        image.rotate(180).save(file, kind, exif=exif)
        decode(file.getvalue())
    # A PDF may hold a picture of any type, so load every decoder.
    load_codecs()
    Image.init()
    for kind, numbers in (("JPEG", []), ("PDF", [1])):
        file = io.BytesIO()
        image.resize((500, 500)).save(file, kind)
        if read(engine, file.getvalue(), numbers).get("pages") != ["Ready 12.50"]:
            raise RuntimeError("the reader does not work")


def main() -> None:
    numbers = [int(number) for number in sys.argv[1:]]
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    engine = _engine()
    warm_up(engine)
    lock_down(MEMORY_BYTES, SCAN_CPU_SECONDS if numbers else CPU_SECONDS)
    verify_locked()
    data = sys.stdin.buffer.read(MAX_SOURCE_BYTES + 1)
    try:
        if len(data) > MAX_SOURCE_BYTES:
            answer: dict[str, object] = {"status": "unsupported", "reason": "too_large"}
        else:
            answer = read(engine, data, numbers)
    except MemoryError:
        answer = {"status": "unsupported", "reason": "too_complex"}
    except Exception:  # noqa: BLE001 - any fault means the photo cannot be read; the detail may quote it
        answer = {"status": "unsupported", "reason": "unreadable"}
    sys.stdout.write(json.dumps(answer))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
