"""Unit tests for InMemoryLedgerProvider and fuzzy matching."""

from __future__ import annotations

import pytest

from munim_agent.provider import InMemoryLedgerProvider


def test_user_exists_exact_and_fuzzy_neighbors() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman", "Priya"])
    res = provider.user_exists("naman")

    assert res.status == "exact_match"
    assert res.needs_confirmation is False
    assert [m.name for m in res.matches] == ["Naman", "Raman"]
    assert res.matches[0].score == 1.0
    assert res.matches[1].score == pytest.approx(0.8)


def test_user_exists_multiple_fuzzy_matches() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    res = provider.user_exists("saman")

    assert res.status == "multiple_matches"
    assert res.needs_confirmation is True
    assert {m.name for m in res.matches} == {"Naman", "Raman"}


def test_user_exists_single_fuzzy_match() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Priya", "Amit"])
    res = provider.user_exists("pria")

    assert res.status == "fuzzy_match"
    assert res.needs_confirmation is True
    assert [m.name for m in res.matches] == ["Priya"]


def test_user_exists_not_found() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    res = provider.user_exists("Zed")

    assert res.status == "not_found"
    assert res.needs_confirmation is False
    assert res.matches == []


def test_create_user_and_idempotency() -> None:
    provider = InMemoryLedgerProvider()
    created = provider.create_user("  Naman  ")
    assert created.created is True
    assert created.name == "Naman"
    assert created.balance == 0.0

    duplicate = provider.create_user("naman")
    assert duplicate.created is False
    assert duplicate.name == "Naman"

    with pytest.raises(ValueError):
        provider.create_user("   ")


def test_borrow_and_return_money_directions() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman"])

    txn1 = provider.borrow_money("naman", 500, reason="lunch")
    assert txn1.type == "borrow"
    assert txn1.amount == 500.0
    assert txn1.reason == "lunch"
    assert txn1.balance_after == 500.0
    assert provider.get_balance(["Naman"]).balances[0].direction == "owes_you"

    txn2 = provider.return_money("Naman", 200, reason="partial")
    assert txn2.type == "return"
    assert txn2.balance_after == 300.0
    assert provider.get_balance(["Naman"]).balances[0].direction == "owes_you"

    provider.return_money("Naman", 300)
    assert provider.get_balance(["Naman"]).balances[0].direction == "settled"

    provider.return_money("Naman", 50)
    bal = provider.get_balance(["Naman"]).balances[0]
    assert bal.balance == -50.0
    assert bal.direction == "you_owe"


def test_borrow_return_validation_errors() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman"])

    with pytest.raises(ValueError):
        provider.borrow_money("Naman", 0)
    with pytest.raises(ValueError):
        provider.return_money("Naman", -10)
    with pytest.raises(KeyError):
        provider.borrow_money("Unknown", 100)


def test_get_record_filtering_and_date_range() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    r1 = provider.borrow_money("Naman", 100, reason="tea")
    r2 = provider.borrow_money("Raman", 250, reason="cab")
    r3 = provider.return_money("Naman", 40)

    # Pin deterministic dates to verify inclusive date-range filtering
    r1.timestamp = "2026-12-01T10:00:00Z"
    r2.timestamp = "2026-12-05T12:00:00Z"
    r3.timestamp = "2026-12-10T15:00:00Z"

    all_records = provider.get_record()
    assert all_records.count == 3

    empty_list_records = provider.get_record(names=[])
    assert empty_list_records.count == 3

    naman_records = provider.get_record(names=["naman"])
    assert naman_records.count == 2
    assert all(r.name == "Naman" for r in naman_records.records)

    ranged = provider.get_record(start_date="2026-12-02", end_date="2026-12-09")
    assert ranged.count == 1
    assert ranged.records[0].name == "Raman"

    with pytest.raises(ValueError):
        provider.get_record(start_date="2026/12/01")
    with pytest.raises(ValueError):
        provider.get_record(start_date="2026-12-10", end_date="2026-12-01")


def test_get_balance_all_and_filtered() -> None:
    provider = InMemoryLedgerProvider(initial_users=["Raman", "Naman", "Amit"])
    provider.borrow_money("Naman", 300)
    provider.borrow_money("Raman", 150)

    all_bal = provider.get_balance()
    assert [b.name for b in all_bal.balances] == ["Amit", "Naman", "Raman"]
    assert all_bal.total_balance == 450.0

    filtered = provider.get_balance(names=["Naman"])
    assert len(filtered.balances) == 1
    assert filtered.balances[0].balance == 300.0
    assert filtered.total_balance == 300.0


def test_in_memory_provider_confirm_handler() -> None:
    calls: list[tuple[str, list[str], str]] = []

    def pick_raman(question: str, options: list[str], reason: str) -> str:
        calls.append((question, options, reason))
        return "Raman"

    provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"], confirm_handler=pick_raman)
    res = provider.confirm("Did you mean Naman or Raman?", ["Naman", "Raman", "Cancel"], reason="low_confidence")
    assert res.confirmed is True
    assert res.cancelled is False
    assert res.selected_option == "Raman"
    assert calls == [("Did you mean Naman or Raman?", ["Naman", "Raman", "Cancel"], "low_confidence")]

    cancel_provider = InMemoryLedgerProvider(confirm_handler=lambda q, o, r: "Cancel")
    cancel_res = cancel_provider.confirm("Confirm?", ["Yes", "Cancel"])
    assert cancel_res.confirmed is False
    assert cancel_res.cancelled is True
    assert cancel_res.selected_option == "Cancel"
