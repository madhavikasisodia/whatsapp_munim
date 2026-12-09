"""Configuration settings for MunimAgentic."""

from __future__ import annotations

import os
from typing import Literal

from dotenv import load_dotenv
from pydantic import BaseModel, Field


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _parse_optional_int(value: str | None) -> int | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned:
        return None
    return int(cleaned)


def _parse_csv(value: str | None) -> list[str]:
    if value is None:
        return []
    return [item.strip() for item in value.split(",") if item.strip()]


class MunimConfig(BaseModel):
    """Runtime configuration for the Munim ledger agent."""

    provider: str = Field(default="ollama", description="LLM provider name (e.g., ollama, openai, google_genai).")
    model_name: str = Field(default="qwen2.5:7b", description="Chat model identifier for the chosen provider.")
    ollama_base_url: str = Field(default="http://localhost:11434", description="Base URL for local Ollama server.")
    temperature: float = Field(default=0.0, ge=0.0, le=2.0, description="Sampling temperature for the LLM.")
    llm_max_retries: int | None = Field(
        default=None,
        ge=0,
        description="Optional max retry count passed to non-Ollama chat models (e.g., Google Gemini).",
    )
    llm_thinking_budget: int | None = Field(
        default=None,
        ge=0,
        description="Optional thinking_budget passed to Gemini 2.5 models (0 disables thinking).",
    )
    llm_thinking_level: str | None = Field(
        default=None,
        description="Optional Gemini 3.x thinking level ('minimal', 'low', 'medium', 'high').",
    )
    low_confidence_threshold: float = Field(
        default=0.75,
        ge=0.0,
        le=1.0,
        description="Confidence scores strictly below this threshold require explicit user confirmation before writes.",
    )
    fuzzy_match_threshold: float = Field(
        default=0.65,
        ge=0.0,
        le=1.0,
        description="Minimum similarity score to include a user in fuzzy-match candidates.",
    )
    exact_match_threshold: float = Field(
        default=0.95,
        ge=0.0,
        le=1.0,
        description="Minimum similarity score considered an exact match.",
    )
    confirm_on_new_user: bool = Field(
        default=False,
        description="When True, require user confirmation before creating a new user even at high confidence.",
    )
    treat_shaky_words_as_low_confidence: bool = Field(
        default=True,
        description="When True, any non-empty low_confidence_words forces low-confidence confirmation.",
    )
    ledger_provider: Literal["memory", "http", "server_a", "custom"] = Field(
        default="memory",
        description="Ledger provider backend ('memory', 'http', 'server_a', or 'custom').",
    )
    ledger_api_config_path: str = Field(
        default="ledger_api.yaml",
        description="Path to the YAML file configuring HTTP ledger endpoints.",
    )
    ledger_provider_class: str | None = Field(
        default=None,
        description="Dotted 'module.path:ClassName' for custom LedgerProvider when ledger_provider='custom'.",
    )
    initial_users: list[str] = Field(
        default_factory=list,
        description="Comma-separated initial users seeded when ledger_provider='memory'.",
    )

    @classmethod
    def from_env(cls, dotenv_path: str | None = None) -> "MunimConfig":
        """Load configuration from environment variables and an optional .env file."""
        load_dotenv(dotenv_path=dotenv_path)
        defaults = cls()
        raw_provider_class = (os.getenv("MUNIM_LEDGER_PROVIDER_CLASS") or "").strip() or None
        raw_thinking_level = (os.getenv("MUNIM_LLM_THINKING_LEVEL") or "").strip().lower() or None
        raw_initial_users = os.getenv("MUNIM_INITIAL_USERS")
        return cls(
            provider=os.getenv("MUNIM_PROVIDER", defaults.provider),
            model_name=os.getenv("MUNIM_MODEL", defaults.model_name),
            ollama_base_url=os.getenv("OLLAMA_BASE_URL", defaults.ollama_base_url),
            temperature=float(os.getenv("MUNIM_TEMPERATURE", str(defaults.temperature))),
            llm_max_retries=_parse_optional_int(os.getenv("MUNIM_LLM_MAX_RETRIES")),
            llm_thinking_budget=_parse_optional_int(os.getenv("MUNIM_LLM_THINKING_BUDGET")),
            llm_thinking_level=raw_thinking_level,
            low_confidence_threshold=float(
                os.getenv("MUNIM_LOW_CONFIDENCE_THRESHOLD", str(defaults.low_confidence_threshold))
            ),
            fuzzy_match_threshold=float(
                os.getenv("MUNIM_FUZZY_MATCH_THRESHOLD", str(defaults.fuzzy_match_threshold))
            ),
            exact_match_threshold=float(
                os.getenv("MUNIM_EXACT_MATCH_THRESHOLD", str(defaults.exact_match_threshold))
            ),
            confirm_on_new_user=_parse_bool(
                os.getenv("MUNIM_CONFIRM_ON_NEW_USER"), defaults.confirm_on_new_user
            ),
            treat_shaky_words_as_low_confidence=_parse_bool(
                os.getenv("MUNIM_TREAT_SHAKY_WORDS_AS_LOW_CONFIDENCE"),
                defaults.treat_shaky_words_as_low_confidence,
            ),
            ledger_provider=os.getenv("MUNIM_LEDGER_PROVIDER", defaults.ledger_provider).strip().lower(),  # type: ignore[arg-type]
            ledger_api_config_path=os.getenv("MUNIM_LEDGER_API_CONFIG", defaults.ledger_api_config_path),
            ledger_provider_class=raw_provider_class,
            initial_users=_parse_csv(raw_initial_users) if raw_initial_users is not None else list(defaults.initial_users),
        )
