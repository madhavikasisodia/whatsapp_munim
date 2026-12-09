"""LLM factory supporting local Ollama by default and pluggable LangChain chat models."""

from __future__ import annotations

from typing import Any

from langchain.chat_models import init_chat_model
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_ollama import ChatOllama

from munim_agent.config import MunimConfig


def build_chat_model(config: MunimConfig) -> BaseChatModel:
    """Instantiate a LangChain BaseChatModel from MunimConfig."""
    provider = config.provider.strip().lower()
    if provider == "ollama":
        return ChatOllama(
            model=config.model_name,
            base_url=config.ollama_base_url,
            temperature=config.temperature,
        )

    kwargs: dict[str, Any] = {"temperature": config.temperature}
    if config.llm_max_retries is not None:
        kwargs["max_retries"] = config.llm_max_retries
    if provider in {"google_genai", "google-genai"}:
        if config.llm_thinking_level:
            kwargs["thinking_config"] = {"thinking_level": config.llm_thinking_level}
        elif config.llm_thinking_budget is not None:
            kwargs["thinking_budget"] = config.llm_thinking_budget

    return init_chat_model(
        model=config.model_name,
        model_provider=provider,
        **kwargs,
    )
