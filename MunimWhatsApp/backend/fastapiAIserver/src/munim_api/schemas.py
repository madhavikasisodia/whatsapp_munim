"""Request and response schemas for the Munim FastAPI wrapper."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from munim_agent.schemas import AgentResponse
from munim_agent.stt import TranscriptionResult


class TextProcessRequest(BaseModel):
    """Payload for processing a text ledger command."""

    text: str = Field(..., min_length=1, description="Natural language ledger command or query.")
    confidence: float = Field(..., ge=0.0, le=1.0, description="ASR/NLU confidence score [0.0, 1.0].")
    thread_id: str | None = Field(default=None, description="Optional conversation thread ID.")
    low_confidence_words: list[tuple[str, float]] = Field(
        default_factory=list,
        description="Optional list of (word, probability) pairs flagged as shaky.",
    )


class ResumeRequest(BaseModel):
    """Payload for resuming an interrupted confirmation thread."""

    selection: str | dict[str, Any] = Field(..., description="Selected option or structured confirmation decision.")


class AudioProcessResponse(BaseModel):
    """Combined STT transcription and deterministic ledger agent output."""

    transcription: TranscriptionResult
    result: AgentResponse


class HealthResponse(BaseModel):
    """Health check response describing active LLM, provider, and STT status."""

    status: Literal["ok"] = "ok"
    llm_provider: str
    model_name: str
    ledger_provider: str
    stt_model_size: str
    stt_loaded: bool


class VoiceMetadata(BaseModel):
    """Multipart metadata JSON sent by Server A on POST /v1/voice."""

    model_config = ConfigDict(extra="allow")

    correlationId: str = Field(..., min_length=1)
    voiceNoteId: str = Field(..., min_length=1)
    whatsappMessageId: str = Field(..., min_length=1)
    senderNumber: str | None = None
    messageTimestamp: str | None = None
    mimeType: str | None = None


class VoiceAcceptedResponse(BaseModel):
    """Immediate 202 acknowledgement returned to Server A."""

    accepted: bool = True
    duplicate: bool = False
    correlationId: str
    voiceNoteId: str
    status: str


class ConfirmationCallbackRequest(BaseModel):
    """Owner confirmation decision forwarded by Server A."""

    confirmation_id: str | None = None
    request_id: str | None = None
    status: Literal["confirmed", "cancelled", "expired", "rejected"] | None = None
    selected_option: str | None = None
    choice: str | None = None


class JobStatusResponse(BaseModel):
    """Observable status of an async voice processing job."""

    correlationId: str
    voiceNoteId: str
    whatsappMessageId: str
    status: str
    confirmation_id: str | None = None
    transcript: str | None = None
    replyText: str | None = None
    error: str | None = None
    callback_delivered: bool = False
