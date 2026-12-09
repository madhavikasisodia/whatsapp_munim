"""Custom agent state and low-confidence guardrail middleware."""

from __future__ import annotations

import json
from typing import Any, Callable

from langchain.agents import AgentState
from langchain.agents.middleware import AgentMiddleware, ToolCallRequest
from langchain_core.messages import ToolMessage
from langgraph.types import Command


class MunimAgentState(AgentState):
    """Extended agent state carrying input confidence and confirmation status."""

    input_text: str
    confidence: float
    is_low_confidence: bool
    user_confirmed: bool


class ConfidenceGuardMiddleware(AgentMiddleware):
    """Blocks mutating ledger tools on low-confidence input until confirmed."""

    state_schema = MunimAgentState
    WRITE_TOOLS = frozenset({"borrow_money", "return_money", "create_user"})

    def wrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], ToolMessage | Command[Any]],
    ) -> ToolMessage | Command[Any]:
        tool_name = request.tool_call["name"]
        state = request.state or {}
        if (
            tool_name in self.WRITE_TOOLS
            and state.get("is_low_confidence", False)
            and not state.get("user_confirmed", False)
        ):
            return ToolMessage(
                content=json.dumps(
                    {
                        "blocked": True,
                        "reason": "low_confidence_requires_confirmation",
                        "message": (
                            "Input confidence is low. You MUST call the 'confirm' tool "
                            "with clear options before calling write tools."
                        ),
                    }
                ),
                tool_call_id=request.tool_call["id"],
                name=tool_name,
            )
        return handler(request)
