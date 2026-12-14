"""The draft a worker proposes for a person to review.

It mirrors the API's `proposal` schema (packages/contracts/src/jobs.ts), and both are tested against the same vectors.
Unknown values stay null. Amounts are exact decimal strings. Suppliers, products and pack sizes are matched later by
deterministic code and a person, so every catalog link must be null.
"""

from datetime import date
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field

MONEY = r"^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,2})?$"
QUANTITY = r"^(?:0|[1-9][0-9]{0,13})(?:\.[0-9]{1,6})?$"


def _printable(value: str) -> str:
    # Matches the API: no control characters, no unpaired surrogates, nothing to trim.
    if value.strip() != value or any(
        ord(char) < 0x20 or 0x7F <= ord(char) <= 0x9F or 0xD800 <= ord(char) <= 0xDFFF
        for char in value
    ):
        raise ValueError("unprintable text")
    return value


def _calendar_date(value: str) -> str:
    date.fromisoformat(value)
    return value


Money = Annotated[str, Field(pattern=MONEY)]
Quantity = Annotated[str, Field(pattern=QUANTITY)]
InvoiceNumber = Annotated[
    str, Field(min_length=1, max_length=80), AfterValidator(_printable)
]
InvoiceDate = Annotated[
    str, Field(pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"), AfterValidator(_calendar_date)
]


class ProposedLine(BaseModel):
    model_config = ConfigDict(strict=True, frozen=True, extra="forbid")

    productId: None
    mappingId: None = None
    quantity: Quantity | None
    unit: Literal["g", "kg", "mL", "L", "each"] | None
    subtotal: Money | None
    lineDiscount: Money | None
    discountEligible: bool | None
    tax: Money | None
    taxTreatment: Literal["recoverable", "nonrecoverable"] | None


class Proposal(BaseModel):
    model_config = ConfigDict(strict=True, frozen=True, extra="forbid")

    supplierId: None
    invoiceNumber: InvoiceNumber | None
    date: InvoiceDate | None
    currency: Literal["USD", "LKR"] | None
    freightBasis: Literal["excluded"] | None
    headerDiscount: Money | None
    fees: Money | None
    total: Money | None
    lines: list[ProposedLine] = Field(max_length=100)


def unknown_proposal() -> Proposal:
    """A proposal that states nothing: every value is unknown."""
    return Proposal(
        supplierId=None,
        invoiceNumber=None,
        date=None,
        currency=None,
        freightBasis=None,
        headerDiscount=None,
        fees=None,
        total=None,
        lines=[],
    )
