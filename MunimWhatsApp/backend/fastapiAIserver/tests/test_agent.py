"""End-to-end integration tests for MunimAgent with deterministic tool-calling model."""

from __future__ import annotations

import json

from langchain_core.messages import AIMessage
from pydantic import ValidationError
import pytest

from tests.fakes import FakeToolCallingChatModel, outcome_call as _outcome_call, tool_call as _tool_call
from munim_agent import AgentResponse, InMemoryLedgerProvider, MunimAgent, MunimConfig


def test_high_confidence_borrow_money() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[_tool_call("c1", "user_exists", {"name": "Naman"})]),
            AIMessage(
                content="",
                tool_calls=[_tool_call("c2", "borrow_money", {"name": "Naman", "amount": 500, "reason": "dinner"})],
            ),
            AIMessage(
                content="",
                tool_calls=[
                    _outcome_call("c3", "completed", "borrow_money", "Added 500.0 Rs to Naman's account for dinner.")
                ],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    res = agent.process("Naman borrowed 500 money for dinner", confidence=0.95)
    assert isinstance(res, AgentResponse)
    assert res.status == "completed"
    assert res.action == "borrow_money"
    assert res.input.confidence_level == "high"
    assert res.data is not None
    assert res.data["transaction"]["balance_after"] == 500.0
    assert res.data["transaction"]["reason"] == "dinner"
    assert [a.tool for a in res.actions_taken] == ["user_exists", "borrow_money"]
    # Verify deterministic JSON round-trip
    parsed = json.loads(res.to_json())
    assert parsed["status"] == "completed"
    assert parsed["data"]["transaction"]["amount"] == 500.0


def test_high_confidence_return_money() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman"])
    provider.borrow_money("Naman", 500)

    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[_tool_call("c1", "user_exists", {"name": "Naman"})]),
            AIMessage(content="", tool_calls=[_tool_call("c2", "return_money", {"name": "Naman", "amount": 200})]),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c3", "completed", "return_money", "Received 200.0 Rs from Naman.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    res = agent.process("received 200 money from Naman", confidence=0.92)
    assert res.status == "completed"
    assert res.action == "return_money"
    assert res.data is not None
    assert res.data["transaction"]["type"] == "return"
    assert res.data["transaction"]["balance_after"] == 300.0


def test_low_confidence_naman_raman_disambiguation_and_resume() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[_tool_call("c1", "user_exists", {"name": "naman"})]),
            AIMessage(
                content="",
                tool_calls=[
                    _tool_call(
                        "c2",
                        "confirm",
                        {
                            "question": "Input confidence is low. Did you mean Naman or Raman?",
                            "options": ["Naman", "Raman", "Cancel"],
                            "reason": "low_confidence",
                        },
                    )
                ],
            ),
            AIMessage(
                content="",
                tool_calls=[_tool_call("c3", "borrow_money", {"name": "Raman", "amount": 500})],
            ),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c4", "completed", "borrow_money", "Added 500.0 Rs to Raman's account.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    paused = agent.process("add 500 rs to naman's account", confidence=0.55)
    assert paused.status == "needs_confirmation"
    assert paused.action == "confirmation_required"
    assert paused.input.confidence_level == "low"
    assert paused.confirmation is not None
    assert paused.confirmation.options == ["Naman", "Raman", "Cancel"]
    assert provider.get_balance(["Naman"]).balances[0].balance == 0.0
    assert provider.get_balance(["Raman"]).balances[0].balance == 0.0

    completed = agent.resume(thread_id=paused.thread_id, selection="Raman")
    assert completed.status == "completed"
    assert completed.action == "borrow_money"
    assert completed.data is not None
    assert completed.data["confirmation_result"]["selected_option"] == "Raman"
    assert completed.data["transaction"]["name"] == "Raman"
    assert completed.data["transaction"]["balance_after"] == 500.0
    assert provider.get_balance(["Raman"]).balances[0].balance == 500.0
    assert provider.get_balance(["Naman"]).balances[0].balance == 0.0


