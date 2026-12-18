"""The extraction worker (docs/16).

It talks only to the API's internal job routes, never to the database or the file store. It holds a job only while its
lease is current, keeps the file in memory, and reports a proposal or a typed failure. It never approves anything.
Lease tokens and the worker secret are never logged.
"""

import json
import os
import random
import signal
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Mapping
from typing import Any, cast
from urllib.parse import urlsplit

from profitguard.document import DocumentError, SourceLine, read_document
from profitguard.extraction import (
    ExtractionRequest,
    ExtractionResult,
    Metered,
    Provider,
    QuotaBlocked,
    run_extraction,
    uses_model,
)
from profitguard.mock import check_settings
from profitguard.rules import RulesProvider

MAX_SOURCE_BYTES = 10 * 1024 * 1024
HEARTBEAT_SECONDS = 30.0
# How long a new invoice can wait for an idle worker. Asking is one small query, so this does not grow.
IDLE_SECONDS = 2.0
OUTAGE_SECONDS = 30.0


class ApiError(Exception):
    def __init__(self, status: int, code: str | None) -> None:
        super().__init__(f"API answered {status} {code or ''}".strip())
        self.status = status
        self.code = code


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


class ApiClient:
    """A small client for the internal routes. No proxies, no redirects, bounded reads."""

    def __init__(self, base_url: str, token: str, timeout: float = 15.0) -> None:
        parts = urlsplit(base_url)
        if (
            parts.scheme not in ("http", "https")
            or not parts.hostname
            or parts.path not in ("", "/")
            or parts.query
        ):
            raise ValueError(
                "WORKER_API_URL must be the API origin, such as http://api:3001"
            )
        self._base = f"{parts.scheme}://{parts.netloc}/api/v1/internal/jobs"
        self._token = token
        self._timeout = timeout
        self._opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), _NoRedirect()
        )

    def _post(
        self, path: str, body: Mapping[str, object], limit: int = 1024 * 1024
    ) -> bytes:
        request = urllib.request.Request(
            self._base + path,
            data=json.dumps(body).encode(),
            method="POST",
            headers={
                "Authorization": "Worker " + self._token,
                "Content-Type": "application/json",
            },
        )
        try:
            with self._opener.open(request, timeout=self._timeout) as response:
                data = cast(bytes, response.read(limit + 1))
        except urllib.error.HTTPError as error:
            code: str | None = None
            try:
                problem: object = json.loads(error.read(64 * 1024))
                if isinstance(problem, dict):
                    value = cast(dict[str, object], problem).get("code")
                    code = value if isinstance(value, str) else None
            except (ValueError, OSError):
                pass
            raise ApiError(error.code, code) from None
        if len(data) > limit:
            raise ApiError(502, "response_too_large")
        return data

    def claim(self) -> dict[str, Any] | None:
        return json.loads(self._post("/claim", {}))["job"]

    def heartbeat(self, job_id: str, lease: Mapping[str, object]) -> None:
        self._post(f"/{job_id}/heartbeat", lease)

    def source(self, job_id: str, lease: Mapping[str, object]) -> bytes:
        return self._post(f"/{job_id}/source", lease, limit=MAX_SOURCE_BYTES)

    def result(self, job_id: str, body: Mapping[str, object]) -> str:
        return json.loads(self._post(f"/{job_id}/result", body))["state"]

    def failure(self, job_id: str, body: Mapping[str, object]) -> str:
        return json.loads(self._post(f"/{job_id}/failure", body))["state"]

    def reserve(self, job_id: str, body: Mapping[str, object]) -> str:
        return json.loads(self._post(f"/{job_id}/reserve", body))["outcome"]


def log(event: str, **fields: object) -> None:
    print(json.dumps({"event": event, **fields}), flush=True)


def _report(send: Callable[[], str], sleep: Callable[[float], None]) -> str:
    # The same operation ID on every try, so a retry after a lost response replays the first outcome.
    for attempt in range(3):
        try:
            return send()
        except ApiError as error:
            if error.status < 500 or attempt == 2:
                raise
        except OSError:
            if attempt == 2:
                raise
        sleep(1.0 + attempt)
    raise AssertionError("unreachable")


