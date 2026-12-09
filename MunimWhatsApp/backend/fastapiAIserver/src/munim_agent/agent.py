"""Core MunimAgent orchestrating LangChain tools, confidence guardrails, and deterministic JSON output."""

from __future__ import annotations

import json
import uuid
from typing import Any

from langchain.agents import create_agent
from langchain.agents.structured_output import ToolStrategy
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage, ToolMessage
from langgraph.checkpoint.base import BaseCheckpointSaver
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command

from munim_agent.config import MunimConfig
from munim_agent.llm import build_chat_model
from munim_agent.middleware import ConfidenceGuardMiddleware, MunimAgentState
from munim_agent.prompts import build_system_prompt
from munim_agent.provider import LedgerProvider
from munim_agent.schemas import (
    ActionRecord,
    AgentInput,
    AgentOutcome,
    AgentResponse,
    ConfirmationRequest,
    InputMetadata,
)
from munim_agent.tools import build_tools


_STRUCTURED_OUTPUT_TOOL_NAME = "AgentOutcome"


def _safe_json_loads(raw: Any) -> Any:
    if not isinstance(raw, str):
        return raw
    try:
        return json.loads(raw)
    except (json.JSONDecodeError, TypeError):
        return raw


def _is_tool_success(parsed: Any) -> bool:
    if isinstance(parsed, dict):
        if parsed.get("error") is True or parsed.get("blocked") is True:
            return False
    return True


