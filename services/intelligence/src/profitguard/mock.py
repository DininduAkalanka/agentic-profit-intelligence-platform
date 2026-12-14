"""A fixed test fixture for the local worker toolchain."""

import os
from collections.abc import Mapping
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class MockInvoice(BaseModel):
    model_config = ConfigDict(strict=True, frozen=True, extra="forbid")

    source: Literal["synthetic"]
    invoice_number: str = Field(min_length=1, max_length=80)
    due_date: None


def check_settings(settings: Mapping[str, str]) -> None:
    """Refuse anything but offline mock mode: no live model and no paid usage."""
    if settings.get("AI_MODE", "mock") != "mock":
        raise ValueError("Only mock mode is supported")
    for flag in ("ALLOW_LIVE_AI", "ALLOW_PAID_USAGE"):
        if settings.get(flag, "false") != "false":
            raise ValueError(f"{flag} must be false")


def run_mock(settings: Mapping[str, str]) -> MockInvoice:
    check_settings(settings)
    return MockInvoice(source="synthetic", invoice_number="INV-001", due_date=None)


if __name__ == "__main__":
    print(run_mock(os.environ).model_dump_json())
