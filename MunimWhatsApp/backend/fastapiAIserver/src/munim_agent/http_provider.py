"""HTTP-backed LedgerProvider configured via a single YAML file."""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

import httpx
import yaml
from dotenv import load_dotenv
from pydantic import BaseModel, Field, ValidationError, field_validator

from munim_agent.provider import LedgerProviderError, normalize_confirm_decision
from munim_agent.schemas import (
    ConfirmResult,
    CreateUserResult,
    GetBalanceResult,
    GetRecordsResult,
    TransactionRecord,
    UserExistsResult,
)

REQUIRED_ENDPOINTS = (
    "user_exists",
    "create_user",
    "borrow_money",
    "return_money",
    "get_record",
    "get_balance",
    "confirm",
)

_PATH_PLACEHOLDER_RE = re.compile(r"\{([a-zA-Z_][a-zA-Z0-9_]*)\}")


class EndpointConfig(BaseModel):
    """HTTP method, relative path, and optional timeout for a single ledger operation."""

    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] = "GET"
    path: str = Field(..., min_length=1)
    timeout_seconds: float | None = Field(default=None, gt=0.0)


def _expand_header_value(raw: str) -> str | None:
    expanded = os.path.expandvars(raw)
    if "${" in expanded:
        return None
    stripped = expanded.strip()
    if not stripped:
        return None
    if "${" in raw and stripped.lower() in {"bearer", "basic", "token"}:
        return None
    return stripped


class LedgerApiConfig(BaseModel):
    """Configuration loaded from ledger_api.yaml."""

    base_url: str = Field(..., min_length=1)
    timeout_seconds: float = Field(default=10.0, gt=0.0)
    headers: dict[str, str] = Field(default_factory=dict)
    endpoints: dict[str, EndpointConfig]

    @field_validator("endpoints")
    @classmethod
    def _validate_required_endpoints(
        cls, value: dict[str, EndpointConfig]
    ) -> dict[str, EndpointConfig]:
        missing = [name for name in REQUIRED_ENDPOINTS if name not in value]
        if missing:
            raise ValueError(
                f"Missing required endpoint configuration(s): {', '.join(missing)}"
            )
        return value

    @classmethod
    def from_yaml(cls, path: str | Path, dotenv_path: str | None = None) -> "LedgerApiConfig":
        """Load and validate API configuration from a YAML file with env var expansion."""
        load_dotenv(dotenv_path=dotenv_path)
        raw_text = Path(path).read_text(encoding="utf-8")
        data = yaml.safe_load(raw_text) or {}
        if not isinstance(data, dict):
            raise ValueError(f"Expected mapping at root of {path}")

        if isinstance(data.get("base_url"), str):
            data["base_url"] = os.path.expandvars(data["base_url"]).strip()

        raw_headers = data.get("headers") or {}
        if isinstance(raw_headers, dict):
            expanded_headers: dict[str, str] = {}
            for key, val in raw_headers.items():
                expanded = _expand_header_value(str(val))
                if expanded is not None:
                    expanded_headers[str(key)] = expanded
            data["headers"] = expanded_headers

        return cls.model_validate(data)


