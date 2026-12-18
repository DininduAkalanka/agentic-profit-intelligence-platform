import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest

from profitguard.extraction import ExtractionRequest, MockProvider
from profitguard.rules import RulesProvider
from profitguard.worker import (
    ApiClient,
    ApiError,
    next_pause,
    process_one,
    settings_from_env,
)
from tests.pdf_files import INVOICE, pdf

WORKER_TOKEN = "w" * 43
LEASE_TOKEN = "L" * 43


class FakeApi:
    """The API's internal job routes, in memory. Each test sets how it answers."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.job: dict[str, Any] | None = {
            "jobId": "00000000-0000-4000-8000-000000000009",
            "leaseVersion": 1,
            "leaseToken": LEASE_TOKEN,
            "leaseUntil": "2026-12-14T00:00:00.000Z",
            "attempt": 1,
            "mediaType": "application/pdf",
            "schemaVersion": 1,
        }
        self.answers: dict[str, list[tuple[int, Any]]] = {}

    def answer(self, route: str, body: dict[str, Any]) -> tuple[int, Any]:
        self.calls.append((route, body))
        queued = self.answers.get(route)
        if queued:
            return queued.pop(0)
        if route == "claim":
            return 200, {"job": self.job}
        if route == "source":
            return 200, INVOICE
        if route == "result":
            return 200, {"state": "needs_review"}
        if route == "reserve":
            return 200, {"outcome": "granted", "tokens": body["tokens"]}
        if route == "failure":
            return 200, {"state": "queued" if body["retryable"] else "failed"}
        return 200, {"leaseUntil": "2026-12-14T00:02:00.000Z"}


@pytest.fixture
def api() -> Iterator[tuple[FakeApi, ApiClient]]:
    fake = FakeApi()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            assert self.headers["Authorization"] == "Worker " + WORKER_TOKEN
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            route = self.path.rsplit("/", 1)[-1]
            status, payload = fake.answer(route, body)
            if status == 302:
                self.send_response(302)
                self.send_header("Location", "http://169.254.169.254/")
                self.end_headers()
                return
            data = (
                payload if isinstance(payload, bytes) else json.dumps(payload).encode()
            )
            self.send_response(status)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield (
            fake,
            ApiClient(f"http://127.0.0.1:{server.server_address[1]}", WORKER_TOKEN),
        )
    finally:
        server.shutdown()


def routes(fake: FakeApi) -> list[str]:
    return [route for route, _ in fake.calls]


def no_sleep(_: float) -> None:
    pass


def test_a_new_invoice_never_waits_long_for_an_idle_worker() -> None:
    pause, outage = 0.0, list[float]()
    for _ in range(50):
        pause = next_pause("idle", pause)
        assert pause == 2.0
    for _ in range(6):
        pause = next_pause("unavailable", pause)
        outage.append(pause)
    assert outage == [4.0, 8.0, 16.0, 30.0, 30.0, 30.0]
    assert next_pause("idle", pause) == 2.0
    assert next_pause("proposed", pause) == 0.0


def test_idle_when_no_job_is_ready(api: tuple[FakeApi, ApiClient]) -> None:
    fake, client = api
    fake.job = None
    assert process_one(client, MockProvider(), sleep=no_sleep) == "idle"
    assert routes(fake) == ["claim"]


def test_reads_the_file_under_its_lease_and_proposes_a_draft(
    api: tuple[FakeApi, ApiClient], capsys: pytest.CaptureFixture[str]
) -> None:
    fake, client = api
    assert process_one(client, MockProvider(), sleep=no_sleep) == "proposed"
    # The mock stands in for a model, so its one call is paid for first.
    assert routes(fake) == ["claim", "source", "reserve", "result"]
    reserve = fake.calls[2][1]
    assert reserve["tokens"] == 8000 and reserve["leaseToken"] == LEASE_TOKEN
    result = fake.calls[3][1]
    assert result["leaseVersion"] == 1 and result["leaseToken"] == LEASE_TOKEN
    assert result["draft"]["supplierId"] is None and result["draft"]["lines"] == []
    assert result["evidence"] == []
    printed = capsys.readouterr().out
    assert LEASE_TOKEN not in printed and WORKER_TOKEN not in printed


def test_retries_a_lost_response_with_the_same_operation(
    api: tuple[FakeApi, ApiClient],
) -> None:
    fake, client = api
    fake.answers["result"] = [(503, {"code": "database_unavailable"})]
    assert process_one(client, MockProvider(), sleep=no_sleep) == "proposed"
    results = [body for route, body in fake.calls if route == "result"]
    assert len(results) == 2 and results[0]["operationId"] == results[1]["operationId"]


def test_gives_up_a_job_whose_lease_was_lost(api: tuple[FakeApi, ApiClient]) -> None:
    fake, client = api
    fake.answers["result"] = [(409, {"code": "lease_lost"})]
    assert process_one(client, MockProvider(), sleep=no_sleep) == "lost"
    fake.answers["source"] = [(409, {"code": "lease_lost"})]
    assert process_one(client, MockProvider(), sleep=no_sleep) == "lost"


def test_renews_the_lease_while_it_works(api: tuple[FakeApi, ApiClient]) -> None:
    fake, client = api
    release = threading.Event()

    class Slow:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            release.wait(0.3)
            return MockProvider().extract(request, repair)

    assert (
        process_one(client, Slow(), heartbeat_seconds=0.05, sleep=no_sleep)
        == "proposed"
    )
    assert "heartbeat" in routes(fake)


def test_a_provider_fault_is_a_retryable_failure(
    api: tuple[FakeApi, ApiClient],
) -> None:
    fake, client = api

    class Broken:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            raise RuntimeError("provider down")

    assert process_one(client, Broken(), sleep=no_sleep) == "queued"
    assert fake.calls[-1] == (
        "failure",
        {**fake.calls[-1][1], "error": "extraction_failed", "retryable": True},
    )


def test_gives_the_provider_numbered_lines_and_logs_only_their_count(
    api: tuple[FakeApi, ApiClient], capsys: pytest.CaptureFixture[str]
) -> None:
    _, client = api
    seen: list[ExtractionRequest] = []

    class Recorder:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            seen.append(request)
            return MockProvider().extract(request, repair)

    assert process_one(client, Recorder(), sleep=no_sleep) == "proposed"
    assert [line.id for line in seen[0].lines] == ["p1-l1", "p1-l2", "p1-l3", "p2-l1"]
    printed = capsys.readouterr().out
    assert '"lines": 4' in printed and "INV-104" not in printed


def test_reports_the_fields_the_rules_read_with_the_words_behind_them(
    api: tuple[FakeApi, ApiClient], capsys: pytest.CaptureFixture[str]
) -> None:
    fake, client = api
    assert process_one(client, RulesProvider(), sleep=no_sleep) == "proposed"
    result = fake.calls[-1][1]
    assert (result["draft"]["currency"], result["draft"]["total"]) == ("USD", "62.50")
    assert {
        "field": "total",
        "lineId": "p2-l1",
        "text": "Total USD 62.50",
    } in result["evidence"]
    assert "62.50" not in capsys.readouterr().out


def test_sends_a_file_it_cannot_read_to_manual_entry_without_asking_the_provider(
    api: tuple[FakeApi, ApiClient],
) -> None:
    fake, client = api
    fake.answers["source"] = [(200, pdf([[(72, 720, "Page")]] * 11))]

    class Never:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            raise AssertionError("the provider must not see a refused file")

    assert process_one(client, Never(), sleep=no_sleep) == "failed"
    route, body = fake.calls[-1]
    assert route == "failure"
    assert (body["error"], body["retryable"]) == ("unsupported_document", False)


def test_stops_before_the_model_when_the_quota_refuses(
    api: tuple[FakeApi, ApiClient], capsys: pytest.CaptureFixture[str]
) -> None:
    fake, client = api
    fake.answers["reserve"] = [(200, {"outcome": "quota_blocked", "tokens": 0})]

    class Never:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            raise AssertionError("no model call without a reservation")

    assert process_one(client, Never(), sleep=no_sleep) == "blocked"
    # The API already ended the lease and parked the job; nothing else is sent.
    assert routes(fake) == ["claim", "source", "reserve"]
    assert '"event": "quota_blocked"' in capsys.readouterr().out


def test_reserves_before_every_model_call_and_retries_with_the_same_operation(
    api: tuple[FakeApi, ApiClient],
) -> None:
    fake, client = api
    fake.answers["reserve"] = [(503, {"code": "database_unavailable"})]
    good = MockProvider().extract(ExtractionRequest("j", "application/pdf", 1), None)
    answers = iter(['{"draft": 1}', good])

    class Repaired:
        def extract(self, request: ExtractionRequest, repair: str | None) -> str:
            return next(answers)

    assert process_one(client, Repaired(), sleep=no_sleep) == "proposed"
    reserves = [body for route, body in fake.calls if route == "reserve"]
    # One lost answer retried under its operation ID, then the repair call under a new one.
    assert len(reserves) == 3
    assert reserves[0]["operationId"] == reserves[1]["operationId"]
    assert reserves[1]["operationId"] != reserves[2]["operationId"]


def test_a_lost_lease_while_reserving_gives_up_the_job(
    api: tuple[FakeApi, ApiClient],
) -> None:
    fake, client = api
    fake.answers["reserve"] = [(409, {"code": "lease_lost"})]
    assert process_one(client, MockProvider(), sleep=no_sleep) == "lost"
    assert "failure" not in routes(fake)


def test_the_rules_reader_uses_no_model_and_reserves_nothing(
    api: tuple[FakeApi, ApiClient],
) -> None:
    fake, client = api
    assert process_one(client, RulesProvider(), sleep=no_sleep) == "proposed"
    assert "reserve" not in routes(fake)


def test_does_not_follow_a_redirect(api: tuple[FakeApi, ApiClient]) -> None:
    fake, client = api
    fake.answers["claim"] = [(302, None)]
    with pytest.raises(ApiError) as raised:
        client.claim()
    assert raised.value.status == 302


def test_refuses_live_paid_or_traced_settings(tmp_path: Path) -> None:
    token = tmp_path / "worker-token"
    token.write_text(WORKER_TOKEN, encoding="utf-8")
    assert settings_from_env({"WORKER_TOKEN_FILE": str(token)}) == (
        "http://api:3001",
        WORKER_TOKEN,
    )
    for unsafe in (
        {"AI_MODE": "live"},
        {"ALLOW_PAID_USAGE": "true"},
        {"LANGSMITH_TRACING": "true"},
        {"LANGCHAIN_TRACING_V2": "1"},
    ):
        with pytest.raises(ValueError):
            settings_from_env({"WORKER_TOKEN_FILE": str(token), **unsafe})
    with pytest.raises(ValueError):
        settings_from_env({})
    with pytest.raises(ValueError):
        ApiClient("http://api:3001/other", WORKER_TOKEN)
