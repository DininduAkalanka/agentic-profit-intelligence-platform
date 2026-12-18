import json

import pytest

from profitguard.evaluation import CASES, MAX_CASES, Case, evaluate, main, request_for
from profitguard.extraction import ExtractionRequest
from profitguard.live import ProviderError
from profitguard.rules import RulesProvider


def answer_for(case: Case) -> str:
    """A perfect answer: every expected value, each citing the line that states it."""
    lines = {text: f"p1-l{index + 1}" for index, text in enumerate(case.lines)}
    draft = {
        "supplierId": None,
        "invoiceNumber": case.invoice_number,
        "date": case.date,
        "currency": case.currency,
        "freightBasis": None,
        "headerDiscount": None,
        "fees": None,
        "total": case.total,
        "lines": [
            {
                "productId": None,
                "quantity": quantity,
                "unit": unit,
                "subtotal": subtotal,
                "lineDiscount": None,
                "discountEligible": None,
                "tax": None,
                "taxTreatment": None,
            }
            for quantity, unit, subtotal, _ in case.items
        ],
    }
    cite = [
        (field, value, source)
        for field, value, source in [
            ("invoiceNumber", case.invoice_number, case.sources.get("invoiceNumber")),
            ("date", case.date, case.sources.get("date")),
            ("currency", case.currency, case.sources.get("currency")),
            ("total", case.total, case.sources.get("total")),
        ]
        if value is not None
    ]
    evidence = [
        {"field": field, "lineId": lines[source]} for field, _, source in cite if source
    ]
    evidence += [
        {"field": f"lines.{i}", "lineId": lines[item[3]]}
        for i, item in enumerate(case.items)
    ]
    return json.dumps({"draft": draft, "evidence": evidence})


class Perfect:
    def __init__(self) -> None:
        self.usage: list[tuple[int, int]] = []

    def extract(self, request: ExtractionRequest, repair: str | None) -> str:
        case = next(case for case in CASES if request_for(case).lines == request.lines)
        self.usage.append((100, 20))
        return answer_for(case)


def test_the_synthetic_set_is_small_varied_and_capped() -> None:
    assert 8 <= len(CASES) <= MAX_CASES == 20
    assert len({case.name for case in CASES}) == len(CASES)
    assert {case.currency for case in CASES} >= {"USD", "LKR", None}
    assert any(case.total is None for case in CASES)
    assert any("ignore" in " ".join(case.lines).lower() for case in CASES)


def test_a_perfect_reader_scores_every_field_and_reports_tokens() -> None:
    report = evaluate(Perfect(), CASES, clock=iter(range(0, 10_000, 2)).__next__)
    assert report["documents"] == len(CASES) and report["failed"] == 0
    assert report["fields"]["wrong"] == 0 and report["fields"]["missed"] == 0
    assert report["fields"]["correct"] == report["fields"]["expected"]
    assert report["lines"]["correct"] == report["lines"]["expected"]
    assert report["calls"] == len(CASES)
    assert report["tokens"] == {"input": 100 * len(CASES), "output": 20 * len(CASES)}
    assert report["stopped"] is None
    assert report["seconds"]["max"] == 2


def test_an_invented_value_counts_as_wrong_not_as_missed() -> None:
    case = next(case for case in CASES if case.total is None)

    class Inventor:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            data = json.loads(answer_for(case))
            data["draft"]["total"] = "99.00"
            data["evidence"].append({"field": "total", "lineId": "p1-l1"})
            return json.dumps(data)

    report = evaluate(Inventor(), (case,))
    assert report["fields"]["wrong"] == 1
    assert report["cases"][0]["wrong"] == ["total"]


@pytest.mark.parametrize("code", ["rate_limited", "unauthorized"])
def test_stops_at_the_first_rate_limit_or_rejected_key(code: str) -> None:
    calls: list[str] = []

    class Limited:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            calls.append(request.job_id)
            raise ProviderError(code)

    report = evaluate(Limited(), CASES)
    assert len(calls) == 1
    assert report["stopped"] == code and report["documents"] == 0


def test_a_provider_fault_fails_that_document_and_the_run_goes_on() -> None:
    class Flaky:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            raise ProviderError("provider_error")

    report = evaluate(Flaky(), CASES[:3])
    assert (
        report["documents"] == 3 and report["failed"] == 3 and report["stopped"] is None
    )


def test_the_rules_baseline_runs_offline_and_prints_only_counts(
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert main(["--provider", "rules"], {}) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["provider"] == "rules" and report["documents"] == len(CASES)
    assert report["calls"] == len(CASES) and report["tokens"] is None
    # Synthetic, but still: per-case results carry field names, never invoice text.
    assert "Synthetic" not in json.dumps(report)


def test_the_live_run_refuses_to_start_without_every_switch() -> None:
    with pytest.raises(ValueError, match="AI_MODE"):
        main(["--provider", "groq"], {})


def test_the_rules_reader_is_a_fair_baseline() -> None:
    report = evaluate(RulesProvider(), CASES)
    assert report["documents"] == len(CASES)
    assert report["fields"]["expected"] > 0
