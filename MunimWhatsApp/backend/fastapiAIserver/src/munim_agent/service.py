"""High-level MunimService facade combining STT transcription and MunimAgent."""

from __future__ import annotations

import uuid
from pathlib import Path
from typing import Any

from langchain_core.language_models.chat_models import BaseChatModel

from munim_agent.agent import MunimAgent
from munim_agent.config import MunimConfig
from munim_agent.factory import build_provider
from munim_agent.provider import ConfirmHandler, LedgerProvider
from munim_agent.schemas import AgentResponse, InputMetadata
from munim_agent.stt import STTConfig, Transcriber, TranscriptionResult, WhisperTranscriber


class MunimService:
    """Unified library facade orchestrating Whisper STT, LedgerProvider, and MunimAgent."""

    def __init__(
        self,
        config: MunimConfig | None = None,
        stt_config: STTConfig | None = None,
        provider: LedgerProvider | None = None,
        agent: MunimAgent | None = None,
        transcriber: Transcriber | None = None,
        model: BaseChatModel | None = None,
        initial_users: list[str] | None = None,
        confirm_handler: ConfirmHandler | None = None,
    ) -> None:
        self.config = config or MunimConfig()
        self.stt_config = stt_config or STTConfig()
        self.provider: LedgerProvider = provider or build_provider(
            self.config,
            initial_users=initial_users,
            confirm_handler=confirm_handler,
        )
        self.agent = agent or MunimAgent(
            provider=self.provider,
            config=self.config,
            model=model,
        )
        self.transcriber: Transcriber = transcriber or WhisperTranscriber(self.stt_config)

    @classmethod
    def from_env(cls, dotenv_path: str | None = None) -> "MunimService":
        """Create a MunimService from environment variables and an optional .env file."""
        return cls(
            config=MunimConfig.from_env(dotenv_path=dotenv_path),
            stt_config=STTConfig.from_env(dotenv_path=dotenv_path),
        )

    def warmup(self) -> None:
        """Eagerly load the STT model if stt_config.preload is enabled."""
        if self.stt_config.preload:
            self.transcriber.warmup()

    def close(self) -> None:
        """Release resources held by the underlying provider (e.g. HTTP client)."""
        close_fn = getattr(self.provider, "close", None)
        if callable(close_fn):
            close_fn()

    def __enter__(self) -> "MunimService":
        self.warmup()
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def process_text(
        self,
        text: str,
        confidence: float,
        thread_id: str | None = None,
        low_confidence_words: list[tuple[str, float]] | None = None,
    ) -> AgentResponse:
        """Run the ledger agent on text and confidence metadata."""
        return self.agent.process(
            text=text,
            confidence=confidence,
            thread_id=thread_id,
            low_confidence_words=low_confidence_words,
        )

    def resume(
        self,
        thread_id: str,
        selection: str | dict[str, Any],
    ) -> AgentResponse:
        """Resume an interrupted thread with the user's confirmation choice."""
        return self.agent.resume(thread_id=thread_id, selection=selection)

    def transcribe_file(
        self,
        audio_path: str | Path,
        lang: str | None = None,
    ) -> TranscriptionResult:
        """Transcribe an audio file using the configured Transcriber."""
        return self.transcriber.transcribe(audio_path=audio_path, lang=lang)

    def transcribe_bytes(
        self,
        data: bytes,
        filename: str = "audio.ogg",
        lang: str | None = None,
    ) -> TranscriptionResult:
        """Transcribe raw audio bytes using the configured Transcriber."""
        return self.transcriber.transcribe_bytes(data=data, filename=filename, lang=lang)

    def process_audio_bytes(
        self,
        data: bytes,
        filename: str = "audio.ogg",
        lang: str | None = None,
        thread_id: str | None = None,
    ) -> tuple[TranscriptionResult, AgentResponse]:
        """Transcribe audio bytes and pass the transcript + confidence into MunimAgent."""
        transcription = self.transcribe_bytes(data=data, filename=filename, lang=lang)
        if not transcription.transcript.strip():
            empty_response = AgentResponse(
                status="error",
                thread_id=thread_id or str(uuid.uuid4()),
                input=InputMetadata(
                    text="",
                    confidence=0.0,
                    confidence_level="low",
                    low_confidence_words=[],
                ),
                action="no_action",
                summary="No speech detected in audio.",
                error="empty_transcript",
            )
            return transcription, empty_response

        shaky_words = [
            (item.word, item.probability) for item in transcription.low_confidence_words
        ]
        response = self.process_text(
            text=transcription.transcript,
            confidence=transcription.confidence,
            thread_id=thread_id,
            low_confidence_words=shaky_words,
        )
        return transcription, response
