"""Reads clearly labelled invoice fields with fixed rules: no model, no network, no guessing.

This is the baseline that a model must beat (engineering rules). It proposes only the invoice number, date, currency and
total, and only when the document states each one once and unambiguously. Anything else stays null for the reviewer:
two different totals, a date such as 03/04/2026 that could be March or April, or a "$" that could be several currencies.
The text is data. It is matched against these patterns and never followed.
"""

import re
from collections.abc import Iterable, Iterator
from datetime import date

from profitguard.document import SourceLine
from profitguard.extraction import ExtractionRequest
from profitguard.proposal import Answer, Reference, unknown_proposal

# One candidate value and the line it came from. None means the label was there but its value was not clear.
type Candidate = tuple[SourceLine, str | None]

_CODES = (
    "USD|LKR|EUR|GBP|INR|AUD|CAD|SGD|AED|JPY|CNY|CHF|NZD|MYR|THB|PKR|BDT|MVR|SAR|QAR"
)
_NUMBER_LABEL = re.compile(
    r"(?:(?:tax|sales|commercial)\s+)?(?:invoice|inv)\.?(?:\s*(?:number|num|no|nr)\b\.?|(?=\s*#))",
    re.IGNORECASE,
)
_DATE_LABEL = re.compile(
    r"(?:(?:invoice|issue|issued)\s+)?date(?:\s+of\s+issue|\s+issued)?", re.IGNORECASE
)
_GRAND_LABEL = re.compile(r"(?:grand|invoice)\s+total", re.IGNORECASE)
_TOTAL_LABEL = re.compile(r"total(?:\s+(?:amount|due|payable))*", re.IGNORECASE)
_LABEL_CODE = rf"(?:\s*\((?:{_CODES})\))?"

_NUMBER = re.compile(r"(?=[^0-9]*[0-9])[A-Za-z0-9][A-Za-z0-9/_.\-]{0,39}")
_AMOUNT = re.compile(
    rf"(?:(?:{_CODES})\s*|[$€£]\s*|Rs\.?\s*)?"
    r"(?P<whole>[0-9]{1,3}(?:,[0-9]{2,3})*,[0-9]{3}|[0-9]{1,14})(?P<cents>\.[0-9]{1,2})?"
    rf"(?:\s*(?:{_CODES}))?"
)
_CURRENCY = re.compile(
    rf"\b(?i:currency)\b[\s:]*(?P<named>{_CODES})\b"
    rf"|\b(?P<before>{_CODES})\s*[0-9]"
    rf"|[0-9]\s*(?P<after>{_CODES})\b"
    rf"|\((?P<heading>{_CODES})\)"
)
_MONTHS = {
    name: number
    for number, names in enumerate(
        (
            "jan january",
            "feb february",
            "mar march",
            "apr april",
            "may",
            "jun june",
            "jul july",
            "aug august",
            "sep sept september",
            "oct october",
            "nov november",
            "dec december",
        ),
        start=1,
    )
    for name in names.split()
}


def _labelled(
    lines: Iterable[SourceLine], label: re.Pattern[str]
) -> Iterator[tuple[SourceLine, str, list[str]]]:
    """The text after a label that starts a cell, with any cells after it. A value may sit in the next cell."""
    start = re.compile(
        rf"(?:{label.pattern}){_LABEL_CODE}(?P<rest>\s*[:#.\-]+\s*.*|\s+.*|)",
        re.IGNORECASE,
    )
    for line in lines:
        cells = line.text.split("  ")
        for index, cell in enumerate(cells):
            match = start.fullmatch(cell)
            if match is None:
                continue
            value = match["rest"].strip(" :#")
            after = cells[index + 1 :]
            if not value and after:
                value, after = after[0], after[1:]
                # "Total  USD  62.50": the currency has a cell of its own.
                if re.fullmatch(_CODES, value) and after:
                    value, after = after[0], after[1:]
            # A label with no figure after it is a column heading or plain prose.
            if any(char.isdigit() for char in value):
                yield line, value, after


def _single(candidates: Iterable[Candidate]) -> tuple[SourceLine, str] | None:
    """The one value every candidate agrees on, with the first line that states it."""
    found = list(candidates)
    values = {value for _, value in found}
    if len(values) != 1:
        return None
    line, value = found[0]
    return None if value is None else (line, value)


def _parse_number(text: str, picture: bool) -> str | None:
    if not _NUMBER.fullmatch(text) or (picture and _look_alike(text)):
        return None
    return text


