"""Shared test doubles for deterministic MunimAgent integration tests."""

from __future__ import annotations

from typing import Any, Callable, Sequence

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.runnables import Runnable
from langchain_core.tools import BaseTool
from pydantic import Field


class FakeToolCallingChatModel(BaseChatModel):
    """Deterministic fake chat model returning scripted AIMessages across model calls."""

    responses: list[AIMessage]
    call_index: int = 0
    seen_messages: list[list[BaseMessage]] = Field(default_factory=list)

    @property
    def _llm_type(self) -> str:
        return "fake-tool-calling-chat-model"

    def bind_tools(
        self,
        tools: Sequence[dict[str, Any] | type | Callable[..., Any] | BaseTool],
        *,
        tool_choice: Any = None,
        **kwargs: Any,
    ) -> Runnable[Any, AIMessage]:
        return self

    def _generate(
        self,
        messages: list[BaseMessage],
        stop: list[str] | None = None,
        run_manager: Any = None,
        **kwargs: Any,
    ) -> ChatResult:
        self.seen_messages.append(list(messages))
        if self.call_index >= len(self.responses):
            raise AssertionError(f"Unexpected extra LLM call #{self.call_index + 1}")
        msg = self.responses[self.call_index]
        self.call_index += 1
        return ChatResult(generations=[ChatGeneration(message=msg)])


def outcome_call(call_id: str, status: str, action: str, summary: str) -> dict[str, Any]:
    return {
        "name": "AgentOutcome",
        "args": {"status": status, "action": action, "summary": summary},
        "id": call_id,
        "type": "tool_call",
    }


def tool_call(call_id: str, name: str, args: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": name,
        "args": args,
        "id": call_id,
        "type": "tool_call",
    }