def process_one(
    client: ApiClient,
    provider: Provider,
    *,
    heartbeat_seconds: float = HEARTBEAT_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
    read: Callable[[str, bytes], tuple[SourceLine, ...]] = read_document,
) -> str:
    """Handle at most one job. Returns idle, proposed, failed, queued, blocked or lost."""
    claim = client.claim()
    if claim is None:
        return "idle"
    job_id = str(claim["jobId"])
    lease = {"leaseVersion": claim["leaseVersion"], "leaseToken": claim["leaseToken"]}
    lost = threading.Event()
    done = threading.Event()

    def beat() -> None:
        while not done.wait(heartbeat_seconds):
            try:
                client.heartbeat(job_id, lease)
            except ApiError as error:
                if error.status == 409:
                    lost.set()
                    return
            except OSError:
                pass

    beater = threading.Thread(target=beat, daemon=True)
    beater.start()
    try:
        source = client.source(job_id, lease)
        media_type = str(claim["mediaType"])
        operation = str(uuid.uuid4())
        try:
            lines = read(media_type, source)
            # Counts only: the text itself is never logged.
            log("document_read", jobId=job_id, lines=len(lines))
            request = ExtractionRequest(
                job_id=job_id, media_type=media_type, size=len(source), lines=lines
            )
            del source
            if uses_model(provider):

                def reserve(tokens: int) -> bool:
                    # One operation per model call, kept across retries of a lost answer.
                    body = {**lease, "operationId": str(uuid.uuid4()), "tokens": tokens}
                    outcome = _report(lambda: client.reserve(job_id, body), sleep)
                    return outcome == "granted"

                provider = Metered(provider, reserve)
            # Reading has its own time limit, because ten scanned pages take far longer than a page of text.
            result = run_extraction(provider, request)
        except QuotaBlocked:
            # The API ended the lease and parked the job; a person enters the invoice by hand.
            log("quota_blocked", jobId=job_id)
            return "blocked"
        except ApiError:
            raise
        except DocumentError as error:
            log("document_refused", jobId=job_id, reason=error.reason)
            result = ExtractionResult(proposal=None, error=error.code, calls=0)
        except Exception as error:  # noqa: BLE001 - any parser or provider fault is a retryable extraction failure
            log("extraction_error", jobId=job_id, kind=type(error).__name__)
            body = {
                **lease,
                "operationId": operation,
                "error": "extraction_failed",
                "retryable": True,
            }
            state = _report(lambda: client.failure(job_id, body), sleep)
            return "queued" if state == "queued" else "failed"
        if lost.is_set():
            return "lost"
        if result.proposal is not None:
            proposed = result.proposal.model_dump(mode="json")
            state = _report(
                lambda: client.result(
                    job_id, {**lease, "operationId": operation, **proposed}
                ),
                sleep,
            )
            # The API drops a proposal for a draft that a person changed meanwhile, and fails the job.
            log(
                "job_proposed" if state == "needs_review" else "job_failed",
                jobId=job_id,
                calls=result.calls,
                fields=len(result.proposal.evidence),
                state=state,
            )
            return "proposed" if state == "needs_review" else "failed"
        error_code = result.error or "malformed_result"
        body = {
            **lease,
            "operationId": operation,
            "error": error_code,
            "retryable": error_code == "timeout",
        }
        state = _report(lambda: client.failure(job_id, body), sleep)
        log("job_failed", jobId=job_id, error=error_code, state=state)
        return "queued" if state == "queued" else "failed"
    except ApiError as error:
        if error.status == 409:
            log("lease_lost", jobId=job_id)
            return "lost"
        raise
    finally:
        done.set()
        beater.join()


def settings_from_env(env: Mapping[str, str]) -> tuple[str, str]:
    check_settings(env)
    # LangSmith ships with LangGraph. Tracing would send run data to an outside service, so it must stay off.
    for flag in ("LANGSMITH_TRACING", "LANGCHAIN_TRACING_V2", "LANGCHAIN_TRACING"):
        if env.get(flag, "false").lower() not in ("", "false", "0"):
            raise ValueError(f"{flag} must be false")
    token_file = env.get("WORKER_TOKEN_FILE")
    if not token_file:
        raise ValueError("WORKER_TOKEN_FILE is required")
    with open(token_file, encoding="utf-8") as handle:
        token = handle.read().strip()
    if len(token) < 43:
        raise ValueError("The worker token is too short")
    return env.get("WORKER_API_URL", "http://api:3001"), token


def next_pause(outcome: str, pause: float) -> float:
    """Seconds to wait before asking for work again. Only an unreachable API is asked less and less often."""
    if outcome == "idle":
        return IDLE_SECONDS
    return (
        min(max(pause * 2, IDLE_SECONDS), OUTAGE_SECONDS)
        if outcome == "unavailable"
        else 0.0
    )


def main() -> None:
    base_url, token = settings_from_env(os.environ)
    client = ApiClient(base_url, token)
    provider = RulesProvider()
    stop = threading.Event()

    def request_stop(signum: int, frame: object) -> None:
        stop.set()

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)
    pause = 0.0
    log("worker_started", mode="mock", reader="rules")
    while not stop.is_set():
        try:
            outcome = process_one(client, provider)
        except (ApiError, OSError) as error:
            log(
                "api_unavailable",
                kind=type(error).__name__,
                status=getattr(error, "status", None),
            )
            outcome = "unavailable"
        pause = next_pause(outcome, pause)
        if pause:
            # With jitter, so workers do not ask in step.
            stop.wait(pause + random.uniform(0, pause / 2))
    log("worker_stopped")


if __name__ == "__main__":
    main()
