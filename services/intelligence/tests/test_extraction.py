import json

from profitguard.document import numbered_lines
from profitguard.extraction import (
    MAX_MODEL_CALLS,
    ExtractionRequest,
    MockProvider,
    run_extraction,
)
from profitguard.proposal import unknown_proposal

REQUEST = ExtractionRequest(job_id="job", media_type="application/pdf", size=10)
UNKNOWN: dict[str, object] = {"draft": unknown_proposal().model_dump(), "evidence": []}
GOOD = json.dumps(UNKNOWN)
SECRET_VALUE = "SUPPLIER-BANK-123"


class Scripted:
    def __init__(self, *answers: str) -> None:
        self.answers = list(answers)
        self.repairs: list[str | None] = []

    def extract(self, request: ExtractionRequest, repair: str | None) -> str:
        self.repairs.append(repair)
        return self.answers.pop(0)


def test_mock_provider_proposes_nothing_and_needs_one_call() -> None:
    result = run_extraction(MockProvider(), REQUEST)
    assert result.proposal is not None
    assert result.proposal.model_dump() == UNKNOWN
    assert (result.error, result.calls) == (None, 1)


def test_one_repair_with_a_hint_that_does_not_repeat_document_values() -> None:
    wrong = json.dumps(
        {**UNKNOWN, "draft": {**unknown_proposal().model_dump(), "total": SECRET_VALUE}}
    )
    provider = Scripted(wrong, GOOD)
    result = run_extraction(provider, REQUEST)
    assert result.proposal is not None and result.calls == 2
    assert provider.repairs[0] is None
    assert provider.repairs[1] is not None and "total" in provider.repairs[1]
    assert SECRET_VALUE not in provider.repairs[1]


def test_stops_after_two_model_calls() -> None:
    provider = Scripted("not json", '{"supplierId": "x"}', GOOD)
    result = run_extraction(provider, REQUEST)
    assert (result.proposal, result.error, result.calls) == (
        None,
        "malformed_result",
        MAX_MODEL_CALLS,
    )
    assert len(provider.answers) == 1


def test_a_slow_answer_is_a_timeout_and_is_not_used() -> None:
    now = [0.0]

    class Slow:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            now[0] = 61.0
            return GOOD

    result = run_extraction(Slow(), REQUEST, clock=lambda: now[0])
    assert (result.proposal, result.error, result.calls) == (None, "timeout", 1)


def test_rejects_invented_or_missing_evidence() -> None:
    document = numbered_lines(["Total: 62.50"])
    request = ExtractionRequest("job", "application/pdf", 10, lines=document)
    draft = {**unknown_proposal().model_dump(), "total": "62.50"}

    def answer(*evidence: tuple[str, str]) -> str:
        cited = [{"field": field, "lineId": line} for field, line in evidence]
        return json.dumps({"draft": draft, "evidence": cited})

    good = run_extraction(Scripted(answer(("total", "p1-l1"))), request)
    assert good.proposal is not None
    # The quoted words come from the document, never from the provider.
    assert good.proposal.evidence[0].text == "Total: 62.50"
    for wrong in (
        answer(("total", "p1-l2")),
        answer(),
        answer(("total", "p1-l1"), ("total", "p1-l1")),
        answer(("total", "p1-l1"), ("fees", "p1-l1")),
        answer(("fees", "p1-l1")),
    ):
        result = run_extraction(Scripted(wrong, wrong), request)
        assert (result.proposal, result.error) == (None, "malformed_result")
