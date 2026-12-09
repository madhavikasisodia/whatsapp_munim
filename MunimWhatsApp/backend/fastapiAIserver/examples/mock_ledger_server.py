"""Reference mock HTTP ledger server implementing the default ledger_api.yaml contract."""

from __future__ import annotations

import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

from dotenv import load_dotenv

from munim_agent.config import MunimConfig
from munim_agent.provider import ConfirmHandler, InMemoryLedgerProvider


def _stdin_confirm_handler(question: str, options: list[str], reason: str) -> str:
    print(f"\n[Mock Server Confirm] ({reason}): {question}")
    for idx, opt in enumerate(options, start=1):
        print(f"  [{idx}] {opt}")
    while True:
        raw = input("Select option (number or text): ").strip()
        if not raw:
            continue
        if raw.isdigit():
            index = int(raw) - 1
            if 0 <= index < len(options):
                return options[index]
        return raw


def make_handler(provider: InMemoryLedgerProvider) -> type[BaseHTTPRequestHandler]:
    """Build a request handler bound to the given InMemoryLedgerProvider."""

    class LedgerRequestHandler(BaseHTTPRequestHandler):
        def _send_json(self, status_code: int, payload: Any) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json_body(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0") or 0)
            if length == 0:
                return {}
            raw = self.rfile.read(length).decode("utf-8")
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("Request JSON body must be an object.")
            return parsed

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            query = parse_qs(parsed.query)
            try:
                if parsed.path == "/api/users/search":
                    name = (query.get("name") or [""])[0]
                    result = provider.user_exists(name)
                    self._send_json(200, result.model_dump())
                elif parsed.path == "/api/records":
                    names = query.get("names") or None
                    start_date = (query.get("start_date") or [None])[0]
                    end_date = (query.get("end_date") or [None])[0]
                    result = provider.get_record(
                        names=names, start_date=start_date, end_date=end_date
                    )
                    self._send_json(200, result.model_dump())
                elif parsed.path == "/api/balances":
                    names = query.get("names") or None
                    result = provider.get_balance(names=names)
                    self._send_json(200, result.model_dump())
                else:
                    self._send_json(404, {"detail": f"Unknown route: {parsed.path}"})
            except KeyError as exc:
                self._send_json(404, {"detail": exc.args[0] if exc.args else str(exc)})
            except ValueError as exc:
                self._send_json(400, {"detail": str(exc)})

        def do_POST(self) -> None:  # noqa: N802
            parsed = urlparse(self.path)
            try:
                body = self._read_json_body()
                if parsed.path == "/api/users":
                    result = provider.create_user(name=str(body.get("name", "")))
                    self._send_json(200, result.model_dump())
                elif parsed.path == "/api/transactions/borrow":
                    result = provider.borrow_money(
                        name=str(body.get("name", "")),
                        amount=float(body["amount"]),
                        reason=body.get("reason"),
                    )
                    self._send_json(200, result.model_dump())
                elif parsed.path == "/api/transactions/return":
                    result = provider.return_money(
                        name=str(body.get("name", "")),
                        amount=float(body["amount"]),
                        reason=body.get("reason"),
                    )
                    self._send_json(200, result.model_dump())
                elif parsed.path == "/api/confirm":
                    question = str(body.get("question", ""))
                    raw_options = body.get("options")
                    if not isinstance(raw_options, list) or not raw_options:
                        raise ValueError("options must be a non-empty list.")
                    options = [str(opt) for opt in raw_options]
                    reason = str(body.get("reason") or "clarification")
                    result = provider.confirm(
                        question=question,
                        options=options,
                        reason=reason,
                    )
                    self._send_json(200, result.model_dump())
                else:
                    self._send_json(404, {"detail": f"Unknown route: {parsed.path}"})
            except KeyError as exc:
                self._send_json(404, {"detail": exc.args[0] if exc.args else str(exc)})
            except (ValueError, TypeError) as exc:
                self._send_json(400, {"detail": str(exc)})

    return LedgerRequestHandler


def make_server(
    host: str = "127.0.0.1",
    port: int = 8000,
    provider: InMemoryLedgerProvider | None = None,
    confirm_handler: ConfirmHandler | None = None,
    initial_users: list[str] | None = None,
) -> ThreadingHTTPServer:
    """Create a ThreadingHTTPServer exposing the default ledger_api.yaml routes."""
    resolved_provider = provider or InMemoryLedgerProvider(
        initial_users=initial_users if initial_users is not None else ["Naman", "Raman", "Priya", "Amit"],
        confirm_handler=confirm_handler,
    )
    return ThreadingHTTPServer((host, port), make_handler(resolved_provider))


def main() -> None:
    load_dotenv()
    config = MunimConfig.from_env()
    bind_host = os.getenv("MUNIM_MOCK_SERVER_HOST", "127.0.0.1")
    bind_port = int(os.getenv("MUNIM_MOCK_SERVER_PORT", "8000"))
    seeded_users = config.initial_users or ["Naman", "Raman", "Priya", "Amit"]

    server = make_server(
        host=bind_host,
        port=bind_port,
        confirm_handler=_stdin_confirm_handler,
        initial_users=seeded_users,
    )
    host = server.server_address[0]
    port = server.server_address[1]
    print(f"Mock ledger API listening on http://{host}:{port}/api")
    print(f"Seeded users: {', '.join(seeded_users)}")
    print("Press Ctrl+C to stop.")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping mock ledger server.")
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