class MunimAgent:
    """Agentic ledger assistant with confidence-aware confirmation and deterministic JSON output."""

    def __init__(
        self,
        provider: LedgerProvider,
        config: MunimConfig | None = None,
        model: BaseChatModel | None = None,
        checkpointer: BaseCheckpointSaver | None = None,
    ) -> None:
        self.provider = provider
        self.config = config or MunimConfig()
        self._checkpointer: BaseCheckpointSaver = checkpointer or InMemorySaver()
        self._model = model or build_chat_model(self.config)
        self._tools = build_tools(self.provider)
        self._system_prompt = build_system_prompt(self.config)

        self._graph = create_agent(
            model=self._model,
            tools=self._tools,
            system_prompt=self._system_prompt,
            state_schema=MunimAgentState,
            middleware=[ConfidenceGuardMiddleware()],
            response_format=ToolStrategy(AgentOutcome),
            checkpointer=self._checkpointer,
        )

        self._thread_inputs: dict[str, InputMetadata] = {}
        self._turn_message_offsets: dict[str, int] = {}

    def _confidence_level(self, confidence: float) -> str:
        return "low" if confidence < self.config.low_confidence_threshold else "high"

    def _format_user_message(
        self,
        text: str,
        confidence: float,
        is_low: bool,
        low_confidence_words: list[tuple[str, float]] | None = None,
    ) -> str:
        payload: dict[str, Any] = {
            "text": text,
            "confidence": round(confidence, 4),
            "confidence_level": "low" if is_low else "high",
            "low_confidence_threshold": self.config.low_confidence_threshold,
        }
        if low_confidence_words:
            payload["low_confidence_words"] = [
                {"word": word, "probability": prob} for word, prob in low_confidence_words
            ]
        return (
            "Process the following ledger request.\n"
            f"Input Metadata: {json.dumps(payload)}\n"
            f"User Text: {text}"
        )

    def _existing_message_count(self, thread_id: str) -> int:
        config = {"configurable": {"thread_id": thread_id}}
        try:
            snapshot = self._graph.get_state(config)
        except Exception:
            return 0
        if snapshot and getattr(snapshot, "values", None):
            return len(snapshot.values.get("messages", []))
        return 0

    def process(
        self,
        text: str,
        confidence: float,
        thread_id: str | None = None,
        low_confidence_words: list[tuple[str, float]] | None = None,
    ) -> AgentResponse:
        """Process a natural language ledger request with its confidence score."""
        validated = AgentInput(text=text, confidence=confidence, thread_id=thread_id)
        resolved_thread_id = validated.thread_id or str(uuid.uuid4())
        shaky = list(low_confidence_words or [])
        is_low = (validated.confidence < self.config.low_confidence_threshold) or (
            self.config.treat_shaky_words_as_low_confidence and bool(shaky)
        )

        input_meta = InputMetadata(
            text=validated.text,
            confidence=validated.confidence,
            confidence_level="low" if is_low else "high",
            low_confidence_words=shaky,
        )
        self._thread_inputs[resolved_thread_id] = input_meta
        self._turn_message_offsets[resolved_thread_id] = self._existing_message_count(resolved_thread_id)

        graph_input = {
            "messages": [
                {
                    "role": "user",
                    "content": self._format_user_message(
                        validated.text,
                        validated.confidence,
                        is_low=is_low,
                        low_confidence_words=shaky,
                    ),
                }
            ],
            "input_text": validated.text,
            "confidence": validated.confidence,
            "is_low_confidence": is_low,
            "user_confirmed": False,
        }
        config = {"configurable": {"thread_id": resolved_thread_id}}

        try:
            raw_result = self._graph.invoke(graph_input, config=config)
        except Exception as exc:
            return AgentResponse(
                status="error",
                thread_id=resolved_thread_id,
                input=input_meta,
                action="error",
                summary=f"Agent execution failed: {exc}",
                error=str(exc),
            )

        return self._build_response(raw_result=raw_result, thread_id=resolved_thread_id)

    def resume(
        self,
        thread_id: str,
        selection: str | dict[str, Any],
    ) -> AgentResponse:
        """Resume an interrupted thread with the user's confirmation selection."""
        config = {"configurable": {"thread_id": thread_id}}
        input_meta = self._resolve_input_metadata(thread_id)

        try:
            raw_result = self._graph.invoke(Command(resume=selection), config=config)
        except Exception as exc:
            return AgentResponse(
                status="error",
                thread_id=thread_id,
                input=input_meta,
                action="error",
                summary=f"Failed to resume thread '{thread_id}': {exc}",
                error=str(exc),
            )

        return self._build_response(raw_result=raw_result, thread_id=thread_id)

    def _resolve_input_metadata(self, thread_id: str) -> InputMetadata:
        if thread_id in self._thread_inputs:
            return self._thread_inputs[thread_id]
        config = {"configurable": {"thread_id": thread_id}}
        try:
            snapshot = self._graph.get_state(config)
            values = getattr(snapshot, "values", {}) or {}
            text = values.get("input_text", "")
            confidence = float(values.get("confidence", 0.0))
            is_low = bool(values.get("is_low_confidence", confidence < self.config.low_confidence_threshold))
            meta = InputMetadata(
                text=text,
                confidence=confidence,
                confidence_level="low" if is_low else "high",
            )
            self._thread_inputs[thread_id] = meta
            return meta
        except Exception:
            return InputMetadata(text="", confidence=0.0, confidence_level="low")

    def _extract_actions(self, messages: list[BaseMessage], offset: int) -> list[ActionRecord]:
        turn_messages = messages[offset:] if offset < len(messages) else messages
        tool_calls_by_id: dict[str, dict[str, Any]] = {}
        actions: list[ActionRecord] = []

        for msg in turn_messages:
            if isinstance(msg, AIMessage) and msg.tool_calls:
                for tc in msg.tool_calls:
                    tc_id = tc.get("id")
                    if tc_id and tc.get("name") != _STRUCTURED_OUTPUT_TOOL_NAME:
                        tool_calls_by_id[tc_id] = tc
            elif isinstance(msg, ToolMessage):
                if msg.name == _STRUCTURED_OUTPUT_TOOL_NAME:
                    continue
                tc_id = msg.tool_call_id
                tc = tool_calls_by_id.get(tc_id, {})
                tool_name = msg.name or tc.get("name") or "unknown"
                if tool_name == _STRUCTURED_OUTPUT_TOOL_NAME:
                    continue
                parsed_result = _safe_json_loads(msg.content)
                actions.append(
                    ActionRecord(
                        tool=tool_name,
                        args=dict(tc.get("args", {})),
                        result=parsed_result,
                        success=_is_tool_success(parsed_result),
                    )
                )
        return actions

    @staticmethod
    def _build_data_payload(actions: list[ActionRecord]) -> dict[str, Any] | None:
        data: dict[str, Any] = {}
        transactions: list[Any] = []
        created_users: list[Any] = []

        for action in actions:
            if not action.success:
                continue
            if action.tool in {"borrow_money", "return_money"}:
                transactions.append(action.result)
            elif action.tool == "create_user":
                created_users.append(action.result)
            elif action.tool == "get_balance":
                data["balances"] = action.result
            elif action.tool == "get_record":
                data["records"] = action.result
            elif action.tool == "confirm":
                data["confirmation_result"] = action.result
            elif action.tool == "user_exists":
                data["user_lookup"] = action.result

        if len(transactions) == 1:
            data["transaction"] = transactions[0]
        elif len(transactions) > 1:
            data["transactions"] = transactions

        if len(created_users) == 1:
            data["created_user"] = created_users[0]
        elif len(created_users) > 1:
            data["created_users"] = created_users

        # Remove user_lookup clutter when a concrete primary ledger result exists
        if any(k in data for k in ("transaction", "transactions", "balances", "records")):
            data.pop("user_lookup", None)

        return data or None

    @staticmethod
    def _infer_fallback_outcome(actions: list[ActionRecord], messages: list[BaseMessage]) -> AgentOutcome:
        for action in reversed(actions):
            if action.tool == "confirm" and isinstance(action.result, dict) and action.result.get("cancelled"):
                return AgentOutcome(
                    status="cancelled",
                    action="cancelled",
                    summary="Action cancelled by user during confirmation.",
                )

        domain_tools = [
            a.tool
            for a in actions
            if a.success and a.tool in {"borrow_money", "return_money", "create_user", "get_record", "get_balance"}
        ]
        if len(domain_tools) > 1 and len(set(domain_tools)) > 1:
            inferred_action = "multi_action"
        elif domain_tools:
            inferred_action = domain_tools[-1]
        else:
            inferred_action = "no_action"

        last_text = ""
        for msg in reversed(messages):
            if isinstance(msg, AIMessage) and isinstance(msg.content, str) and msg.content.strip():
                last_text = msg.content.strip()
                break

        return AgentOutcome(
            status="completed",
            action=inferred_action,  # type: ignore[arg-type]
            summary=last_text or f"Completed action: {inferred_action}.",
        )

    def _build_response(self, raw_result: Any, thread_id: str) -> AgentResponse:
        input_meta = self._resolve_input_metadata(thread_id)
        offset = self._turn_message_offsets.get(thread_id, 0)

        if isinstance(raw_result, dict):
            result_dict = raw_result
            interrupts = raw_result.get("__interrupt__")
        else:
            result_dict = getattr(raw_result, "value", {}) or {}
            interrupts = getattr(raw_result, "interrupts", None)

        messages: list[BaseMessage] = list(result_dict.get("messages", []))
        actions = self._extract_actions(messages, offset=offset)

        if interrupts:
            first_interrupt = interrupts[0]
            payload = getattr(first_interrupt, "value", first_interrupt)
            if not isinstance(payload, dict):
                payload = {"question": str(payload), "options": ["Confirm", "Cancel"], "reason": "confirmation"}
            raw_conf_id = payload.get("confirmation_id")
            confirmation = ConfirmationRequest(
                question=str(payload.get("question", "Please confirm:")),
                options=[str(opt) for opt in payload.get("options", ["Confirm", "Cancel"])],
                reason=str(payload.get("reason", "clarification")),
                confirmation_id=str(raw_conf_id) if raw_conf_id is not None else None,
            )
            return AgentResponse(
                status="needs_confirmation",
                thread_id=thread_id,
                input=input_meta,
                action="confirmation_required",
                summary=confirmation.question,
                confirmation=confirmation,
                actions_taken=actions,
                data=None,
            )

        structured = result_dict.get("structured_response")
        if isinstance(structured, AgentOutcome):
            outcome = structured
        elif isinstance(structured, dict):
            outcome = AgentOutcome.model_validate(structured)
        else:
            outcome = self._infer_fallback_outcome(actions, messages)

        # Enforce cancellation status if confirm was explicitly cancelled in this turn
        if any(
            a.tool == "confirm" and isinstance(a.result, dict) and a.result.get("cancelled")
            for a in actions
        ) and not any(
            a.success and a.tool in {"borrow_money", "return_money", "create_user"}
            for a in actions
        ):
            outcome = AgentOutcome(
                status="cancelled",
                action="cancelled",
                summary=outcome.summary or "Action cancelled by user.",
            )

        data = self._build_data_payload(actions)

        return AgentResponse(
            status=outcome.status,
            thread_id=thread_id,
            input=input_meta,
            action=outcome.action,
            summary=outcome.summary,
            confirmation=None,
            actions_taken=actions,
            data=data,
            error=None,
        )
