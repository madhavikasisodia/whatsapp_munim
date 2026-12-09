"""FastAPI wrapper package for MunimAgentic."""

from munim_api.app import create_app
from munim_api.config import ApiConfig

__all__ = ["ApiConfig", "create_app"]
