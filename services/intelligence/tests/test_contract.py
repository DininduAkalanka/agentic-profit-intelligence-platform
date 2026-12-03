import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from profitguard.mock import MockInvoice, run_mock


def test_shared_mock_contract() -> None:
    fixture = Path(__file__).with_name("mock-contract-v1.json")
    vectors = json.loads(fixture.read_text(encoding="utf-8"))
    assert run_mock({}).model_dump() == vectors["valid"][0]
    for value in vectors["valid"]:
        assert MockInvoice.model_validate(value).model_dump() == value
    for value in vectors["invalid"]:
        with pytest.raises(ValidationError):
            MockInvoice.model_validate(value)
