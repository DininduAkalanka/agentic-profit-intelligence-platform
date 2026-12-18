import json
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

import pytest

from profitguard.document import SourceLine
from profitguard.extraction import ExtractionRequest, run_extraction, uses_model
from profitguard.live import (
    GROQ_URL,
    MAX_OUTPUT_TOKENS,
    GroqProvider,
    LiveSettings,
    ProviderError,
    check_live_settings,
    redact_lines,
    strict_schema,
)
from profitguard.proposal import Answer, unknown_proposal

KEY = "gsk_" + "k" * 52
LIVE = {
    "AI_MODE": "live",
    "ALLOW_LIVE_AI": "true",
    "ALLOW_PAID_USAGE": "false",
    "GROQ_MODEL": "openai/gpt-oss-20b",
}
LINES = (
    SourceLine("p1-l1", 1, "Invoice No: INV-7"),
    SourceLine("p1-l2", 1, "Total USD 12.50"),
)
REQUEST = ExtractionRequest(
    job_id="job", media_type="application/pdf", size=10, lines=LINES
)
UNKNOWN = json.dumps({"draft": unknown_proposal().model_dump(), "evidence": []})


def key_file(tmp_path: Path, text: str = KEY) -> str:
    path = tmp_path / "api-key"
    path.write_text(text + "\n", encoding="utf-8")
    return str(path)


class FakeGroq:
    def __init__(self) -> None:
        self.requests: list[tuple[dict[str, str], dict[str, Any]]] = []
        self.status = 200
        self.content = UNKNOWN
        self.redirect = False


@pytest.fixture
def groq() -> Iterator[tuple[FakeGroq, str]]:
    fake = FakeGroq()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            fake.requests.append((dict(self.headers), body))
            if fake.redirect:
                self.send_response(307)
                self.send_header("Location", "http://169.254.169.254/")
                self.end_headers()
                return
            payload: dict[str, Any] = (
                {
                    "choices": [{"message": {"content": fake.content}}],
                    "usage": {"prompt_tokens": 300, "completion_tokens": 40},
                }
                if fake.status == 200
                else {"error": {"message": "Synthetic error " + KEY}}
            )
            data = json.dumps(payload).encode()
            self.send_response(fake.status)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield (
            fake,
            f"http://127.0.0.1:{server.server_address[1]}/openai/v1/chat/completions",
        )
    finally:
        server.shutdown()


def provider(url: str) -> GroqProvider:
    return GroqProvider(LiveSettings(model="openai/gpt-oss-20b", key=KEY), url=url)


def test_live_mode_needs_every_switch_and_never_allows_paid_usage(
    tmp_path: Path,
) -> None:
    path = key_file(tmp_path)
    settings = check_live_settings({**LIVE, "GROQ_API_KEY_FILE": path})
    assert settings == LiveSettings(model="openai/gpt-oss-20b", key=KEY)
    assert KEY not in repr(settings)
    for change, message in [
        ({"AI_MODE": "mock"}, "AI_MODE"),
        ({"ALLOW_LIVE_AI": "false"}, "ALLOW_LIVE_AI"),
        ({"ALLOW_PAID_USAGE": "true"}, "ALLOW_PAID_USAGE"),
        ({"GROQ_MODEL": "llama-3.3-70b-versatile"}, "GROQ_MODEL"),
        ({"GROQ_API_KEY_FILE": ""}, "GROQ_API_KEY_FILE"),
        ({"LANGSMITH_TRACING": "true"}, "LANGSMITH_TRACING"),
    ]:
        with pytest.raises(ValueError, match=message):
            check_live_settings({**LIVE, "GROQ_API_KEY_FILE": path, **change})
    with pytest.raises(ValueError, match="key"):
        check_live_settings({**LIVE, "GROQ_API_KEY_FILE": key_file(tmp_path, "short")})


def test_the_model_is_metered_and_only_ever_called_at_groq() -> None:
    assert uses_model(provider(GROQ_URL)) is True
    assert GROQ_URL == "https://api.groq.com/openai/v1/chat/completions"
    with pytest.raises(ValueError, match="api.groq.com"):
        GroqProvider(
            LiveSettings(model="openai/gpt-oss-20b", key=KEY),
            url="https://evil.example/openai/v1/chat/completions",
        )


