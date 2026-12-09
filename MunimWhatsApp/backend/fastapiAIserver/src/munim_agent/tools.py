"""LangChain tool definitions wired to a LedgerProvider and LangGraph interrupts."""

from __future__ import annotations

import json
from typing import Any

from langchain.tools import BaseTool, ToolRuntime, tool
from langchain_core.messages import ToolMessage
from langgraph.types import Command
from pydantic import BaseModel, Field, field_validator

from munim_agent.provider import LedgerProvider, LedgerProviderError, normalize_confirm_decision


def _coerce_names(value: Any) -> list[str] | None:
    if value is None:
        return None
    if isinstance(value, str):
        cleaned = value.strip()
        return [cleaned] if cleaned else None
    if isinstance(value, list):
        cleaned_list = [str(item).strip() for item in value if str(item).strip()]
        return cleaned_list or None
    return value


class UserExistsInput(BaseModel):
    name: str = Field(..., description="User name to search for in the ledger.")


class CreateUserInput(BaseModel):
    name: str = Field(..., description="Canonical user name to create in the ledger.")


class ConfirmInput(BaseModel):
    question: str = Field(..., description="Clear confirmation question to present to the user.")
    options: list[str] = Field(..., min_length=1, description="List of selectable choices for the user.")
    reason: str = Field(
        default="clarification",
        description="Short reason code (e.g. 'low_confidence', 'multiple_matches', 'fuzzy_match', 'new_user').",
    )


class BorrowMoneyInput(BaseModel):
    name: str = Field(..., description="Exact canonical user name from user_exists or create_user.")
    amount: float = Field(..., gt=0.0, description="Positive monetary amount lent or added to the user's account.")
    reason: str | None = Field(default=None, description="Optional reason or note for the transaction.")


class ReturnMoneyInput(BaseModel):
    name: str = Field(..., description="Exact canonical user name from user_exists or create_user.")
    amount: float = Field(..., gt=0.0, description="Positive monetary amount received/returned from the user.")
    reason: str | None = Field(default=None, description="Optional reason or note for the repayment.")


class GetRecordInput(BaseModel):
    names: list[str] | None = Field(
        default=None,
        description="Optional list of user names to filter by; omit or pass empty list for all users.",
    )
    start_date: str | None = Field(
        default=None,
        description="Optional inclusive start date in YYYY-MM-DD format.",
    )
    end_date: str | None = Field(
        default=None,
        description="Optional inclusive end date in YYYY-MM-DD format.",
    )

    @field_validator("names", mode="before")
    @classmethod
    def _normalize_names(cls, value: Any) -> list[str] | None:
        return _coerce_names(value)


class GetBalanceInput(BaseModel):
    names: list[str] | None = Field(
        default=None,
        description="Optional list of user names to check balance for; omit or pass empty list for all users.",
    )

    @field_validator("names", mode="before")
    @classmethod
    def _normalize_names(cls, value: Any) -> list[str] | None:
        return _coerce_names(value)


def _error_json(exc: Exception) -> str:
    return json.dumps(
        {
            "error": True,
            "error_type": type(exc).__name__,
            "message": str(exc),
        }
    )


def build_tools(provider: LedgerProvider) -> list[BaseTool]:
    """Create LangChain tools backed by the provided LedgerProvider."""

    @tool("user_exists", args_schema=UserExistsInput)
    def user_exists(name: str) -> str:
        """Check whether a user exists in the ledger using fuzzy matching."""
        try:
            return provider.user_exists(name).model_dump_json()
        except Exception as exc:  # pragma: no cover - defensive boundary
            return _error_json(exc)

    @tool("create_user", args_schema=CreateUserInput)
    def create_user(name: str) -> str:
        """Create a new user account in the ledger."""
        try:
            return provider.create_user(name).model_dump_json()
        except (ValueError, KeyError, LedgerProviderError) as exc:
            return _error_json(exc)

    @tool("confirm", args_schema=ConfirmInput)
    def confirm(
        question: str,
        options: list[str],
        reason: str = "clarification",
        runtime: ToolRuntime = None,  # type: ignore[assignment]
    ) -> Command:
        """Ask the tool provider to confirm or disambiguate between options with the user."""
        try:
            raw_result = provider.confirm(question=question, options=options, reason=reason)
        except (ValueError, KeyError, LedgerProviderError) as exc:
            return Command(
                update={
                    "messages": [
                        ToolMessage(
                            content=_error_json(exc),
                            tool_call_id=runtime.tool_call_id,
                            name="confirm",
                        )
                    ],
                    "user_confirmed": False,
                }
            )

        result = normalize_confirm_decision(raw_result)
        return Command(
            update={
                "messages": [
                    ToolMessage(
                        content=result.model_dump_json(),
                        tool_call_id=runtime.tool_call_id,
                        name="confirm",
                    )
                ],
                "user_confirmed": result.confirmed and not result.cancelled,
            }
        )

    @tool("borrow_money", args_schema=BorrowMoneyInput)
    def borrow_money(name: str, amount: float, reason: str | None = None) -> str:
        """Record money borrowed by a user or added to their account (increases balance owed by user)."""
        try:
            return provider.borrow_money(name=name, amount=amount, reason=reason).model_dump_json()
        except (ValueError, KeyError, LedgerProviderError) as exc:
            return _error_json(exc)

    @tool("return_money", args_schema=ReturnMoneyInput)
    def return_money(name: str, amount: float, reason: str | None = None) -> str:
        """Record money returned or received from a user (decreases balance owed by user)."""
        try:
            return provider.return_money(name=name, amount=amount, reason=reason).model_dump_json()
        except (ValueError, KeyError, LedgerProviderError) as exc:
            return _error_json(exc)

    @tool("get_record", args_schema=GetRecordInput)
    def get_record(
        names: list[str] | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> str:
        """Retrieve ledger transaction records, optionally filtered by user names and YYYY-MM-DD date range."""
        try:
            return provider.get_record(names=names, start_date=start_date, end_date=end_date).model_dump_json()
        except (ValueError, KeyError, LedgerProviderError) as exc:
            return _error_json(exc)

    @tool("get_balance", args_schema=GetBalanceInput)
    def get_balance(names: list[str] | None = None) -> str:
        """Retrieve current account balances for specific users or all users when names is omitted/empty."""
        try:
            return provider.get_balance(names=names).model_dump_json()
        except (ValueError, KeyError, LedgerProviderError) as exc:
            return _error_json(exc)

    return [
        user_exists,
        create_user,
        confirm,
        borrow_money,
        return_money,
        get_record,
        get_balance,
    ]
