"""Unit and integration tests for HttpLedgerProvider, YAML config, and mock server."""

from __future__ import annotations

import io
import json
import sys
from pathlib import Path

import httpx
from langchain_core.messages import AIMessage
from pydantic import ValidationError
import pytest

from tests.fakes import FakeToolCallingChatModel, outcome_call, tool_call
from munim_agent import (
    HttpLedgerProvider,
    InMemoryLedgerProvider,
    LedgerApiConfig,
    LedgerProviderError,
    MunimAgent,
    MunimConfig,
    build_provider,
)


def _write_yaml(tmp_path: Path, extra_endpoints: str = "") -> Path:
    yaml_path = tmp_path / "ledger_api.yaml"
    yaml_path.write_text(
        f"""
base_url: "http://example.test/api"
timeout_seconds: 5
headers:
  Authorization: "Bearer ${{LEDGER_API_TOKEN}}"
  X-Client: "munim"
endpoints:
  user_exists:  {{ method: GET,  path: "/users/search" }}
  create_user:  {{ method: POST, path: "/users" }}
  borrow_money: {{ method: POST, path: "/transactions/borrow" }}
  return_money: {{ method: POST, path: "/transactions/return" }}
  get_record:   {{ method: GET,  path: "/records" }}
  get_balance:  {{ method: GET,  path: "/balances" }}
  confirm:      {{ method: POST, path: "/confirm", timeout_seconds: 120 }}
{extra_endpoints}
""",
        encoding="utf-8",
    )
    return yaml_path


