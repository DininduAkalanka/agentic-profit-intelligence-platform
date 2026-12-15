import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from profitguard.proposal import CitedProposal, Proposal, unknown_proposal

VECTORS: dict[str, list[Any]] = json.loads(
    Path(__file__).with_name("proposal-contract-v1.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("vector", VECTORS["valid"])
def test_accepts_the_shared_valid_proposals(vector: Any) -> None:
    assert (
        Proposal.model_validate(vector).model_dump(mode="json", exclude_unset=True)
        == vector
    )


@pytest.mark.parametrize("vector", VECTORS["invalid"])
def test_refuses_the_shared_invalid_proposals(vector: Any) -> None:
    with pytest.raises(ValidationError):
        Proposal.model_validate(vector)


def test_unknown_values_stay_null() -> None:
    assert unknown_proposal().model_dump(mode="json") == VECTORS["valid"][0]


@pytest.mark.parametrize("vector", VECTORS["validResults"])
def test_accepts_the_shared_cited_results(vector: Any) -> None:
    CitedProposal.model_validate(vector)


@pytest.mark.parametrize("vector", VECTORS["invalidResults"])
def test_refuses_the_shared_badly_cited_results(vector: Any) -> None:
    with pytest.raises(ValidationError):
        CitedProposal.model_validate(vector)
