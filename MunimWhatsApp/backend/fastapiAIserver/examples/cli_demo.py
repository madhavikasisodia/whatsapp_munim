"""Interactive CLI demo for MunimAgentic."""

from __future__ import annotations

from munim_agent import MunimAgent, MunimConfig, build_provider


def _parse_input(raw: str) -> tuple[str, float]:
    if "|" in raw:
        text_part, conf_part = raw.rsplit("|", 1)
        return text_part.strip(), float(conf_part.strip())
    conf_raw = input("Confidence [0.0 - 1.0, default 0.95]: ").strip()
    confidence = float(conf_raw) if conf_raw else 0.95
    return raw.strip(), confidence


def _prompt_confirmation(options: list[str]) -> str:
    for idx, option in enumerate(options, start=1):
        print(f"  [{idx}] {option}")
    while True:
        choice_raw = input("Select option (number or text): ").strip()
        if not choice_raw:
            continue
        if choice_raw.isdigit():
            index = int(choice_raw) - 1
            if 0 <= index < len(options):
                return options[index]
        return choice_raw


def _cli_confirm_handler(question: str, options: list[str], reason: str) -> str:
    print(f"\n[Provider Confirm] ({reason}): {question}")
    return _prompt_confirmation(options)


def main() -> None:
    config = MunimConfig.from_env()
    seeded_users = config.initial_users or ["Naman", "Raman", "Priya", "Amit"]
    provider = build_provider(
        config,
        initial_users=seeded_users,
        confirm_handler=_cli_confirm_handler,
    )
    agent = MunimAgent(provider=provider, config=config)

    print("MunimAgentic Interactive Ledger CLI")
    print(f"Model: {config.provider}:{config.model_name} (low-confidence < {config.low_confidence_threshold})")
    if config.ledger_provider == "http":
        print(f"Provider: http (config: {config.ledger_api_config_path})")
    elif config.ledger_provider == "custom":
        print(f"Provider: custom ({config.ledger_provider_class})")
    else:
        print(f"Provider: memory (seeded users: {', '.join(seeded_users)})")
    print("Hinglish supported, e.g. 'Naman ko 500 diye | 0.9'")
    print("Enter '<text> | <confidence>' or '<text>' (type 'exit' to quit).\n")

    while True:
        try:
            raw = input("munim> ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\nExiting.")
            break

        if not raw:
            continue
        if raw.lower() in {"exit", "quit"}:
            break

        try:
            text, confidence = _parse_input(raw)
            response = agent.process(text=text, confidence=confidence)
        except ValueError as exc:
            print(f"Invalid input: {exc}\n")
            continue

        print(response.to_json())

        while response.status == "needs_confirmation" and response.confirmation:
            print(f"\nConfirmation required ({response.confirmation.reason}): {response.confirmation.question}")
            selection = _prompt_confirmation(response.confirmation.options)
            response = agent.resume(thread_id=response.thread_id, selection=selection)
            print(response.to_json())

        print()


if __name__ == "__main__":
    main()
