"""Speech-to-text module powered by faster-whisper."""

from __future__ import annotations

import math
import os
import tempfile
import threading
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from dotenv import load_dotenv
from pydantic import BaseModel, Field

DEFAULT_HINGLISH_PROMPT = "Naman ke naam pe sau rupaye udhaar chadha de, doodh ke."


def _parse_bool(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _clamp01(value: float) -> float:
    return max(0.0, min(1.0, float(value)))


_DEVANAGARI_VOWELS: dict[str, str] = {
    "अ": "a", "आ": "aa", "इ": "i", "ई": "ee", "उ": "u", "ऊ": "oo",
    "ऋ": "ri", "ए": "e", "ऐ": "ai", "ओ": "o", "औ": "au", "ऑ": "o", "ऍ": "e",
}

_DEVANAGARI_MATRAS: dict[str, str] = {
    "ा": "aa", "ि": "i", "ी": "ee", "ु": "u", "ू": "oo",
    "ृ": "ri", "े": "e", "ै": "ai", "ो": "o", "ौ": "au", "ॉ": "o", "ॅ": "e",
}

_DEVANAGARI_NUKTA_CONSONANTS: dict[str, str] = {
    "क़": "q", "ख़": "kh", "ग़": "gh", "ज़": "z",
    "ड़": "r", "ढ़": "rh", "फ़": "f", "च़": "ch",
}

_DEVANAGARI_CONSONANTS: dict[str, str] = {
    "क": "k", "ख": "kh", "ग": "g", "घ": "gh", "ङ": "ng",
    "च": "ch", "छ": "chh", "ज": "j", "झ": "jh", "ञ": "ny",
    "ट": "t", "ठ": "th", "ड": "d", "ढ": "dh", "ण": "n",
    "त": "t", "थ": "th", "द": "d", "ध": "dh", "न": "n",
    "प": "p", "फ": "ph", "ब": "b", "भ": "bh", "म": "m",
    "य": "y", "र": "r", "ल": "l", "व": "v",
    "श": "sh", "ष": "sh", "स": "s", "ह": "h",
    "ळ": "l", "क़": "q", "ख़": "kh", "ग़": "gh",
    "ज़": "z", "ड़": "r", "ढ़": "rh", "फ़": "f", "य़": "y",
}

_DEVANAGARI_DIGITS: dict[str, str] = {
    "०": "0", "१": "1", "२": "2", "३": "3", "४": "4",
    "५": "5", "६": "6", "७": "7", "८": "8", "९": "9",
}

_VIRAMA = "्"
_NUKTA = "़"
_NASAL_MARKS = {"ं", "ँ"}
_VISARGA = "ः"


def _has_devanagari(text: str) -> bool:
    return any("\u0900" <= ch <= "\u097f" for ch in text)


def _is_devanagari_letter_or_mark(ch: str) -> bool:
    return "\u0900" <= ch <= "\u097f" and ch not in {"।", "॥"} and ch not in _DEVANAGARI_DIGITS


def _devanagari_to_roman(text: str) -> str:
    """Deterministically transliterate Devanagari script into readable Roman Hinglish."""
    if not _has_devanagari(text):
        return text

    out: list[str] = []
    n = len(text)
    i = 0
    while i < n:
        ch = text[i]

        if ch in _DEVANAGARI_DIGITS:
            out.append(_DEVANAGARI_DIGITS[ch])
            i += 1
            continue

        if ch in {"।", "॥"}:
            out.append(".")
            i += 1
            continue

        if ch in _DEVANAGARI_VOWELS:
            out.append(_DEVANAGARI_VOWELS[ch])
            i += 1
            continue

        if ch in _NASAL_MARKS:
            out.append("n")
            i += 1
            continue

        if ch == _VISARGA:
            out.append("h")
            i += 1
            continue

        # Check consonant + optional nukta
        cons: str | None = None
        step = 1
        if i + 1 < n and text[i + 1] == _NUKTA and text[i : i + 2] in _DEVANAGARI_NUKTA_CONSONANTS:
            cons = _DEVANAGARI_NUKTA_CONSONANTS[text[i : i + 2]]
            step = 2
        elif ch in _DEVANAGARI_CONSONANTS:
            cons = _DEVANAGARI_CONSONANTS[ch]
            if i + 1 < n and text[i + 1] == _NUKTA:
                step = 2

        if cons is not None:
            out.append(cons)
            j = i + step
            if j < n and text[j] == _VIRAMA:
                i = j + 1
                continue
            if j < n and text[j] in _DEVANAGARI_MATRAS:
                out.append(_DEVANAGARI_MATRAS[text[j]])
                i = j + 1
                continue
            # Inherent schwa 'a': suppress at word-end (or before punctuation/space)
            has_next_letter = j < n and _is_devanagari_letter_or_mark(text[j])
            if has_next_letter:
                out.append("a")
            i = j
            continue

        if ch in _DEVANAGARI_MATRAS:
            out.append(_DEVANAGARI_MATRAS[ch])
            i += 1
            continue

        if ch not in {_VIRAMA, _NUKTA}:
            out.append(ch)
        i += 1

    return "".join(out)


class STTError(Exception):
    """Raised when speech-to-text initialization or transcription fails."""


class STTConfig(BaseModel):
    """Configuration for faster-whisper transcription."""

    model_size: str = Field(default="small", description="Whisper model size or local path.")
    device: str = Field(default="cpu", description="Inference device ('cpu' or 'cuda').")
    compute_type: str = Field(default="int8", description="CTranslate2 compute type (e.g. 'int8', 'float16').")
    beam_size: int = Field(default=5, ge=1, description="Beam size for Whisper decoding.")
    shaky_threshold: float = Field(
        default=0.5,
        ge=0.0,
        le=1.0,
        description="Word probability below which a word is flagged in low_confidence_words.",
    )
    vad_filter: bool = Field(default=True, description="Enable Silero VAD filtering before transcription.")
    hinglish_prompt: str = Field(
        default=DEFAULT_HINGLISH_PROMPT,
        description="Initial prompt used to nudge Whisper toward romanized Hinglish when lang='hi'.",
    )
    default_lang: str = Field(
        default="auto",
        description="Default language when caller omits lang ('auto', 'hi', 'hinglish', 'en').",
    )
    romanize_devanagari: bool = Field(
        default=True,
        description="Transliterate any Devanagari characters in Whisper output to Roman script.",
    )
    preload: bool = Field(
        default=False,
        description="When True, eager-load the Whisper model during service warmup.",
    )

    @classmethod
    def from_env(cls, dotenv_path: str | None = None) -> "STTConfig":
        """Load STT settings from environment variables and an optional .env file."""
        load_dotenv(dotenv_path=dotenv_path)
        defaults = cls()
        return cls(
            model_size=os.getenv("MUNIM_STT_MODEL_SIZE", defaults.model_size),
            device=os.getenv("MUNIM_STT_DEVICE", defaults.device),
            compute_type=os.getenv("MUNIM_STT_COMPUTE_TYPE", defaults.compute_type),
            beam_size=int(os.getenv("MUNIM_STT_BEAM_SIZE", str(defaults.beam_size))),
            shaky_threshold=float(os.getenv("MUNIM_STT_SHAKY_THRESHOLD", str(defaults.shaky_threshold))),
            vad_filter=_parse_bool(os.getenv("MUNIM_STT_VAD_FILTER"), defaults.vad_filter),
            hinglish_prompt=os.getenv("MUNIM_STT_HINGLISH_PROMPT", defaults.hinglish_prompt),
            default_lang=os.getenv("MUNIM_STT_DEFAULT_LANG", defaults.default_lang),
            romanize_devanagari=_parse_bool(
                os.getenv("MUNIM_STT_ROMANIZE_DEVANAGARI"), defaults.romanize_devanagari
            ),
            preload=_parse_bool(os.getenv("MUNIM_STT_PRELOAD"), defaults.preload),
        )


class ShakyWord(BaseModel):
    """A transcribed word whose token probability fell below shaky_threshold."""

    word: str
    probability: float = Field(..., ge=0.0, le=1.0)


class TranscriptionResult(BaseModel):
    """Structured speech-to-text output with confidence metrics."""

    transcript: str
    confidence: float = Field(..., ge=0.0, le=1.0)
    word_confidence: float = Field(..., ge=0.0, le=1.0)
    segment_confidence: float = Field(..., ge=0.0, le=1.0)
    duration_sec: float = Field(..., ge=0.0)
    language: str | None = None
    language_prob: float = Field(default=0.0, ge=0.0, le=1.0)
    low_confidence_words: list[ShakyWord] = Field(default_factory=list)


@runtime_checkable
class Transcriber(Protocol):
    """Interface implemented by speech-to-text backends."""

    @property
    def is_loaded(self) -> bool:
        """Whether the underlying STT model is currently loaded."""

    def warmup(self) -> None:
        """Eagerly load the STT model if not already loaded."""

    def transcribe(self, audio_path: str | Path, lang: str | None = None) -> TranscriptionResult:
        """Transcribe an audio file at audio_path."""

    def transcribe_bytes(
        self,
        data: bytes,
        filename: str = "audio.ogg",
        lang: str | None = None,
    ) -> TranscriptionResult:
        """Transcribe raw audio bytes."""


class WhisperTranscriber:
    """Thread-safe faster-whisper transcriber with Hinglish support and confidence scoring."""

    def __init__(
        self,
        config: STTConfig | None = None,
        model: Any = None,
    ) -> None:
        self.config = config or STTConfig()
        self._model = model
        self._lock = threading.Lock()

    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    def _get_model(self) -> Any:
        if self._model is not None:
            return self._model
        with self._lock:
            if self._model is not None:
                return self._model
            try:
                from faster_whisper import WhisperModel
            except ImportError as exc:
                raise STTError(
                    "faster-whisper is not installed. Run: pip install 'munim-agent[stt]'"
                ) from exc
            try:
                self._model = WhisperModel(
                    self.config.model_size,
                    device=self.config.device,
                    compute_type=self.config.compute_type,
                )
            except Exception as exc:
                raise STTError(f"Failed to load WhisperModel '{self.config.model_size}': {exc}") from exc
            return self._model

    def warmup(self) -> None:
        """Eagerly load the Whisper model."""
        self._get_model()

    def _normalize_lang(self, lang: str | None) -> tuple[str | None, str | None]:
        prompt = self.config.hinglish_prompt or None
        if lang is None:
            return None, prompt
        cleaned = lang.strip().lower()
        if not cleaned or cleaned == "auto":
            return None, prompt
        if cleaned in {"hi", "hinglish"}:
            return "hi", prompt
        if cleaned == "en":
            return "en", None
        return cleaned, None

    def transcribe(self, audio_path: str | Path, lang: str | None = None) -> TranscriptionResult:
        """Transcribe an audio file and compute word/segment confidence metrics."""
        model = self._get_model()
        whisper_lang, initial_prompt = self._normalize_lang(lang)

        try:
            with self._lock:
                segments, info = model.transcribe(
                    str(audio_path),
                    language=whisper_lang,
                    task="transcribe",
                    beam_size=self.config.beam_size,
                    temperature=0,
                    vad_filter=self.config.vad_filter,
                    word_timestamps=True,
                    initial_prompt=initial_prompt,
                )

                texts: list[str] = []
                word_probs: list[float] = []
                seg_probs: list[float] = []
                shaky: list[ShakyWord] = []

                for seg in segments:
                    text_part = (getattr(seg, "text", "") or "").strip()
                    if text_part:
                        texts.append(text_part)
                    avg_logprob = float(getattr(seg, "avg_logprob", 0.0))
                    seg_probs.append(_clamp01(math.exp(avg_logprob)))
                    for word_obj in getattr(seg, "words", None) or []:
                        prob = _clamp01(float(getattr(word_obj, "probability", 0.0)))
                        word_probs.append(prob)
                        if prob < self.config.shaky_threshold:
                            cleaned_word = (getattr(word_obj, "word", "") or "").strip()
                            shaky.append(ShakyWord(word=cleaned_word, probability=round(prob, 2)))
        except STTError:
            raise
        except Exception as exc:
            raise STTError(f"Transcription failed: {exc}") from exc

        transcript = " ".join(texts).strip()
        if self.config.romanize_devanagari and _has_devanagari(transcript):
            transcript = _devanagari_to_roman(transcript)
            shaky = [
                ShakyWord(word=_devanagari_to_roman(item.word), probability=item.probability)
                for item in shaky
            ]
        word_conf = _clamp01(sum(word_probs) / len(word_probs)) if word_probs else 0.0
        seg_conf = _clamp01(sum(seg_probs) / len(seg_probs)) if seg_probs else 0.0
        confidence = round(_clamp01((word_conf + seg_conf) / 2), 3) if transcript else 0.0

        duration = max(0.0, float(getattr(info, "duration", 0.0) or 0.0))
        language = getattr(info, "language", None)
        language_prob = _clamp01(float(getattr(info, "language_probability", 0.0) or 0.0))

        return TranscriptionResult(
            transcript=transcript,
            confidence=confidence,
            word_confidence=round(word_conf, 3),
            segment_confidence=round(seg_conf, 3),
            duration_sec=round(duration, 2),
            language=language,
            language_prob=round(language_prob, 2),
            low_confidence_words=shaky,
        )

    def transcribe_bytes(
        self,
        data: bytes,
        filename: str = "audio.ogg",
        lang: str | None = None,
    ) -> TranscriptionResult:
        """Persist bytes to a closed temp file and transcribe safely on all OSes."""
        if not data:
            raise ValueError("Audio data is empty.")

        suffix = Path(filename).suffix or ".ogg"
        tmp_path: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp_file:
                tmp_file.write(data)
                tmp_path = Path(tmp_file.name)
            return self.transcribe(tmp_path, lang=lang)
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)
