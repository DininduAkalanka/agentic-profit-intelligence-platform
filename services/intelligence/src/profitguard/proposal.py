"""The draft a worker proposes for a person to review.

It mirrors the API's `proposal` schema (packages/contracts/src/jobs.ts), and both are tested against the same vectors.
Unknown values stay null. Amounts are exact decimal strings. Suppliers, products and pack sizes are matched later by
deterministic code and a person, so every catalog link must be null.
"""

from datetime import date
from typing import Annotated, Literal, Self

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator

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


HEADER_FIELDS = (
    "invoiceNumber",
    "date",
    "currency",
    "freightBasis",
    "headerDiscount",
    "fees",
    "total",
)
EvidenceField = Annotated[
    str,
    Field(pattern=rf"^(?:{'|'.join(HEADER_FIELDS)}|lines\.(?:0|[1-9][0-9]?))$"),
]
LineId = Annotated[str, Field(pattern=r"^p(?:[1-9]|10)-l[1-9][0-9]{0,3}$")]


class Reference(BaseModel):
    """Which line of the document states a value."""

    model_config = ConfigDict(strict=True, frozen=True, extra="forbid")

    field: EvidenceField
    lineId: LineId


class Evidence(Reference):
    """A reference with the line's own words, so the reviewer can check the value."""

    text: Annotated[
        str, Field(min_length=1, max_length=1000), AfterValidator(_printable)
    ]


def _check_cited(draft: Proposal, evidence: list[Reference] | list[Evidence]) -> None:
    stated = [field for field in HEADER_FIELDS if getattr(draft, field) is not None]
    stated += [f"lines.{index}" for index in range(len(draft.lines))]
    if sorted(item.field for item in evidence) != sorted(stated):
        raise ValueError("every stated value needs exactly one line of evidence")


class Answer(BaseModel):
    """What a provider returns. It cites lines by ID and cannot supply the quoted text itself."""

    model_config = ConfigDict(strict=True, frozen=True, extra="forbid")

    draft: Proposal
    evidence: list[Reference]

    @model_validator(mode="after")
    def cited(self) -> Self:
        _check_cited(self.draft, self.evidence)
        return self


class CitedProposal(BaseModel):
    """What the worker reports to the API: the draft, and the words behind each value."""

    model_config = ConfigDict(strict=True, frozen=True, extra="forbid")

    draft: Proposal
    evidence: list[Evidence]

    @model_validator(mode="after")
    def cited(self) -> Self:
        _check_cited(self.draft, self.evidence)
        return self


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