class HttpLedgerProvider:
    """LedgerProvider implementation that forwards tool operations over HTTP."""

    def __init__(
        self,
        api_config: LedgerApiConfig,
        client: httpx.Client | None = None,
    ) -> None:
        self.api_config = api_config
        self._owns_client = client is None
        self._client = client or httpx.Client(
            base_url=api_config.base_url,
            timeout=api_config.timeout_seconds,
            headers=api_config.headers,
        )

    @classmethod
    def from_yaml(cls, path: str | Path, dotenv_path: str | None = None) -> "HttpLedgerProvider":
        """Instantiate an HttpLedgerProvider directly from a YAML config file."""
        return cls(api_config=LedgerApiConfig.from_yaml(path, dotenv_path=dotenv_path))

    def close(self) -> None:
        """Close the underlying HTTP client if owned by this provider."""
        if self._owns_client:
            self._client.close()

    def __enter__(self) -> "HttpLedgerProvider":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    @staticmethod
    def _build_path_and_args(
        path_template: str, args: dict[str, Any]
    ) -> tuple[str, dict[str, Any]]:
        remaining = {k: v for k, v in args.items() if v is not None}
        used_keys: set[str] = set()

        def _replace(match: re.Match[str]) -> str:
            key = match.group(1)
            if key not in remaining:
                raise ValueError(f"Missing required path parameter '{key}' for '{path_template}'")
            used_keys.add(key)
            return quote(str(remaining[key]), safe="")

        resolved_path = _PATH_PLACEHOLDER_RE.sub(_replace, path_template)
        for key in used_keys:
            remaining.pop(key, None)
        return resolved_path, remaining

    @staticmethod
    def _extract_detail(response: httpx.Response) -> str:
        try:
            body = response.json()
            if isinstance(body, dict):
                for key in ("detail", "message", "error"):
                    if body.get(key) is not None:
                        return str(body[key])
        except ValueError:
            pass
        return response.text[:300] if response.text else f"HTTP {response.status_code}"

    def _request(self, op: str, args: dict[str, Any]) -> Any:
        endpoint = self.api_config.endpoints[op]
        path, remaining = self._build_path_and_args(endpoint.path, args)

        request_kwargs: dict[str, Any] = {}
        if endpoint.method in {"GET", "DELETE"}:
            if remaining:
                request_kwargs["params"] = remaining
        else:
            request_kwargs["json"] = remaining
        if endpoint.timeout_seconds is not None:
            request_kwargs["timeout"] = endpoint.timeout_seconds

        try:
            response = self._client.request(
                method=endpoint.method,
                url=path,
                **request_kwargs,
            )
        except httpx.HTTPError as exc:
            raise LedgerProviderError(f"{op} request failed: {exc}") from exc

        if not response.is_success:
            detail = self._extract_detail(response)
            if response.status_code == 404:
                raise KeyError(detail)
            if response.status_code in {400, 409, 422}:
                raise ValueError(detail)
            raise LedgerProviderError(
                f"{op} failed with HTTP {response.status_code}: {detail}"
            )

        try:
            return response.json()
        except ValueError as exc:
            raise LedgerProviderError(f"Invalid JSON response from {op}: {exc}") from exc

    @staticmethod
    def _validate_response(op: str, model_cls: type[Any], data: Any) -> Any:
        try:
            return model_cls.model_validate(data)
        except ValidationError as exc:
            raise LedgerProviderError(
                f"Unexpected response shape from {op}: {exc}"
            ) from exc

    def user_exists(self, name: str) -> UserExistsResult:
        data = self._request("user_exists", {"name": name})
        return self._validate_response("user_exists", UserExistsResult, data)

    def create_user(self, name: str) -> CreateUserResult:
        data = self._request("create_user", {"name": name})
        return self._validate_response("create_user", CreateUserResult, data)

    def borrow_money(
        self, name: str, amount: float, reason: str | None = None
    ) -> TransactionRecord:
        data = self._request(
            "borrow_money", {"name": name, "amount": amount, "reason": reason}
        )
        return self._validate_response("borrow_money", TransactionRecord, data)

    def return_money(
        self, name: str, amount: float, reason: str | None = None
    ) -> TransactionRecord:
        data = self._request(
            "return_money", {"name": name, "amount": amount, "reason": reason}
        )
        return self._validate_response("return_money", TransactionRecord, data)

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
        data = self._request("get_record", args)
        return self._validate_response("get_record", GetRecordsResult, data)

    def get_balance(self, names: list[str] | None = None) -> GetBalanceResult:
        cleaned_names = [n.strip() for n in names if n and n.strip()] if names else []
        args: dict[str, Any] = {"names": cleaned_names or None}
        data = self._request("get_balance", args)
        return self._validate_response("get_balance", GetBalanceResult, data)

    def confirm(
        self,
        question: str,
        options: list[str],
        reason: str = "clarification",
    ) -> ConfirmResult:
        data = self._request(
            "confirm",
            {"question": question, "options": options, "reason": reason},
        )
        validated = self._validate_response("confirm", ConfirmResult, data)
        return normalize_confirm_decision(validated)