def test_middleware_blocks_write_on_low_confidence_until_confirmed() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman"])
    fake_model = FakeToolCallingChatModel(
        responses=[
            # Model tries to write directly without calling confirm first -> middleware blocks!
            AIMessage(content="", tool_calls=[_tool_call("c1", "borrow_money", {"name": "Naman", "amount": 300})]),
            # After seeing blocked message, model calls confirm
            AIMessage(
                content="",
                tool_calls=[
                    _tool_call(
                        "c2",
                        "confirm",
                        {
                            "question": "Confirm adding 300 Rs to Naman's account?",
                            "options": ["Confirm: Naman +300", "Cancel"],
                            "reason": "low_confidence",
                        },
                    )
                ],
            ),
            # After confirm resumes, middleware allows write
            AIMessage(content="", tool_calls=[_tool_call("c3", "borrow_money", {"name": "Naman", "amount": 300})]),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c4", "completed", "borrow_money", "Added 300.0 Rs to Naman's account.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    paused = agent.process("add 300 rs to Naman's account", confidence=0.40)
    assert paused.status == "needs_confirmation"
    assert len(paused.actions_taken) == 1
    assert paused.actions_taken[0].tool == "borrow_money"
    assert paused.actions_taken[0].success is False
    assert paused.actions_taken[0].result["blocked"] is True
    assert provider.get_balance(["Naman"]).balances[0].balance == 0.0

    completed = agent.resume(paused.thread_id, "Confirm: Naman +300")
    assert completed.status == "completed"
    assert completed.data is not None
    assert completed.data["transaction"]["balance_after"] == 300.0
    assert provider.get_balance(["Naman"]).balances[0].balance == 300.0


def test_multiple_fuzzy_matches_even_on_high_confidence() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[_tool_call("c1", "user_exists", {"name": "saman"})]),
            AIMessage(
                content="",
                tool_calls=[
                    _tool_call(
                        "c2",
                        "confirm",
                        {
                            "question": "Multiple users matched 'saman'. Select one:",
                            "options": ["Naman", "Raman", "Create new user 'saman'", "Cancel"],
                            "reason": "multiple_matches",
                        },
                    )
                ],
            ),
            AIMessage(content="", tool_calls=[_tool_call("c3", "borrow_money", {"name": "Naman", "amount": 100})]),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c4", "completed", "borrow_money", "Added 100.0 Rs to Naman's account.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    paused = agent.process("add 100 rs to saman's account", confidence=0.95)
    assert paused.status == "needs_confirmation"
    assert paused.confirmation is not None
    assert paused.confirmation.reason == "multiple_matches"

    completed = agent.resume(paused.thread_id, "Naman")
    assert completed.status == "completed"
    assert completed.data is not None
    assert completed.data["transaction"]["name"] == "Naman"


def test_unknown_user_creates_user_and_borrows() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman"])
    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[_tool_call("c1", "user_exists", {"name": "Vikram"})]),
            AIMessage(content="", tool_calls=[_tool_call("c2", "create_user", {"name": "Vikram"})]),
            AIMessage(
                content="",
                tool_calls=[_tool_call("c3", "borrow_money", {"name": "Vikram", "amount": 250, "reason": "books"})],
            ),
            AIMessage(
                content="",
                tool_calls=[
                    _outcome_call("c4", "completed", "multi_action", "Created Vikram and added 250.0 Rs for books.")
                ],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    res = agent.process("Vikram borrowed 250 money for books", confidence=0.98)
    assert res.status == "completed"
    assert res.data is not None
    assert res.data["created_user"]["name"] == "Vikram"
    assert res.data["transaction"]["balance_after"] == 250.0
    assert provider.get_balance(["Vikram"]).balances[0].balance == 250.0


def test_cancel_during_confirmation_leaves_ledger_unchanged() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[_tool_call("c1", "user_exists", {"name": "naman"})]),
            AIMessage(
                content="",
                tool_calls=[
                    _tool_call(
                        "c2",
                        "confirm",
                        {
                            "question": "Did you mean Naman or Raman?",
                            "options": ["Naman", "Raman", "Cancel"],
                            "reason": "low_confidence",
                        },
                    )
                ],
            ),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c3", "cancelled", "cancelled", "Cancelled by user.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    paused = agent.process("add 500 rs to naman's account", confidence=0.50)
    assert paused.status == "needs_confirmation"

    cancelled = agent.resume(paused.thread_id, "Cancel")
    assert cancelled.status == "cancelled"
    assert cancelled.action == "cancelled"
    assert provider.get_balance(["Naman"]).balances[0].balance == 0.0
    assert provider.get_balance(["Raman"]).balances[0].balance == 0.0


def test_get_record_all_and_date_range() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    r1 = provider.borrow_money("Naman", 100, reason="tea")
    r2 = provider.borrow_money("Raman", 400, reason="cab")
    r1.timestamp = "2026-12-01T10:00:00Z"
    r2.timestamp = "2026-12-08T10:00:00Z"

    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(
                content="",
                tool_calls=[_tool_call("c1", "get_record", {"names": [], "start_date": "2026-12-05"})],
            ),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c2", "completed", "get_record", "Found 1 record since 2026-12-05.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    res = agent.process("show all records from 2026-12-05", confidence=0.95)
    assert res.status == "completed"
    assert res.action == "get_record"
    assert res.data is not None
    assert res.data["records"]["count"] == 1
    assert res.data["records"]["records"][0]["name"] == "Raman"


