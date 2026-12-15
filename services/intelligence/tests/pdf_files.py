"""Synthetic PDFs, built in memory. No real invoice is ever used."""

import zlib


def _escape(text: str) -> bytes:
    for char in "\\()":
        text = text.replace(char, "\\" + char)
    return text.encode("latin-1")


def build(objects: list[bytes], trailer: bytes = b"") -> bytes:
    data = b"%PDF-1.7\n"
    offsets: list[int] = []
    for number, body in enumerate(objects, start=1):
        offsets.append(len(data))
        data += b"%d 0 obj\n%s\nendobj\n" % (number, body)
    start = len(data)
    data += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1)
    data += b"".join(b"%010d 00000 n \n" % offset for offset in offsets)
    return data + b"trailer\n<</Root 1 0 R /Size %d %s>>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objects) + 1,
        trailer,
        start,
    )


def stream(body: bytes) -> bytes:
    packed = zlib.compress(body, 9)
    return b"<</Length %d /Filter /FlateDecode>>\nstream\n%s\nendstream" % (
        len(packed),
        packed,
    )


def pdf(pages: list[list[tuple[int, int, str]]], trailer: bytes = b"") -> bytes:
    """Each page is a list of (x, y, text)."""
    kids = b" ".join(b"%d 0 R" % (4 + 2 * index) for index in range(len(pages)))
    objects = [
        b"<</Type /Catalog /Pages 2 0 R>>",
        b"<</Type /Pages /Kids [%s] /Count %d>>" % (kids, len(pages)),
        b"<</Type /Font /Subtype /Type1 /BaseFont /Helvetica>>",
    ]
    for index, items in enumerate(pages):
        objects.append(
            b"<</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents %d 0 R"
            b" /Resources <</Font <</F1 3 0 R>>>>>>" % (5 + 2 * index)
        )
        text = b"\n".join(
            b"BT /F1 10 Tf %d %d Td (%s) Tj ET" % (x, y, _escape(value))
            for x, y, value in items
        )
        objects.append(stream(text))
    return build(objects, trailer)


INVOICE = pdf(
    [
        [
            (72, 720, "Synthetic Foods Ltd"),
            (72, 700, "Invoice INV-104"),
            (72, 660, "Rice 5 kg"),
            (300, 660, "5"),
            (420, 660, "12.50"),
        ],
        [(72, 720, "Total USD 62.50")],
    ]
)