def test_yaml_loading_env_expansion_and_missing_endpoints(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    yaml_path = _write_yaml(tmp_path)

    monkeypatch.setenv("LEDGER_API_TOKEN", "abc")
    cfg = LedgerApiConfig.from_yaml(yaml_path)
    assert cfg.headers["Authorization"] == "Bearer abc"
    assert cfg.headers["X-Client"] == "munim"
    assert cfg.endpoints["confirm"].timeout_seconds == 120

    monkeypatch.delenv("LEDGER_API_TOKEN", raising=False)
    cfg_no_token = LedgerApiConfig.from_yaml(yaml_path)
    assert "Authorization" not in cfg_no_token.headers
    assert cfg_no_token.headers["X-Client"] == "munim"

    monkeypatch.setenv("LEDGER_API_TOKEN", "")
    cfg_empty_token = LedgerApiConfig.from_yaml(yaml_path)
    assert "Authorization" not in cfg_empty_token.headers

    # Missing confirm endpoint fails validation
    missing_confirm_yaml = tmp_path / "missing_confirm.yaml"
    missing_confirm_yaml.write_text(
        """
base_url: "http://example.test/api"
endpoints:
  user_exists:  { method: GET,  path: "/users/search" }
  create_user:  { method: POST, path: "/users" }
  borrow_money: { method: POST, path: "/transactions/borrow" }
  return_money: { method: POST, path: "/transactions/return" }
  get_record:   { method: GET,  path: "/records" }
  get_balance:  { method: GET,  path: "/balances" }
""",
        encoding="utf-8",
    )
    with pytest.raises(ValidationError, match="confirm"):
        LedgerApiConfig.from_yaml(missing_confirm_yaml)


def test_http_provider_all_seven_operations(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LEDGER_API_TOKEN", raising=False)
    cfg = LedgerApiConfig.from_yaml(_write_yaml(tmp_path))
    recorded: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        recorded.append(request)
        path = request.url.path
        if request.method == "GET" and path == "/api/users/search":
            assert request.url.params["name"] == "Naman"
            return httpx.Response(
                200,
                json={
                    "query": "Naman",
                    "status": "exact_match",
                    "matches": [{"name": "Naman", "score": 1.0}],
                    "needs_confirmation": False,
                },
            )
        if request.method == "POST" and path == "/api/users":
            assert json.loads(request.content) == {"name": "Vikram"}
            return httpx.Response(
                200,
                json={"created": True, "name": "Vikram", "balance": 0.0, "message": "Created user 'Vikram'."},
            )
        if request.method == "POST" and path == "/api/transactions/borrow":
            assert json.loads(request.content) == {"name": "Naman", "amount": 500.0, "reason": "chai"}
            return httpx.Response(
                200,
                json={
                    "id": "txn_0001",
                    "name": "Naman",
                    "type": "borrow",
                    "amount": 500.0,
                    "reason": "chai",
                    "timestamp": "2026-12-09T10:00:00Z",
                    "balance_after": 500.0,
                },
            )
        if request.method == "POST" and path == "/api/transactions/return":
            assert json.loads(request.content) == {"name": "Naman", "amount": 200.0}
            return httpx.Response(
                200,
                json={
                    "id": "txn_0002",
                    "name": "Naman",
                    "type": "return",
                    "amount": 200.0,
                    "reason": None,
                    "timestamp": "2026-12-09T11:00:00Z",
                    "balance_after": 300.0,
                },
            )
        if request.method == "GET" and path == "/api/records":
            assert request.url.params.get_list("names") == ["Naman", "Raman"]
            assert request.url.params["start_date"] == "2026-12-01"
            assert request.url.params["end_date"] == "2026-12-09"
            return httpx.Response(
                200,
                json={
                    "names": ["Naman", "Raman"],
                    "start_date": "2026-12-01",
                    "end_date": "2026-12-09",
                    "count": 0,
                    "records": [],
                },
            )
        if request.method == "GET" and path == "/api/balances":
            assert "names" not in request.url.params
            return httpx.Response(
                200,
                json={
                    "names": [],
                    "balances": [{"name": "Naman", "balance": 300.0, "direction": "owes_you"}],
                    "total_balance": 300.0,
                },
            )
        if request.method == "POST" and path == "/api/confirm":
            assert json.loads(request.content) == {
                "question": "Did you mean Naman or Raman?",
                "options": ["Naman", "Raman", "Cancel"],
                "reason": "low_confidence",
            }
            timeout_ext = request.extensions.get("timeout", {})
            assert timeout_ext.get("read") == 120
            return httpx.Response(
                200,
                json={"confirmed": True, "cancelled": False, "selected_option": "Raman"},
            )
        raise AssertionError(f"Unexpected request: {request.method} {request.url}")

    client = httpx.Client(transport=httpx.MockTransport(handler), base_url=cfg.base_url)
    provider = HttpLedgerProvider(api_config=cfg, client=client)

    assert provider.user_exists("Naman").status == "exact_match"
    assert provider.create_user("Vikram").created is True
    assert provider.borrow_money("Naman", 500, reason="chai").balance_after == 500.0
    assert provider.return_money("Naman", 200).balance_after == 300.0
    assert provider.get_record(names=["Naman", "Raman"], start_date="2026-12-01", end_date="2026-12-09").count == 0
    assert provider.get_balance(names=[]).total_balance == 300.0
    confirm_res = provider.confirm("Did you mean Naman or Raman?", ["Naman", "Raman", "Cancel"], reason="low_confidence")
    assert confirm_res.confirmed is True
    assert confirm_res.selected_option == "Raman"
    assert len(recorded) == 7


def test_http_provider_path_placeholder_encoding(tmp_path: Path) -> None:
    yaml_path = tmp_path / "placeholder.yaml"
    yaml_path.write_text(
        """
base_url: "http://example.test/api"
endpoints:
  user_exists:  { method: GET,  path: "/users/{name}" }
  create_user:  { method: POST, path: "/users" }
  borrow_money: { method: POST, path: "/transactions/borrow" }
  return_money: { method: POST, path: "/transactions/return" }
  get_record:   { method: GET,  path: "/records" }
  get_balance:  { method: GET,  path: "/users/{name}/balance" }
  confirm:      { method: POST, path: "/confirm" }
""",
        encoding="utf-8",
    )
    cfg = LedgerApiConfig.from_yaml(yaml_path)

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.raw_path == b"/api/users/Ram%20Kumar"
        assert "name" not in request.url.params
        return httpx.Response(
            200,
            json={"query": "Ram Kumar", "status": "not_found", "matches": [], "needs_confirmation": False},
        )

    client = httpx.Client(transport=httpx.MockTransport(handler), base_url=cfg.base_url)
    provider = HttpLedgerProvider(api_config=cfg, client=client)
    res = provider.user_exists("Ram Kumar")
    assert res.status == "not_found"


def test_http_provider_error_mapping(tmp_path: Path) -> None:
    cfg = LedgerApiConfig.from_yaml(_write_yaml(tmp_path))

    def make_provider(handler) -> HttpLedgerProvider:
        client = httpx.Client(transport=httpx.MockTransport(handler), base_url=cfg.base_url)
        return HttpLedgerProvider(api_config=cfg, client=client)

    p_404 = make_provider(lambda r: httpx.Response(404, json={"detail": "User not found"}))
    with pytest.raises(KeyError, match="User not found"):
        p_404.borrow_money("Ghost", 100)

    p_422 = make_provider(lambda r: httpx.Response(422, json={"detail": "Invalid amount"}))
    with pytest.raises(ValueError, match="Invalid amount"):
        p_422.borrow_money("Naman", 100)

    p_500 = make_provider(lambda r: httpx.Response(500, json={"error": "DB down"}))
    with pytest.raises(LedgerProviderError, match="HTTP 500: DB down"):
        p_500.borrow_money("Naman", 100)

    def raise_connect(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    p_conn = make_provider(raise_connect)
    with pytest.raises(LedgerProviderError, match="borrow_money request failed"):
        p_conn.borrow_money("Naman", 100)

    p_bad_json = make_provider(lambda r: httpx.Response(200, content=b"not-json"))
    with pytest.raises(LedgerProviderError, match="Invalid JSON"):
        p_bad_json.get_balance()

    p_bad_shape = make_provider(lambda r: httpx.Response(200, json={"unexpected": 123}))
    with pytest.raises(LedgerProviderError, match="Unexpected response shape"):
        p_bad_shape.get_balance()


def test_agent_with_http_provider_low_confidence_confirm_and_error(tmp_path: Path) -> None:
    cfg = LedgerApiConfig.from_yaml(_write_yaml(tmp_path))

    def low_conf_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/users/search":
            return httpx.Response(
                200,
                json={
                    "query": "naman",
                    "status": "exact_match",
                    "matches": [
                        {"name": "Naman", "score": 1.0},
                        {"name": "Raman", "score": 0.8},
                    ],
                    "needs_confirmation": False,
                },
            )
        if request.url.path == "/api/confirm":
            return httpx.Response(
                200,
                json={"confirmed": True, "selected_option": "Raman"},
            )
        if request.url.path == "/api/transactions/borrow":
            body = json.loads(request.content)
            assert body["name"] == "Raman"
            return httpx.Response(
                200,
                json={
                    "id": "txn_0001",
                    "name": "Raman",
                    "type": "borrow",
                    "amount": 500.0,
                    "reason": "chai",
                    "timestamp": "2026-12-09T10:00:00Z",
                    "balance_after": 500.0,
                },
            )
        raise AssertionError(f"Unexpected {request.url}")

    provider = HttpLedgerProvider(
        api_config=cfg,
        client=httpx.Client(transport=httpx.MockTransport(low_conf_handler), base_url=cfg.base_url),
    )
    model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[tool_call("c1", "user_exists", {"name": "naman"})]),
            AIMessage(
                content="",
                tool_calls=[
                    tool_call(
                        "c2",
                        "confirm",
                        {
                            "question": "Naman ya Raman?",
                            "options": ["Naman", "Raman", "Cancel"],
                            "reason": "low_confidence",
                        },
                    )
                ],
            ),
            AIMessage(
                content="",
                tool_calls=[tool_call("c3", "borrow_money", {"name": "Raman", "amount": 500, "reason": "chai"})],
            ),
            AIMessage(
                content="",
                tool_calls=[outcome_call("c4", "completed", "borrow_money", "Raman ke khate me 500 rs jod diye.")],
            ),
        ]
    )
    res = MunimAgent(provider=provider, model=model).process(
        "naman ko 500 rs diye chai ke liye", confidence=0.55
    )
    assert res.status == "completed"
    assert res.action == "borrow_money"
    assert res.data is not None
    assert res.data["confirmation_result"]["selected_option"] == "Raman"
    assert res.data["transaction"]["name"] == "Raman"
    assert res.data["transaction"]["balance_after"] == 500.0

    # If HTTP /confirm returns 500, user_confirmed must stay False so ConfidenceGuardMiddleware still blocks writes
    def fail_confirm_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/confirm":
            return httpx.Response(500, json={"detail": "Confirm service down"})
        raise AssertionError(f"Write should have been blocked, got {request.url}")

    fail_provider = HttpLedgerProvider(
        api_config=cfg,
        client=httpx.Client(transport=httpx.MockTransport(fail_confirm_handler), base_url=cfg.base_url),
    )
    fail_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(
                content="",
                tool_calls=[
                    tool_call(
                        "c1",
                        "confirm",
                        {"question": "Confirm?", "options": ["Naman", "Cancel"], "reason": "low_confidence"},
                    )
                ],
            ),
            AIMessage(content="", tool_calls=[tool_call("c2", "borrow_money", {"name": "Naman", "amount": 500})]),
            AIMessage(
                content="",
                tool_calls=[outcome_call("c3", "error", "error", "Confirmation service failed.")],
            ),
        ]
    )
    err_res = MunimAgent(provider=fail_provider, model=fail_model).process(
        "add 500 rs to Naman's account", confidence=0.40
    )
    assert err_res.status == "error"
    assert err_res.actions_taken[0].tool == "confirm"
    assert err_res.actions_taken[0].success is False
    assert err_res.actions_taken[1].tool == "borrow_money"
    assert err_res.actions_taken[1].success is False
    assert err_res.actions_taken[1].result["blocked"] is True


