"""Unit tests for WhisperTranscriber and STT confidence scoring."""

from __future__ import annotations

import math
from types import SimpleNamespace
from typing import Any

import pytest

from munim_agent.stt import STTConfig, STTError, WhisperTranscriber


class FakeWhisperModel:
    """In-memory stub simulating faster_whisper.WhisperModel."""

    def __init__(self, segments: list[Any], info: Any) -> None:
        self._segments = segments
        self._info = info
        self.calls: list[dict[str, Any]] = []

    def transcribe(self, path: str, **kwargs: Any) -> tuple[Any, Any]:
        self.calls.append({"path": path, **kwargs})
        return iter(self._segments), self._info


def test_whisper_transcriber_hinglish_confidence_and_shaky_words() -> None:
    seg = SimpleNamespace(
        text=" Naman ko 500 rs diye ",
        avg_logprob=math.log(0.84),
        words=[
            SimpleNamespace(word=" Naman", probability=0.42),
            SimpleNamespace(word=" ko", probability=0.91),
            SimpleNamespace(word=" 500", probability=0.88),
            SimpleNamespace(word=" rs", probability=0.95),
            SimpleNamespace(word=" diye", probability=0.84),
        ],
    )
    info = SimpleNamespace(duration=2.345, language="hi", language_probability=0.914)
    fake_model = FakeWhisperModel(segments=[seg], info=info)
    cfg = STTConfig(shaky_threshold=0.5)
    transcriber = WhisperTranscriber(config=cfg, model=fake_model)

    assert transcriber.is_loaded is True
    res = transcriber.transcribe("dummy.ogg", lang="hinglish")

    assert res.transcript == "Naman ko 500 rs diye"
    assert res.language == "hi"
    assert res.language_prob == 0.91
    assert res.duration_sec == 2.35
    assert res.segment_confidence == pytest.approx(0.84, abs=1e-3)
    assert res.word_confidence == pytest.approx(0.8, abs=1e-3)
    assert res.confidence == pytest.approx(0.82, abs=1e-3)
    assert [(w.word, w.probability) for w in res.low_confidence_words] == [("Naman", 0.42)]

    assert len(fake_model.calls) == 1
    assert fake_model.calls[0]["language"] == "hi"
    assert fake_model.calls[0]["initial_prompt"] == cfg.hinglish_prompt
    assert fake_model.calls[0]["task"] == "transcribe"


def test_whisper_transcriber_auto_and_english_prompts() -> None:
    seg = SimpleNamespace(
        text="add 100 rs",
        avg_logprob=math.log(0.9),
        words=[SimpleNamespace(word="add", probability=0.9)],
    )
    info = SimpleNamespace(duration=1.0, language="en", language_probability=0.99)
    fake_model = FakeWhisperModel(segments=[seg], info=info)
    transcriber = WhisperTranscriber(model=fake_model)

    transcriber.transcribe("a.ogg", lang="auto")
    transcriber.transcribe("b.ogg", lang="en")
    transcriber.transcribe("c.ogg", lang=None)

    assert fake_model.calls[0]["language"] is None
    assert fake_model.calls[0]["initial_prompt"] == transcriber.config.hinglish_prompt
    assert fake_model.calls[1]["language"] == "en"
    assert fake_model.calls[1]["initial_prompt"] is None
    assert fake_model.calls[2]["language"] is None
    assert fake_model.calls[2]["initial_prompt"] == transcriber.config.hinglish_prompt


def test_whisper_transcriber_romanizes_devanagari_fallback() -> None:
    seg = SimpleNamespace(
        text="नमन के नाम पे सो रुपे उदा च़ादे दूद के",
        avg_logprob=math.log(0.7),
        words=[
            SimpleNamespace(word=" नमन", probability=0.85),
            SimpleNamespace(word=" सो", probability=0.39),
        ],
    )
    info = SimpleNamespace(duration=5.4, language="hi", language_probability=0.8)
    fake_model = FakeWhisperModel(segments=[seg], info=info)
    transcriber = WhisperTranscriber(config=STTConfig(shaky_threshold=0.5), model=fake_model)

    res = transcriber.transcribe("hindi.ogg", lang="auto")
    assert not any("\u0900" <= ch <= "\u097f" for ch in res.transcript)
    assert "naman" in res.transcript
    assert "naam" in res.transcript
    assert "ke" in res.transcript
    assert len(res.low_confidence_words) == 1
    assert not any("\u0900" <= ch <= "\u097f" for ch in res.low_confidence_words[0].word)
    assert res.low_confidence_words[0].word == "so"


def test_whisper_transcriber_silence_returns_zero_confidence() -> None:
    info = SimpleNamespace(duration=1.5, language="en", language_probability=0.4)
    fake_model = FakeWhisperModel(segments=[], info=info)
    transcriber = WhisperTranscriber(model=fake_model)

    res = transcriber.transcribe("silent.ogg")
    assert res.transcript == ""
    assert res.confidence == 0.0
    assert res.word_confidence == 0.0
    assert res.segment_confidence == 0.0
    assert res.low_confidence_words == []


def test_whisper_transcriber_bytes_temp_file_lifecycle_and_errors(tmp_path) -> None:
    captured_exists_during_call: list[bool] = []
    captured_paths: list[str] = []

    class InspectingModel:
        def transcribe(self, path: str, **kwargs: Any):
            from pathlib import Path

            p = Path(path)
            captured_paths.append(path)
            captured_exists_during_call.append(p.exists() and p.read_bytes() == b"fake-ogg-bytes")
            seg = SimpleNamespace(
                text="hello",
                avg_logprob=math.log(0.95),
                words=[SimpleNamespace(word="hello", probability=0.95)],
            )
            info = SimpleNamespace(duration=0.5, language="en", language_probability=0.98)
            return iter([seg]), info

    transcriber = WhisperTranscriber(model=InspectingModel())
    res = transcriber.transcribe_bytes(b"fake-ogg-bytes", filename="voice.ogg", lang="en")

    assert res.transcript == "hello"
    assert captured_exists_during_call == [True]
    from pathlib import Path

    assert captured_paths[0].endswith(".ogg")
    assert not Path(captured_paths[0]).exists()

    with pytest.raises(ValueError, match="empty"):
        transcriber.transcribe_bytes(b"", filename="empty.ogg")

    class FailingModel:
        def transcribe(self, path: str, **kwargs: Any):
            raise RuntimeError("corrupt stream")

    failing = WhisperTranscriber(model=FailingModel())
    with pytest.raises(STTError, match="Transcription failed"):
        failing.transcribe_bytes(b"bad", filename="bad.ogg")
