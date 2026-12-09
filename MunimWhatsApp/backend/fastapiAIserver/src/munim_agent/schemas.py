"""Pydantic schemas for MunimAgentic inputs, tool DTOs, and deterministic JSON output."""

from __future__ import annotations

from typing import Any, Literal
from pydantic import BaseModel, Field


class AgentInput(BaseModel):
    """Validated input accepted by MunimAgent."""

    text: str = Field(..., min_length=1, description="Natural language ledger command or query.")
    confidence: float = Field(..., ge=0.0, le=1.0, description="Caller-provided ASR/NLU confidence score [0.0, 1.0].")
    thread_id: str | None = Field(default=None, description="Optional conversation/thread identifier.")


class UserMatch(BaseModel):
    """A candidate user returned by fuzzy matching."""

    name: str = Field(..., description="Canonical user name in the ledger.")
    score: float = Field(..., ge=0.0, le=1.0, description="Similarity score in [0.0, 1.0].")


class UserExistsResult(BaseModel):
    """Result returned by the user_exists lookup."""

    query: str
    status: Literal["exact_match", "fuzzy_match", "multiple_matches", "not_found"]
    matches: list[UserMatch] = Field(default_factory=list)
    needs_confirmation: bool


class BalanceEntry(BaseModel):
    """Current balance summary for a single user."""

    name: str
    balance: float
    direction: Literal["owes_you", "you_owe", "settled"]


class TransactionRecord(BaseModel):
    """Single immutable ledger transaction record."""

    id: str
    name: str
    type: Literal["borrow", "return"]
    amount: float = Field(..., gt=0.0)
    reason: str | None = None
    timestamp: str = Field(..., description="UTC ISO-8601 timestamp (YYYY-MM-DDTHH:MM:SSZ).")
    balance_after: float


class CreateUserResult(BaseModel):
    """Result returned when creating a user in the ledger."""

    created: bool
    name: str
    balance: float
    message: str


class GetRecordsResult(BaseModel):
    """Result returned by get_record queries."""

    names: list[str] = Field(default_factory=list)
    start_date: str | None = None
    end_date: str | None = None
    count: int
    records: list[TransactionRecord] = Field(default_factory=list)


class GetBalanceResult(BaseModel):
    """Result returned by get_balance queries."""

    names: list[str] = Field(default_factory=list)
    balances: list[BalanceEntry] = Field(default_factory=list)
    total_balance: float


class ConfirmationRequest(BaseModel):
    """Structured prompt surfaced when the agent pauses for user confirmation."""

    question: str
    options: list[str] = Field(..., min_length=1)
    reason: str
    confirmation_id: str | None = None


class ConfirmResult(BaseModel):
    """Result returned by a provider's confirm operation."""

    confirmed: bool
    cancelled: bool = False
    selected_option: str | None = None


class ActionRecord(BaseModel):
    """Trace of a single tool invocation executed during the turn."""

    tool: str
    args: dict[str, Any] = Field(default_factory=dict)
    result: Any = None
    success: bool = True


class AgentOutcome(BaseModel):
    """Structured outcome produced by the LLM at the end of a turn."""

    status: Literal["completed", "cancelled", "error"]
    action: Literal[
        "borrow_money",
        "return_money",
        "create_user",
        "get_record",
        "get_balance",
        "multi_action",
        "cancelled",
        "no_action",
        "error",
    ]
    summary: str


class InputMetadata(BaseModel):
    """Normalized input metadata echoed in deterministic JSON output."""

    text: str
    confidence: float = Field(..., ge=0.0, le=1.0)
    confidence_level: Literal["low", "high"]
    low_confidence_words: list[tuple[str, float]] = Field(default_factory=list)


class AgentResponse(BaseModel):
    """Deterministic JSON envelope returned by MunimAgent.process and MunimAgent.resume."""

    status: Literal["completed", "needs_confirmation", "cancelled", "error"]
    thread_id: str
    input: InputMetadata
    action: str
    summary: str
    confirmation: ConfirmationRequest | None = None
    actions_taken: list[ActionRecord] = Field(default_factory=list)
    data: dict[str, Any] | None = None
    error: str | None = None

    def to_json(self, indent: int = 2) -> str:
        """Serialize the deterministic response to a JSON string."""
        return self.model_dump_json(indent=indent)
