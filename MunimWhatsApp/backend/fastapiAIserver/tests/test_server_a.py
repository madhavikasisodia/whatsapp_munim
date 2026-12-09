"""Unit and end-to-end tests for ServerALedgerProvider and async Server B voice/callback endpoints."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage
import pytest

from munim_agent import (
    LedgerProviderError,
    MunimConfig,
    MunimService,
    STTConfig,
    ServerAApiConfig,
    ServerALedgerProvider,
    ServerARequestContext,
    ShakyWord,
    TranscriptionResult,
    build_provider,
    paise_to_rupees,
    rupees_to_paise_str,
    server_a_request_context,
)
from munim_api import ApiConfig, create_app
from tests.fakes import FakeToolCallingChatModel, outcome_call, tool_call


class _FakeVoiceTranscriber:
    is_loaded = True

    def __init__(self, result: TranscriptionResult) -> None:
        self._result = result

    def warmup(self) -> None:
        return None

    def transcribe(self, audio_path: str | Path, lang: str | None = None) -> TranscriptionResult:
        return self._result

    def transcribe_bytes(
        self,
        data: bytes,
        filename: str = "audio.ogg",
        lang: str | None = None,
    ) -> TranscriptionResult:
        return self._result


def _write_server_a_yaml(tmp_path: Path) -> Path:
    yaml_path = tmp_path / "server_a_api.yaml"
    yaml_path.write_text(
        """
base_url: "http://server-a.test"
timeout_seconds: 10
confirmation_ttl_seconds: 300
headers:
  X-Internal-API-Key: "${INTERNAL_API_KEY}"
endpoints:
  user_exists:     { method: GET,  path: "/api/internal/users/exists" }
  create_user:     { method: POST, path: "/api/internal/users" }
  borrow_money:    { method: POST, path: "/api/internal/transactions/borrow" }
  return_money:    { method: POST, path: "/api/internal/transactions/return" }
  get_record:      { method: GET,  path: "/api/internal/records" }
  get_balance:     { method: GET,  path: "/api/internal/balances" }
  confirm:         { method: POST, path: "/api/internal/confirm", timeout_seconds: 30 }
  result_callback: { method: POST, path: "/api/internal/server-b/results", timeout_seconds: 15 }
