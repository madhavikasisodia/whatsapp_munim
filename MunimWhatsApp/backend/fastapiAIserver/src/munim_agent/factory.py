"""Provider factory building memory, HTTP, or custom LedgerProvider from MunimConfig."""

from __future__ import annotations

import importlib
from typing import Any

from munim_agent.config import MunimConfig
from munim_agent.http_provider import HttpLedgerProvider
from munim_agent.provider import ConfirmHandler, InMemoryLedgerProvider, LedgerProvider
from munim_agent.server_a import ServerALedgerProvider


def _load_custom_provider(dotted_path: str | None) -> LedgerProvider:
    if not dotted_path or ":" not in dotted_path:
        raise ValueError(
            "MUNIM_LEDGER_PROVIDER_CLASS must be set as 'package.module:ClassName' "
            "when ledger_provider='custom'."
        )
    module_name, attr_name = dotted_path.split(":", 1)
    module = importlib.import_module(module_name.strip())
    target: Any = getattr(module, attr_name.strip())
    instance = target()
    if not isinstance(instance, LedgerProvider):
        raise TypeError(
            f"Custom provider '{dotted_path}' does not satisfy LedgerProvider protocol."
        )
    return instance


def build_provider(
    config: MunimConfig,
    initial_users: list[str] | None = None,
    confirm_handler: ConfirmHandler | None = None,
) -> LedgerProvider:
    """Instantiate the configured LedgerProvider."""
    if config.ledger_provider == "http":
        return HttpLedgerProvider.from_yaml(config.ledger_api_config_path)
    if config.ledger_provider == "server_a":
        return ServerALedgerProvider.from_yaml(config.ledger_api_config_path)
    if config.ledger_provider == "custom":
        return _load_custom_provider(config.ledger_provider_class)

    seeded_users = initial_users if initial_users is not None else config.initial_users
    return InMemoryLedgerProvider(
        initial_users=seeded_users,
        fuzzy_match_threshold=config.fuzzy_match_threshold,
        exact_match_threshold=config.exact_match_threshold,
        confirm_handler=confirm_handler,
    )