def test_sends_only_redacted_numbered_text_with_a_strict_schema(
    groq: tuple[FakeGroq, str],
) -> None:
    fake, url = groq
    lines = (
        *LINES,
        SourceLine("p1-l3", 1, "IBAN GB33BUKB20201555555555"),
        SourceLine("p1-l4", 1, "Questions? accounts@supplier.example"),
    )
    request = ExtractionRequest(
        job_id="job", media_type="application/pdf", size=10, lines=lines
    )
    live = provider(url)
    assert live.extract(request, None) == UNKNOWN
    headers, body = fake.requests[0]
    assert headers["Authorization"] == "Bearer " + KEY
    assert body["model"] == "openai/gpt-oss-20b"
    assert body["temperature"] == 0
    assert body["max_completion_tokens"] == MAX_OUTPUT_TOKENS
    schema = body["response_format"]
    assert schema["type"] == "json_schema" and schema["json_schema"]["strict"] is True
    sent = json.dumps(body["messages"])
    assert "Invoice No: INV-7" in sent and "p1-l2" in sent
    assert "GB33BUKB" not in sent and "accounts@supplier.example" not in sent
    # Document text is data: the instructions say so, and it is never in the system message.
    assert "INV-7" not in body["messages"][0]["content"]
    assert live.usage == [(300, 40)]


def test_a_repair_names_only_what_was_wrong(groq: tuple[FakeGroq, str]) -> None:
    fake, url = groq
    provider(url).extract(REQUEST, "draft.total: string_pattern_mismatch")
    assert "draft.total: string_pattern_mismatch" in json.dumps(
        fake.requests[0][1]["messages"]
    )


@pytest.mark.parametrize(
    ("status", "code"),
    [(401, "unauthorized"), (429, "rate_limited"), (500, "provider_error")],
)
def test_errors_are_typed_and_never_carry_the_key_or_the_reply(
    groq: tuple[FakeGroq, str], status: int, code: str
) -> None:
    fake, url = groq
    fake.status = status
    with pytest.raises(ProviderError) as raised:
        provider(url).extract(REQUEST, None)
    assert raised.value.code == code
    assert KEY not in str(raised.value) and "Synthetic error" not in str(raised.value)


def test_refuses_a_redirect(groq: tuple[FakeGroq, str]) -> None:
    fake, url = groq
    fake.redirect = True
    with pytest.raises(ProviderError) as raised:
        provider(url).extract(REQUEST, None)
    assert raised.value.code == "provider_error"
    assert len(fake.requests) == 1


def test_a_reply_without_content_is_a_malformed_answer_for_the_graph(
    groq: tuple[FakeGroq, str],
) -> None:
    fake, url = groq
    fake.content = "not json"
    result = run_extraction(provider(url), REQUEST)
    assert result.proposal is None and result.error == "malformed_result"
    assert result.calls == 2


def test_redaction_drops_bank_card_email_and_phone_lines_but_keeps_invoice_lines() -> (
    None
):
    kept = [
        "Invoice No: INV-104",
        "Date: 2026-11-03",
        "Rice  5  kg  12.50",
        "Total USD 1,234.50",
        "Qty 120 Unit price 4.25",
    ]
    dropped = [
        "IBAN: GB33 BUKB 2020 1555 5555 55",
        "Account no 0012345678",
        "Card 4111 1111 1111 1111",
        "Sort code 20-00-00",
        "SWIFT BUKBGB22",
        "billing@supplier.example",
        "Tel +94 11 234 5678",
        "Phone: (212) 555-0147",
    ]
    lines = tuple(
        SourceLine(f"p1-l{i + 1}", 1, text) for i, text in enumerate(kept + dropped)
    )
    assert [line.text for line in redact_lines(lines)] == kept


def test_the_strict_schema_lists_every_field_and_allows_no_others() -> None:
    schema = strict_schema(Answer)

    def objects(node: object) -> Iterator[dict[str, Any]]:
        if isinstance(node, dict):
            entry = cast(dict[str, Any], node)
            if entry.get("type") == "object":
                yield entry
            for value in entry.values():
                yield from objects(value)
        elif isinstance(node, list):
            for value in cast(list[object], node):
                yield from objects(value)

    found = list(objects(schema))
    assert found
    for item in found:
        assert item["additionalProperties"] is False
        assert sorted(item["required"]) == sorted(item["properties"])
    text = json.dumps(schema)
    for keyword in ('"pattern"', '"maxLength"', '"minLength"', '"default"', '"title"'):
        assert keyword not in text


def test_redaction_never_drops_a_line_that_states_an_expected_value() -> None:
    from profitguard.evaluation import CASES, request_for

    for case in CASES:
        kept = {line.text for line in redact_lines(request_for(case).lines)}
        needed = set(case.sources.values()) | {item[3] for item in case.items}
        assert needed <= kept, case.name