""",
        encoding="utf-8",
    )
    return yaml_path


def test_paise_conversions() -> None:
    assert rupees_to_paise_str(500) == "50000"
    assert rupees_to_paise_str(12.34) == "1234"
    assert rupees_to_paise_str(0.01) == "1"
    with pytest.raises(ValueError):
        rupees_to_paise_str(0)
    with pytest.raises(ValueError):
        rupees_to_paise_str(-10)

    assert paise_to_rupees("50000") == 500.0
    assert paise_to_rupees("-15050") == -150.5
    assert paise_to_rupees(None) == 0.0


def test_server_a_provider_operations_and_callback_retries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("INTERNAL_API_KEY", "secret-internal-key")
    cfg = ServerAApiConfig.from_yaml(_write_server_a_yaml(tmp_path))
    seen: list[tuple[str, str, dict[str, Any] | None]] = []
    callback_attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal callback_attempts
        assert request.headers["X-Internal-API-Key"] == "secret-internal-key"
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        seen.append((request.method, path, body))

        if path == "/api/internal/users/exists":
            return httpx.Response(
                200,
                json={
                    "name": "naman",
                    "status": "exact_match",
                    "matches": [{"name": "Naman", "score": 1.0}, {"name": "Raman", "score": 0.8}],
                    "needs_confirmation": False,
                },
            )
        if path == "/api/internal/users":
            return httpx.Response(201, json={"user": {"id": "u1", "name": "Vikram"}, "created": True})
        if path == "/api/internal/transactions/borrow":
            assert body is not None
            assert body["amount_paise"] == "50000"
            assert body["whatsapp_message_id"] == "wamid-test-1"
            return httpx.Response(
                201,
                json={
                    "transaction": {
                        "id": "txn-1",
                        "contact_name": "Naman",
                        "amount_paise": "50000",
                        "reason": "chai",
                        "created_at": "2026-12-09T16:00:00Z",
                    },
                    "duplicate": False,
                },
            )
        if path == "/api/internal/transactions/return":
            assert body is not None
            assert body["amount_paise"] == "20000"
            return httpx.Response(
                201,
                json={
                    "transaction": {
                        "id": "txn-2",
                        "contact_name": "Naman",
                        "amount_paise": "20000",
                        "balance_after_paise": "30000",
                        "created_at": "2026-12-09T16:05:00Z",
                    },
                    "duplicate": False,
                },
            )
        if path == "/api/internal/records":
            assert request.url.params.get_list("names") == ["Naman"]
            return httpx.Response(
                200,
                json={
                    "records": [
                        {
                            "id": "txn-1",
                            "customer_name": "Naman",
                            "type": "borrow",
                            "amount_paise": "50000",
                            "reason": "chai",
                            "created_at": "2026-12-09T16:00:00Z",
                            "whatsapp_message_id": "wamid-test-1",
                        }
                    ]
                },
            )
        if path == "/api/internal/balances":
            return httpx.Response(
                200,
                json={"balances": [{"customer_name": "Naman", "balance_paise": "50000"}]},
            )
        if path == "/api/internal/server-b/results":
            callback_attempts += 1
            if callback_attempts == 1:
                return httpx.Response(500, json={"error": "temporary"})
            return httpx.Response(200, json={"recorded": True})
        raise AssertionError(f"Unexpected {request.method} {path}")

    client = httpx.Client(
        transport=httpx.MockTransport(handler),
        base_url=cfg.base_url,
        headers=cfg.headers,
    )
    provider = ServerALedgerProvider(api_config=cfg, client=client, retry_delay=0.0)

    assert provider.user_exists("naman").status == "exact_match"
    created = provider.create_user("Vikram")
    assert created.created is True
    assert created.name == "Vikram"

    with server_a_request_context(
        ServerARequestContext(correlation_id="corr-1", whatsapp_message_id="wamid-test-1")
    ):
        borrow_txn = provider.borrow_money("Naman", 500, reason="chai")
        assert borrow_txn.amount == 500.0
        assert borrow_txn.balance_after == 500.0  # populated via follow-up get_balance

        ret_txn = provider.return_money("Naman", 200)
        assert ret_txn.amount == 200.0
        assert ret_txn.balance_after == 300.0

    recs = provider.get_record(names=["Naman"])
    assert recs.count == 1
    assert recs.records[0].amount == 500.0

    bals = provider.get_balance()
    assert bals.total_balance == 500.0
    assert bals.balances[0].direction == "owes_you"

    cb = provider.send_result_callback(
        {
            "success": True,
            "correlationId": "corr-1",
            "voiceNoteId": "vn-1",
            "status": "processed",
            "transcript": "test",
            "replyText": "ok",
        },
        max_retries=3,
    )
    assert cb == {"recorded": True}
    assert callback_attempts == 2

    # Factory test
    built = build_provider(
        MunimConfig(ledger_provider="server_a", ledger_api_config_path=str(_write_server_a_yaml(tmp_path)))
    )
    assert isinstance(built, ServerALedgerProvider)
    built.close()

    # Non-retryable 400 fails immediately without retrying
    bad_provider = ServerALedgerProvider(
        api_config=cfg,
        client=httpx.Client(
            transport=httpx.MockTransport(lambda r: httpx.Response(400, json={"detail": "bad payload"})),
            base_url=cfg.base_url,
            headers=cfg.headers,
        ),
        retry_delay=0.0,
    )
    with pytest.raises(LedgerProviderError, match="HTTP 400"):
        bad_provider.send_result_callback({"success": False}, max_retries=3)


def test_async_voice_endpoint_high_confidence_and_dedup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("INTERNAL_API_KEY", "int-key")
    cfg = ServerAApiConfig.from_yaml(_write_server_a_yaml(tmp_path))

    borrow_bodies: list[dict[str, Any]] = []
    callbacks: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        if path == "/api/internal/users/exists":
            return httpx.Response(
                200,
                json={"name": "Naman", "status": "exact_match", "matches": [{"name": "Naman", "score": 1.0}]},
            )
        if path == "/api/internal/transactions/borrow":
            assert body is not None
            borrow_bodies.append(body)
            return httpx.Response(
                201,
                json={
                    "transaction": {
                        "id": "txn-101",
                        "contact_name": "Naman",
                        "amount_paise": "50000",
                        "balance_after_paise": "50000",
                        "created_at": "2026-12-09T16:10:00Z",
                    },
                    "duplicate": False,
                },
            )
        if path == "/api/internal/server-b/results":
            assert body is not None
            callbacks.append(body)
            return httpx.Response(200, json={"ok": True})
        raise AssertionError(f"Unexpected {path}")

    provider = ServerALedgerProvider(
        api_config=cfg,
        client=httpx.Client(
            transport=httpx.MockTransport(handler),
            base_url=cfg.base_url,
            headers=cfg.headers,
        ),
        retry_delay=0.0,
    )
    model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[tool_call("c1", "user_exists", {"name": "Naman"})]),
            AIMessage(content="", tool_calls=[tool_call("c2", "borrow_money", {"name": "Naman", "amount": 500})]),
            AIMessage(
                content="",
                tool_calls=[outcome_call("c3", "completed", "borrow_money", "Naman ke khate me 500 rupaye jod diye.")],
            ),
        ]
    )
    transcriber = _FakeVoiceTranscriber(
        TranscriptionResult(
            transcript="Naman ko 500 rupaye diye",
            confidence=0.92,
            word_confidence=0.92,
            segment_confidence=0.92,
            duration_sec=2.0,
        )
    )
    service = MunimService(
        config=MunimConfig(),
        stt_config=STTConfig(default_lang="hi"),
        provider=provider,
        model=model,
        transcriber=transcriber,
    )
    app = create_app(service=service, api_config=ApiConfig(api_key="b-secret", worker_threads=1))

    meta_payload = {
        "correlationId": "a1b2c3d4-e5f6-7890-abcd-123456789012",
        "voiceNoteId": "b2c3d4e5-f6a7-8901-bcde-234567890123",
        "whatsappMessageId": "wamid-101",
        "senderNumber": "919876543210",
        "messageTimestamp": "2026-12-09T16:09:00Z",
        "mimeType": "audio/ogg",
    }

    with TestClient(app) as client:
        # Missing API key rejected
        unauth = client.post(
            "/v1/voice",
            files={
                "audio": ("note.ogg", b"ogg-bytes", "audio/ogg"),
                "metadata": ("metadata.json", json.dumps(meta_payload), "application/json"),
            },
        )
        assert unauth.status_code == 401

        # Valid request (metadata uploaded as application/json Blob)
        accepted = client.post(
            "/v1/voice",
            headers={"X-API-Key": "b-secret"},
            files={
                "audio": ("note.ogg", b"ogg-bytes", "audio/ogg"),
                "metadata": ("metadata.json", json.dumps(meta_payload), "application/json"),
            },
        )
        assert accepted.status_code == 202
        assert accepted.json()["duplicate"] is False

        job = app.state.job_manager.wait_for_job(meta_payload["correlationId"], timeout=5.0)
        assert job is not None
        assert job.status == "completed"
        assert job.callback_delivered is True

        # Duplicate correlationId returns duplicate=True without spawning a second run
        dup = client.post(
            "/v1/voice",
            headers={"X-API-Key": "b-secret"},
            files={
                "audio": ("note.ogg", b"ogg-bytes", "audio/ogg"),
                "metadata": ("metadata.json", json.dumps(meta_payload), "application/json"),
            },
        )
        assert dup.status_code == 202
        assert dup.json()["duplicate"] is True

    assert len(borrow_bodies) == 1
    assert borrow_bodies[0]["amount_paise"] == "50000"
    assert borrow_bodies[0]["whatsapp_message_id"] == "wamid-101"
    assert len(callbacks) == 1
    assert callbacks[0] == {
        "success": True,
        "correlationId": meta_payload["correlationId"],
        "voiceNoteId": meta_payload["voiceNoteId"],
        "status": "processed",
        "transcript": "Naman ko 500 rupaye diye",
        "replyText": "Naman ke khate me 500 rupaye jod diye.",
    }


def test_async_voice_confirmation_round_trip_no_duplicate_confirm(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("INTERNAL_API_KEY", "int-key")
    cfg = ServerAApiConfig.from_yaml(_write_server_a_yaml(tmp_path))

    confirm_calls: list[dict[str, Any]] = []
    borrow_calls: list[dict[str, Any]] = []
    callbacks: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        if path == "/api/internal/users/exists":
            return httpx.Response(
                200,
                json={
                    "name": "naman",
                    "status": "exact_match",
                    "matches": [{"name": "Naman", "score": 1.0}, {"name": "Raman", "score": 0.8}],
                },
            )
        if path == "/api/internal/confirm":
            assert body is not None
            confirm_calls.append(body)
            return httpx.Response(
                202,
                json={
                    "confirmation_id": "conf-999",
                    "status": "pending",
                    "expires_at": "2026-12-09T16:25:00Z",
                },
            )
        if path == "/api/internal/transactions/borrow":
            assert body is not None
            borrow_calls.append(body)
            return httpx.Response(
                201,
                json={
                    "transaction": {
                        "id": "txn-202",
                        "contact_name": "Raman",
                        "amount_paise": "50000",
                        "balance_after_paise": "50000",
                        "created_at": "2026-12-09T16:15:00Z",
                    },
                    "duplicate": False,
                },
            )
        if path == "/api/internal/server-b/results":
            assert body is not None
            callbacks.append(body)
            return httpx.Response(200, json={"ok": True})
        raise AssertionError(f"Unexpected {path}")

    provider = ServerALedgerProvider(
        api_config=cfg,
        client=httpx.Client(
            transport=httpx.MockTransport(handler),
            base_url=cfg.base_url,
            headers=cfg.headers,
        ),
        retry_delay=0.0,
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
            AIMessage(content="", tool_calls=[tool_call("c3", "borrow_money", {"name": "Raman", "amount": 500})]),
            AIMessage(
                content="",
                tool_calls=[outcome_call("c4", "completed", "borrow_money", "Raman ke khate me 500 rupaye jod diye.")],
            ),
        ]
    )
    transcriber = _FakeVoiceTranscriber(
        TranscriptionResult(
            transcript="naman ko 500 rupaye diye",
            confidence=0.58,
            word_confidence=0.55,
            segment_confidence=0.61,
            duration_sec=2.0,
            low_confidence_words=[ShakyWord(word="naman", probability=0.41)],
        )
    )
    service = MunimService(
        config=MunimConfig(),
        stt_config=STTConfig(default_lang="hi"),
        provider=provider,
        model=model,
        transcriber=transcriber,
    )
    app = create_app(service=service, api_config=ApiConfig(worker_threads=1))

    corr_id = "11111111-2222-3333-4444-555555555555"
    meta_payload = {
        "correlationId": corr_id,
        "voiceNoteId": "66666666-7777-8888-9999-000000000000",
        "whatsappMessageId": "wamid-202",
    }

    with TestClient(app) as client:
        # Pass metadata as plain string form field
        accepted = client.post(
            "/v1/voice",
            files={"audio": ("note.ogg", b"ogg-bytes", "audio/ogg")},
            data={"metadata": json.dumps(meta_payload)},
        )
        assert accepted.status_code == 202

        paused_job = app.state.job_manager.wait_for_job(corr_id, timeout=5.0)
        assert paused_job is not None
        assert paused_job.status == "awaiting_confirmation"
        assert paused_job.confirmation_id == "conf-999"
        assert paused_job.callback_delivered is False
        assert len(confirm_calls) == 1
        assert confirm_calls[0]["request_id"] == corr_id
        assert len(callbacks) == 0

        # Check job status endpoint
        status_resp = client.get(f"/v1/jobs/{corr_id}")
        assert status_resp.status_code == 200
        assert status_resp.json()["status"] == "awaiting_confirmation"

        # Forward owner's WhatsApp confirmation decision
        resume_resp = client.post(
            "/v1/confirmations/callback",
            json={
                "confirmation_id": "conf-999",
                "request_id": corr_id,
                "status": "confirmed",
                "selected_option": "Raman",
            },
        )
        assert resume_resp.status_code == 202

        done_job = app.state.job_manager.wait_for_job(corr_id, timeout=5.0)
        assert done_job is not None
        assert done_job.status == "completed"
        assert done_job.callback_delivered is True

    # Confirm was NOT called twice on resume, and borrow received confirmation_id + whatsapp_message_id
    assert len(confirm_calls) == 1
    assert len(borrow_calls) == 1
    assert borrow_calls[0]["name"] == "Raman"
    assert borrow_calls[0]["amount_paise"] == "50000"
    assert borrow_calls[0]["whatsapp_message_id"] == "wamid-202"
    assert borrow_calls[0]["confirmation_id"] == "conf-999"
    assert len(callbacks) == 1
    assert callbacks[0]["success"] is True
    assert callbacks[0]["status"] == "processed"
    assert callbacks[0]["replyText"] == "Raman ke khate me 500 rupaye jod diye."


def test_voice_silent_audio_sends_failure_callback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("INTERNAL_API_KEY", "int-key")
    cfg = ServerAApiConfig.from_yaml(_write_server_a_yaml(tmp_path))
    callbacks: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/internal/server-b/results":
            callbacks.append(json.loads(request.content))
            return httpx.Response(200, json={"ok": True})
        raise AssertionError(f"Unexpected {request.url.path}")

    provider = ServerALedgerProvider(
        api_config=cfg,
        client=httpx.Client(
            transport=httpx.MockTransport(handler),
            base_url=cfg.base_url,
            headers=cfg.headers,
        ),
        retry_delay=0.0,
    )
    service = MunimService(
        config=MunimConfig(),
        stt_config=STTConfig(),
        provider=provider,
        model=FakeToolCallingChatModel(responses=[]),
        transcriber=_FakeVoiceTranscriber(
            TranscriptionResult(
                transcript="",
                confidence=0.0,
                word_confidence=0.0,
                segment_confidence=0.0,
                duration_sec=1.0,
            )
        ),
    )
    app = create_app(service=service, api_config=ApiConfig(worker_threads=1))
    meta_payload = {
        "correlationId": "corr-silent-1",
        "voiceNoteId": "vn-silent-1",
        "whatsappMessageId": "wamid-silent-1",
    }

    with TestClient(app) as client:
        resp = client.post(
            "/v1/voice",
            files={"audio": ("silent.ogg", b"ogg-bytes", "audio/ogg")},
            data={"metadata": json.dumps(meta_payload)},
        )
        assert resp.status_code == 202
        job = app.state.job_manager.wait_for_job("corr-silent-1", timeout=5.0)
        assert job is not None
        assert job.status == "failed"
        assert job.callback_delivered is True

    assert len(callbacks) == 1
    assert callbacks[0]["success"] is False
    assert callbacks[0]["status"] == "failed"
    assert callbacks[0]["correlationId"] == "corr-silent-1"
