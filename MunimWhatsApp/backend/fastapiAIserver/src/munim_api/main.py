"""ASGI entrypoint and CLI runner for the Munim FastAPI server."""

from __future__ import annotations

import uvicorn

from munim_api.app import create_app
from munim_api.config import ApiConfig

app = create_app()


def run() -> None:
    """Start the uvicorn server using ApiConfig loaded from environment / .env."""
    api_config = ApiConfig.from_env()
    uvicorn.run(
        "munim_api.main:app",
        host=api_config.host,
        port=api_config.port,
        reload=api_config.reload,
        log_level=api_config.log_level,
    )


if __name__ == "__main__":
    run()
