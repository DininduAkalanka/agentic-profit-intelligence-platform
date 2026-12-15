"""The bounded extraction graph (docs/05, docs/16).

LangGraph runs one small loop: ask the provider for a draft, validate it, and allow one repair. The API's job state
stays authoritative; this graph keeps no checkpoint, never sees the file bytes and never writes anything.
"""

import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Literal, Protocol, TypedDict

# LangGraph ships without complete type information; only these calls are exempt from strict checks.
from langgraph.graph import END, START, StateGraph  # pyright: ignore[reportMissingTypeStubs]
from pydantic import ValidationError

from profitguard.document import SourceLine
from profitguard.proposal import Proposal, unknown_proposal

MAX_MODEL_CALLS = 2
ATTEMPT_SECONDS = 60.0

Failure = Literal["malformed_result", "timeout", "unsupported_document"]


@dataclass(frozen=True)
class ExtractionRequest:
    job_id: str
    media_type: str
    size: int
    schema_version: int = 1
    # Numbered text lines from the sandboxed parser. Empty when the file holds no text, such as a photo or a scan.
    lines: tuple[SourceLine, ...] = ()


class Provider(Protocol):
    def extract(self, request: ExtractionRequest, repair: str | None) -> str:
        """Return the proposal as JSON text. `repair` names what was wrong with the previous answer."""
        ...


class MockProvider:
    """The offline stand-in for a model. It proposes nothing, so every value stays unknown for the reviewer."""

    def extract(self, request: ExtractionRequest, repair: str | None) -> str:
        return unknown_proposal().model_dump_json()


class GraphState(TypedDict):
    calls: int
    proposal: Proposal | None
    error: Failure | None
    repair: str | None


@dataclass(frozen=True)
class ExtractionResult:
    proposal: Proposal | None
    error: Failure | None
    calls: int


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
            return {
                **state,
                "calls": calls,
                "proposal": Proposal.model_validate_json(raw),
                "error": None,
            }
        except ValidationError as error:
            return {
                **state,
                "calls": calls,
                "error": "malformed_result",
                "repair": _schema_hint(error),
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
