"""Tests for the Hinglish-aware system prompt."""

from __future__ import annotations

from munim_agent.config import MunimConfig
from munim_agent.prompts import build_system_prompt


def test_prompt_includes_hinglish_guidance_and_date() -> None:
    prompt = build_system_prompt(MunimConfig(), today="2026-12-09")

    assert "### Hinglish / Hindi (romanized) Input" in prompt
    assert "Today's date is 2026-12-09." in prompt
    assert "sabka balance batao" in prompt
    assert "Naman ko 500 rs diye chai ke liye" in prompt
    assert "Raman se do sau mile" in prompt
    assert "dedh sau" in prompt
    assert "is mahine" in prompt