def _look_alike(text: str) -> bool:
    """Whether a picture leaves the number in doubt. I, l and 1 are drawn the same in many fonts, and O and 0 nearly so."""
    for part in re.split(r"[/_.\-]", text):
        part = part.removeprefix("INV")
        if re.search(r"[Il]|[A-Za-z]1|1[A-Za-z]", part):
            return True
        if re.search(r"[Oo]", part) and re.search(r"[0-9]", part):
            return True
    return False


def _parse_amount(text: str, after: list[str]) -> str | None:
    match = _AMOUNT.fullmatch(text)
    # More figures after the first mean a table row, where the total could be any of them.
    if match is None or any(char.isdigit() for cell in after for char in cell):
        return None
    whole = match["whole"].replace(",", "").lstrip("0") or "0"
    return None if len(whole) > 14 else whole + (match["cents"] or "")


def _parse_date(text: str) -> str | None:
    year = month = day = 0
    if match := re.fullmatch(r"([0-9]{4})[-/.]([0-9]{1,2})[-/.]([0-9]{1,2})", text):
        year, month, day = (int(part) for part in match.groups())
    elif match := re.fullmatch(r"([0-9]{1,2})[-/.]([0-9]{1,2})[-/.]([0-9]{4})", text):
        first, second, year = (int(part) for part in match.groups())
        if first > 12 or first == second:
            day, month = first, second
        elif second > 12:
            month, day = first, second
        else:
            return None  # 03/04/2026 is March or April, depending on the country
    elif match := re.fullmatch(
        r"([0-9]{1,2})(?:st|nd|rd|th)?[\s\-]+([A-Za-z]{3,9})\.?,?[\s\-]+([0-9]{4})",
        text,
    ):
        day, month, year = (
            int(match[1]),
            _MONTHS.get(match[2].lower(), 0),
            int(match[3]),
        )
    elif match := re.fullmatch(
        r"([A-Za-z]{3,9})\.?\s+([0-9]{1,2})(?:st|nd|rd|th)?,?\s+([0-9]{4})", text
    ):
        month, day, year = (
            _MONTHS.get(match[1].lower(), 0),
            int(match[2]),
            int(match[3]),
        )
    try:
        return date(year, month, day).isoformat() if year >= 1900 else None
    except ValueError:
        return None


def _canonical(amount: str | None) -> str | None:
    # 62.5 and 62.50 state the same total.
    if amount is None:
        return None
    whole, _, cents = amount.partition(".")
    return f"{whole}.{cents:0<2}"


def _total(lines: tuple[SourceLine, ...]) -> tuple[SourceLine, str] | None:
    # "Grand total" is the invoice total even where a plain "Total" states something smaller.
    for label in (_GRAND_LABEL, _TOTAL_LABEL):
        found = [
            (line, _canonical(_parse_amount(value, after)))
            for line, value, after in _labelled(lines, label)
        ]
        if found:
            return _single(found)
    return None


def _currency(lines: tuple[SourceLine, ...]) -> tuple[SourceLine, str] | None:
    found: list[Candidate] = [
        (line, next(group for group in match.groups() if group))
        for line in lines
        for match in _CURRENCY.finditer(line.text)
    ]
    single = _single(found)
    # A currency the app does not support yet is left for the reviewer.
    return single if single and single[1] in ("USD", "LKR") else None


def read_fields(lines: tuple[SourceLine, ...]) -> Answer:
    found = {
        "invoiceNumber": _single(
            (line, _parse_number(value, line.picture))
            for line, value, _ in _labelled(lines, _NUMBER_LABEL)
        ),
        "date": _single(
            (line, _parse_date(value))
            for line, value, _ in _labelled(lines, _DATE_LABEL)
        ),
        "currency": _currency(lines),
        "total": _total(lines),
    }
    stated = {field: value for field, value in found.items() if value is not None}
    draft = unknown_proposal().model_dump() | {
        field: value for field, (_, value) in stated.items()
    }
    return Answer.model_validate(
        {
            "draft": draft,
            "evidence": [
                Reference(field=field, lineId=line.id).model_dump()
                for field, (line, _) in stated.items()
            ],
        }
    )


class RulesProvider:
    """Answers like a model would, so the same validation applies."""

    # Deterministic local code: no model, no tokens, nothing to reserve.
    uses_model = False

    def extract(self, request: ExtractionRequest, repair: str | None) -> str:
        return read_fields(request.lines).model_dump_json()