def test_build_provider_factory(tmp_path: Path) -> None:
    mem_provider = build_provider(MunimConfig(ledger_provider="memory"), initial_users=["Naman"])
    assert isinstance(mem_provider, InMemoryLedgerProvider)

    yaml_path = _write_yaml(tmp_path)
    http_provider = build_provider(
        MunimConfig(ledger_provider="http", ledger_api_config_path=str(yaml_path))
    )
    assert isinstance(http_provider, HttpLedgerProvider)
    http_provider.close()


def test_mock_ledger_server_smoke(tmp_path: Path) -> None:
    examples_dir = Path(__file__).resolve().parent.parent / "examples"
    sys.path.insert(0, str(examples_dir))
    try:
        from mock_ledger_server import make_handler
    finally:
        sys.path.pop(0)

    handler_cls = make_handler(
        InMemoryLedgerProvider(
            initial_users=["Naman"],
            confirm_handler=lambda q, opts, r: "Vikram",
        )
    )

    def in_process_transport(request: httpx.Request) -> httpx.Response:
        raw_target = request.url.raw_path.decode("ascii")
        wfile = io.BytesIO()
        handler = handler_cls.__new__(handler_cls)
        handler.path = raw_target
        handler.headers = request.headers
        handler.rfile = io.BytesIO(request.content)
        handler.wfile = wfile
        handler.request_version = "HTTP/1.1"
        handler.requestline = f"{request.method} {raw_target} HTTP/1.1"
        handler.client_address = ("127.0.0.1", 0)

        status_holder: dict[str, int] = {"code": 200}

        def send_response(code: int, message: str | None = None) -> None:
            status_holder["code"] = code

        handler.send_response = send_response  # type: ignore[method-assign]
        handler.send_header = lambda k, v: None  # type: ignore[method-assign]
        handler.end_headers = lambda: None  # type: ignore[method-assign]

        if request.method == "GET":
            handler.do_GET()
        elif request.method == "POST":
            handler.do_POST()
        else:
            raise AssertionError(f"Unsupported method {request.method}")

        return httpx.Response(status_holder["code"], content=wfile.getvalue())

    cfg = LedgerApiConfig.from_yaml(_write_yaml(tmp_path))
    client = httpx.Client(transport=httpx.MockTransport(in_process_transport), base_url=cfg.base_url)
    with HttpLedgerProvider(cfg, client=client) as provider:
        created = provider.create_user("Vikram")
        assert created.created is True

        confirmed = provider.confirm("Create Vikram?", ["Vikram", "Cancel"], reason="new_user")
        assert confirmed.confirmed is True
        assert confirmed.selected_option == "Vikram"

        txn = provider.borrow_money("Vikram", 250, reason="lunch")
        assert txn.balance_after == 250.0

        bal = provider.get_balance(["Vikram"])
        assert bal.balances[0].balance == 250.0

        recs = provider.get_record(["Vikram"])
        assert recs.count == 1

        with pytest.raises(KeyError):
            provider.borrow_money("DoesNotExist", 10)
