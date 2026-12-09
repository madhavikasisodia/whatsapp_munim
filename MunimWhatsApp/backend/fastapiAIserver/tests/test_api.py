"""Integration tests for MunimService and the FastAPI wrapper (munim_api)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage

from tests.fakes import FakeToolCallingChatModel, outcome_call, tool_call
from munim_agent import (
    InMemoryLedgerProvider,
    MunimConfig,
    MunimService,
    STTConfig,
    STTError,
    ShakyWord,
    TranscriptionResult,
)
from munim_api import create_app


class FakeTranscriber:
    """Deterministic fake Transcriber for FastAPI tests."""

    def __init__(self, result: TranscriptionResult | Exception) -> None:
        self._result = result
        self.calls: list[dict[str, Any]] = []
        self._loaded = False

    @property
    def is_loaded(self) -> bool:
        return self._loaded

    def warmup(self) -> None:
        self._loaded = True

    def transcribe(self, audio_path: str | Path, lang: str | None = None) -> TranscriptionResult:
        if isinstance(self._result, Exception):
            raise self._result
        return self._result

    def transcribe_bytes(
        self,
        data: bytes,
        filename: str = "audio.ogg",
        lang: str | None = None,
    ) -> TranscriptionResult:
        self.calls.append({"size": len(data), "filename": filename, "lang": lang})
        if isinstance(self._result, Exception):
            raise self._result
        return self._result


def test_api_health_and_text_process_with_shaky_words() -> None:
    provider = InMemoryLedgerProvider(
        initial_users=["Naman", "Raman"],
        confirm_handler=lambda q, opts, r: "Raman",
    )
    model = FakeToolCallingChatModel(
        responses=[
            # Call 1: high confidence borrow
            AIMessage(content="", tool_calls=[tool_call("c1", "user_exists", {"name": "Naman"})]),
            AIMessage(content="", tool_calls=[tool_call("c2", "borrow_money", {"name": "Naman", "amount": 100})]),
            AIMessage(content="", tool_calls=[outcome_call("c3", "completed", "borrow_money", "Added 100.")]),
            # Call 2: overall confidence 0.85 (>= 0.75), but shaky word triggers low-confidence guard!
            AIMessage(content="", tool_calls=[tool_call("c4", "borrow_money", {"name": "Naman", "amount": 500})]),
            AIMessage(
                content="",
                tool_calls=[
                    tool_call(
                        "c5",
                        "confirm",
                        {
                            "question": "Naman ya Raman?",
                            "options": ["Naman", "Raman", "Cancel"],
                            "reason": "low_confidence",
                        },
                    )
                ],
            ),
            AIMessage(content="", tool_calls=[tool_call("c6", "borrow_money", {"name": "Raman", "amount": 500})]),
            AIMessage(content="", tool_calls=[outcome_call("c7", "completed", "borrow_money", "Added 500 to Raman.")]),
        ]
    )
    transcriber = FakeTranscriber(
        TranscriptionResult(
            transcript="ok",
            confidence=0.9,
            word_confidence=0.9,
            segment_confidence=0.9,
            duration_sec=1.0,
        )
    )
    service = MunimService(
        config=MunimConfig(),
        stt_config=STTConfig(preload=True),
        provider=provider,
        model=model,
        transcriber=transcriber,
    )
    app = create_app(service=service, max_audio_mb=1)

    with TestClient(app) as client:
        health = client.get("/health")
        assert health.status_code == 200
        h_json = health.json()
        assert h_json["status"] == "ok"
        assert h_json["stt_loaded"] is True
        assert h_json["ledger_provider"] == "memory"

        r1 = client.post("/v1/text/process", json={"text": "add 100 rs to Naman", "confidence": 0.95})
        assert r1.status_code == 200
        assert r1.json()["data"]["transaction"]["balance_after"] == 100.0

        r2 = client.post(
            "/v1/text/process",
            json={
                "text": "add 500 rs to naman",
                "confidence": 0.85,
                "low_confidence_words": [["naman", 0.35]],
            },
        )
        assert r2.status_code == 200
        body2 = r2.json()
        assert body2["input"]["confidence_level"] == "low"
        assert body2["input"]["low_confidence_words"] == [["naman", 0.35]]
        assert body2["actions_taken"][0]["success"] is False
        assert body2["actions_taken"][0]["result"]["blocked"] is True
        assert body2["data"]["transaction"]["name"] == "Raman"
        assert body2["data"]["transaction"]["balance_after"] == 500.0


def test_api_audio_transcribe_and_process_end_to_end(caplog) -> None:
    provider = InMemoryLedgerProvider(
        initial_users=["Naman", "Raman"],
        confirm_handler=lambda q, opts, r: "Raman",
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
            AIMessage(content="", tool_calls=[outcome_call("c4", "completed", "borrow_money", "Raman +500")]),
        ]
    )
    stt_res = TranscriptionResult(
        transcript="naman ko 500 diye",
        confidence=0.55,
        word_confidence=0.52,
        segment_confidence=0.58,
        duration_sec=2.1,
        language="hi",
        language_prob=0.92,
        low_confidence_words=[ShakyWord(word="naman", probability=0.42)],
    )
    transcriber = FakeTranscriber(stt_res)
    service = MunimService(provider=provider, model=model, transcriber=transcriber)
    app = create_app(service=service, max_audio_mb=1)

    with caplog.at_level("INFO", logger="munim_api"), TestClient(app) as client:
        t_resp = client.post(
            "/v1/audio/transcribe",
            files={"file": ("note.ogg", b"ogg-bytes", "audio/ogg")},
            data={"lang": "hi"},
        )
        assert t_resp.status_code == 200
        assert "Received audio file 'note.ogg' (9 bytes, lang=hi)" in caplog.text
        assert t_resp.json()["transcript"] == "naman ko 500 diye"
        assert transcriber.calls[0]["lang"] == "hi"

        p_resp = client.post(
            "/v1/audio/process",
            files={"file": ("note.ogg", b"ogg-bytes", "audio/ogg")},
            data={"lang": "hi"},
        )
        assert p_resp.status_code == 200
        payload = p_resp.json()
        assert payload["transcription"]["confidence"] == 0.55
        assert payload["result"]["status"] == "completed"
        assert payload["result"]["input"]["low_confidence_words"] == [["naman", 0.42]]
        assert payload["result"]["data"]["transaction"]["name"] == "Raman"
        assert payload["result"]["data"]["transaction"]["balance_after"] == 500.0


def test_api_audio_validation_silence_stt_error_and_resume() -> None:
    # 1. Empty transcript short-circuits without invoking LLM
    silent_transcriber = FakeTranscriber(
        TranscriptionResult(
            transcript="",
            confidence=0.0,
            word_confidence=0.0,
            segment_confidence=0.0,
            duration_sec=1.0,
        )
    )
    silent_service = MunimService(
        provider=InMemoryLedgerProvider(),
        model=FakeToolCallingChatModel(responses=[]),
        transcriber=silent_transcriber,
    )
    with TestClient(create_app(service=silent_service, max_audio_mb=1)) as client:
        empty_file = client.post(
            "/v1/audio/process",
            files={"file": ("empty.ogg", b"", "audio/ogg")},
        )
        assert empty_file.status_code == 400

        too_big = client.post(
            "/v1/audio/process",
            files={"file": ("big.ogg", b"x" * (1024 * 1024 + 10), "audio/ogg")},
        )
        assert too_big.status_code == 413

        silent = client.post(
            "/v1/audio/process",
            files={"file": ("silent.ogg", b"silence", "audio/ogg")},
        )
        assert silent.status_code == 200
        assert silent.json()["result"]["status"] == "error"
        assert silent.json()["result"]["error"] == "empty_transcript"

    # 2. STTError maps to HTTP 500
    err_service = MunimService(
        provider=InMemoryLedgerProvider(),
        model=FakeToolCallingChatModel(responses=[]),
        transcriber=FakeTranscriber(STTError("Whisper crashed")),
    )
    with TestClient(create_app(service=err_service)) as client:
        resp = client.post(
            "/v1/audio/transcribe",
            files={"file": ("bad.ogg", b"123", "audio/ogg")},
        )
        assert resp.status_code == 500
        assert "Whisper crashed" in resp.json()["detail"]

    # 3. Interrupt + /v1/threads/{thread_id}/resume when confirm_handler=None
    interrupt_provider = InMemoryLedgerProvider(initial_users=["Naman", "Raman"])
    interrupt_model = FakeToolCallingChatModel(
        responses=[
            AIMessage(content="", tool_calls=[tool_call("c1", "user_exists", {"name": "naman"})]),
            AIMessage(
                content="",
                tool_calls=[
                    tool_call(
                        "c2",
                        "confirm",
                        {"question": "Naman or Raman?", "options": ["Naman", "Raman", "Cancel"], "reason": "low_confidence"},
                    )
                ],
            ),
            AIMessage(content="", tool_calls=[tool_call("c3", "borrow_money", {"name": "Raman", "amount": 250})]),
            AIMessage(content="", tool_calls=[outcome_call("c4", "completed", "borrow_money", "Done")]),
        ]
    )
    interrupt_service = MunimService(
        provider=interrupt_provider,
        model=interrupt_model,
        transcriber=silent_transcriber,
    )
    with TestClient(create_app(service=interrupt_service)) as client:
        paused = client.post(
            "/v1/text/process",
            json={"text": "add 250 rs to naman", "confidence": 0.5, "thread_id": "t-api-1"},
        )
        assert paused.status_code == 200
        assert paused.json()["status"] == "needs_confirmation"

        resumed = client.post("/v1/threads/t-api-1/resume", json={"selection": "Raman"})
        assert resumed.status_code == 200
        assert resumed.json()["status"] == "completed"
        assert resumed.json()["data"]["transaction"]["name"] == "Raman"
        assert resumed.json()["data"]["transaction"]["balance_after"] == 250.0
