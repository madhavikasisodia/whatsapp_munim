"""Pluggable ledger provider protocol and reference in-memory implementation."""

from __future__ import annotations

from datetime import date, datetime, timezone
from difflib import SequenceMatcher
from typing import Any, Callable, Protocol, runtime_checkable

from langgraph.types import interrupt

from munim_agent.schemas import (
    BalanceEntry,
    ConfirmResult,
    CreateUserResult,
    GetBalanceResult,
    GetRecordsResult,
    TransactionRecord,
    UserExistsResult,
    UserMatch,
)


@runtime_checkable
class LedgerProvider(Protocol):
    """Interface implemented by any backend/database ledger provider."""

    def user_exists(self, name: str) -> UserExistsResult:
        """Look up a user by name using fuzzy matching."""

    def create_user(self, name: str) -> CreateUserResult:
        """Create a new user account in the ledger."""

    def borrow_money(self, name: str, amount: float, reason: str | None = None) -> TransactionRecord:
        """Record money lent/added to a user's tab (increases balance)."""

    def return_money(self, name: str, amount: float, reason: str | None = None) -> TransactionRecord:
        """Record money received/returned from a user (decreases balance)."""

    def get_record(
        self,
        names: list[str] | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> GetRecordsResult:
        """Fetch transaction records for specific users (or all) and optional date range."""

    def get_balance(self, names: list[str] | None = None) -> GetBalanceResult:
        """Fetch current balances for specific users (or all)."""

    def confirm(
        self,
        question: str,
        options: list[str],
        reason: str = "clarification",
    ) -> ConfirmResult:
        """Prompt the user to confirm or disambiguate between options."""


class LedgerProviderError(Exception):
    """Raised when a ledger provider backend or network call fails."""


ConfirmHandler = Callable[[str, list[str], str], "ConfirmResult | dict[str, Any] | str | None"]

_CANCEL_TOKENS = frozenset({"cancel", "cancelled", "no", "abort", "none"})


def _is_cancel_token(value: Any) -> bool:
    return isinstance(value, str) and value.strip().lower() in _CANCEL_TOKENS


def normalize_confirm_decision(decision: Any) -> ConfirmResult:
    """Normalize a raw provider or interrupt confirmation response into ConfirmResult."""
    if isinstance(decision, ConfirmResult):
        if decision.cancelled or not decision.confirmed or _is_cancel_token(decision.selected_option):
            return ConfirmResult(
                confirmed=False,
                cancelled=True,
                selected_option=decision.selected_option,
            )
        return decision

    if isinstance(decision, dict):
        selected = decision.get("selected_option")
        if selected is None:
            selected = decision.get("choice")
        selected_str = str(selected) if selected is not None else None
        cancelled = bool(decision.get("cancelled", False))
        confirmed = bool(decision.get("confirmed", not cancelled and selected_str is not None))
        if cancelled or not confirmed or _is_cancel_token(selected_str):
            return ConfirmResult(confirmed=False, cancelled=True, selected_option=selected_str)
        return ConfirmResult(confirmed=True, cancelled=False, selected_option=selected_str)

    if decision is None or _is_cancel_token(decision):
        return ConfirmResult(
            confirmed=False,
            cancelled=True,
            selected_option=str(decision) if decision is not None else None,
        )

    return ConfirmResult(confirmed=True, cancelled=False, selected_option=str(decision))


def _normalize(value: str) -> str:
    return " ".join(value.strip().lower().split())


def _direction_for(balance: float) -> str:
    if balance > 0:
        return "owes_you"
    if balance < 0:
        return "you_owe"
    return "settled"


def _validate_iso_date(value: str | None, field_name: str) -> str | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    try:
        date.fromisoformat(cleaned)
    except ValueError as exc:
        raise ValueError(f"Invalid {field_name} '{value}'. Expected YYYY-MM-DD.") from exc
    return cleaned


class InMemoryLedgerProvider:
    """Reference in-memory LedgerProvider with deterministic fuzzy matching."""

    def __init__(
        self,
        initial_users: list[str] | None = None,
        fuzzy_match_threshold: float = 0.65,
        exact_match_threshold: float = 0.95,
        confirm_handler: ConfirmHandler | None = None,
    ) -> None:
        self.fuzzy_match_threshold = fuzzy_match_threshold
        self.exact_match_threshold = exact_match_threshold
        self._confirm_handler = confirm_handler
        self._users: dict[str, str] = {}
        self._balances: dict[str, float] = {}
        self._records: list[TransactionRecord] = []
        self._txn_counter = 0

        for user in initial_users or []:
            self.create_user(user)

    def confirm(
        self,
        question: str,
        options: list[str],
        reason: str = "clarification",
    ) -> ConfirmResult:
        """Ask for confirmation via confirm_handler, or LangGraph interrupt if none is set."""
        if self._confirm_handler is not None:
            return normalize_confirm_decision(self._confirm_handler(question, options, reason))
        decision = interrupt(
            {
                "question": question,
                "options": options,
                "reason": reason,
            }
        )
        return normalize_confirm_decision(decision)

    @staticmethod
    def _similarity(query: str, candidate: str) -> float:
        q = _normalize(query)
        c = _normalize(candidate)
        if not q or not c:
            return 0.0
        if q == c:
            return 1.0
        ratio = SequenceMatcher(None, q, c).ratio()
        c_tokens = c.split()
        q_tokens = q.split()
        if any(tok == q for tok in c_tokens) or any(tok == c for tok in q_tokens):
            ratio = max(ratio, 0.90)
        elif q in c or c in q:
            ratio = max(ratio, 0.85)
        return round(min(ratio, 0.94), 4)

    def _resolve_key(self, name: str) -> str:
        norm = _normalize(name)
        if norm not in self._users:
            raise KeyError(f"User '{name}' does not exist in the ledger.")
        return norm

    def user_exists(self, name: str) -> UserExistsResult:
        """Fuzzy-match a name against existing users and return all close candidates."""
        cleaned = name.strip()
        if not cleaned:
            return UserExistsResult(
                query=name,
                status="not_found",
                matches=[],
                needs_confirmation=False,
            )

        candidates: list[UserMatch] = []
        for canonical in self._users.values():
            score = self._similarity(cleaned, canonical)
            if score >= self.fuzzy_match_threshold:
                candidates.append(UserMatch(name=canonical, score=score))

        candidates.sort(key=lambda m: (-m.score, m.name.lower()))

        if not candidates:
            return UserExistsResult(
                query=cleaned,
                status="not_found",
                matches=[],
                needs_confirmation=False,
            )

        top = candidates[0]
        if top.score >= self.exact_match_threshold:
            return UserExistsResult(
                query=cleaned,
                status="exact_match",
                matches=candidates,
                needs_confirmation=False,
            )

        if len(candidates) > 1:
            return UserExistsResult(
                query=cleaned,
                status="multiple_matches",
                matches=candidates,
                needs_confirmation=True,
            )

        return UserExistsResult(
            query=cleaned,
            status="fuzzy_match",
            matches=candidates,
            needs_confirmation=True,
        )

    def create_user(self, name: str) -> CreateUserResult:
        """Create a new user account with zero balance if not already present."""
        cleaned = " ".join(name.strip().split())
        if not cleaned:
            raise ValueError("User name cannot be empty.")
        norm = _normalize(cleaned)
        if norm in self._users:
            canonical = self._users[norm]
            return CreateUserResult(
                created=False,
                name=canonical,
                balance=self._balances[norm],
                message=f"User '{canonical}' already exists.",
            )
        self._users[norm] = cleaned
        self._balances[norm] = 0.0
        return CreateUserResult(
            created=True,
            name=cleaned,
            balance=0.0,
            message=f"Created user '{cleaned}'.",
        )

    def _record_transaction(
        self,
        name: str,
        txn_type: str,
        amount: float,
        reason: str | None,
    ) -> TransactionRecord:
        if amount <= 0:
            raise ValueError("Amount must be greater than 0.")
        norm = self._resolve_key(name)
        canonical = self._users[norm]
        delta = float(amount) if txn_type == "borrow" else -float(amount)
        new_balance = round(self._balances[norm] + delta, 2)
        self._balances[norm] = new_balance
        self._txn_counter += 1
        cleaned_reason = reason.strip() if isinstance(reason, str) and reason.strip() else None
        record = TransactionRecord(
            id=f"txn_{self._txn_counter:04d}",
            name=canonical,
            type=txn_type,  # type: ignore[arg-type]
            amount=round(float(amount), 2),
            reason=cleaned_reason,
            timestamp=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            balance_after=new_balance,
        )
        self._records.append(record)
        return record

    def borrow_money(self, name: str, amount: float, reason: str | None = None) -> TransactionRecord:
        """Record money borrowed by/added to a user's account (+amount)."""
        return self._record_transaction(name=name, txn_type="borrow", amount=amount, reason=reason)

    def return_money(self, name: str, amount: float, reason: str | None = None) -> TransactionRecord:
        """Record money returned/received from a user (-amount)."""
        return self._record_transaction(name=name, txn_type="return", amount=amount, reason=reason)

    def get_record(
        self,
        names: list[str] | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> GetRecordsResult:
        """Return transaction records filtered by optional user names and date range."""
        start_clean = _validate_iso_date(start_date, "start_date")
        end_clean = _validate_iso_date(end_date, "end_date")
        if start_clean and end_clean and start_clean > end_clean:
            raise ValueError("start_date cannot be after end_date.")

        filter_norms: set[str] | None = None
        resolved_names: list[str] = []
        if names:
            cleaned_names = [n.strip() for n in names if n and n.strip()]
            if cleaned_names:
                filter_norms = set()
                for n in cleaned_names:
                    norm = _normalize(n)
                    filter_norms.add(norm)
                    resolved_names.append(self._users.get(norm, n.strip()))

        filtered: list[TransactionRecord] = []
        for rec in self._records:
            if filter_norms is not None and _normalize(rec.name) not in filter_norms:
                continue
            rec_date = rec.timestamp[:10]
            if start_clean and rec_date < start_clean:
                continue
            if end_clean and rec_date > end_clean:
                continue
            filtered.append(rec)

        return GetRecordsResult(
            names=resolved_names,
            start_date=start_clean,
            end_date=end_clean,
            count=len(filtered),
            records=filtered,
        )

    def get_balance(self, names: list[str] | None = None) -> GetBalanceResult:
        """Return balances for requested users or all users when names is empty."""
        target_norms: list[str]
        resolved_names: list[str] = []
        if names and any(n and n.strip() for n in names):
            target_norms = []
            for n in names:
                if not n or not n.strip():
                    continue
                norm = self._resolve_key(n)
                if norm not in target_norms:
                    target_norms.append(norm)
                resolved_names.append(self._users[norm])
        else:
            target_norms = sorted(self._users.keys(), key=lambda k: self._users[k].lower())

        entries = [
            BalanceEntry(
                name=self._users[norm],
                balance=round(self._balances[norm], 2),
                direction=_direction_for(self._balances[norm]),  # type: ignore[arg-type]
            )
            for norm in target_norms
        ]
        total = round(sum(entry.balance for entry in entries), 2)
        return GetBalanceResult(
            names=resolved_names,
            balances=entries,
            total_balance=total,
        )