def test_get_balance_all_users() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    provider.borrow_money("Naman", 300)
    provider.return_money("Raman", 100)

    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[_tool_call("c1", "get_balance", {"names": None})]),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c2", "completed", "get_balance", "Retrieved balances for 2 users.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    res = agent.process("show balance of all", confidence=0.99)
    assert res.status == "completed"
    assert res.action == "get_balance"
    assert res.data is not None
    assert res.data["balances"]["total_balance"] == 200.0
    assert len(res.data["balances"]["balances"]) == 2


def test_invalid_input_raises_validation_error() -> None:
    provider = InMemoryLedgerProvider()
    fake_model = FakeToolCallingChatModel(responses=[])
    agent = MunimAgent(provider=provider, config=MunimConfig(), model=fake_model)

    with pytest.raises(ValidationError):
        agent.process("add 10 rs", confidence=1.5)
    with pytest.raises(ValidationError):
        agent.process("", confidence=0.9)


def test_single_string_names_coercion_and_multi_turn_thread_isolation() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    provider.borrow_money("Naman", 120, reason="snacks")
    fake_model = FakeToolCallingChatModel(
        responses=[
            # Turn 1: single string passed for names
            AIMessage(content="", tool_calls=[_tool_call("c1", "get_balance", {"names": "Naman"})]),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c2", "completed", "get_balance", "Naman owes 120.0 Rs.")],
            ),
            # Turn 2 on same thread_id: low confidence write should still be blocked until confirmed
            AIMessage(content="", tool_calls=[_tool_call("c3", "borrow_money", {"name": "Raman", "amount": 50})]),
            AIMessage(
                content="",
                tool_calls=[
                    _tool_call(
                        "c4",
                        "confirm",
                        {
                            "question": "Confirm adding 50 Rs to Raman?",
                            "options": ["Confirm", "Cancel"],
                            "reason": "low_confidence",
                        },
                    )
                ],
            ),
            AIMessage(content="", tool_calls=[_tool_call("c5", "borrow_money", {"name": "Raman", "amount": 50})]),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c6", "completed", "borrow_money", "Added 50.0 Rs to Raman's account.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    res1 = agent.process("show balance of Naman", confidence=0.95, thread_id="shared-thread")
    assert res1.status == "completed"
    assert res1.data is not None
    assert res1.data["balances"]["balances"][0]["balance"] == 120.0
    assert [a.tool for a in res1.actions_taken] == ["get_balance"]

    res2_paused = agent.process("add 50 rs to Raman", confidence=0.50, thread_id="shared-thread")
    assert res2_paused.status == "needs_confirmation"
    # Only Turn 2's blocked tool call should appear in actions_taken
    assert [a.tool for a in res2_paused.actions_taken] == ["borrow_money"]
    assert res2_paused.actions_taken[0].success is False

    res2_done = agent.resume("shared-thread", "Confirm")
    assert res2_done.status == "completed"
    assert res2_done.data is not None
    assert res2_done.data["transaction"]["name"] == "Raman"
    assert res2_done.data["transaction"]["balance_after"] == 50.0
    assert [a.tool for a in res2_done.actions_taken] == ["borrow_money", "confirm", "borrow_money"]


def test_synchronous_provider_confirm_handler_completes_without_interrupt() -> None:
    provider = InMemoryLedgerProvider(
        initial_users=["Naman", "Raman"],
        confirm_handler=lambda q, opts, reason: "Raman",
    )
    fake_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[_tool_call("c1", "user_exists", {"name": "naman"})]),
            AIMessage(
                content="",
                tool_calls=[
                    _tool_call(
                        "c2",
                        "confirm",
                        {
                            "question": "Did you mean Naman or Raman?",
                            "options": ["Naman", "Raman", "Cancel"],
                            "reason": "low_confidence",
                        },
                    )
                ],
            ),
            AIMessage(
                content="",
                tool_calls=[_tool_call("c3", "borrow_money", {"name": "Raman", "amount": 500})],
            ),
            AIMessage(
                content="",
                tool_calls=[_outcome_call("c4", "completed", "borrow_money", "Added 500.0 Rs to Raman's account.")],
            ),
        ]
    )
    agent = MunimAgent(provider=provider, model=fake_model)

    res = agent.process("add 500 rs to naman's account", confidence=0.55)
    assert res.status == "completed"
    assert res.action == "borrow_money"
    assert res.data is not None
    assert res.data["confirmation_result"]["selected_option"] == "Raman"
    assert res.data["transaction"]["name"] == "Raman"
    assert res.data["transaction"]["balance_after"] == 500.0
    assert [a.tool for a in res.actions_taken] == ["user_exists", "confirm", "borrow_money"]

