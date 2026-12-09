"""Server A HTTP ledger adapter matching /api/internal/* contracts and paise precision."""

from __future__ import annotations

import threading
import time
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from typing import Any, Iterator

import httpx
from langgraph.types import interrupt
from pydantic import BaseModel, Field, model_validator

from munim_agent.http_provider import EndpointConfig, HttpLedgerProvider, LedgerApiConfig
from munim_agent.provider import LedgerProviderError, normalize_confirm_decision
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


def rupees_to_paise_str(amount: float) -> str:
    """Convert a positive rupee amount to a positive integer paise string."""
    try:
        dec = Decimal(str(amount))
    except (InvalidOperation, ValueError) as exc:
        raise ValueError(f"Invalid amount '{amount}'.") from exc
    if not dec.is_finite() or dec <= 0:
        raise ValueError("Amount must be greater than 0.")
    paise = int((dec * Decimal(100)).quantize(Decimal("1"), rounding=ROUND_HALF_UP))
    if paise <= 0:
        raise ValueError("Amount must be at least 1 paisa (0.01 Rs).")
    return str(paise)


def paise_to_rupees(value: str | int | float | None) -> float:
    """Convert integer paise (string or number) to rupees rounded to 2 decimal places."""
    if value is None:
        return 0.0
    cleaned = str(value).strip()
    if not cleaned:
        return 0.0
    try:
        dec = Decimal(cleaned) / Decimal(100)
    except (InvalidOperation, ValueError) as exc:
        raise LedgerProviderError(f"Invalid paise value '{value}': {exc}") from exc
    return float(dec.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


def _direction_for(balance: float) -> str:
    if balance > 0:
        return "owes_you"
    if balance < 0:
        return "you_owe"
    return "settled"


class ServerARequestContext(BaseModel):
    """Per-job WhatsApp/voice metadata propagated to Server A tool calls."""

    correlation_id: str
    voice_note_id: str | None = None
    whatsapp_message_id: str
    confirmation_id: str | None = None


_SERVER_A_CTX: ContextVar[ServerARequestContext | None] = ContextVar(
    "munim_server_a_ctx", default=None
)


def get_server_a_context() -> ServerARequestContext | None:
    """Return the active Server A request context, if any."""
    return _SERVER_A_CTX.get()


@contextmanager
def server_a_request_context(
    ctx: ServerARequestContext,
) -> Iterator[ServerARequestContext]:
    """Bind a ServerARequestContext for the duration of a worker turn."""
    token = _SERVER_A_CTX.set(ctx)
    try:
        yield ctx
    finally:
        _SERVER_A_CTX.reset(token)


class ServerAApiConfig(LedgerApiConfig):
    """Configuration loaded from server_a_api.yaml."""

    confirmation_ttl_seconds: int = Field(default=300, ge=10, le=3600)

    @model_validator(mode="after")
    def _ensure_result_callback_endpoint(self) -> "ServerAApiConfig":
        if "result_callback" not in self.endpoints:
            self.endpoints["result_callback"] = EndpointConfig(
                method="POST",
                path="/api/internal/server-b/results",
                timeout_seconds=15.0,
            )
        return self


def _normalize_confirm_options(options: list[str]) -> list[str]:
    cleaned: list[str] = []
    seen: set[str] = set()
    for opt in options:
        text = str(opt).strip()[:200]
        if text and text not in seen:
            seen.add(text)
            cleaned.append(text)
    if not cleaned:
        cleaned = ["Confirm", "Cancel"]
    elif len(cleaned) == 1:
        fallback = "Confirm" if cleaned[0].lower() == "cancel" else "Cancel"
        cleaned.append(fallback)
    return cleaned[:10]


def _parse_matches(raw: dict[str, Any]) -> list[UserMatch]:
    raw_matches = raw.get("matches")
    if raw_matches is None:
        raw_matches = raw.get("candidates")
    if not isinstance(raw_matches, list):
        return []

    parsed: list[UserMatch] = []
    for item in raw_matches:
        if isinstance(item, str):
            parsed.append(UserMatch(name=item, score=1.0))
            continue
        if not isinstance(item, dict):
            continue
        candidate_name = (
            item.get("name")
            or item.get("canonical_name")
            or item.get("customer_name")
            or item.get("contact_name")
        )
        if not candidate_name:
            continue
        raw_score = item.get("score")
        if raw_score is None:
            raw_score = item.get("similarity")
        if raw_score is None:
            raw_score = 1.0 if item.get("exact") else 0.8
        score = max(0.0, min(1.0, float(raw_score)))
        parsed.append(UserMatch(name=str(candidate_name), score=round(score, 4)))
    return parsed


def _parse_user_exists(query: str, raw: Any) -> UserExistsResult:
    if not isinstance(raw, dict):
        raise LedgerProviderError("Unexpected response shape from user_exists: expected object.")

    matches = _parse_matches(raw)
    raw_status = str(raw.get("status") or "").strip().lower()
    status_map = {
        "exact_match": "exact_match",
        "exact": "exact_match",
        "matched": "exact_match",
        "fuzzy_match": "fuzzy_match",
        "fuzzy": "fuzzy_match",
        "single_fuzzy": "fuzzy_match",
        "multiple_matches": "multiple_matches",
        "multiple": "multiple_matches",
        "ambiguous": "multiple_matches",
        "not_found": "not_found",
        "none": "not_found",
        "missing": "not_found",
    }
    status = status_map.get(raw_status)
    if status is None:
        if raw.get("exact") is True or raw.get("exists") is True:
            if not matches and raw.get("user") and isinstance(raw["user"], dict):
                uname = raw["user"].get("name") or raw["user"].get("canonical_name")
                if uname:
                    matches = [UserMatch(name=str(uname), score=1.0)]
            status = "exact_match"
        elif raw.get("ambiguous") is True or len(matches) > 1:
            status = "multiple_matches"
        elif len(matches) == 1:
            status = "exact_match" if matches[0].score >= 0.95 else "fuzzy_match"
        else:
            status = "not_found"

    needs_conf = raw.get("needs_confirmation")
    if not isinstance(needs_conf, bool):
        needs_conf = status in {"fuzzy_match", "multiple_matches"}

    return UserExistsResult(
        query=str(raw.get("name") or raw.get("query") or query),
        status=status,  # type: ignore[arg-type]
        matches=matches,
        needs_confirmation=needs_conf,
    )


class ServerALedgerProvider(HttpLedgerProvider):
    """LedgerProvider adapter speaking Server A's /api/internal/* JSON and paise-string contracts."""

    def __init__(
        self,
        api_config: ServerAApiConfig,
        client: httpx.Client | None = None,
        retry_delay: float = 0.2,
    ) -> None:
        super().__init__(api_config=api_config, client=client)
        self.server_a_config = api_config
        self._retry_delay = retry_delay
        self._confirm_lock = threading.Lock()
        self._pending_confirmations: dict[tuple[str, str, tuple[str, ...]], dict[str, Any]] = {}

    @classmethod
    def from_yaml(
        cls,
        path: str | Path,
        dotenv_path: str | None = None,
    ) -> "ServerALedgerProvider":
        """Load ServerAApiConfig from YAML and build ServerALedgerProvider."""
        return cls(api_config=ServerAApiConfig.from_yaml(path, dotenv_path=dotenv_path))

    def user_exists(self, name: str) -> UserExistsResult:
        raw = self._request("user_exists", {"name": name})
        return _parse_user_exists(name, raw)

    def create_user(self, name: str) -> CreateUserResult:
        raw = self._request("create_user", {"name": name})
        if not isinstance(raw, dict):
            raise LedgerProviderError("Unexpected response shape from create_user.")
        user_obj = raw.get("user") if isinstance(raw.get("user"), dict) else {}
        canonical_name = str(user_obj.get("name") or raw.get("name") or name)
        created = bool(raw.get("created", False))
        balance = paise_to_rupees(raw.get("balance_paise")) if "balance_paise" in raw else float(raw.get("balance", 0.0))
        message = str(
            raw.get("message")
            or (f"Created user '{canonical_name}'." if created else f"User '{canonical_name}' already exists.")
        )
        return CreateUserResult(
            created=created,
            name=canonical_name,
            balance=balance,
            message=message,
        )

    def _record_txn(
        self,
        op: str,
        txn_type: str,
        name: str,
        amount: float,
        reason: str | None,
    ) -> TransactionRecord:
        paise_str = rupees_to_paise_str(amount)
        ctx = get_server_a_context()
        wamid = ctx.whatsapp_message_id if ctx else f"munim-{uuid.uuid4()}"

        body: dict[str, Any] = {
            "name": name,
            "amount_paise": paise_str,
            "whatsapp_message_id": wamid,
        }
        if isinstance(reason, str) and reason.strip():
            body["reason"] = reason.strip()[:1000]
        if ctx and ctx.confirmation_id:
            body["confirmation_id"] = ctx.confirmation_id

        raw = self._request(op, body)
        if not isinstance(raw, dict):
            raise LedgerProviderError(f"Unexpected response shape from {op}.")
        txn = raw.get("transaction") if isinstance(raw.get("transaction"), dict) else raw

        resolved_name = str(
            txn.get("contact_name")
            or txn.get("customer_name")
            or txn.get("name")
            or name
        )
        resolved_amount = (
            paise_to_rupees(txn["amount_paise"])
            if txn.get("amount_paise") is not None
            else round(float(amount), 2)
        )
        resolved_id = str(txn.get("id") or txn.get("transaction_id") or wamid)
        resolved_ts = str(
            txn.get("created_at")
            or txn.get("timestamp")
            or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        )
        resolved_reason = txn.get("reason") if txn.get("reason") is not None else (
            reason.strip() if isinstance(reason, str) and reason.strip() else None
        )

        balance_after: float | None = None
        for paise_key in ("balance_after_paise", "new_balance_paise", "balance_paise"):
            if txn.get(paise_key) is not None:
                balance_after = paise_to_rupees(txn[paise_key])
                break
        if balance_after is None and txn.get("balance_after") is not None:
            balance_after = round(float(txn["balance_after"]), 2)

        if balance_after is None:
            try:
                bal_res = self.get_balance([resolved_name])
                if bal_res.balances:
                    balance_after = bal_res.balances[0].balance
            except Exception:
                balance_after = 0.0

        return TransactionRecord(
            id=resolved_id,
            name=resolved_name,
            type=txn_type,  # type: ignore[arg-type]
            amount=resolved_amount,
            reason=resolved_reason,
            timestamp=resolved_ts,
            balance_after=balance_after if balance_after is not None else 0.0,
        )

    def borrow_money(
        self, name: str, amount: float, reason: str | None = None
    ) -> TransactionRecord:
        return self._record_txn("borrow_money", "borrow", name=name, amount=amount, reason=reason)

    def return_money(
        self, name: str, amount: float, reason: str | None = None
    ) -> TransactionRecord:
        return self._record_txn("return_money", "return", name=name, amount=amount, reason=reason)

    def get_record(
        self,
        names: list[str] | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> GetRecordsResult:
        cleaned_names = [n.strip() for n in names if n and n.strip()] if names else []
        args: dict[str, Any] = {
            "names": cleaned_names or None,
            "start_date": start_date,
            "end_date": end_date,
        }
        raw = self._request("get_record", args)
        if not isinstance(raw, dict) or not isinstance(raw.get("records"), list):
            raise LedgerProviderError("Unexpected response shape from get_record: missing 'records'.")

        records: list[TransactionRecord] = []
        for row in raw["records"]:
            if not isinstance(row, dict):
                continue
            bal_after = (
                paise_to_rupees(row["balance_after_paise"])
                if row.get("balance_after_paise") is not None
                else float(row.get("balance_after", 0.0))
            )
            records.append(
                TransactionRecord(
                    id=str(row.get("id", "")),
                    name=str(row.get("customer_name") or row.get("contact_name") or row.get("name") or ""),
                    type=str(row.get("type") or row.get("kind") or "borrow"),  # type: ignore[arg-type]
                    amount=paise_to_rupees(row.get("amount_paise")),
                    reason=row.get("reason"),
                    timestamp=str(row.get("created_at") or row.get("timestamp") or ""),
                    balance_after=bal_after,
                )
            )

        return GetRecordsResult(
            names=cleaned_names,
            start_date=start_date,
            end_date=end_date,
            count=len(records),
            records=records,
        )

    def get_balance(self, names: list[str] | None = None) -> GetBalanceResult:
        cleaned_names = [n.strip() for n in names if n and n.strip()] if names else []
        args: dict[str, Any] = {"names": cleaned_names or None}
        raw = self._request("get_balance", args)
        if not isinstance(raw, dict) or not isinstance(raw.get("balances"), list):
            raise LedgerProviderError("Unexpected response shape from get_balance: missing 'balances'.")

        entries: list[BalanceEntry] = []
        for row in raw["balances"]:
            if not isinstance(row, dict):
                continue
            bal_rupees = (
                paise_to_rupees(row["balance_paise"])
                if row.get("balance_paise") is not None
                else round(float(row.get("balance", 0.0)), 2)
            )
            entries.append(
                BalanceEntry(
                    name=str(row.get("customer_name") or row.get("name") or ""),
                    balance=bal_rupees,
                    direction=_direction_for(bal_rupees),  # type: ignore[arg-type]
                )
            )

        total = round(sum(entry.balance for entry in entries), 2)
        return GetBalanceResult(
            names=cleaned_names,
            balances=entries,
            total_balance=total,
        )

    def confirm(
        self,
        question: str,
        options: list[str],
        reason: str = "clarification",
    ) -> ConfirmResult:
        norm_options = _normalize_confirm_options(options)
        ctx = get_server_a_context()
        request_id = ctx.correlation_id if ctx else str(uuid.uuid4())
        cache_key = (request_id, question, tuple(norm_options))

        with self._confirm_lock:
            pending = self._pending_confirmations.get(cache_key)

        if pending is None:
            raw = self._request(
                "confirm",
                {
                    "question": question.strip()[:1000] or "Please confirm:",
                    "options": norm_options,
                    "request_id": request_id,
                    "expires_in_seconds": self.server_a_config.confirmation_ttl_seconds,
                },
            )
            if not isinstance(raw, dict) or not raw.get("confirmation_id"):
                raise LedgerProviderError(
                    "Unexpected response shape from confirm: missing 'confirmation_id'."
                )
            pending = raw
            with self._confirm_lock:
                self._pending_confirmations[cache_key] = pending

        decision = interrupt(
            {
                "question": question,
                "options": norm_options,
                "reason": reason,
                "confirmation_id": pending["confirmation_id"],
                "expires_at": pending.get("expires_at"),
            }
        )

        with self._confirm_lock:
            self._pending_confirmations.pop(cache_key, None)

        result = normalize_confirm_decision(decision)
        if result.confirmed and not result.cancelled and ctx is not None:
            ctx.confirmation_id = str(pending["confirmation_id"])
        return result

    def send_result_callback(
        self,
        payload: dict[str, Any],
        max_retries: int = 3,
    ) -> dict[str, Any]:
        """POST Server B's final result to Server A's callback route with bounded retries."""
        endpoint = self.api_config.endpoints["result_callback"]
        request_kwargs: dict[str, Any] = {"json": payload}
        if endpoint.timeout_seconds is not None:
            request_kwargs["timeout"] = endpoint.timeout_seconds

        attempts = max(1, max_retries)
        last_exc: Exception | None = None

        for attempt in range(attempts):
            try:
                response = self._client.request(
                    method=endpoint.method,
                    url=endpoint.path,
                    **request_kwargs,
                )
            except httpx.HTTPError as exc:
                last_exc = LedgerProviderError(f"result_callback request failed: {exc}")
                if attempt + 1 < attempts and self._retry_delay > 0:
                    time.sleep(self._retry_delay * (2**attempt))
                continue

            if response.is_success:
                try:
                    return response.json() if response.content else {"ok": True}
                except ValueError:
                    return {"ok": True}

            detail = self._extract_detail(response)
            if response.status_code == 429 or response.status_code >= 500:
                last_exc = LedgerProviderError(
                    f"result_callback failed with HTTP {response.status_code}: {detail}"
                )
                if attempt + 1 < attempts and self._retry_delay > 0:
                    time.sleep(self._retry_delay * (2**attempt))
                continue

            raise LedgerProviderError(
                f"result_callback failed with HTTP {response.status_code}: {detail}"
            )

        assert last_exc is not None
        raise last_exc
