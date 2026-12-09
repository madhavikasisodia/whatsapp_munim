"""Tests for centralized MunimConfig, STTConfig, ApiConfig, LLM options, and custom provider loading."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient
from langchain_core.messages import AIMessage
import pytest

from tests.fakes import FakeToolCallingChatModel
from munim_agent import (
    InMemoryLedgerProvider,
    MunimConfig,
    MunimService,
    STTConfig,
    TranscriptionResult,
    build_chat_model,
    build_provider,
)
from munim_api import ApiConfig, create_app


def test_munim_config_from_env_and_optional_fields(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty_env = tmp_path / "empty.env"
    empty_env.write_text("", encoding="utf-8")

    for var in (
        "MUNIM_PROVIDER",
        "MUNIM_MODEL",
        "MUNIM_LLM_MAX_RETRIES",
        "MUNIM_LLM_THINKING_BUDGET",
        "MUNIM_LEDGER_PROVIDER",
        "MUNIM_LEDGER_PROVIDER_CLASS",
        "MUNIM_INITIAL_USERS",
    ):
        monkeypatch.delenv(var, raising=False)

    defaults = MunimConfig.from_env(dotenv_path=str(empty_env))
    assert defaults.llm_max_retries is None
    assert defaults.llm_thinking_budget is None
    assert defaults.ledger_provider == "memory"
    assert defaults.ledger_provider_class is None
    assert defaults.initial_users == []

    monkeypatch.setenv("MUNIM_PROVIDER", "google_genai")
    monkeypatch.setenv("MUNIM_MODEL", "gemini-2.5-flash")
    monkeypatch.setenv("MUNIM_LLM_MAX_RETRIES", "2")
    monkeypatch.setenv("MUNIM_LLM_THINKING_BUDGET", "0")
    monkeypatch.setenv("MUNIM_LEDGER_PROVIDER", "custom")
    monkeypatch.setenv("MUNIM_LEDGER_PROVIDER_CLASS", "munim_agent.provider:InMemoryLedgerProvider")
    monkeypatch.setenv("MUNIM_INITIAL_USERS", "Naman, Raman , Priya")

    loaded = MunimConfig.from_env(dotenv_path=str(empty_env))
    assert loaded.provider == "google_genai"
    assert loaded.model_name == "gemini-2.5-flash"
    assert loaded.llm_max_retries == 2
    assert loaded.llm_thinking_budget == 0
    assert loaded.ledger_provider == "custom"
    assert loaded.ledger_provider_class == "munim_agent.provider:InMemoryLedgerProvider"
    assert loaded.initial_users == ["Naman", "Raman", "Priya"]

    monkeypatch.setenv("MUNIM_LLM_MAX_RETRIES", "  ")
    monkeypatch.setenv("MUNIM_LLM_THINKING_BUDGET", "")
    blank_opts = MunimConfig.from_env(dotenv_path=str(empty_env))
    assert blank_opts.llm_max_retries is None
    assert blank_opts.llm_thinking_budget is None


def test_stt_and_api_config_from_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty_env = tmp_path / "empty.env"
    empty_env.write_text("", encoding="utf-8")

    monkeypatch.setenv("MUNIM_STT_DEFAULT_LANG", "hi")
    monkeypatch.setenv("MUNIM_STT_PRELOAD", "true")
    stt_cfg = STTConfig.from_env(dotenv_path=str(empty_env))
    assert stt_cfg.default_lang == "hi"
    assert stt_cfg.preload is True

    monkeypatch.setenv("MUNIM_API_HOST", "127.0.0.1")
    monkeypatch.setenv("MUNIM_API_PORT", "9001")
    monkeypatch.setenv("MUNIM_MAX_AUDIO_MB", "10")
    monkeypatch.setenv("MUNIM_API_RELOAD", "true")
    monkeypatch.setenv("MUNIM_API_LOG_LEVEL", "DEBUG")
    monkeypatch.setenv("MUNIM_API_CORS_ORIGINS", "http://localhost:3000, https://app.example.com")
    api_cfg = ApiConfig.from_env(dotenv_path=str(empty_env))
    assert api_cfg.host == "127.0.0.1"
    assert api_cfg.port == 9001
    assert api_cfg.max_audio_mb == 10
    assert api_cfg.reload is True
    assert api_cfg.log_level == "debug"
    assert api_cfg.cors_origins == ["http://localhost:3000", "https://app.example.com"]


def test_build_provider_custom_and_initial_users() -> None:
    mem = build_provider(MunimConfig(ledger_provider="memory", initial_users=["Naman", "Raman"]))
    assert isinstance(mem, InMemoryLedgerProvider)
    assert mem.user_exists("Naman").status == "exact_match"

    custom = build_provider(
        MunimConfig(
            ledger_provider="custom",
            ledger_provider_class="munim_agent.provider:InMemoryLedgerProvider",
        )
    )
    assert isinstance(custom, InMemoryLedgerProvider)

    with pytest.raises(ValueError, match="MUNIM_LEDGER_PROVIDER_CLASS"):
        build_provider(MunimConfig(ledger_provider="custom", ledger_provider_class=None))


def test_build_chat_model_forwards_gemini_options(monkeypatch: pytest.MonkeyPatch) -> None:
    captured: dict[str, Any] = {}

    def fake_init_chat_model(**kwargs: Any) -> str:
        captured.update(kwargs)
        return "fake-model"  # type: ignore[return-value]

    monkeypatch.setattr("munim_agent.llm.init_chat_model", fake_init_chat_model)

    cfg = MunimConfig(
        provider="google_genai",
        model_name="gemini-2.5-flash",
        temperature=0.0,
        llm_max_retries=2,
        llm_thinking_budget=0,
    )
    result = build_chat_model(cfg)
    assert result == "fake-model"
    assert captured == {
        "model": "gemini-2.5-flash",
        "model_provider": "google_genai",
        "temperature": 0.0,
        "max_retries": 2,
        "thinking_budget": 0,
    }

    captured.clear()
    cfg_v3 = MunimConfig(
        provider="google_genai",
        model_name="gemini-3.5-flash-lite",
        temperature=0.0,
        llm_max_retries=2,
        llm_thinking_level="minimal",
    )
    build_chat_model(cfg_v3)
    assert captured == {
        "model": "gemini-3.5-flash-lite",
        "model_provider": "google_genai",
        "temperature": 0.0,
        "max_retries": 2,
        "thinking_config": {"thinking_level": "minimal"},
    }


def test_api_uses_stt_default_lang_when_omitted() -> None:
    seen_langs: list[str | None] = []

    class RecordingTranscriber:
        is_loaded = True

        def warmup(self) -> None:
            return None

        def transcribe(self, audio_path: str | Path, lang: str | None = None) -> TranscriptionResult:
            raise NotImplementedError

        def transcribe_bytes(
            self, data: bytes, filename: str = "audio.ogg", lang: str | None = None
        ) -> TranscriptionResult:
            seen_langs.append(lang)
            return TranscriptionResult(
                transcript="ok",
                confidence=0.9,
                word_confidence=0.9,
                segment_confidence=0.9,
                duration_sec=1.0,
            )

    service = MunimService(
        config=MunimConfig(),
        stt_config=STTConfig(default_lang="hi"),
        provider=InMemoryLedgerProvider(),
        model=FakeToolCallingChatModel(responses=[AIMessage(content="ok")]),
        transcriber=RecordingTranscriber(),
    )
    app = create_app(service=service, api_config=ApiConfig())
    with TestClient(app) as client:
        resp = client.post(
            "/v1/audio/transcribe",
            files={"file": ("note.ogg", b"bytes", "audio/ogg")},
        )
        assert resp.status_code == 200
        assert seen_langs == ["hi"]
