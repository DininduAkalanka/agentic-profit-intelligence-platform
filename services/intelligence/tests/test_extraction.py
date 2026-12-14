import json

from profitguard.extraction import (
    MAX_MODEL_CALLS,
    ExtractionRequest,
    MockProvider,
    run_extraction,
)
from profitguard.proposal import unknown_proposal

REQUEST = ExtractionRequest(job_id="job", media_type="application/pdf", size=10)
GOOD = unknown_proposal().model_dump_json()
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
    assert result.proposal == unknown_proposal()
    assert (result.error, result.calls) == (None, 1)


def test_one_repair_with_a_hint_that_does_not_repeat_document_values() -> None:
    wrong = json.dumps({**json.loads(GOOD), "total": SECRET_VALUE})
    provider = Scripted(wrong, GOOD)
    result = run_extraction(provider, REQUEST)
    assert (result.proposal, result.calls) == (unknown_proposal(), 2)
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
