"""The bounded extraction graph (docs/05, docs/16).

LangGraph runs one small loop: ask the provider for a draft, validate it, and allow one repair. The API's job state
stays authoritative; this graph keeps no checkpoint, never sees the file bytes and never writes anything.
"""

import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Literal, Protocol, TypedDict

# LangGraph ships without complete type information; only these calls are exempt from strict checks.
from langgraph.graph import END, START, StateGraph  # pyright: ignore[reportMissingTypeStubs]
from pydantic import ValidationError

from profitguard.document import SourceLine
from profitguard.proposal import Answer, CitedProposal, unknown_proposal

MAX_MODEL_CALLS = 2
# The most one model call may reserve (docs/16). The API refuses more.
MAX_RESERVATION_TOKENS = 8000
ATTEMPT_SECONDS = 60.0

Failure = Literal["malformed_result", "timeout", "unsupported_document"]


@dataclass(frozen=True)
class ExtractionRequest:
    job_id: str
    media_type: str
    size: int
    schema_version: int = 1
    # Numbered text lines from the sandboxed parser. Empty when the file holds no text.
    lines: tuple[SourceLine, ...] = ()


class Provider(Protocol):
    def extract(self, request: ExtractionRequest, repair: str | None) -> str:
        """Return an `Answer` as JSON text. `repair` names what was wrong with the previous answer."""
        ...


class QuotaBlocked(Exception):
    """The API refused to reserve tokens for a model call, so the call must not happen."""


class Metered:
    """Reserves tokens through the API before every call of a provider that uses a model. No grant, no call."""

    def __init__(self, provider: Provider, reserve: Callable[[int], bool]) -> None:
        self._provider = provider
        self._reserve = reserve

    def extract(self, request: ExtractionRequest, repair: str | None) -> str:
        if not self._reserve(MAX_RESERVATION_TOKENS):
            raise QuotaBlocked
        return self._provider.extract(request, repair)


def uses_model(provider: object) -> bool:
    """Every provider is metered unless it declares it calls no model, so a new one is never free by mistake."""
    return getattr(provider, "uses_model", True) is not False


class MockProvider:
    """The offline stand-in for a model. It proposes nothing, so every value stays unknown for the reviewer."""

    def extract(self, request: ExtractionRequest, repair: str | None) -> str:
        return Answer(draft=unknown_proposal(), evidence=[]).model_dump_json()


class GraphState(TypedDict):
    calls: int
    proposal: CitedProposal | None
    error: Failure | None
    repair: str | None


@dataclass(frozen=True)
class ExtractionResult:
    proposal: CitedProposal | None
    error: Failure | None
    calls: int


def _cite(answer: Answer, lines: Mapping[str, str]) -> CitedProposal | None:
    """Quote each cited line from the document itself. None when the answer cites a line that does not exist."""
    if any(item.lineId not in lines for item in answer.evidence):
        return None
    return CitedProposal.model_validate(
        {
            "draft": answer.draft.model_dump(),
            "evidence": [
                {**item.model_dump(), "text": lines[item.lineId]}
                for item in answer.evidence
            ],
        }
    )


def _schema_hint(error: ValidationError) -> str:
    # Field locations and error types only: never the rejected values, which come from the document.
    return "; ".join(
        ".".join(str(part) for part in item["loc"]) + ": " + item["type"]
        for item in error.errors()[:10]
    )


def run_extraction(
    provider: Provider,
    request: ExtractionRequest,
    *,
    deadline: float | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> ExtractionResult:
    lines = {line.id: line.text for line in request.lines}
    stop_at = clock() + ATTEMPT_SECONDS if deadline is None else deadline

    def extract(state: GraphState) -> GraphState:
        if state["calls"] >= MAX_MODEL_CALLS:
            return {**state, "error": "malformed_result"}
        if clock() >= stop_at:
            return {**state, "error": "timeout"}
        raw = provider.extract(request, state["repair"])
        calls = state["calls"] + 1
        if clock() > stop_at:
            return {**state, "calls": calls, "error": "timeout"}
        try:
            proposal = _cite(Answer.model_validate_json(raw), lines)
            hint = None if proposal else "evidence: unknown_line"
        except ValidationError as error:
            proposal, hint = None, _schema_hint(error)
        return {
            "calls": calls,
            "proposal": proposal,
            "error": None if proposal else "malformed_result",
            "repair": hint,
        }

    def route(state: GraphState) -> str:
        if (
            state["proposal"] is not None
            or state["error"] == "timeout"
            or state["calls"] >= MAX_MODEL_CALLS
        ):
            return END
        return "extract"

    graph = StateGraph(GraphState)
    graph.add_node("extract", extract)  # pyright: ignore[reportUnknownMemberType]
    graph.add_edge(START, "extract")
    graph.add_conditional_edges("extract", route, ["extract", END])
    state = graph.compile().invoke(  # pyright: ignore[reportUnknownMemberType]
        {"calls": 0, "proposal": None, "error": None, "repair": None},
        config={"recursion_limit": 2 * MAX_MODEL_CALLS + 2},
    )
    return ExtractionResult(
        proposal=state["proposal"], error=state["error"], calls=state["calls"]
    )
