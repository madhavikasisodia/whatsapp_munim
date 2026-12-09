"""Configuration settings for the Munim FastAPI server."""

from __future__ import annotations

import os

from dotenv import load_dotenv
from pydantic import BaseModel, Field


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _parse_csv(value: str | None) -> list[str]:
    if value is None:
        return []
    return [item.strip() for item in value.split(",") if item.strip()]


class ApiConfig(BaseModel):
    """Runtime configuration for the FastAPI wrapper."""

    host: str = Field(default="0.0.0.0", description="Bind host for uvicorn.")
    port: int = Field(default=8001, ge=1, le=65535, description="Bind port for uvicorn.")
    max_audio_mb: int = Field(default=25, ge=1, description="Maximum allowed audio upload size in MB.")
    reload: bool = Field(default=False, description="Enable uvicorn auto-reload in development.")
    log_level: str = Field(default="info", description="Uvicorn log level.")
    cors_origins: list[str] = Field(
        default_factory=list,
        description="Allowed CORS origins (comma-separated in MUNIM_API_CORS_ORIGINS).",
    )
    api_key: str | None = Field(
        default=None,
        description="Optional shared API key required on Server A -> Server B requests.",
    )
    api_key_header: str = Field(
        default="X-API-Key",
        description="Header name inspected for MUNIM_API_KEY.",
    )
    voice_audio_field: str = Field(
        default="audio",
        description="Multipart form field name containing the uploaded OGG audio file.",
    )
    voice_metadata_field: str = Field(
        default="metadata",
        description="Multipart form field name containing Server A's JSON metadata part.",
    )
    worker_threads: int = Field(
        default=2,
        ge=1,
        le=32,
        description="Background threadpool size for async voice processing jobs.",
    )

    @classmethod
    def from_env(cls, dotenv_path: str | None = None) -> "ApiConfig":
        """Load FastAPI server settings from environment variables and an optional .env file."""
        load_dotenv(dotenv_path=dotenv_path)
        defaults = cls()
        raw_cors = os.getenv("MUNIM_API_CORS_ORIGINS")
        raw_api_key = (os.getenv("MUNIM_API_KEY") or "").strip() or None
        return cls(
            host=os.getenv("MUNIM_API_HOST", defaults.host),
            port=int(os.getenv("MUNIM_API_PORT", str(defaults.port))),
            max_audio_mb=int(os.getenv("MUNIM_MAX_AUDIO_MB", str(defaults.max_audio_mb))),
            reload=_parse_bool(os.getenv("MUNIM_API_RELOAD"), defaults.reload),
            log_level=os.getenv("MUNIM_API_LOG_LEVEL", defaults.log_level).strip().lower(),
            cors_origins=_parse_csv(raw_cors) if raw_cors is not None else list(defaults.cors_origins),
            api_key=raw_api_key,
            api_key_header=os.getenv("MUNIM_API_KEY_HEADER", defaults.api_key_header).strip() or defaults.api_key_header,
            voice_audio_field=os.getenv("MUNIM_VOICE_AUDIO_FIELD", defaults.voice_audio_field).strip() or defaults.voice_audio_field,
            voice_metadata_field=os.getenv("MUNIM_VOICE_METADATA_FIELD", defaults.voice_metadata_field).strip() or defaults.voice_metadata_field,
            worker_threads=int(os.getenv("MUNIM_API_WORKERS", str(defaults.worker_threads))),
        )
