#!/usr/bin/env node
/**
 * MunimAI Guided All-in-One Bootstrapper, Compiler & Launcher
 *
 * Interactive Guided Setup (default on normal TTY runs):
 * - Scans your machine for existing repo, uv, Python (>=3.13), Ollama, Chrome, & saved config
 * - Walks you through selecting an LLM provider (Local Ollama, Google Gemini, OpenAI,
 *   Anthropic Claude, or Groq):
 *     - Cloud providers: detects existing API key or prompts for one (masked), with 'back' option
 *     - Local Ollama: checks if Ollama is installed; if missing, asks whether to download &
 *       install it — if you decline, loops right back to choose another provider
 * - Guides Speech-to-Text (faster-whisper) model selection & WhatsApp / Chrome setup
 * - Shows a clear summary to confirm, edit, or run setup-only before making changes
 * - Automatically syncs dependencies, compiles all Python workspace packages to bytecode,
 *   downloads any missing binaries/models with live verbose progress bars & speed,
 *   writes configuration files, and launches MunimAI (`uv run munim-api`)
 *
 * Non-interactive / CLI flag usage (also fully supported):
 *   npm run start
 *   npm run start -- --gemini-key=YOUR_API_KEY
 *   npm run start -- --provider=openai --api-key=YOUR_API_KEY
 *   npm run start -- --provider=ollama --ollama-model=qwen2.5:7b --yes
 *   node launcher.js --help
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Constants & Provider Registry
// ---------------------------------------------------------------------------

const REPO_URL = "https://github.com/TheCodeKage/MunimAI";
const REPO_GIT_URL = "https://github.com/TheCodeKage/MunimAI.git";
const REPO_API_URL = "https://api.github.com/repos/TheCodeKage/MunimAI";

const DEFAULT_OLLAMA_MODEL = "qwen2.5:7b";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_WHISPER_MODEL = "small";
const MIN_PYTHON_MAJOR = 3;
const MIN_PYTHON_MINOR = 13;

export const LLM_PROVIDER_ORDER = ["ollama", "gemini", "openai", "anthropic", "groq"];

export const LLM_PROVIDERS = {
  ollama: {
    id: "ollama",
    label: "Local Ollama",
    shortDesc: "Free, private, runs locally on your machine",
    defaultModel: DEFAULT_OLLAMA_MODEL,
    uvExtra: "ollama",
    pythonModule: "langchain_ollama",
    pipPackage: "langchain-ollama",
    envVar: null,
    altEnvVars: [],
    keyUrl: null,
    isLocal: true,
  },
  gemini: {
    id: "gemini",
    label: "Google Gemini API",
    shortDesc: "Fast cloud LLM with generous free tier",
    defaultModel: DEFAULT_GEMINI_MODEL,
    uvExtra: "gemini",
    pythonModule: "langchain_google_genai",
    pipPackage: "langchain-google-genai",
    envVar: "GEMINI_API_KEY",
    altEnvVars: ["GOOGLE_API_KEY"],
    keyUrl: "https://aistudio.google.com/apikey",
    isLocal: false,
  },
  openai: {
    id: "openai",
    label: "OpenAI API",
    shortDesc: "GPT cloud models (e.g. gpt-4o-mini)",
    defaultModel: "gpt-4o-mini",
    uvExtra: "openai",
    pythonModule: "langchain_openai",
    pipPackage: "langchain-openai",
    envVar: "OPENAI_API_KEY",
    altEnvVars: [],
    keyUrl: "https://platform.openai.com/api-keys",
    isLocal: false,
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic Claude API",
    shortDesc: "Claude cloud models",
    defaultModel: "claude-3-5-haiku-latest",
    uvExtra: "anthropic",
    pythonModule: "langchain_anthropic",
    pipPackage: "langchain-anthropic",
    envVar: "ANTHROPIC_API_KEY",
    altEnvVars: [],
    keyUrl: "https://console.anthropic.com/",
    isLocal: false,
  },
  groq: {
    id: "groq",
    label: "Groq API",
    shortDesc: "Ultra-fast cloud inference (Llama, Mixtral, etc.)",
    defaultModel: "llama-3.3-70b-versatile",
    uvExtra: "groq",
    pythonModule: "langchain_groq",
    pipPackage: "langchain-groq",
    envVar: "GROQ_API_KEY",
    altEnvVars: [],
    keyUrl: "https://console.groq.com/keys",
    isLocal: false,
  },
};

export const WHISPER_MODELS = [
  { id: "tiny", size: "~75 MB", desc: "Fastest, basic accuracy" },
  { id: "base", size: "~145 MB", desc: "Fast, decent accuracy" },
  { id: "small", size: "~480 MB", desc: "Recommended balance for English & Hinglish" },
  { id: "medium", size: "~1.5 GB", desc: "Higher accuracy, slower on CPU" },
  { id: "large-v3", size: "~3.0 GB", desc: "Best accuracy (GPU recommended)" },
];

const LOG_LEVEL_CHOICES = ["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"];

export const ADVANCED_CONFIG_CATEGORIES = [
  {
    id: "app",
    label: "App, Language & Currency",
    file: "settings.toml",
    fileAlias: "settings",
    fileLabel: "config/settings.toml [app]",
    fields: [
      {
        id: "settings:app.name",
        file: "settings.toml",
        fileAlias: "settings",
        section: "app",
        key: "name",
        type: "string",
        defaultValue: "MunimAI",
        desc: "Application display name",
      },
      {
        id: "settings:app.currency",
        file: "settings.toml",
        fileAlias: "settings",
        section: "app",
        key: "currency",
        type: "string",
        defaultValue: "INR",
        desc: "ISO currency code (e.g. INR, USD, EUR)",
      },
      {
        id: "settings:app.currency_symbol",
        file: "settings.toml",
        fileAlias: "settings",
        section: "app",
        key: "currency_symbol",
        type: "string",
        defaultValue: "₹",
        desc: "Currency symbol shown in replies (e.g. ₹, $, €)",
      },
      {
        id: "settings:app.language",
        file: "settings.toml",
        fileAlias: "settings",
        section: "app",
        key: "language",
        type: "enum",
        choices: ["auto", "en", "hinglish"],
        defaultValue: "auto",
        envKey: "MUNIMAI_LANGUAGE",
        desc: "Self-chat reply language (auto matches spoken English/Hinglish)",
      },
      {
        id: "settings:app.reminder_language",
        file: "settings.toml",
        fileAlias: "settings",
        section: "app",
        key: "reminder_language",
        type: "enum",
        choices: ["auto", "en", "hinglish"],
        defaultValue: "auto",
        desc: "Outgoing customer payment reminder language",
      },
      {
        id: "settings:app.default_phone_region",
        file: "settings.toml",
        fileAlias: "settings",
        section: "app",
        key: "default_phone_region",
        type: "string",
        defaultValue: "IN",
        desc: "Default ISO-3166 region for local phone numbers (e.g. IN, US)",
      },
    ],
  },
  {
    id: "server_db_log",
    label: "Server, Database & Logging",
    file: "settings.toml",
    fileAlias: "settings",
    fileLabel: "config/settings.toml [server / database / logging]",
    fields: [
      {
        id: "settings:server.host",
        file: "settings.toml",
        fileAlias: "settings",
        section: "server",
        key: "host",
        type: "string",
        defaultValue: "127.0.0.1",
        envKey: "MUNIMAI_HOST",
        desc: "HTTP server bind host address",
      },
      {
        id: "settings:server.port",
        file: "settings.toml",
        fileAlias: "settings",
        section: "server",
        key: "port",
        type: "int",
        min: 1,
        max: 65535,
        defaultValue: 8000,
        envKey: "MUNIMAI_PORT",
        desc: "HTTP server TCP port (1–65535)",
      },
      {
        id: "settings:database.path",
        file: "settings.toml",
        fileAlias: "settings",
        section: "database",
        key: "path",
        type: "string",
        defaultValue: "data/assistant.db",
        envKey: "MUNIMAI_DB_PATH",
        desc: "SQLite ledger database path",
      },
      {
        id: "settings:database.checkpoint_path",
        file: "settings.toml",
        fileAlias: "settings",
        section: "database",
        key: "checkpoint_path",
        type: "string",
        defaultValue: "data/checkpoints.db",
        envKey: "MUNIMAI_CHECKPOINT_DB_PATH",
        desc: "LangGraph SQLite checkpoint path ('none' for in-memory)",
      },
      {
        id: "settings:database.fuzzy_min_similarity",
        file: "settings.toml",
        fileAlias: "settings",
        section: "database",
        key: "fuzzy_min_similarity",
        type: "float",
        min: 0.0,
        max: 1.0,
        defaultValue: 0.45,
        desc: "Minimum customer fuzzy-match similarity score (0.0–1.0)",
      },
      {
        id: "settings:database.fuzzy_max_candidates",
        file: "settings.toml",
        fileAlias: "settings",
        section: "database",
        key: "fuzzy_max_candidates",
        type: "int",
        min: 1,
        max: 20,
        defaultValue: 5,
        desc: "Maximum fuzzy-match candidates returned (1–20)",
      },
      {
        id: "settings:logging.level",
        file: "settings.toml",
        fileAlias: "settings",
        section: "logging",
        key: "level",
        type: "enum",
        choices: LOG_LEVEL_CHOICES,
        defaultValue: "INFO",
        envKey: "MUNIMAI_LOG_LEVEL",
        desc: "Root application log level",
      },
      {
        id: "settings:logging.log_file",
        file: "settings.toml",
        fileAlias: "settings",
        section: "logging",
        key: "log_file",
        type: "string",
        defaultValue: "data/logs/munim.log",
        envKey: "MUNIMAI_LOG_FILE",
        desc: "Rotating log file path ('none' to disable file logging)",
      },
      {
        id: "settings:logging.max_bytes",
        file: "settings.toml",
        fileAlias: "settings",
        section: "logging",
        key: "max_bytes",
        type: "int",
        min: 1024,
        defaultValue: 5242880,
        desc: "Max bytes per log file before rotation (>= 1024)",
      },
      {
        id: "settings:logging.backup_count",
        file: "settings.toml",
        fileAlias: "settings",
        section: "logging",
        key: "backup_count",
        type: "int",
        min: 0,
        max: 20,
        defaultValue: 3,
        desc: "Number of rotated log backups to keep (0–20)",
      },
      {
        id: "settings:logging.agent_level",
        file: "settings.toml",
        fileAlias: "settings",
        section: "logging",
        key: "agent_level",
        type: "enum",
        choices: LOG_LEVEL_CHOICES,
        defaultValue: "INFO",
        desc: "Agent library log level",
      },
      {
        id: "settings:logging.stt_level",
        file: "settings.toml",
        fileAlias: "settings",
        section: "logging",
        key: "stt_level",
        type: "enum",
        choices: LOG_LEVEL_CHOICES,
        defaultValue: "INFO",
        desc: "STT library log level",
      },
      {
        id: "settings:logging.whatsapp_level",
        file: "settings.toml",
        fileAlias: "settings",
        section: "logging",
        key: "whatsapp_level",
        type: "enum",
        choices: LOG_LEVEL_CHOICES,
        defaultValue: "INFO",
        desc: "WhatsApp library log level",
      },
    ],
  },
  {
    id: "agent",
    label: "Agent Thresholds & LLM Behavior",
    file: "agent.toml",
    fileAlias: "agent",
    fileLabel: "config/agent.toml [agent / agent.llm]",
    fields: [
      {
        id: "agent:agent.illegible_confidence_threshold",
        file: "agent.toml",
        fileAlias: "agent",
        section: "agent",
        key: "illegible_confidence_threshold",
        type: "float",
        min: 0.0,
        max: 1.0,
        defaultValue: 0.4,
        desc: "STT confidence below this asks user to rerecord (0.0–1.0)",
      },
      {
        id: "agent:agent.high_confidence_threshold",
        file: "agent.toml",
        fileAlias: "agent",
        section: "agent",
        key: "high_confidence_threshold",
        type: "float",
        min: 0.0,
        max: 1.0,
        defaultValue: 0.8,
        desc: "STT confidence at/above this counts as high confidence (0.0–1.0)",
      },
      {
        id: "agent:agent.exact_match_threshold",
        file: "agent.toml",
        fileAlias: "agent",
        section: "agent",
        key: "exact_match_threshold",
        type: "float",
        min: 0.0,
        max: 1.0,
        defaultValue: 0.9,
        desc: "Min fuzzy similarity to skip disambiguation confirmation (0.0–1.0)",
      },
      {
        id: "agent:agent.ambiguity_gap_threshold",
        file: "agent.toml",
        fileAlias: "agent",
        section: "agent",
        key: "ambiguity_gap_threshold",
        type: "float",
        min: 0.0,
        max: 1.0,
        defaultValue: 0.1,
        desc: "Top-2 candidate score gap below this triggers confirmation (0.0–1.0)",
      },
      {
        id: "agent:agent.min_transcript_chars",
        file: "agent.toml",
        fileAlias: "agent",
        section: "agent",
        key: "min_transcript_chars",
        type: "int",
        min: 1,
        defaultValue: 2,
        desc: "Minimum non-whitespace transcript characters required (>= 1)",
      },
      {
        id: "agent:agent.default_currency",
        file: "agent.toml",
        fileAlias: "agent",
        section: "agent",
        key: "default_currency",
        type: "string",
        defaultValue: "INR",
        desc: "Default currency code used in agent confirmation prompts",
      },
      {
        id: "agent:agent.llm.use_llm_reporter",
        file: "agent.toml",
        fileAlias: "agent",
        section: "agent.llm",
        key: "use_llm_reporter",
        type: "bool",
        defaultValue: false,
        desc: "Use LLM to format responses instead of deterministic templates",
      },
    ],
  },
  {
    id: "stt_core",
    label: "STT Hardware, Language & Provider",
    file: "stt.toml",
    fileAlias: "stt",
    fileLabel: "config/stt.toml [stt / stt.provider]",
    fields: [
      {
        id: "stt:stt.default_language",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt",
        key: "default_language",
        type: "enum",
        choices: ["auto", "en", "hi", "hi-en"],
        defaultValue: "auto",
        desc: "Default spoken language hint (auto | en | hi | hi-en)",
      },
      {
        id: "stt:stt.prefer_roman_output",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt",
        key: "prefer_roman_output",
        type: "bool",
        defaultValue: true,
        desc: "Prefer Romanized (English/Hinglish) transcript output",
      },
      {
        id: "stt:stt.provider.type",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.provider",
        key: "type",
        type: "string",
        defaultValue: "faster_whisper",
        envKey: "MUNIMAI_STT_PROVIDER",
        desc: "Registered STT provider factory name",
      },
      {
        id: "stt:stt.provider.model_size",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.provider",
        key: "model_size",
        type: "string",
        defaultValue: "small",
        envKey: "MUNIMAI_STT_MODEL_SIZE",
        desc: "Faster-Whisper model size or HuggingFace repo ID",
      },
      {
        id: "stt:stt.provider.device",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.provider",
        key: "device",
        type: "enum",
        choices: ["cpu", "cuda", "auto"],
        defaultValue: "cpu",
        envKey: "MUNIMAI_STT_DEVICE",
        desc: "Inference hardware device (cpu | cuda | auto)",
      },
      {
        id: "stt:stt.provider.compute_type",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.provider",
        key: "compute_type",
        type: "enum",
        choices: ["int8", "int8_float16", "float16", "float32", "default"],
        defaultValue: "int8",
        envKey: "MUNIMAI_STT_COMPUTE_TYPE",
        desc: "CTranslate2 quantization/precision (int8 for CPU, float16 for GPU)",
      },
      {
        id: "stt:stt.provider.local_files_only",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.provider",
        key: "local_files_only",
        type: "bool",
        defaultValue: false,
        envKey: "MUNIMAI_STT_LOCAL_FILES_ONLY",
        desc: "Disallow HuggingFace downloads at runtime (offline cache only)",
      },
      {
        id: "stt:stt.provider.include_timestamps",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.provider",
        key: "include_timestamps",
        type: "bool",
        defaultValue: true,
        desc: "Include word/segment timestamps in Whisper transcripts",
      },
      {
        id: "stt:stt.provider.domain_prompt",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.provider",
        key: "domain_prompt",
        type: "string",
        allowEmpty: true,
        defaultValue:
          "रमेश के नाम पे पांच सौ रुपये उधार चढ़ा दो। सुरेश ने दो सौ रुपये दे दिए। अमित का अब तक का हिसाब कर दो। वर्मा के कितने पैसे बचे हैं। Add 250 rupees to Priya's tab.",
        desc: "Initial domain conditioning prompt for Whisper",
      },
    ],
  },
  {
    id: "stt_pre",
    label: "STT Audio Preprocessing",
    file: "stt.toml",
    fileAlias: "stt",
    fileLabel: "config/stt.toml [stt.preprocessing]",
    fields: [
      {
        id: "stt:stt.preprocessing.target_sample_rate",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "target_sample_rate",
        type: "int",
        min: 1,
        defaultValue: 16000,
        desc: "Target audio sample rate in Hz (default 16000)",
      },
      {
        id: "stt:stt.preprocessing.convert_to_mono",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "convert_to_mono",
        type: "bool",
        defaultValue: true,
        desc: "Downmix multi-channel audio to mono",
      },
      {
        id: "stt:stt.preprocessing.normalize_audio",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "normalize_audio",
        type: "bool",
        defaultValue: true,
        desc: "Normalize peak amplitude before transcription",
      },
      {
        id: "stt:stt.preprocessing.target_peak",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "target_peak",
        type: "float",
        exclusiveMin: 0.0,
        max: 1.0,
        defaultValue: 0.9,
        desc: "Target peak amplitude ratio in (0.0, 1.0]",
      },
      {
        id: "stt:stt.preprocessing.trim_silence",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "trim_silence",
        type: "bool",
        defaultValue: false,
        desc: "Trim leading and trailing silence from audio",
      },
      {
        id: "stt:stt.preprocessing.silence_threshold",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "silence_threshold",
        type: "float",
        min: 0.0,
        max: 1.0,
        defaultValue: 0.015,
        desc: "Normalized amplitude threshold below which samples count as silence (0.0–1.0)",
      },
      {
        id: "stt:stt.preprocessing.silence_padding_ms",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "silence_padding_ms",
        type: "int",
        min: 0,
        defaultValue: 100,
        desc: "Milliseconds of audio padding preserved around trimmed edges (>= 0)",
      },
      {
        id: "stt:stt.preprocessing.max_file_size_bytes",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "max_file_size_bytes",
        type: "int",
        min: 1,
        defaultValue: 26214400,
        desc: "Maximum accepted audio payload size in bytes (default 25 MiB)",
      },
      {
        id: "stt:stt.preprocessing.max_duration_seconds",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "max_duration_seconds",
        type: "float",
        exclusiveMin: 0.0,
        defaultValue: 300.0,
        desc: "Maximum audio duration allowed in seconds (> 0)",
      },
      {
        id: "stt:stt.preprocessing.min_duration_seconds",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.preprocessing",
        key: "min_duration_seconds",
        type: "float",
        min: 0.0,
        defaultValue: 0.0,
        desc: "Minimum audio duration allowed in seconds (>= 0)",
      },
    ],
  },
  {
    id: "stt_post",
    label: "STT Postprocessing & Romanization",
    file: "stt.toml",
    fileAlias: "stt",
    fileLabel: "config/stt.toml [stt.postprocessing]",
    fields: [
      {
        id: "stt:stt.postprocessing.romanize_devanagari",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.postprocessing",
        key: "romanize_devanagari",
        type: "bool",
        defaultValue: true,
        desc: "Transliterate Devanagari script to Roman Hinglish",
      },
      {
        id: "stt:stt.postprocessing.strip_non_roman_diacritics",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.postprocessing",
        key: "strip_non_roman_diacritics",
        type: "bool",
        defaultValue: true,
        desc: "Fold Latin diacritics (e.g. ā -> a) to plain ASCII",
      },
      {
        id: "stt:stt.postprocessing.normalize_whitespace",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.postprocessing",
        key: "normalize_whitespace",
        type: "bool",
        defaultValue: true,
        desc: "Collapse repeated whitespace and trim edges",
      },
      {
        id: "stt:stt.postprocessing.normalize_punctuation",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.postprocessing",
        key: "normalize_punctuation",
        type: "bool",
        defaultValue: true,
        desc: "Normalize Devanagari danda (।) and punctuation spacing",
      },
      {
        id: "stt:stt.postprocessing.default_confidence",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.postprocessing",
        key: "default_confidence",
        type: "float",
        min: 0.0,
        max: 1.0,
        defaultValue: 0.0,
        desc: "Fallback confidence when provider supplies no score (0.0–1.0)",
      },
      {
        id: "stt:stt.postprocessing.min_confidence",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.postprocessing",
        key: "min_confidence",
        type: "float",
        min: 0.0,
        max: 1.0,
        defaultValue: 0.6,
        desc: "Minimum confidence threshold for STT is_confident flag (0.0–1.0)",
      },
      {
        id: "stt:stt.postprocessing.extra_hinglish_markers",
        file: "stt.toml",
        fileAlias: "stt",
        section: "stt.postprocessing",
        key: "extra_hinglish_markers",
        type: "string_list",
        defaultValue: [],
        desc: "Additional Hinglish words for style detection (comma-separated)",
      },
    ],
  },
  {
    id: "wa_core",
    label: "WhatsApp Session, Browser & Safety",
    file: "WhatsApp.toml",
    fileAlias: "whatsapp",
    fileLabel: "config/WhatsApp.toml [whatsapp]",
    fields: [
      {
        id: "whatsapp:whatsapp.session_name",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "session_name",
        type: "string",
        defaultValue: "munim-ai",
        envKey: "WHATSAPP_SESSION_NAME",
        desc: "WPP_Whatsapp session profile name",
      },
      {
        id: "whatsapp:whatsapp.audio_dir",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "audio_dir",
        type: "string",
        defaultValue: "data/audio",
        envKey: "WHATSAPP_AUDIO_DIR",
        desc: "Directory where downloaded voice notes are saved",
      },
      {
        id: "whatsapp:whatsapp.token_dir",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "token_dir",
        type: "string",
        defaultValue: "data/whatsapp_tokens",
        envKey: "WHATSAPP_TOKEN_DIR",
        desc: "Directory storing browser session tokens",
      },
      {
        id: "whatsapp:whatsapp.headless",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "headless",
        type: "bool",
        defaultValue: false,
        envKey: "WHATSAPP_HEADLESS",
        desc: "Run WhatsApp Web browser headless (set false for first QR scan)",
      },
      {
        id: "whatsapp:whatsapp.log_qr",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "log_qr",
        type: "bool",
        defaultValue: true,
        envKey: "WHATSAPP_LOG_QR",
        desc: "Print ASCII WhatsApp QR code to terminal logs",
      },
      {
        id: "whatsapp:whatsapp.browser",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "browser",
        type: "enum",
        choices: ["chromium", "firefox", "webkit"],
        defaultValue: "chromium",
        envKey: "WHATSAPP_BROWSER",
        desc: "Playwright browser engine (chromium | firefox | webkit)",
      },
      {
        id: "whatsapp:whatsapp.channel",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "channel",
        type: "string",
        allowEmpty: true,
        defaultValue: "chrome",
        envKey: "WHATSAPP_CHANNEL",
        desc: 'Browser channel ("chrome", "msedge", or "" for bundled Playwright)',
      },
      {
        id: "whatsapp:whatsapp.wait_for_login",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "wait_for_login",
        type: "bool",
        defaultValue: true,
        envKey: "WHATSAPP_WAIT_FOR_LOGIN",
        desc: "Wait for WhatsApp Web QR login before completing startup",
      },
      {
        id: "whatsapp:whatsapp.max_audio_bytes",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "max_audio_bytes",
        type: "int",
        min: 1,
        defaultValue: 26214400,
        envKey: "WHATSAPP_MAX_AUDIO_BYTES",
        desc: "Maximum voice note download size in bytes (default 25 MiB)",
      },
      {
        id: "whatsapp:whatsapp.include_audio_files",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "include_audio_files",
        type: "bool",
        defaultValue: false,
        envKey: "WHATSAPP_INCLUDE_AUDIO_FILES",
        desc: "Also capture forwarded/attached audio files (not just mic voice notes)",
      },
      {
        id: "whatsapp:whatsapp.self_chat_ids",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "self_chat_ids",
        type: "string_list",
        defaultValue: [],
        envKey: "WHATSAPP_SELF_CHAT_IDS",
        desc: "Optional self JIDs or phone numbers (comma-separated; auto-detected if empty)",
      },
      {
        id: "whatsapp:whatsapp.deduplicate_messages",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "deduplicate_messages",
        type: "bool",
        defaultValue: true,
        envKey: "WHATSAPP_DEDUPLICATE_MESSAGES",
        desc: "Ignore duplicate incoming WhatsApp message IDs",
      },
      {
        id: "whatsapp:whatsapp.max_seen_messages",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "max_seen_messages",
        type: "int",
        min: 1,
        defaultValue: 2048,
        envKey: "WHATSAPP_MAX_SEEN_MESSAGES",
        desc: "LRU cache size for message deduplication (>= 1)",
      },
      {
        id: "whatsapp:whatsapp.confirmation_mode",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "confirmation_mode",
        type: "enum",
        choices: ["poll", "text"],
        defaultValue: "poll",
        envKey: "WHATSAPP_CONFIRMATION_MODE",
        desc: "Confirmation UI mode ('poll' with text fallback, or 'text' only)",
      },
      {
        id: "whatsapp:whatsapp.confirmation_timeout_seconds",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "confirmation_timeout_seconds",
        type: "float",
        min: 0.0,
        defaultValue: 300.0,
        envKey: "WHATSAPP_CONFIRMATION_TIMEOUT",
        desc: "Seconds before a pending confirmation expires (0 disables expiry)",
      },
      {
        id: "whatsapp:whatsapp.allow_group_messages",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "allow_group_messages",
        type: "bool",
        defaultValue: false,
        envKey: "WHATSAPP_ALLOW_GROUP_MESSAGES",
        desc: "Safety guard: allow outbound messages to WhatsApp groups",
      },
      {
        id: "whatsapp:whatsapp.allow_broadcast_messages",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "allow_broadcast_messages",
        type: "bool",
        defaultValue: false,
        envKey: "WHATSAPP_ALLOW_BROADCAST_MESSAGES",
        desc: "Safety guard: allow outbound messages to broadcast lists",
      },
    ],
  },
  {
    id: "wa_webhook",
    label: "WhatsApp Standalone Webhook Adapter",
    file: "WhatsApp.toml",
    fileAlias: "whatsapp",
    fileLabel: "config/WhatsApp.toml [webhook / webhook_headers]",
    supportsWebhookHeaders: true,
    fields: [
      {
        id: "whatsapp:whatsapp.webhook_url",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "webhook_url",
        type: "string",
        allowEmpty: true,
        isUrl: true,
        defaultValue: "http://127.0.0.1:8000/api/v1/voice-notes",
        envKey: "WHATSAPP_WEBHOOK_URL",
        desc: "Standalone webhook URL for munim-whatsapp CLI (http/https or empty)",
      },
      {
        id: "whatsapp:whatsapp.webhook_method",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "webhook_method",
        type: "enum",
        choices: ["POST", "PUT", "PATCH"],
        defaultValue: "POST",
        envKey: "WHATSAPP_WEBHOOK_METHOD",
        desc: "HTTP method for standalone webhook adapter",
      },
      {
        id: "whatsapp:whatsapp.webhook_timeout_seconds",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "webhook_timeout_seconds",
        type: "float",
        exclusiveMin: 0.0,
        defaultValue: 30.0,
        envKey: "WHATSAPP_WEBHOOK_TIMEOUT_SECONDS",
        desc: "Webhook HTTP request timeout in seconds (> 0)",
      },
      {
        id: "whatsapp:whatsapp.webhook_max_retries",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "webhook_max_retries",
        type: "int",
        min: 0,
        defaultValue: 3,
        envKey: "WHATSAPP_WEBHOOK_MAX_RETRIES",
        desc: "Max webhook delivery retry attempts (>= 0)",
      },
      {
        id: "whatsapp:whatsapp.webhook_retry_backoff_seconds",
        file: "WhatsApp.toml",
        fileAlias: "whatsapp",
        section: "whatsapp",
        key: "webhook_retry_backoff_seconds",
        type: "float",
        min: 0.0,
        defaultValue: 1.0,
        envKey: "WHATSAPP_WEBHOOK_RETRY_BACKOFF_SECONDS",
        desc: "Base backoff delay between webhook retries in seconds (>= 0)",
      },
      {
        id: "whatsapp:env.webhook_token",
        file: null,
        fileAlias: "whatsapp",
        section: "env",
        key: "webhook_token",
        type: "secret",
        allowEmpty: true,
        envOnly: true,
        envKey: "WHATSAPP_WEBHOOK_TOKEN",
        defaultValue: "",
        desc: "Optional Bearer token stored in .env as WHATSAPP_WEBHOOK_TOKEN",
      },
    ],
  },
];

export function getAllAdvancedFields() {
  return ADVANCED_CONFIG_CATEGORIES.flatMap((cat) => cat.fields);
}

const ADVANCED_FIELDS_BY_ID = new Map(getAllAdvancedFields().map((f) => [f.id, f]));

export function findAdvancedField(spec) {
  const cleaned = String(spec || "").trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();

  // Exact canonical ID: "<fileAlias>:<section>.<key>"
  for (const field of ADVANCED_FIELDS_BY_ID.values()) {
    if (field.id.toLowerCase() === lower) return field;
  }

  // Match "<fileAlias>:<key>" or "<section>.<key>" or unique "<key>"
  const all = [...ADVANCED_FIELDS_BY_ID.values()];
  const bySectionKey = all.filter(
    (f) => `${f.section}.${f.key}`.toLowerCase() === lower
  );
  if (bySectionKey.length === 1) return bySectionKey[0];

  const byFileKey = all.filter(
    (f) => `${f.fileAlias}:${f.key}`.toLowerCase() === lower
  );
  if (byFileKey.length === 1) return byFileKey[0];

  const byKey = all.filter((f) => f.key.toLowerCase() === lower);
  if (byKey.length === 1) return byKey[0];

  if (bySectionKey.length > 1 || byKey.length > 1) {
    const matches = (bySectionKey.length > 1 ? bySectionKey : byKey)
      .map((f) => f.id)
      .join(", ");
    throw new Error(`Ambiguous config key '${spec}'. Specify one of: ${matches}`);
  }
  return null;
}

export function validateAndParseFieldValue(field, rawValue, allValues = {}) {
  const type = field.type;

  if (type === "bool") {
    if (typeof rawValue === "boolean") return rawValue;
    const s = String(rawValue ?? "").trim().toLowerCase();
    if (["true", "yes", "y", "1"].includes(s)) return true;
    if (["false", "no", "n", "0"].includes(s)) return false;
    throw new Error(`Expected a boolean (true/false) for ${field.key}.`);
  }

  if (type === "int") {
    const s = String(rawValue ?? "").trim();
    if (!/^-?\d+$/.test(s)) {
      throw new Error(`Expected an integer for ${field.key}, got '${s}'.`);
    }
    const n = Number.parseInt(s, 10);
    if (!Number.isSafeInteger(n)) {
      throw new Error(`Integer out of range for ${field.key}.`);
    }
    if (field.min !== undefined && n < field.min) {
      throw new Error(`${field.key} must be >= ${field.min}.`);
    }
    if (field.max !== undefined && n > field.max) {
      throw new Error(`${field.key} must be <= ${field.max}.`);
    }
    return n;
  }

  if (type === "float") {
    const s = String(rawValue ?? "").trim();
    const n = Number(s);
    if (s === "" || !Number.isFinite(n)) {
      throw new Error(`Expected a number for ${field.key}, got '${s}'.`);
    }
    if (field.exclusiveMin !== undefined && n <= field.exclusiveMin) {
      throw new Error(`${field.key} must be > ${field.exclusiveMin}.`);
    }
    if (field.min !== undefined && n < field.min) {
      throw new Error(`${field.key} must be >= ${field.min}.`);
    }
    if (field.max !== undefined && n > field.max) {
      throw new Error(`${field.key} must be <= ${field.max}.`);
    }
    // Cross-field checks matching Python validators
    if (field.id === "agent:agent.illegible_confidence_threshold") {
      const high = allValues["agent:agent.high_confidence_threshold"];
      if (typeof high === "number" && n > high) {
        throw new Error(
          `illegible_confidence_threshold (${n}) cannot exceed high_confidence_threshold (${high}).`
        );
      }
    }
    if (field.id === "agent:agent.high_confidence_threshold") {
      const illegible = allValues["agent:agent.illegible_confidence_threshold"];
      if (typeof illegible === "number" && n < illegible) {
        throw new Error(
          `high_confidence_threshold (${n}) cannot be lower than illegible_confidence_threshold (${illegible}).`
        );
      }
    }
    if (field.id === "stt:stt.preprocessing.min_duration_seconds") {
      const maxDur = allValues["stt:stt.preprocessing.max_duration_seconds"];
      if (typeof maxDur === "number" && n > maxDur) {
        throw new Error(
          `min_duration_seconds (${n}) cannot exceed max_duration_seconds (${maxDur}).`
        );
      }
    }
    if (field.id === "stt:stt.preprocessing.max_duration_seconds") {
      const minDur = allValues["stt:stt.preprocessing.min_duration_seconds"];
      if (typeof minDur === "number" && n < minDur) {
        throw new Error(
          `max_duration_seconds (${n}) cannot be lower than min_duration_seconds (${minDur}).`
        );
      }
    }
    return n;
  }

  if (type === "enum") {
    const s = String(rawValue ?? "").trim();
    const matched = field.choices.find((c) => c.toLowerCase() === s.toLowerCase());
    if (!matched) {
      throw new Error(
        `Invalid value '${s}' for ${field.key}. Allowed: ${field.choices.join(", ")}.`
      );
    }
    return matched;
  }

  if (type === "string_list") {
    if (Array.isArray(rawValue)) {
      return rawValue.map((x) => String(x).trim()).filter(Boolean);
    }
    const s = String(rawValue ?? "").trim();
    if (!s || s.toLowerCase() === "none" || s.toLowerCase() === "clear" || s === "[]") {
      return [];
    }
    return s
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
  }

  if (type === "secret") {
    const s = String(rawValue ?? "").trim();
    if (s.toLowerCase() === "clear") return "";
    return s;
  }

  // Default: string
  const s = String(rawValue ?? "").trim();
  if (!field.allowEmpty && s === "") {
    throw new Error(`${field.key} cannot be empty.`);
  }
  if (field.isUrl && s !== "") {
    let parsed;
    try {
      parsed = new URL(s);
    } catch {
      throw new Error(`${field.key} must be a valid http(s) URL.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`${field.key} must start with http:// or https://.`);
    }
  }
  return s;
}

export function formatConfigFieldValue(field, value) {
  if (field.type === "secret") {
    return value ? maskSecret(String(value)) : "(not set)";
  }
  if (field.type === "string_list") {
    const arr = Array.isArray(value) ? value : [];
    return arr.length > 0 ? `[${arr.join(", ")}]` : "[]";
  }
  if (field.type === "string") {
    const str = String(value ?? "");
    if (str.length > 44) return `"${str.slice(0, 41)}..."`;
    return `"${str}"`;
  }
  return String(value);
}

export function valuesEqual(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => v === b[i]);
  }
  return a === b;
}

export function parseSetFlagExpression(expr) {
  const eqIdx = String(expr || "").indexOf("=");
  if (eqIdx <= 0) {
    throw new Error(
      `Invalid --set expression '${expr}'. Expected format: <file>:<section>.<key>=<value> (e.g. --set settings:server.port=9000).`
    );
  }
  const left = expr.slice(0, eqIdx).trim();
  const rawVal = expr.slice(eqIdx + 1);
  const field = findAdvancedField(left);
  if (!field) {
    throw new Error(
      `Unknown config setting '${left}' in --set. Use <file>:<section>.<key> (e.g. settings:server.port, agent:agent.high_confidence_threshold, stt:stt.provider.device, whatsapp:whatsapp.confirmation_mode).`
    );
  }
  const value = validateAndParseFieldValue(field, rawVal);
  return { field, value };
}

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const IS_LINUX = process.platform === "linux";
const IS_TTY = Boolean(process.stdout.isTTY);
const USE_COLOR = IS_TTY && !process.env.NO_COLOR;

const ANSI = {
  reset: USE_COLOR ? "\x1b[0m" : "",
  bold: USE_COLOR ? "\x1b[1m" : "",
  dim: USE_COLOR ? "\x1b[2m" : "",
  red: USE_COLOR ? "\x1b[31m" : "",
  green: USE_COLOR ? "\x1b[32m" : "",
  yellow: USE_COLOR ? "\x1b[33m" : "",
  blue: USE_COLOR ? "\x1b[34m" : "",
  magenta: USE_COLOR ? "\x1b[35m" : "",
  cyan: USE_COLOR ? "\x1b[36m" : "",
};

const TOTAL_STEPS = 7;

// ---------------------------------------------------------------------------
// Logging & Formatting Helpers
// ---------------------------------------------------------------------------

function timestamp() {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function logInfo(msg) {
  console.log(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.cyan}[INFO]${ANSI.reset}  ${msg}`);
}

function logOk(msg) {
  console.log(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.green}[OK]${ANSI.reset}    ${msg}`);
}

function logWarn(msg) {
  console.log(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.yellow}[WARN]${ANSI.reset}  ${msg}`);
}

function logSkip(msg) {
  console.log(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.magenta}[SKIP]${ANSI.reset}  ${msg}`);
}

function logError(msg) {
  console.error(`${ANSI.dim}[${timestamp()}]${ANSI.reset} ${ANSI.red}[ERROR]${ANSI.reset} ${msg}`);
}

function logStep(stepNum, title) {
  const bar = "─".repeat(66);
  console.log("");
  console.log(`${ANSI.blue}${bar}${ANSI.reset}`);
  console.log(
    `${ANSI.bold}${ANSI.blue}[Step ${stepNum}/${TOTAL_STEPS}]${ANSI.reset} ${ANSI.bold}${title}${ANSI.reset}`
  );
  console.log(`${ANSI.blue}${bar}${ANSI.reset}`);
}

function logSection(title, out = process.stdout) {
  const bar = "─".repeat(66);
  out.write(`\n${ANSI.cyan}${bar}${ANSI.reset}\n`);
  out.write(`${ANSI.bold}${ANSI.cyan}▸ ${title}${ANSI.reset}\n`);
  out.write(`${ANSI.cyan}${bar}${ANSI.reset}\n`);
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx += 1;
  }
  const decimals = idx === 0 ? 0 : idx === 1 ? 1 : 2;
  return `${value.toFixed(decimals)} ${units[idx]}`;
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "--";
  const rounded = Math.ceil(seconds);
  const h = Math.floor(rounded / 3600);
  const m = Math.floor((rounded % 3600) / 60);
  const s = rounded % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${s}s`;
}

export function maskSecret(secret) {
  if (!secret) return "";
  if (secret.length <= 8) return "*".repeat(secret.length);
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`;
}

export function normalizeOllamaModel(model) {
  // Collapse accidental spaces around the tag colon (e.g. "qwen2.5: 7b" -> "qwen2.5:7b")
  return String(model || DEFAULT_OLLAMA_MODEL)
    .trim()
    .replace(/\s*:\s*/g, ":");
}

export function normalizeProviderName(provider) {
  if (!provider) return null;
  const cleaned = String(provider).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (cleaned === "google_genai" || cleaned === "google" || cleaned === "gemini") {
    return "gemini";
  }
  if (cleaned in LLM_PROVIDERS) {
    return cleaned;
  }
  return null;
}

export function getProviderMeta(providerId) {
  const normalized = normalizeProviderName(providerId);
  if (!normalized || !(normalized in LLM_PROVIDERS)) {
    throw new Error(
      `Unsupported LLM provider '${providerId}'. Supported: ${LLM_PROVIDER_ORDER.join(", ")}`
    );
  }
  return LLM_PROVIDERS[normalized];
}

// ---------------------------------------------------------------------------
// Real-Time Verbose Progress & Speed Tracker
// ---------------------------------------------------------------------------

export class ProgressTracker {
  constructor(label, totalBytes = 0, stream = process.stdout) {
    this.label = label;
    this.totalBytes = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : 0;
    this.downloadedBytes = 0;
    this.startTime = Date.now();
    this.lastRenderTime = 0;
    this.samples = [{ time: this.startTime, bytes: 0 }];
    this.spinnerIdx = 0;
    this.stream = stream;
    this.finished = false;
  }

  setTotal(totalBytes) {
    if (Number.isFinite(totalBytes) && totalBytes > 0) {
      this.totalBytes = totalBytes;
    }
  }

  add(deltaBytes) {
    this.update(this.downloadedBytes + deltaBytes);
  }

  update(downloadedBytes, totalBytes = null) {
    if (this.finished) return;
    if (totalBytes !== null && Number.isFinite(totalBytes) && totalBytes > 0) {
      this.totalBytes = totalBytes;
    }
    const now = Date.now();
    this.downloadedBytes = Math.max(0, downloadedBytes);
    this.samples.push({ time: now, bytes: this.downloadedBytes });

    // Maintain a 2-second rolling window for smooth instantaneous speed
    const cutoff = now - 2000;
    while (this.samples.length > 2 && this.samples[0].time < cutoff) {
      this.samples.shift();
    }

    const minInterval = IS_TTY ? 80 : 500;
    if (now - this.lastRenderTime >= minInterval) {
      this.render(now);
    }
  }

  getSpeedBytesPerSec(now = Date.now()) {
    if (this.samples.length >= 2) {
      const oldest = this.samples[0];
      const latest = this.samples[this.samples.length - 1];
      const dt = (latest.time - oldest.time) / 1000;
      const db = latest.bytes - oldest.bytes;
      if (dt > 0.05 && db >= 0) {
        return db / dt;
      }
    }
    const elapsed = (now - this.startTime) / 1000;
    return elapsed > 0 ? this.downloadedBytes / elapsed : 0;
  }

  formatLine(now = Date.now()) {
    const speed = this.getSpeedBytesPerSec(now);
    const speedStr = `${formatBytes(speed)}/s`;
    const shortLabel =
      this.label.length > 32 ? `${this.label.slice(0, 29)}...` : this.label.padEnd(32, " ");

    if (this.totalBytes > 0) {
      const ratio = Math.min(1, this.downloadedBytes / this.totalBytes);
      const pct = (ratio * 100).toFixed(1).padStart(5, " ");
      const barWidth = 24;
      const filled = Math.round(ratio * barWidth);
      const bar = "█".repeat(filled) + "░".repeat(barWidth - filled);
      const remaining = Math.max(0, this.totalBytes - this.downloadedBytes);
      const eta = speed > 0 ? formatDuration(remaining / speed) : "--";
      return `  ${ANSI.cyan}↓${ANSI.reset} ${shortLabel} [${ANSI.green}${bar}${ANSI.reset}] ${pct}% | ${formatBytes(this.downloadedBytes)} / ${formatBytes(this.totalBytes)} | ${ANSI.yellow}${speedStr}${ANSI.reset} | ETA ${eta}`;
    }

    const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
    const frame = frames[this.spinnerIdx % frames.length];
    this.spinnerIdx += 1;
    const elapsed = formatDuration((now - this.startTime) / 1000);
    return `  ${ANSI.cyan}${frame}${ANSI.reset} ${shortLabel} ${formatBytes(this.downloadedBytes)} downloaded | ${ANSI.yellow}${speedStr}${ANSI.reset} | elapsed ${elapsed}`;
  }

  render(now = Date.now()) {
    this.lastRenderTime = now;
    const line = this.formatLine(now);
    if (IS_TTY) {
      this.stream.write(`\r${line}\x1b[K`);
    } else {
      this.stream.write(`${line}\n`);
    }
  }

  finish(extraNote = "") {
    if (this.finished) return;
    this.finished = true;
    const now = Date.now();
    if (this.totalBytes > 0 && this.downloadedBytes < this.totalBytes) {
      this.downloadedBytes = this.totalBytes;
    }
    const elapsedSec = Math.max(0.001, (now - this.startTime) / 1000);
    const avgSpeed = `${formatBytes(this.downloadedBytes / elapsedSec)}/s`;
    const sizeText = formatBytes(this.totalBytes || this.downloadedBytes);
    const suffix = extraNote ? ` (${extraNote})` : "";
    const line = `  ${ANSI.green}✓${ANSI.reset} ${this.label} — ${sizeText} in ${formatDuration(elapsedSec)} (avg ${avgSpeed})${suffix}`;
    if (IS_TTY) {
      this.stream.write(`\r${line}\x1b[K\n`);
    } else {
      this.stream.write(`${line}\n`);
    }
  }
}

// ---------------------------------------------------------------------------
// Interactive Guided Prompting (Zero Dependencies, TTY + Piped-Stream Safe)
// ---------------------------------------------------------------------------

export class UserCancelledError extends Error {
  constructor(message = "Setup cancelled by user.") {
    super(message);
    this.name = "UserCancelledError";
  }
}

export class PromptUI {
  constructor({ input = process.stdin, output = process.stdout } = {}) {
    this.input = input;
    this.output = output;
    this.isInteractiveTty = Boolean(
      input && input.isTTY && typeof input.setRawMode === "function"
    );
    this._bufferedLines = [];
    this._lineResolvers = [];
    this._streamClosed = false;
    this._rl = null;
  }

  write(text) {
    this.output.write(text);
  }

  writeln(text = "") {
    this.output.write(`${text}\n`);
  }

  _ensureNonTtyReader() {
    if (this._rl) return;
    this._rl = readline.createInterface({
      input: this.input,
      crlfDelay: Infinity,
      terminal: false,
    });
    this._rl.on("line", (line) => {
      if (this._lineResolvers.length > 0) {
        const { resolve } = this._lineResolvers.shift();
        resolve(line);
      } else {
        this._bufferedLines.push(line);
      }
    });
    this._rl.on("close", () => {
      this._streamClosed = true;
      while (this._lineResolvers.length > 0) {
        const { reject } = this._lineResolvers.shift();
        reject(new UserCancelledError("Input stream closed."));
      }
    });
  }

  async _readLine(promptText) {
    if (!this.isInteractiveTty) {
      this._ensureNonTtyReader();
      this.output.write(promptText);
      if (this._bufferedLines.length > 0) {
        return this._bufferedLines.shift();
      }
      if (this._streamClosed) {
        throw new UserCancelledError("Input stream closed.");
      }
      return await new Promise((resolve, reject) => {
        this._lineResolvers.push({ resolve, reject });
      });
    }

    return await new Promise((resolve, reject) => {
      const rl = readline.createInterface({
        input: this.input,
        output: this.output,
        terminal: true,
      });
      let settled = false;

      const onSigInt = () => {
        if (settled) return;
        settled = true;
        rl.close();
        this.output.write("\n");
        reject(new UserCancelledError());
      };

      const onClose = () => {
        if (settled) return;
        settled = true;
        reject(new UserCancelledError("Input closed."));
      };

      rl.once("SIGINT", onSigInt);
      rl.once("close", onClose);
      rl.question(promptText, (answer) => {
        if (settled) return;
        settled = true;
        rl.removeListener("SIGINT", onSigInt);
        rl.removeListener("close", onClose);
        rl.close();
        resolve(answer);
      });
    });
  }

  async ask(question, { defaultValue = null, allowEmpty = true } = {}) {
    const defaultHint =
      defaultValue !== null && defaultValue !== undefined && defaultValue !== ""
        ? ` ${ANSI.dim}[${defaultValue}]${ANSI.reset}`
        : "";
    while (true) {
      const raw = await this._readLine(`${ANSI.bold}?${ANSI.reset} ${question}${defaultHint}: `);
      const trimmed = raw.trim();
      if (trimmed !== "") return trimmed;
      if (defaultValue !== null && defaultValue !== undefined) return String(defaultValue);
      if (allowEmpty) return "";
      this.writeln(`  ${ANSI.yellow}Please enter a value.${ANSI.reset}`);
    }
  }

  async confirm(question, defaultYes = true) {
    const hint = defaultYes ? "[Y/n]" : "[y/N]";
    while (true) {
      const raw = await this._readLine(
        `${ANSI.bold}?${ANSI.reset} ${question} ${ANSI.dim}${hint}${ANSI.reset}: `
      );
      const ans = raw.trim().toLowerCase();
      if (ans === "") return defaultYes;
      if (ans === "y" || ans === "yes") return true;
      if (ans === "n" || ans === "no") return false;
      this.writeln(`  ${ANSI.yellow}Please answer 'y' or 'n'.${ANSI.reset}`);
    }
  }

  async choose(question, items, { defaultIndex = 0, allowBack = false } = {}) {
    const safeDefault =
      defaultIndex >= 0 && defaultIndex < items.length ? defaultIndex : 0;

    this.writeln(`\n${ANSI.bold}? ${question}${ANSI.reset}`);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const num = `${ANSI.cyan}[${i + 1}]${ANSI.reset}`;
      const isDefault = i === safeDefault;
      const label = isDefault
        ? `${ANSI.bold}${item.label}${ANSI.reset}`
        : item.label;
      const desc = item.desc ? ` ${ANSI.dim}— ${item.desc}${ANSI.reset}` : "";
      const badge = item.badge ? ` ${item.badge}` : "";
      const defTag = isDefault ? ` ${ANSI.green}(default)${ANSI.reset}` : "";
      this.writeln(`  ${num} ${label}${desc}${badge}${defTag}`);
    }
    if (allowBack) {
      this.writeln(`  ${ANSI.dim}[b] Back${ANSI.reset}`);
    }

    const backHint = allowBack ? " or 'b' to go back" : "";
    while (true) {
      const raw = await this._readLine(
        `  ${ANSI.bold}Select [1-${items.length}]${ANSI.reset} ${ANSI.dim}(Enter for ${safeDefault + 1}${backHint})${ANSI.reset}: `
      );
      const ans = raw.trim().toLowerCase();
      if (ans === "") {
        return items[safeDefault].value;
      }
      if (allowBack && (ans === "b" || ans === "back")) {
        return "__BACK__";
      }
      const asNum = Number.parseInt(ans, 10);
      if (Number.isInteger(asNum) && String(asNum) === ans && asNum >= 1 && asNum <= items.length) {
        return items[asNum - 1].value;
      }
      const matched = items.find(
        (it) =>
          String(it.value).toLowerCase() === ans ||
          (Array.isArray(it.aliases) && it.aliases.some((a) => a.toLowerCase() === ans))
      );
      if (matched) {
        return matched.value;
      }
      this.writeln(
        `  ${ANSI.yellow}Invalid choice '${raw.trim()}'. Enter a number from 1 to ${items.length}${backHint}.${ANSI.reset}`
      );
    }
  }

  async askSecret(question, { allowBack = true } = {}) {
    const backHint = allowBack
      ? ` ${ANSI.dim}(leave blank or type 'back' to go back)${ANSI.reset}`
      : "";
    const promptText = `${ANSI.bold}?${ANSI.reset} ${question}${backHint}: `;

    while (true) {
      let trimmed;
      if (!this.isInteractiveTty) {
        trimmed = (await this._readLine(promptText)).trim();
      } else {
        trimmed = await new Promise((resolve, reject) => {
          const stdin = this.input;
          const stdout = this.output;
          const wasRaw = Boolean(stdin.isRaw);
          let value = "";
          let finished = false;

          stdout.write(promptText);
          stdin.setRawMode(true);
          stdin.resume();

          const cleanup = () => {
            if (finished) return;
            finished = true;
            stdin.removeListener("data", onData);
            try {
              stdin.setRawMode(wasRaw);
            } catch {
              // Ignore if terminal already closed
            }
            stdin.pause();
          };

          const finishSubmit = () => {
            cleanup();
            stdout.write("\n");
            resolve(value.trim());
          };

          const onData = (chunk) => {
            const str = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
            // Ignore ANSI arrow / function escape sequences
            if (str.startsWith("\x1b")) {
              return;
            }
            for (const ch of str) {
              if (ch === "\u0003") {
                // Ctrl+C
                cleanup();
                stdout.write("\n");
                reject(new UserCancelledError());
                return;
              }
              if (ch === "\u0004") {
                // Ctrl+D (EOF)
                cleanup();
                stdout.write("\n");
                reject(new UserCancelledError("Input closed."));
                return;
              }
              if (ch === "\r" || ch === "\n") {
                finishSubmit();
                return;
              }
              if (ch === "\u007f" || ch === "\b") {
                if (value.length > 0) {
                  value = value.slice(0, -1);
                  stdout.write("\b \b");
                }
                continue;
              }
              if (ch >= " ") {
                value += ch;
                stdout.write("*");
              }
            }
          };

          stdin.on("data", onData);
        });
      }

      if (allowBack && (trimmed === "" || trimmed.toLowerCase() === "back")) {
        return "__BACK__";
      }
      if (trimmed !== "") {
        return trimmed;
      }
      this.writeln(`  ${ANSI.yellow}API key cannot be empty. Please enter a valid key.${ANSI.reset}`);
    }
  }

  close() {
    if (this._rl) {
      this._rl.close();
      this._rl = null;
    }
  }
}

// ---------------------------------------------------------------------------
// CLI Argument Parsing (supports both `npm run start -- --flag` and `npm run start --flag`)
// ---------------------------------------------------------------------------

export function parseArgs(argv = process.argv.slice(2), env = process.env) {
  const options = {
    provider: null,
    apiKey: null,
    model: null,
    geminiKey: null,
    geminiModel: DEFAULT_GEMINI_MODEL,
    ollamaModel: DEFAULT_OLLAMA_MODEL,
    whisperModel: null,
    installDir: null,
    whatsappEnabled: null,
    whatsappHeadless: null,
    installPlaywrightChromium: false,
    forceDownload: false,
    setupOnly: false,
    nonInteractive: false,
    guided: false,
    advanced: false,
    advancedOverrides: {},
    webhookHeaders: {},
    explicitProvider: false,
    help: false,
  };

  const applySetExpr = (expr) => {
    const { field, value } = parseSetFlagExpression(expr);
    options.advancedOverrides[field.id] = value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--setup-only") {
      options.setupOnly = true;
    } else if (arg === "--force-download") {
      options.forceDownload = true;
    } else if (arg === "-y" || arg === "--yes" || arg === "--non-interactive") {
      options.nonInteractive = true;
    } else if (arg === "--guided" || arg === "--interactive" || arg === "--reconfigure") {
      options.guided = true;
    } else if (arg === "--advanced") {
      options.advanced = true;
      options.guided = true;
    } else if (arg.startsWith("--set=")) {
      applySetExpr(arg.slice("--set=".length));
    } else if (arg === "--set") {
      const next = argv[++i];
      if (!next) {
        throw new Error("--set requires <file>:<section>.<key>=<value>.");
      }
      applySetExpr(next);
    } else if (arg === "--whatsapp") {
      options.whatsappEnabled = true;
    } else if (arg === "--no-whatsapp") {
      options.whatsappEnabled = false;
    } else if (arg.startsWith("--provider=")) {
      const val = normalizeProviderName(arg.slice("--provider=".length));
      if (!val) {
        throw new Error(
          `Unsupported --provider value '${arg.slice("--provider=".length)}'. Supported: ${LLM_PROVIDER_ORDER.join(", ")}`
        );
      }
      options.provider = val;
      options.explicitProvider = true;
    } else if (arg === "--provider") {
      const next = argv[++i];
      const val = normalizeProviderName(next);
      if (!val) {
        throw new Error(
          `--provider requires one of: ${LLM_PROVIDER_ORDER.join(", ")}`
        );
      }
      options.provider = val;
      options.explicitProvider = true;
    } else if (arg.startsWith("--api-key=")) {
      options.apiKey = arg.slice("--api-key=".length).trim();
    } else if (arg === "--api-key") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--api-key requires an API key value.");
      }
      options.apiKey = next.trim();
      i += 1;
    } else if (arg.startsWith("--model=")) {
      options.model = arg.slice("--model=".length).trim();
    } else if (arg === "--model") {
      options.model = (argv[++i] || "").trim();
    } else if (arg.startsWith("--gemini-key=")) {
      options.geminiKey = arg.slice("--gemini-key=".length).trim();
      options.explicitProvider = true;
    } else if (arg === "--gemini-key") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--gemini-key requires an API key value (e.g. --gemini-key=YOUR_API_KEY).");
      }
      options.geminiKey = next.trim();
      options.explicitProvider = true;
      i += 1;
    } else if (arg.startsWith("--gemini-model=")) {
      options.geminiModel = arg.slice("--gemini-model=".length).trim();
    } else if (arg === "--gemini-model") {
      options.geminiModel = (argv[++i] || "").trim();
    } else if (arg.startsWith("--ollama-model=")) {
      options.ollamaModel = normalizeOllamaModel(arg.slice("--ollama-model=".length));
    } else if (arg === "--ollama-model") {
      options.ollamaModel = normalizeOllamaModel(argv[++i]);
    } else if (arg.startsWith("--whisper-model=")) {
      options.whisperModel = arg.slice("--whisper-model=".length).trim();
    } else if (arg === "--whisper-model") {
      options.whisperModel = (argv[++i] || "").trim();
    } else if (arg.startsWith("--dir=")) {
      options.installDir = arg.slice("--dir=".length).trim();
    } else if (arg === "--dir") {
      options.installDir = (argv[++i] || "").trim();
    }
  }

  // Fallback to npm_config_* when the user runs `npm run start --gemini-key=...` without `--`
  if (options.geminiKey === null && env.npm_config_gemini_key !== undefined) {
    const val = String(env.npm_config_gemini_key).trim();
    if (val === "" || val === "true") {
      throw new Error(
        "--gemini-key requires an API key value (e.g. npm run start -- --gemini-key=YOUR_API_KEY)."
      );
    }
    options.geminiKey = val;
    options.explicitProvider = true;
  }
  if (!options.provider && env.npm_config_provider && env.npm_config_provider !== "true") {
    const val = normalizeProviderName(env.npm_config_provider);
    if (!val) {
      throw new Error(
        `Unsupported --provider value '${env.npm_config_provider}'. Supported: ${LLM_PROVIDER_ORDER.join(", ")}`
      );
    }
    options.provider = val;
    options.explicitProvider = true;
  }
  if (options.apiKey === null && env.npm_config_api_key && env.npm_config_api_key !== "true") {
    options.apiKey = String(env.npm_config_api_key).trim();
  }
  if (!options.model && env.npm_config_model && env.npm_config_model !== "true") {
    options.model = String(env.npm_config_model).trim();
  }
  if (!options.installDir && env.npm_config_dir && env.npm_config_dir !== "true") {
    options.installDir = String(env.npm_config_dir).trim();
  }
  if (
    options.geminiModel === DEFAULT_GEMINI_MODEL &&
    env.npm_config_gemini_model &&
    env.npm_config_gemini_model !== "true"
  ) {
    options.geminiModel = String(env.npm_config_gemini_model).trim();
  }
  if (
    options.ollamaModel === DEFAULT_OLLAMA_MODEL &&
    env.npm_config_ollama_model &&
    env.npm_config_ollama_model !== "true"
  ) {
    options.ollamaModel = normalizeOllamaModel(env.npm_config_ollama_model);
  }
  if (
    !options.whisperModel &&
    env.npm_config_whisper_model &&
    env.npm_config_whisper_model !== "true"
  ) {
    options.whisperModel = String(env.npm_config_whisper_model).trim();
  }
  if (!options.setupOnly && env.npm_config_setup_only === "true") {
    options.setupOnly = true;
  }
  if (!options.forceDownload && env.npm_config_force_download === "true") {
    options.forceDownload = true;
  }
  if (!options.nonInteractive && (env.npm_config_yes === "true" || env.npm_config_non_interactive === "true")) {
    options.nonInteractive = true;
  }
  if (!options.guided && (env.npm_config_guided === "true" || env.npm_config_reconfigure === "true")) {
    options.guided = true;
  }
  if (!options.advanced && env.npm_config_advanced === "true") {
    options.advanced = true;
    options.guided = true;
  }

  if (options.geminiKey !== null && options.geminiKey.length === 0) {
    throw new Error("--gemini-key cannot be empty. Provide a valid Google Gemini API key.");
  }
  if (options.apiKey !== null && options.apiKey.length === 0) {
    throw new Error("--api-key cannot be empty.");
  }

  // Reconcile --gemini-key with unified provider/apiKey/model fields
  if (options.geminiKey) {
    options.provider = "gemini";
    options.apiKey = options.geminiKey;
    if (!options.model) {
      options.model = options.geminiModel;
    }
  } else if (options.provider === "ollama" && !options.model) {
    options.model = options.ollamaModel;
  } else if (options.provider === "gemini" && !options.model) {
    options.model = options.geminiModel;
  } else if (options.provider && !options.model) {
    options.model = LLM_PROVIDERS[options.provider].defaultModel;
  }

  if (options.provider === "ollama" && options.model) {
    options.model = normalizeOllamaModel(options.model);
    options.ollamaModel = options.model;
  }

  return options;
}

export function shouldRunGuidedSetup(
  options,
  stdin = process.stdin,
  stdout = process.stdout
) {
  if (options.nonInteractive) return false;
  const interactiveTty = Boolean(stdin?.isTTY && stdout?.isTTY);
  if (!interactiveTty) return false;
  if (options.guided) return true;
  if (options.explicitProvider) return false;
  return true;
}

function printHelp() {
  console.log(`
${ANSI.bold}MunimAI Guided Launcher${ANSI.reset}
Interactive setup wizard, automatic Python workspace compiler, verbose model/tool
downloader, and MunimAI server launcher.

On a normal interactive run (${ANSI.cyan}npm run start${ANSI.reset}), MunimAI launches a guided setup
that checks required resources, lets you choose your LLM provider (Ollama, Gemini,
OpenAI, Anthropic, or Groq), prompts for API keys or Ollama installation, configures
Whisper STT & WhatsApp, automatically compiles all workspace packages, and starts MunimAI.

${ANSI.bold}Usage:${ANSI.reset}
  npm run start                                   ${ANSI.dim}# Guided interactive setup & launch${ANSI.reset}
  npm run start -- --reconfigure                  ${ANSI.dim}# Force guided setup even with flags${ANSI.reset}
  npm run start -- --gemini-key=YOUR_API_KEY      ${ANSI.dim}# Quick non-interactive Gemini run${ANSI.reset}
  npm run start -- --provider=openai --api-key=KEY
  npm run start -- --provider=ollama --yes        ${ANSI.dim}# Quick non-interactive Ollama run${ANSI.reset}
  node launcher.js [options]

${ANSI.bold}Options:${ANSI.reset}
  --provider=<name>        LLM provider: ${LLM_PROVIDER_ORDER.join(" | ")}
  --api-key=<key>          API key for the chosen cloud provider
  --model=<model>          LLM model name for the chosen provider
  --gemini-key=<key>       Shortcut: select Gemini provider with this API key
  --gemini-model=<model>   Gemini model to write to config/agent.toml (default: ${DEFAULT_GEMINI_MODEL})
  --ollama-model=<model>   Ollama model to configure & pull (default: ${DEFAULT_OLLAMA_MODEL})
  --whisper-model=<size>   Faster-Whisper model size (tiny|base|small|medium|large-v3)
  --whatsapp               Enable WhatsApp Web integration
  --no-whatsapp            Disable WhatsApp Web (HTTP API & /docs only)
  --dir=<path>             Target directory for MunimAI (default: current dir if repo, else ./MunimAI)
  --force-download         Re-download MunimAI from GitHub into --dir even if files exist
  --setup-only             Complete setup, compilation, & downloads without launching the server
  --advanced               Open the interactive Advanced Configuration studio (all config/*.toml)
  --set <spec>=<value>     Override any config/*.toml setting (repeatable), e.g.:
                             --set settings:server.port=9000
                             --set stt:stt.provider.device=cuda
                             --set agent:agent.high_confidence_threshold=0.75
                             --set whatsapp:whatsapp.confirmation_mode=text
  --reconfigure, --guided  Always run the interactive guided setup wizard
  -y, --yes, --non-interactive
                           Skip interactive prompts and proceed automatically
  -h, --help               Show this help message
`);
}

// ---------------------------------------------------------------------------
// Process & Filesystem Utilities
// ---------------------------------------------------------------------------

function prependPathDir(dir) {
  if (!dir) return;
  const resolved = path.resolve(dir);
  const sep = IS_WIN ? ";" : ":";
  const current = (process.env.PATH || "").split(sep).filter(Boolean);
  const exists = current.some((entry) =>
    IS_WIN ? entry.toLowerCase() === resolved.toLowerCase() : entry === resolved
  );
  if (!exists) {
    process.env.PATH = [resolved, ...current].join(sep);
  }
}

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dirExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function runCapture(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    ...opts,
  });
  return {
    status: result.status,
    stdout: (result.stdout || "").trim(),
    stderr: (result.stderr || "").trim(),
    error: result.error || null,
  };
}

function runStreaming(command, args, opts = {}) {
  return new Promise((resolve, reject) => {
    logInfo(`Running: ${command} ${args.join(" ")}`);
    const child = spawn(command, args, {
      stdio: "inherit",
      windowsHide: false,
      ...opts,
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolve({ code, signal });
      } else {
        reject(
          new Error(
            `Command failed (${command} ${args.join(" ")}): exit code ${code ?? signal}`
          )
        );
      }
    });
  });
}

function whichExecutable(name) {
  const cmd = IS_WIN ? "where" : "which";
  const res = runCapture(cmd, [name]);
  if (res.status === 0 && res.stdout) {
    const first = res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fileExists(first)) return first;
  }
  return null;
}

function findChromeBinary() {
  if (IS_WIN) {
    const onPath = whichExecutable("chrome");
    if (onPath) return onPath;
    const candidates = [
      path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "Google", "Chrome", "Application", "chrome.exe"),
      path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    ];
    for (const c of candidates) {
      if (c && fileExists(c)) return c;
    }
    return null;
  }
  if (IS_MAC) {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      path.join(os.homedir(), "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
    ];
    for (const c of candidates) {
      if (fileExists(c)) return c;
    }
    return null;
  }
  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    const found = whichExecutable(bin);
    if (found) return found;
  }
  return null;
}

function hasWhatsAppSession(repoDir) {
  if (!repoDir) return false;
  const tokenDir = path.join(repoDir, "data", "whatsapp_tokens");
  if (!dirExists(tokenDir)) return false;
  try {
    const entries = fs.readdirSync(tokenDir).filter((name) => !name.startsWith("."));
    return entries.length > 0;
  } catch {
    return false;
  }
}

async function findFileRecursive(rootDir, targetNames) {
  const wanted = new Set(targetNames.map((n) => (IS_WIN ? n.toLowerCase() : n)));
  const queue = [rootDir];
  while (queue.length > 0) {
    const current = queue.shift();
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const cmp = IS_WIN ? entry.name.toLowerCase() : entry.name;
      if (entry.isFile() && wanted.has(cmp)) {
        return fullPath;
      }
      if (entry.isDirectory()) {
        queue.push(fullPath);
      }
    }
  }
  return null;
}

async function downloadFile(url, destPath, label) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.download.${Date.now()}`;

  logInfo(`Downloading ${label}`);
  logInfo(`  URL: ${url}`);

  const response = await fetch(url, {
    redirect: "follow",
    headers: { "User-Agent": "MunimAI-Launcher/1.0" },
  });

  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} ${response.statusText} while downloading ${url}`);
  }

  const contentLengthHeader = response.headers.get("content-length");
  const totalBytes = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : 0;
  const tracker = new ProgressTracker(label, totalBytes);
  const outStream = fs.createWriteStream(tmpPath);

  try {
    for await (const chunk of response.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!outStream.write(buf)) {
        await new Promise((resolve, reject) => {
          outStream.once("drain", resolve);
          outStream.once("error", reject);
        });
      }
      tracker.add(buf.length);
    }

    await new Promise((resolve, reject) => {
      outStream.end(() => resolve());
      outStream.once("error", reject);
    });

    await fsp.rename(tmpPath, destPath);
    tracker.finish();
    return destPath;
  } catch (err) {
    outStream.destroy();
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

async function extractZip(zipPath, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  if (IS_WIN) {
    const escapedZip = zipPath.replace(/'/g, "''");
    const escapedDest = destDir.replace(/'/g, "''");
    await runStreaming("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Expand-Archive -LiteralPath '${escapedZip}' -DestinationPath '${escapedDest}' -Force`,
    ]);
    return;
  }

  if (whichExecutable("unzip")) {
    await runStreaming("unzip", ["-qo", zipPath, "-d", destDir]);
  } else if (whichExecutable("tar")) {
    await runStreaming("tar", ["-xf", zipPath, "-C", destDir]);
  } else if (whichExecutable("python3")) {
    await runStreaming("python3", ["-m", "zipfile", "-e", zipPath, destDir]);
  } else {
    throw new Error("No zip extraction utility found (unzip, tar, or python3).");
  }
}

async function extractTarGz(archivePath, destDir) {
  await fsp.mkdir(destDir, { recursive: true });
  await runStreaming("tar", ["-xzf", archivePath, "-C", destDir]);
}

// ---------------------------------------------------------------------------
// TOML & .env Configuration Helpers
// ---------------------------------------------------------------------------

function escapeTomlString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatTomlValue(value) {
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlValue(item)).join(", ")}]`;
  }
  return `"${escapeTomlString(value)}"`;
}

/**
 * Update or insert key=value entries inside a specific TOML `[section]`
 * while preserving comments, formatting, line endings, and unrelated sections.
 */
export function upsertTomlSectionKeys(content, sectionName, updates) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);
  const remaining = new Map(Object.entries(updates));

  let inTargetSection = false;
  let foundTargetSection = false;
  let lastContentIdxInTarget = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      if (inTargetSection && remaining.size > 0) {
        const toInsert = [...remaining.entries()].map(
          ([k, v]) => `${k} = ${formatTomlValue(v)}`
        );
        lines.splice(lastContentIdxInTarget + 1, 0, ...toInsert);
        i += toInsert.length;
        remaining.clear();
      }
      inTargetSection = headerMatch[1].trim() === sectionName;
      if (inTargetSection) {
        foundTargetSection = true;
        lastContentIdxInTarget = i;
      }
      continue;
    }

    if (inTargetSection) {
      if (line.trim() !== "") {
        lastContentIdxInTarget = i;
      }
      for (const [key, value] of remaining.entries()) {
        const keyRe = new RegExp(`^(\\s*)${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s*=\\s*)(.*)$`);
        const match = line.match(keyRe);
        if (match) {
          lines[i] = `${match[1]}${key} = ${formatTomlValue(value)}`;
          remaining.delete(key);
          break;
        }
      }
    }
  }

  if (foundTargetSection && remaining.size > 0) {
    const toInsert = [...remaining.entries()].map(
      ([k, v]) => `${k} = ${formatTomlValue(v)}`
    );
    lines.splice(lastContentIdxInTarget + 1, 0, ...toInsert);
    remaining.clear();
  } else if (!foundTargetSection && remaining.size > 0) {
    if (lines.length > 0 && lines[lines.length - 1].trim() !== "") {
      lines.push("");
    }
    lines.push(`[${sectionName}]`);
    for (const [k, v] of remaining.entries()) {
      lines.push(`${k} = ${formatTomlValue(v)}`);
    }
  }

  let output = lines.join(eol);
  if (!output.endsWith(eol)) output += eol;
  return output;
}

function parseTomlQuotedString(raw, quoteChar) {
  let out = "";
  let escaped = false;
  for (let i = 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quoteChar === '"' && escaped) {
      if (ch === "n") out += "\n";
      else if (ch === "t") out += "\t";
      else if (ch === "r") out += "\r";
      else out += ch;
      escaped = false;
      continue;
    }
    if (quoteChar === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === quoteChar) {
      return out;
    }
    out += ch;
  }
  return out;
}

function stripTomlInlineComment(raw) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "#") {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

export function parseTomlStringArray(raw) {
  const cleaned = stripTomlInlineComment(raw);
  if (!cleaned.startsWith("[") || !cleaned.endsWith("]")) {
    return [];
  }
  const inner = cleaned.slice(1, -1).trim();
  if (!inner) return [];

  const items = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i += 1;
    if (i >= inner.length) break;
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const rest = inner.slice(i);
      const parsed = parseTomlQuotedString(rest, ch);
      items.push(parsed);
      // Advance past closing quote
      i += 1;
      let esc = false;
      while (i < inner.length) {
        if (ch === '"' && esc) {
          esc = false;
        } else if (ch === '"' && inner[i] === "\\") {
          esc = true;
        } else if (inner[i] === ch) {
          i += 1;
          break;
        }
        i += 1;
      }
    } else {
      const start = i;
      while (i < inner.length && inner[i] !== ",") i += 1;
      const token = inner.slice(start, i).trim();
      if (token) items.push(token);
    }
  }
  return items;
}

export function readTomlSectionKey(content, sectionName, key) {
  const lines = content.split(/\r?\n/);
  let inTargetSection = false;
  const keyRe = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=\\s*(.+)$`);

  for (const line of lines) {
    const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      inTargetSection = headerMatch[1].trim() === sectionName;
      continue;
    }
    if (!inTargetSection) continue;
    if (line.trim().startsWith("#")) continue;
    const match = line.match(keyRe);
    if (!match) continue;
    const raw = match[1].trim();
    if (raw.startsWith('"')) {
      return parseTomlQuotedString(raw, '"');
    }
    if (raw.startsWith("'")) {
      return parseTomlQuotedString(raw, "'");
    }
    return stripTomlInlineComment(raw);
  }
  return null;
}

export function readTomlSectionEntries(content, sectionName) {
  const entries = {};
  const lines = content.split(/\r?\n/);
  let inTargetSection = false;
  for (const line of lines) {
    const headerMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      inTargetSection = headerMatch[1].trim() === sectionName;
      continue;
    }
    if (!inTargetSection) continue;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const rawKey = trimmed.slice(0, eqIdx).trim().replace(/^["']|["']$/g, "");
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    if (!rawKey) continue;
    if (rawVal.startsWith('"')) {
      entries[rawKey] = parseTomlQuotedString(rawVal, '"');
    } else if (rawVal.startsWith("'")) {
      entries[rawKey] = parseTomlQuotedString(rawVal, "'");
    } else {
      entries[rawKey] = stripTomlInlineComment(rawVal);
    }
  }
  return entries;
}

export function readAdvancedConfigValues(repoDir, env = process.env) {
  const values = {};
  const fileTexts = {};
  let envText = "";

  if (repoDir && dirExists(repoDir)) {
    for (const fileName of ["settings.toml", "agent.toml", "stt.toml", "WhatsApp.toml"]) {
      const full = path.join(repoDir, "config", fileName);
      if (fileExists(full)) {
        try {
          fileTexts[fileName] = fs.readFileSync(full, "utf8");
        } catch {
          fileTexts[fileName] = "";
        }
      }
    }
    const envPath = path.join(repoDir, ".env");
    if (fileExists(envPath)) {
      try {
        envText = fs.readFileSync(envPath, "utf8");
      } catch {
        envText = "";
      }
    }
  }

  for (const field of getAllAdvancedFields()) {
    let raw = null;
    if (field.envOnly && field.envKey) {
      raw = env[field.envKey] ?? readEnvVarFromContent(envText, field.envKey);
    } else {
      const envOverride = field.envKey
        ? env[field.envKey] ?? readEnvVarFromContent(envText, field.envKey)
        : null;
      const tomlText = field.file ? fileTexts[field.file] || "" : "";
      const tomlRaw = tomlText
        ? readTomlSectionKey(tomlText, field.section, field.key)
        : null;

      if (envOverride !== null && envOverride !== undefined && String(envOverride).trim() !== "") {
        raw = envOverride;
      } else if (tomlRaw !== null && tomlRaw !== undefined) {
        raw = field.type === "string_list" ? parseTomlStringArray(tomlRaw) : tomlRaw;
      }
    }

    if (raw === null || raw === undefined) {
      values[field.id] = Array.isArray(field.defaultValue)
        ? [...field.defaultValue]
        : field.defaultValue;
    } else {
      try {
        values[field.id] = validateAndParseFieldValue(field, raw);
      } catch {
        values[field.id] = Array.isArray(field.defaultValue)
          ? [...field.defaultValue]
          : field.defaultValue;
      }
    }
  }

  const webhookHeaders = fileTexts["WhatsApp.toml"]
    ? readTomlSectionEntries(fileTexts["WhatsApp.toml"], "whatsapp.webhook_headers")
    : {};

  return { values, webhookHeaders };
}

export function upsertEnvVars(content, updates) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.length > 0 ? content.split(/\r?\n/) : [];
  const remaining = new Map(Object.entries(updates));

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim().startsWith("#")) continue;
    for (const [key, value] of remaining.entries()) {
      const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`);
      if (re.test(line)) {
        lines[i] = `${key}=${value}`;
        remaining.delete(key);
        break;
      }
    }
  }

  for (const [key, value] of remaining.entries()) {
    lines.push(`${key}=${value}`);
  }

  let output = lines.join(eol);
  if (!output.endsWith(eol)) output += eol;
  return output;
}

export function readEnvVarFromContent(content, key) {
  const re = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=(.*)$`);
  for (const line of content.split(/\r?\n/)) {
    if (line.trim().startsWith("#")) continue;
    const m = line.match(re);
    if (m) {
      const val = m[1].trim().replace(/^["']|["']$/g, "");
      if (val) return val;
    }
  }
  return null;
}

export function readExistingConfig(repoDir, env = process.env) {
  const result = {
    provider: null,
    model: null,
    whisperModel: null,
    whatsappEnabled: true,
    whatsappHeadless: false,
    whatsappChannel: "chrome",
    apiKeys: {},
  };

  if (!repoDir || !dirExists(repoDir)) {
    for (const id of LLM_PROVIDER_ORDER) {
      const meta = LLM_PROVIDERS[id];
      if (!meta.envVar) continue;
      const fromEnv =
        env[meta.envVar] ||
        meta.altEnvVars.map((k) => env[k]).find(Boolean) ||
        null;
      if (fromEnv && String(fromEnv).trim()) {
        result.apiKeys[id] = String(fromEnv).trim();
      }
    }
    return result;
  }

  const readText = (relPath) => {
    const full = path.join(repoDir, relPath);
    if (!fileExists(full)) return "";
    try {
      return fs.readFileSync(full, "utf8");
    } catch {
      return "";
    }
  };

  const agentToml = readText(path.join("config", "agent.toml"));
  const sttToml = readText(path.join("config", "stt.toml"));
  const settingsToml = readText(path.join("config", "settings.toml"));
  const whatsappToml = readText(path.join("config", "WhatsApp.toml"));
  const envText = readText(".env");

  if (agentToml) {
    result.provider = normalizeProviderName(readTomlSectionKey(agentToml, "agent.llm", "provider"));
    result.model = readTomlSectionKey(agentToml, "agent.llm", "model");
  }

  result.whisperModel =
    env.MUNIMAI_STT_MODEL_SIZE ||
    readEnvVarFromContent(envText, "MUNIMAI_STT_MODEL_SIZE") ||
    (sttToml ? readTomlSectionKey(sttToml, "stt.provider", "model_size") : null) ||
    DEFAULT_WHISPER_MODEL;

  const waEnabledRaw =
    env.MUNIMAI_WHATSAPP_ENABLED ||
    readEnvVarFromContent(envText, "MUNIMAI_WHATSAPP_ENABLED") ||
    (settingsToml ? readTomlSectionKey(settingsToml, "whatsapp", "enabled") : null);
  if (waEnabledRaw !== null && waEnabledRaw !== undefined) {
    result.whatsappEnabled = String(waEnabledRaw).trim().toLowerCase() !== "false";
  }

  const waHeadlessRaw =
    env.WHATSAPP_HEADLESS ||
    readEnvVarFromContent(envText, "WHATSAPP_HEADLESS") ||
    (whatsappToml ? readTomlSectionKey(whatsappToml, "whatsapp", "headless") : null);
  if (waHeadlessRaw !== null && waHeadlessRaw !== undefined) {
    result.whatsappHeadless = String(waHeadlessRaw).trim().toLowerCase() === "true";
  }

  if (whatsappToml) {
    const channel = readTomlSectionKey(whatsappToml, "whatsapp", "channel");
    if (channel !== null) result.whatsappChannel = channel;
  }

  for (const id of LLM_PROVIDER_ORDER) {
    const meta = LLM_PROVIDERS[id];
    if (!meta.envVar) continue;
    const fromEnv =
      env[meta.envVar] ||
      meta.altEnvVars.map((k) => env[k]).find(Boolean) ||
      readEnvVarFromContent(envText, meta.envVar) ||
      meta.altEnvVars.map((k) => readEnvVarFromContent(envText, k)).find(Boolean) ||
      null;
    if (fromEnv && String(fromEnv).trim()) {
      result.apiKeys[id] = String(fromEnv).trim();
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Step 1: Download / Locate MunimAI from GitHub
// ---------------------------------------------------------------------------

export function isMunimAiDir(dir) {
  if (!dirExists(dir)) return false;
  const pyproject = path.join(dir, "pyproject.toml");
  const agentToml = path.join(dir, "config", "agent.toml");
  const apiPyproject = path.join(dir, "api", "pyproject.toml");
  if (!fileExists(pyproject) || !fileExists(agentToml) || !fileExists(apiPyproject)) {
    return false;
  }
  try {
    const text = fs.readFileSync(pyproject, "utf8");
    return /name\s*=\s*"munimAI"/i.test(text);
  } catch {
    return false;
  }
}

function resolveTargetRepoDir(options, cwd = process.cwd()) {
  if (options.installDir) {
    return path.resolve(cwd, options.installDir);
  }
  if (!options.forceDownload && isMunimAiDir(cwd)) {
    return cwd;
  }
  return path.resolve(cwd, "MunimAI");
}

async function resolveDefaultBranch() {
  try {
    const res = await fetch(REPO_API_URL, {
      headers: {
        "User-Agent": "MunimAI-Launcher/1.0",
        Accept: "application/vnd.github+json",
      },
    });
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data.default_branch === "string" && data.default_branch.trim()) {
        return data.default_branch.trim();
      }
    }
  } catch {
    // Fall back silently to "main"
  }
  return "main";
}

async function downloadMunimAiViaArchive(targetDir) {
  const branch = await resolveDefaultBranch();
  const candidates = Array.from(new Set([branch, "main", "master"]));
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "munimai-repo-"));
  const zipPath = path.join(tempRoot, "MunimAI.zip");
  const extractDir = path.join(tempRoot, "extracted");

  try {
    let downloaded = false;
    let lastError = null;
    for (const candidateBranch of candidates) {
      const archiveUrl = `${REPO_URL}/archive/refs/heads/${candidateBranch}.zip`;
      try {
        await downloadFile(archiveUrl, zipPath, `MunimAI (${candidateBranch}.zip)`);
        downloaded = true;
        break;
      } catch (err) {
        lastError = err;
        logWarn(`Could not download branch '${candidateBranch}': ${err.message}`);
      }
    }
    if (!downloaded) {
      throw lastError || new Error(`Failed to download MunimAI archive from ${REPO_URL}`);
    }

    logInfo(`Extracting MunimAI archive to ${targetDir}...`);
    await extractZip(zipPath, extractDir);

    const topEntries = await fsp.readdir(extractDir, { withFileTypes: true });
    const repoFolder =
      topEntries.find((e) => e.isDirectory())
        ? path.join(extractDir, topEntries.find((e) => e.isDirectory()).name)
        : extractDir;

    await fsp.mkdir(path.dirname(targetDir), { recursive: true });
    if (dirExists(targetDir)) {
      await fsp.rm(targetDir, { recursive: true, force: true });
    }
    await fsp.cp(repoFolder, targetDir, { recursive: true });
    logOk(`MunimAI downloaded and extracted to ${targetDir}`);
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function ensureMunimAiRepo(options) {
  logStep(1, `Locate or Download MunimAI (${REPO_URL})`);

  const cwd = process.cwd();
  const targetDir = resolveTargetRepoDir(options, cwd);

  if (!options.forceDownload && isMunimAiDir(targetDir)) {
    logOk(`Found existing MunimAI repository at: ${targetDir}`);
    if (targetDir === cwd) {
      logInfo("Running from inside the MunimAI repo (pass --dir=<path> to clone elsewhere).");
    }
    return targetDir;
  }

  if (options.forceDownload && targetDir === cwd) {
    throw new Error(
      "Refusing --force-download directly over current working directory. Pass --dir=<path>."
    );
  }

  if (dirExists(targetDir)) {
    if (options.forceDownload) {
      logWarn(`Removing existing directory due to --force-download: ${targetDir}`);
      await fsp.rm(targetDir, { recursive: true, force: true });
    } else {
      const entries = await fsp.readdir(targetDir);
      if (entries.length > 0) {
        throw new Error(
          `Target directory '${targetDir}' already exists and is not a MunimAI repo. ` +
            `Choose another directory with --dir=<path> or pass --force-download.`
        );
      }
    }
  }

  const gitBin = whichExecutable("git");
  if (gitBin) {
    logInfo(`Found git at ${gitBin}; cloning ${REPO_GIT_URL} with live progress...`);
    try {
      await runStreaming(gitBin, ["clone", "--progress", REPO_GIT_URL, targetDir]);
      if (isMunimAiDir(targetDir)) {
        logOk(`Cloned MunimAI repository to: ${targetDir}`);
        return targetDir;
      }
    } catch (err) {
      logWarn(`git clone failed (${err.message}); falling back to direct GitHub ZIP download...`);
      await fsp.rm(targetDir, { recursive: true, force: true }).catch(() => {});
    }
  } else {
    logInfo("git not found on PATH; downloading MunimAI directly from GitHub via HTTPS...");
  }

  await downloadMunimAiViaArchive(targetDir);

  if (!isMunimAiDir(targetDir)) {
    throw new Error(`Downloaded directory '${targetDir}' does not appear to be a valid MunimAI repo.`);
  }
  return targetDir;
}

// ---------------------------------------------------------------------------
// Step 2: Find or Download uv
// ---------------------------------------------------------------------------

function findUvBinary() {
  const onPath = whichExecutable("uv");
  if (onPath) return onPath;

  const home = os.homedir();
  const candidates = IS_WIN
    ? [
        path.join(home, ".local", "bin", "uv.exe"),
        path.join(home, ".cargo", "bin", "uv.exe"),
        path.join(process.env.LOCALAPPDATA || "", "uv", "uv.exe"),
        path.join(process.env.LOCALAPPDATA || "", "Programs", "uv", "uv.exe"),
      ]
    : [
        path.join(home, ".local", "bin", "uv"),
        path.join(home, ".cargo", "bin", "uv"),
        "/usr/local/bin/uv",
        "/opt/homebrew/bin/uv",
      ];

  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getUvReleaseAsset() {
  const arch = process.arch;
  if (IS_WIN) {
    if (arch === "x64") return { asset: "uv-x86_64-pc-windows-msvc.zip", type: "zip" };
    if (arch === "arm64") return { asset: "uv-aarch64-pc-windows-msvc.zip", type: "zip" };
    if (arch === "ia32") return { asset: "uv-i686-pc-windows-msvc.zip", type: "zip" };
  } else if (IS_MAC) {
    if (arch === "arm64") return { asset: "uv-aarch64-apple-darwin.tar.gz", type: "tgz" };
    if (arch === "x64") return { asset: "uv-x86_64-apple-darwin.tar.gz", type: "tgz" };
  } else if (IS_LINUX) {
    if (arch === "x64") return { asset: "uv-x86_64-unknown-linux-gnu.tar.gz", type: "tgz" };
    if (arch === "arm64") return { asset: "uv-aarch64-unknown-linux-gnu.tar.gz", type: "tgz" };
  }
  return null;
}

async function ensureUv() {
  logStep(2, "Find or Download uv");

  let uvBin = findUvBinary();
  if (uvBin) {
    prependPathDir(path.dirname(uvBin));
    const ver = runCapture(uvBin, ["--version"]);
    if (ver.status === 0) {
      logOk(`Found uv: ${ver.stdout} (${uvBin})`);
      return uvBin;
    }
  }

  logWarn("uv was not found on this machine. Downloading uv...");
  const installBinDir = path.join(os.homedir(), ".local", "bin");
  await fsp.mkdir(installBinDir, { recursive: true });

  const release = getUvReleaseAsset();
  if (release) {
    const url = `https://github.com/astral-sh/uv/releases/latest/download/${release.asset}`;
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "munimai-uv-"));
    const archivePath = path.join(tempRoot, release.asset);
    const extractDir = path.join(tempRoot, "extracted");

    try {
      await downloadFile(url, archivePath, `uv (${release.asset})`);
      logInfo(`Extracting ${release.asset}...`);
      if (release.type === "zip") {
        await extractZip(archivePath, extractDir);
      } else {
        await extractTarGz(archivePath, extractDir);
      }

      const exeName = IS_WIN ? "uv.exe" : "uv";
      const uvxName = IS_WIN ? "uvx.exe" : "uvx";
      const extractedUv = await findFileRecursive(extractDir, [exeName]);
      if (!extractedUv) {
        throw new Error(`Could not locate ${exeName} inside extracted archive.`);
      }

      const destUv = path.join(installBinDir, exeName);
      await fsp.copyFile(extractedUv, destUv);
      if (!IS_WIN) await fsp.chmod(destUv, 0o755);

      const extractedUvx = await findFileRecursive(extractDir, [uvxName]);
      if (extractedUvx) {
        const destUvx = path.join(installBinDir, uvxName);
        await fsp.copyFile(extractedUvx, destUvx);
        if (!IS_WIN) await fsp.chmod(destUvx, 0o755);
      }

      prependPathDir(installBinDir);
      uvBin = destUv;
    } catch (err) {
      logWarn(`Direct uv download failed (${err.message}); falling back to official installer...`);
    } finally {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (!uvBin || !fileExists(uvBin)) {
    if (IS_WIN) {
      await runStreaming("powershell.exe", [
        "-NoProfile",
        "-ExecutionPolicy",
        "ByPass",
        "-Command",
        "irm https://astral.sh/uv/install.ps1 | iex",
      ]);
    } else {
      await runStreaming("sh", ["-c", "curl -LsSf https://astral.sh/uv/install.sh | sh"]);
    }
    uvBin = findUvBinary();
  }

  if (!uvBin) {
    throw new Error("Failed to install uv. Please install uv manually from https://docs.astral.sh/uv/");
  }

  prependPathDir(path.dirname(uvBin));
  const ver = runCapture(uvBin, ["--version"]);
  logOk(`uv ready: ${ver.stdout || "installed"} (${uvBin})`);
  return uvBin;
}

// ---------------------------------------------------------------------------
// Step 3: Find or Download Python (>= 3.13)
// ---------------------------------------------------------------------------

function parsePythonVersion(text) {
  const match = String(text || "").match(/Python\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    raw: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

function isSupportedPython(ver) {
  if (!ver) return false;
  return (
    ver.major > MIN_PYTHON_MAJOR ||
    (ver.major === MIN_PYTHON_MAJOR && ver.minor >= MIN_PYTHON_MINOR)
  );
}

function findInstalledPython(uvBin) {
  if (uvBin) {
    const uvFind = runCapture(uvBin, [
      "python",
      "find",
      "--no-python-downloads",
      `>=${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR}`,
    ]);
    if (uvFind.status === 0 && uvFind.stdout) {
      const pyPath = uvFind.stdout.split(/\r?\n/)[0].trim();
      if (pyPath && fileExists(pyPath)) {
        const verRes = runCapture(pyPath, ["--version"]);
        const ver = parsePythonVersion(verRes.stdout || verRes.stderr);
        if (isSupportedPython(ver)) {
          return { path: pyPath, version: ver.raw };
        }
      }
    }
  }

  const candidates = IS_WIN
    ? [
        { cmd: "python3.13", args: [] },
        { cmd: "python", args: [] },
        { cmd: "py", args: ["-3.13"] },
        { cmd: "py", args: ["-3"] },
      ]
    : [
        { cmd: "python3.13", args: [] },
        { cmd: "python3", args: [] },
        { cmd: "python", args: [] },
      ];

  let foundOlder = null;
  for (const candidate of candidates) {
    const verRes = runCapture(candidate.cmd, [...candidate.args, "--version"]);
    if (verRes.status !== 0) continue;
    const ver = parsePythonVersion(verRes.stdout || verRes.stderr);
    if (!ver) continue;
    const exeRes = runCapture(candidate.cmd, [
      ...candidate.args,
      "-c",
      "import sys; print(sys.executable)",
    ]);
    const exePath = exeRes.status === 0 ? exeRes.stdout.split(/\r?\n/)[0].trim() : candidate.cmd;
    if (isSupportedPython(ver)) {
      return { path: exePath, version: ver.raw };
    }
    if (!foundOlder) {
      foundOlder = { path: exePath, version: ver.raw };
    }
  }

  return { path: null, version: null, older: foundOlder };
}

async function ensurePython(uvBin) {
  logStep(3, `Find or Download Python (>= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR})`);

  const found = findInstalledPython(uvBin);
  if (found.path) {
    logOk(`Found Python ${found.version} at: ${found.path}`);
    return found;
  }

  if (found.older) {
    logWarn(
      `Found Python ${found.older.version} (${found.older.path}), but MunimAI requires Python >= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR}.`
    );
  } else {
    logWarn(`Python >= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} was not found.`);
  }

  logInfo(`Downloading and installing Python ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} via uv...`);
  await runStreaming(uvBin, [
    "python",
    "install",
    `${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR}`,
  ]);

  const after = findInstalledPython(uvBin);
  if (!after.path) {
    throw new Error(
      `Python ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} installation completed, but uv could not locate it.`
    );
  }

  logOk(`Python ${after.version} installed and ready at: ${after.path}`);
  return after;
}

// ---------------------------------------------------------------------------
// Step 4: Sync Dependencies & Automatically Compile MunimAI Workspace
// ---------------------------------------------------------------------------

async function syncAndCompileWorkspace(uvBin, repoDir, plan) {
  const providerMeta = getProviderMeta(plan.provider);
  logStep(4, `Sync Dependencies & Compile MunimAI (${providerMeta.label})`);

  const syncArgs = ["sync", "--all-packages", "--compile-bytecode"];
  if (providerMeta.uvExtra) {
    syncArgs.push("--extra", providerMeta.uvExtra);
  }
  logInfo(
    `Installing workspace packages with ${providerMeta.label} SDK (${providerMeta.pipPackage}) and bytecode compilation...`
  );
  await runStreaming(uvBin, syncArgs, { cwd: repoDir });

  // Automatically compile all MunimAI workspace source trees to bytecode (.pyc)
  // so syntax/import issues are caught immediately and startup is faster.
  const sourceDirs = ["agent/src", "api/src", "stt/src", "WhatsApp/src"].filter((rel) =>
    dirExists(path.join(repoDir, rel))
  );
  if (sourceDirs.length > 0) {
    logInfo(`Compiling MunimAI workspace source code (${sourceDirs.join(", ")})...`);
    const compileRes = runCapture(
      uvBin,
      ["run", "--no-sync", "python", "-m", "compileall", "-q", "-f", ...sourceDirs],
      { cwd: repoDir }
    );
    if (compileRes.status !== 0) {
      throw new Error(
        `Python bytecode compilation failed:\n${compileRes.stdout || compileRes.stderr}`
      );
    }
    logOk(`Compiled ${sourceDirs.length} workspace packages to Python bytecode.`);
  }

  // Verify core workspace packages, STT, and selected LLM provider SDK import cleanly
  const checkScript = [
    "import importlib, importlib.util, sys",
    `required = ['agent', 'api', 'stt', 'whatsapp', 'faster_whisper', '${providerMeta.pythonModule}']`,
    "missing = [m for m in required if importlib.util.find_spec(m) is None]",
    "if missing:",
    "    print('MISSING:' + ','.join(missing))",
    "    sys.exit(1)",
    "from agent.llm import ensure_provider_installed",
    `ensure_provider_installed('${providerMeta.id}')`,
    "print('OK')",
  ].join("\n");

  logInfo(`Verifying compiled workspace packages & ${providerMeta.pipPackage}...`);
  const verify = runCapture(uvBin, ["run", "--no-sync", "python", "-c", checkScript], {
    cwd: repoDir,
  });
  if (verify.status !== 0) {
    throw new Error(
      `Workspace verification failed: ${verify.stdout || verify.stderr}`
    );
  }
  logOk(
    `Workspace compiled and verified (agent, api, stt, whatsapp, faster-whisper, ${providerMeta.pipPackage}).`
  );

  // Install Playwright bundled Chromium if requested (when Chrome wasn't found)
  if (plan.whatsappEnabled && plan.installPlaywrightChromium) {
    logInfo("Downloading Playwright Chromium browser for WhatsApp Web...");
    await runStreaming(uvBin, ["run", "--no-sync", "playwright", "install", "chromium"], {
      cwd: repoDir,
    });
    logOk("Playwright Chromium browser installed.");
  }
}

// ---------------------------------------------------------------------------
// Step 5: Configure MunimAI (config/*.toml & .env)
// ---------------------------------------------------------------------------

export async function configureMunimAi(repoDir, plan) {
  const providerMeta = getProviderMeta(plan.provider);
  logStep(
    5,
    `Configure MunimAI for ${providerMeta.label} (${plan.model}) & faster-whisper`
  );

  const configFiles = {
    "agent.toml": path.join(repoDir, "config", "agent.toml"),
    "stt.toml": path.join(repoDir, "config", "stt.toml"),
    "settings.toml": path.join(repoDir, "config", "settings.toml"),
    "WhatsApp.toml": path.join(repoDir, "config", "WhatsApp.toml"),
  };
  const envPath = path.join(repoDir, ".env");
  const envExamplePath = path.join(repoDir, ".env.example");

  // Group TOML updates per file -> per [section]
  // File -> Map(section -> { key: value })
  const pendingToml = new Map();
  const queueToml = (fileName, section, key, value) => {
    if (!pendingToml.has(fileName)) pendingToml.set(fileName, new Map());
    const secMap = pendingToml.get(fileName);
    if (!secMap.has(section)) secMap.set(section, {});
    secMap.get(section)[key] = value;
  };

  // Core guided/CLI settings
  queueToml("agent.toml", "agent.llm", "provider", providerMeta.id);
  queueToml("agent.toml", "agent.llm", "model", plan.model);
  queueToml("stt.toml", "stt.provider", "type", "faster_whisper");
  if (plan.whisperModel) {
    queueToml("stt.toml", "stt.provider", "model_size", plan.whisperModel);
  }
  if (plan.whatsappEnabled !== null && plan.whatsappEnabled !== undefined) {
    queueToml("settings.toml", "whatsapp", "enabled", Boolean(plan.whatsappEnabled));
  }
  if (plan.whatsappHeadless !== null && plan.whatsappHeadless !== undefined) {
    queueToml("WhatsApp.toml", "whatsapp", "headless", Boolean(plan.whatsappHeadless));
  }
  if (plan.installPlaywrightChromium) {
    queueToml("WhatsApp.toml", "whatsapp", "channel", "");
  }

  // Apply all advanced overrides (config/*.toml + .env mirrors)
  const advancedOverrides = plan.advancedOverrides || {};
  const advancedEnvUpdates = {};

  for (const [fieldId, val] of Object.entries(advancedOverrides)) {
    const field = ADVANCED_FIELDS_BY_ID.get(fieldId);
    if (!field) continue;
    if (field.file && !field.envOnly) {
      queueToml(field.file, field.section, field.key, val);
    }
    if (field.envKey) {
      if (field.type === "string_list") {
        advancedEnvUpdates[field.envKey] = Array.isArray(val) ? val.join(",") : String(val ?? "");
      } else if (field.type === "bool") {
        advancedEnvUpdates[field.envKey] = String(Boolean(val));
      } else {
        advancedEnvUpdates[field.envKey] = String(val ?? "");
      }
    }
  }

  // Apply any custom [whatsapp.webhook_headers]
  const webhookHeaders = plan.webhookHeaders || {};
  for (const [headerName, headerVal] of Object.entries(webhookHeaders)) {
    if (headerName && headerVal !== null && headerVal !== undefined && String(headerVal) !== "") {
      queueToml("WhatsApp.toml", "whatsapp.webhook_headers", headerName, String(headerVal));
    }
  }

  // Required config files must exist
  if (!fileExists(configFiles["agent.toml"])) {
    throw new Error(`Expected config file not found: ${configFiles["agent.toml"]}`);
  }
  if (!fileExists(configFiles["stt.toml"])) {
    throw new Error(`Expected config file not found: ${configFiles["stt.toml"]}`);
  }

  // Write each modified TOML file preserving comments & formatting
  const writtenContents = {};
  for (const [fileName, secMap] of pendingToml.entries()) {
    const filePath = configFiles[fileName];
    if (!filePath || !fileExists(filePath)) continue;
    let content = await fsp.readFile(filePath, "utf8");
    const sectionLogs = [];
    for (const [section, updates] of secMap.entries()) {
      if (Object.keys(updates).length === 0) continue;
      content = upsertTomlSectionKeys(content, section, updates);
      const pairs = Object.entries(updates)
        .map(([k, v]) => `${k}=${formatTomlValue(v)}`)
        .join(", ");
      sectionLogs.push(`[${section}] ${pairs}`);
    }
    await fsp.writeFile(filePath, content, "utf8");
    writtenContents[fileName] = content;
    logOk(`Updated ${path.relative(repoDir, filePath)}: ${sectionLogs.join(" | ")}`);
  }

  const sttTomlText =
    writtenContents["stt.toml"] || (await fsp.readFile(configFiles["stt.toml"], "utf8"));
  const configuredWhisperSize =
    advancedOverrides["stt:stt.provider.model_size"] ||
    plan.whisperModel ||
    readTomlSectionKey(sttTomlText, "stt.provider", "model_size") ||
    DEFAULT_WHISPER_MODEL;

  // Ensure & update .env
  let envContent = "";
  if (fileExists(envPath)) {
    envContent = await fsp.readFile(envPath, "utf8");
  } else if (fileExists(envExamplePath)) {
    envContent = await fsp.readFile(envExamplePath, "utf8");
    logInfo("Created .env from .env.example");
  }

  const envUpdates = {
    MUNIMAI_STT_PROVIDER: advancedOverrides["stt:stt.provider.type"] || "faster_whisper",
  };
  if (configuredWhisperSize) {
    envUpdates.MUNIMAI_STT_MODEL_SIZE = configuredWhisperSize;
  }
  if (plan.whatsappEnabled !== null && plan.whatsappEnabled !== undefined) {
    envUpdates.MUNIMAI_WHATSAPP_ENABLED = String(Boolean(plan.whatsappEnabled));
  }
  if (plan.whatsappHeadless !== null && plan.whatsappHeadless !== undefined) {
    envUpdates.WHATSAPP_HEADLESS = String(Boolean(plan.whatsappHeadless));
  }
  if (providerMeta.envVar && plan.apiKey) {
    envUpdates[providerMeta.envVar] = plan.apiKey;
  }
  // Merge advanced env mirrors (ensures .env never silently overrides edited TOML settings)
  for (const [k, v] of Object.entries(advancedEnvUpdates)) {
    envUpdates[k] = v;
  }

  const envAfter = upsertEnvVars(envContent, envUpdates);
  await fsp.writeFile(envPath, envAfter, "utf8");

  const envSummaryParts = Object.entries(envUpdates).map(([k, v]) =>
    k.endsWith("_KEY") || k.endsWith("_TOKEN") ? `${k}=${maskSecret(v)}` : `${k}=${v}`
  );
  logOk(`Updated .env: ${envSummaryParts.join(", ")}`);

  // Resolve effective faster-whisper model size & server host/port
  const effectiveWhisperModel =
    advancedOverrides["stt:stt.provider.model_size"] ||
    plan.whisperModel ||
    process.env.MUNIMAI_STT_MODEL_SIZE ||
    readEnvVarFromContent(envAfter, "MUNIMAI_STT_MODEL_SIZE") ||
    configuredWhisperSize ||
    DEFAULT_WHISPER_MODEL;

  const settingsText =
    writtenContents["settings.toml"] ||
    (fileExists(configFiles["settings.toml"])
      ? await fsp.readFile(configFiles["settings.toml"], "utf8")
      : "");
  const serverHost =
    advancedOverrides["settings:server.host"] ||
    readEnvVarFromContent(envAfter, "MUNIMAI_HOST") ||
    (settingsText ? readTomlSectionKey(settingsText, "server", "host") : null) ||
    "127.0.0.1";
  const serverPort =
    advancedOverrides["settings:server.port"] ||
    readEnvVarFromContent(envAfter, "MUNIMAI_PORT") ||
    (settingsText ? readTomlSectionKey(settingsText, "server", "port") : null) ||
    8000;

  return {
    whisperModel: effectiveWhisperModel,
    serverHost: String(serverHost),
    serverPort: Number(serverPort) || 8000,
  };
}

// ---------------------------------------------------------------------------
// Step 6a: Search & Download Ollama + Model (Used when provider === "ollama")
// ---------------------------------------------------------------------------

function getOllamaBaseUrl() {
  let host = (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").trim();
  if (!/^https?:\/\//i.test(host)) {
    host = `http://${host}`;
  }
  return host.replace(/\/+$/, "");
}

function findOllamaBinary() {
  const onPath = whichExecutable("ollama");
  if (onPath) return onPath;

  const home = os.homedir();
  const candidates = IS_WIN
    ? [
        path.join(process.env.LOCALAPPDATA || "", "Programs", "Ollama", "ollama.exe"),
        path.join(process.env.PROGRAMFILES || "C:\\Program Files", "Ollama", "ollama.exe"),
        path.join(home, "AppData", "Local", "Programs", "Ollama", "ollama.exe"),
      ]
    : IS_MAC
      ? [
          "/usr/local/bin/ollama",
          "/opt/homebrew/bin/ollama",
          "/Applications/Ollama.app/Contents/Resources/ollama",
          path.join(home, "Applications", "Ollama.app", "Contents", "Resources", "ollama"),
        ]
      : [
          "/usr/local/bin/ollama",
          "/usr/bin/ollama",
          path.join(home, ".local", "bin", "ollama"),
        ];

  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) return candidate;
  }
  return null;
}

async function ensureOllamaInstalled() {
  let ollamaBin = findOllamaBinary();
  if (ollamaBin) {
    prependPathDir(path.dirname(ollamaBin));
    const ver = runCapture(ollamaBin, ["--version"]);
    logOk(`Found Ollama: ${ver.stdout || ver.stderr || "installed"} (${ollamaBin})`);
    return ollamaBin;
  }

  logWarn("Ollama was not found on this machine. Downloading and installing Ollama...");
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "munimai-ollama-"));

  try {
    if (IS_WIN) {
      const installerPath = path.join(tempRoot, "OllamaSetup.exe");
      await downloadFile(
        "https://ollama.com/download/OllamaSetup.exe",
        installerPath,
        "OllamaSetup.exe"
      );
      logInfo("Installing Ollama silently (this may take a moment)...");
      await runStreaming(installerPath, ["/VERYSILENT", "/NORESTART"]);
      ollamaBin = findOllamaBinary();
    } else if (IS_MAC) {
      const zipPath = path.join(tempRoot, "Ollama-darwin.zip");
      await downloadFile(
        "https://ollama.com/download/Ollama-darwin.zip",
        zipPath,
        "Ollama-darwin.zip"
      );
      const extractDir = path.join(tempRoot, "extracted");
      await extractZip(zipPath, extractDir);
      const extractedApp = path.join(extractDir, "Ollama.app");
      let destApps = "/Applications";
      try {
        await fsp.access(destApps, fs.constants.W_OK);
      } catch {
        destApps = path.join(os.homedir(), "Applications");
        await fsp.mkdir(destApps, { recursive: true });
      }
      const destApp = path.join(destApps, "Ollama.app");
      await fsp.rm(destApp, { recursive: true, force: true }).catch(() => {});
      await fsp.cp(extractedApp, destApp, { recursive: true });
      const binInsideApp = path.join(destApp, "Contents", "Resources", "ollama");
      if (fileExists(binInsideApp)) {
        ollamaBin = binInsideApp;
      } else {
        ollamaBin = findOllamaBinary();
      }
    } else if (IS_LINUX) {
      const archTag = process.arch === "arm64" ? "arm64" : "amd64";
      const tgzName = `ollama-linux-${archTag}.tgz`;
      const tgzPath = path.join(tempRoot, tgzName);
      const localPrefix = path.join(os.homedir(), ".local");
      try {
        await downloadFile(
          `https://ollama.com/download/${tgzName}`,
          tgzPath,
          tgzName
        );
        logInfo(`Extracting ${tgzName} into ${localPrefix}...`);
        await extractTarGz(tgzPath, localPrefix);
        const localBin = path.join(localPrefix, "bin", "ollama");
        if (fileExists(localBin)) {
          await fsp.chmod(localBin, 0o755);
          ollamaBin = localBin;
        }
      } catch (err) {
        logWarn(`Direct Linux tarball install failed (${err.message}); falling back to official install.sh...`);
        await runStreaming("sh", ["-c", "curl -fsSL https://ollama.com/install.sh | sh"]);
        ollamaBin = findOllamaBinary();
      }
    } else {
      throw new Error(`Automatic Ollama download is unsupported on platform '${process.platform}'.`);
    }
  } finally {
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  if (!ollamaBin) {
    throw new Error(
      "Ollama installation finished, but the 'ollama' executable could not be found. " +
        "Please verify your Ollama installation and re-run."
    );
  }

  prependPathDir(path.dirname(ollamaBin));
  const ver = runCapture(ollamaBin, ["--version"]);
  logOk(`Ollama installed: ${ver.stdout || ver.stderr || "ready"} (${ollamaBin})`);
  return ollamaBin;
}

async function fetchOllamaTags(baseUrl, timeoutMs = 3000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureOllamaServerRunning(ollamaBin) {
  const baseUrl = getOllamaBaseUrl();
  const existing = await fetchOllamaTags(baseUrl);
  if (existing) {
    logOk(`Ollama server is running at ${baseUrl}`);
    return { baseUrl, tags: existing };
  }

  logInfo(`Ollama server not responding at ${baseUrl}. Starting 'ollama serve'...`);
  const child = spawn(ollamaBin, ["serve"], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 750));
    const tags = await fetchOllamaTags(baseUrl);
    if (tags) {
      logOk(`Ollama server started and healthy at ${baseUrl} (PID ${child.pid})`);
      return { baseUrl, tags };
    }
  }

  throw new Error(
    `Timed out waiting for Ollama server at ${baseUrl}. Try running 'ollama serve' manually.`
  );
}

export function findMatchingOllamaModel(tagsPayload, targetModel) {
  const models = Array.isArray(tagsPayload?.models) ? tagsPayload.models : [];
  const normalizedTarget = normalizeOllamaModel(targetModel).toLowerCase();
  const targetWithLatest = normalizedTarget.includes(":")
    ? normalizedTarget
    : `${normalizedTarget}:latest`;

  for (const m of models) {
    const name = String(m?.name || m?.model || "").trim().toLowerCase();
    if (name === normalizedTarget || name === targetWithLatest) {
      return m;
    }
  }
  return null;
}

async function pullOllamaModelWithProgress(baseUrl, modelName) {
  logInfo(`Downloading Ollama model '${modelName}' from registry...`);
  const res = await fetch(`${baseUrl}/api/pull`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: modelName, stream: true }),
  });

  if (!res.ok || !res.body) {
    throw new Error(`Ollama /api/pull returned HTTP ${res.status} ${res.statusText}`);
  }

  const decoder = new TextDecoder();
  let buffer = "";
  let activeDigest = null;
  let activeTracker = null;
  let lastStatus = "";

  const handleEvent = (evt) => {
    if (evt.error) {
      throw new Error(`Ollama pull error: ${evt.error}`);
    }

    const status = String(evt.status || "");
    const digest = evt.digest ? String(evt.digest) : null;
    const total = Number(evt.total || 0);
    const completed = Number(evt.completed || 0);

    if (digest && total > 0) {
      const shortDigest = digest.replace(/^sha256:/, "").slice(0, 12);
      const label = `${modelName} (${shortDigest})`;
      if (activeDigest !== digest) {
        if (activeTracker) activeTracker.finish();
        activeDigest = digest;
        activeTracker = new ProgressTracker(label, total);
      }
      activeTracker.update(completed, total);
      if (completed >= total) {
        activeTracker.finish();
        activeTracker = null;
        activeDigest = null;
      }
    } else if (status && status !== lastStatus) {
      if (activeTracker) {
        activeTracker.finish();
        activeTracker = null;
        activeDigest = null;
      }
      lastStatus = status;
      logInfo(`  [ollama] ${status}`);
    }
  };

  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        handleEvent(JSON.parse(line));
      }
      nl = buffer.indexOf("\n");
    }
  }

  if (buffer.trim()) {
    handleEvent(JSON.parse(buffer.trim()));
  }
  if (activeTracker) {
    activeTracker.finish();
  }
}

async function ensureOllamaAndModel(modelName) {
  const ollamaBin = await ensureOllamaInstalled();
  const { baseUrl, tags } = await ensureOllamaServerRunning(ollamaBin);

  logInfo(`Searching Ollama for model '${modelName}'...`);
  const existing = findMatchingOllamaModel(tags, modelName);
  if (existing) {
    const sizeInfo = existing.size ? ` (${formatBytes(existing.size)})` : "";
    logOk(`Ollama model '${existing.name}' is already downloaded${sizeInfo}.`);
    return;
  }

  logWarn(`Ollama model '${modelName}' not found locally. Starting download...`);
  try {
    await pullOllamaModelWithProgress(baseUrl, modelName);
  } catch (err) {
    logWarn(`Streaming pull via HTTP failed (${err.message}); retrying via 'ollama pull'...`);
    await runStreaming(ollamaBin, ["pull", modelName]);
  }

  const refreshed = await fetchOllamaTags(baseUrl);
  const verified = findMatchingOllamaModel(refreshed, modelName);
  if (!verified) {
    throw new Error(`Model '${modelName}' did not appear in Ollama after download.`);
  }
  logOk(
    `Ollama model '${verified.name}' ready (${verified.size ? formatBytes(verified.size) : "verified"}).`
  );
}

// ---------------------------------------------------------------------------
// Step 6b: Search & Download Faster-Whisper Model (with verbose progress/speed)
// ---------------------------------------------------------------------------

async function ensureFasterWhisperModel(uvBin, repoDir, modelSize) {
  logInfo(`Searching local HuggingFace cache for faster-whisper model '${modelSize}'...`);

  const checkCode = `
import sys
from faster_whisper.utils import download_model
try:
    path = download_model(sys.argv[1], local_files_only=True)
    print(path)
except Exception as exc:
    print(f"MISSING: {exc}", file=sys.stderr)
    sys.exit(1)
`.trim();

  const checkRes = runCapture(
    uvBin,
    ["run", "--no-sync", "python", "-c", checkCode, modelSize],
    { cwd: repoDir }
  );

  if (checkRes.status === 0 && checkRes.stdout) {
    logOk(`Faster-Whisper model '${modelSize}' already cached at: ${checkRes.stdout}`);
    return;
  }

  logWarn(`Faster-Whisper model '${modelSize}' not found in local cache. Downloading from HuggingFace Hub...`);

  const downloadCode = `
import fnmatch, json, re, sys
from faster_whisper.utils import _MODELS, download_model
from huggingface_hub import HfApi, hf_hub_download

size_or_id = sys.argv[1]
repo_id = size_or_id if re.match(r".*/.*", size_or_id) else _MODELS.get(size_or_id)
if not repo_id:
    raise SystemExit(f"Invalid faster-whisper model size: {size_or_id}")

allow_patterns = [
    "config.json",
    "preprocessor_config.json",
    "model.bin",
    "tokenizer.json",
    "vocabulary.*",
]

def emit(payload):
    sys.stdout.write("__MUNIM_PROGRESS__" + json.dumps(payload) + "\\n")
    sys.stdout.flush()

class JsonProgressTqdm:
    def __init__(self, *args, **kwargs):
        self.total = kwargs.get("total") or 0
        self.n = kwargs.get("initial") or 0
        self.desc = kwargs.get("desc") or ""
        emit({"event": "start", "label": self.desc, "completed": self.n, "total": self.total})

    def update(self, n=1):
        self.n += n
        emit({"event": "progress", "label": self.desc, "completed": self.n, "total": self.total})

    def close(self):
        emit({"event": "done", "label": self.desc, "completed": self.n, "total": self.total})

    def refresh(self):
        pass

    def set_description(self, desc=None, refresh=True):
        if desc:
            self.desc = desc

    def reset(self, total=None):
        self.n = 0
        if total is not None:
            self.total = total

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()

api = HfApi()
info = api.repo_info(repo_id=repo_id, files_metadata=True)
matched = [
    s for s in info.siblings
    if any(fnmatch.fnmatch(s.rfilename, pat) for pat in allow_patterns)
]
emit({"event": "repo", "repo_id": repo_id, "files": len(matched)})

for sibling in matched:
    fname = sibling.rfilename
    emit({"event": "file", "file": fname, "size": sibling.size or 0})
    hf_hub_download(
        repo_id=repo_id,
        filename=fname,
        tqdm_class=JsonProgressTqdm,
    )
    emit({"event": "file_done", "file": fname, "size": sibling.size or 0})

local_path = download_model(size_or_id, local_files_only=True)
emit({"event": "complete", "path": local_path})
`.trim();

  await new Promise((resolve, reject) => {
    const child = spawn(
      uvBin,
      ["run", "--no-sync", "python", "-u", "-c", downloadCode, modelSize],
      {
        cwd: repoDir,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HF_HUB_DISABLE_PROGRESS_BARS: "0", PYTHONUNBUFFERED: "1" },
      }
    );

    let stdoutBuf = "";
    let stderrText = "";
    let currentFile = modelSize;
    let activeTracker = null;
    let sawProgressForFile = false;
    let finalPath = null;

    const processLine = (line) => {
      if (!line.startsWith("__MUNIM_PROGRESS__")) {
        if (line.trim()) logInfo(`  [whisper] ${line.trim()}`);
        return;
      }
      let evt;
      try {
        evt = JSON.parse(line.slice("__MUNIM_PROGRESS__".length));
      } catch {
        return;
      }

      if (evt.event === "repo") {
        logInfo(`  Repository: ${evt.repo_id} (${evt.files} files to verify/download)`);
      } else if (evt.event === "file") {
        if (activeTracker) {
          activeTracker.finish();
          activeTracker = null;
        }
        currentFile = evt.file;
        sawProgressForFile = false;
      } else if (evt.event === "start") {
        if (activeTracker) activeTracker.finish();
        const label = `${modelSize}/${currentFile}`;
        activeTracker = new ProgressTracker(label, evt.total || 0);
        sawProgressForFile = true;
        if (evt.completed > 0) {
          activeTracker.update(evt.completed, evt.total || 0);
        }
      } else if (evt.event === "progress") {
        if (!activeTracker) {
          activeTracker = new ProgressTracker(`${modelSize}/${currentFile}`, evt.total || 0);
        }
        sawProgressForFile = true;
        activeTracker.update(evt.completed || 0, evt.total || 0);
      } else if (evt.event === "done") {
        if (activeTracker) {
          activeTracker.finish();
          activeTracker = null;
        }
      } else if (evt.event === "file_done") {
        if (activeTracker) {
          activeTracker.finish();
          activeTracker = null;
        } else if (!sawProgressForFile) {
          const sizeLabel = evt.size ? ` (${formatBytes(evt.size)})` : "";
          logOk(`  ${modelSize}/${evt.file} — cached${sizeLabel}`);
        }
      } else if (evt.event === "complete") {
        if (activeTracker) {
          activeTracker.finish();
          activeTracker = null;
        }
        finalPath = evt.path;
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      let nl = stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        processLine(stdoutBuf.slice(0, nl).replace(/\r$/, ""));
        stdoutBuf = stdoutBuf.slice(nl + 1);
        nl = stdoutBuf.indexOf("\n");
      }
    });

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderrText += text;
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (stdoutBuf.trim()) {
        processLine(stdoutBuf.trim());
      }
      if (activeTracker) {
        activeTracker.finish();
        activeTracker = null;
      }
      if (code === 0) {
        logOk(`Faster-Whisper model '${modelSize}' cached at: ${finalPath || "HuggingFace cache"}`);
        resolve();
      } else {
        reject(
          new Error(
            `Failed to download faster-whisper model '${modelSize}' (exit ${code}): ${stderrText.trim()}`
          )
        );
      }
    });
  });
}

async function ensureAllModels(uvBin, repoDir, plan, whisperModel) {
  logStep(6, "Search & Download Models");

  if (plan.provider === "ollama") {
    await ensureOllamaAndModel(plan.model);
  } else {
    const providerMeta = getProviderMeta(plan.provider);
    logSkip(
      `Skipping local Ollama download (${providerMeta.label} selected with model '${plan.model}').`
    );
  }

  await ensureFasterWhisperModel(uvBin, repoDir, whisperModel);
}

// ---------------------------------------------------------------------------
// Pre-flight System Resource Scan & Interactive Guided Setup Wizard
// ---------------------------------------------------------------------------

export async function inspectEnvironment(options, cwd = process.cwd(), env = process.env) {
  const targetDir = resolveTargetRepoDir(options, cwd);
  const repoFound = !options.forceDownload && isMunimAiDir(targetDir);
  const existingConfig = readExistingConfig(repoFound ? targetDir : null, env);
  const advancedConfig = readAdvancedConfigValues(repoFound ? targetDir : null, env);

  const uvPath = findUvBinary();
  let uvVersion = null;
  if (uvPath) {
    const ver = runCapture(uvPath, ["--version"]);
    if (ver.status === 0) uvVersion = ver.stdout;
  }

  const python = findInstalledPython(uvPath);

  const ollamaPath = findOllamaBinary();
  let ollamaVersion = null;
  let ollamaRunning = false;
  let ollamaTags = null;
  if (ollamaPath) {
    const ver = runCapture(ollamaPath, ["--version"]);
    ollamaVersion = ver.stdout || ver.stderr || "installed";
  }
  const baseUrl = getOllamaBaseUrl();
  const tags = await fetchOllamaTags(baseUrl, 1200);
  if (tags) {
    ollamaRunning = true;
    ollamaTags = tags;
  }

  const chromePath = findChromeBinary();
  const whatsappSessionExists = repoFound ? hasWhatsAppSession(targetDir) : false;

  return {
    cwd,
    targetDir,
    repoFound,
    existingConfig,
    advancedConfig,
    uv: { found: Boolean(uvPath), path: uvPath, version: uvVersion },
    python: {
      found: Boolean(python.path),
      path: python.path,
      version: python.version,
      older: python.older || null,
    },
    ollama: {
      found: Boolean(ollamaPath),
      path: ollamaPath,
      version: ollamaVersion,
      running: ollamaRunning,
      baseUrl,
      tags: ollamaTags,
      models: Array.isArray(ollamaTags?.models) ? ollamaTags.models : [],
    },
    chrome: { found: Boolean(chromePath), path: chromePath },
    whatsappSessionExists,
  };
}

function renderStatusBadge(found, foundText = "Found", missingText = "Missing") {
  return found
    ? `${ANSI.green}✓ ${foundText}${ANSI.reset}`
    : `${ANSI.yellow}✗ ${missingText}${ANSI.reset}`;
}

function printResourceScan(ui, envSnap) {
  logSection("System Resource Check", ui.output);
  ui.writeln(
    `  Repository : ${
      envSnap.repoFound
        ? `${ANSI.green}✓ Found${ANSI.reset} (${envSnap.targetDir})`
        : `${ANSI.yellow}✗ Not found${ANSI.reset} (will download to ${envSnap.targetDir})`
    }`
  );
  ui.writeln(
    `  uv         : ${
      envSnap.uv.found
        ? `${ANSI.green}✓ ${envSnap.uv.version || "Installed"}${ANSI.reset}`
        : `${ANSI.yellow}✗ Not installed${ANSI.reset} (auto-download available)`
    }`
  );
  ui.writeln(
    `  Python 3.13: ${
      envSnap.python.found
        ? `${ANSI.green}✓ Python ${envSnap.python.version}${ANSI.reset}`
        : envSnap.python.older
          ? `${ANSI.yellow}✗ Found ${envSnap.python.older.version} (< 3.13)${ANSI.reset} (auto-install via uv)`
          : `${ANSI.yellow}✗ Not installed${ANSI.reset} (auto-install via uv)`
    }`
  );
  const ollamaDetail = envSnap.ollama.found
    ? envSnap.ollama.running
      ? `Installed & running (${envSnap.ollama.models.length} model${envSnap.ollama.models.length === 1 ? "" : "s"} cached)`
      : "Installed (server stopped)"
    : "Not installed";
  ui.writeln(
    `  Ollama     : ${renderStatusBadge(envSnap.ollama.found, ollamaDetail, "Not installed")}`
  );
  ui.writeln(
    `  Chrome     : ${renderStatusBadge(
      envSnap.chrome.found,
      "Installed",
      "Not found (Playwright Chromium fallback available)"
    )}`
  );
}

async function promptForAdvancedField(ui, field, currentVal, allValues) {
  ui.writeln(
    `\n  ${ANSI.bold}${field.section}.${field.key}${ANSI.reset} ${ANSI.dim}(${field.file ? `config/${field.file}` : ".env"})${ANSI.reset}`
  );
  ui.writeln(`  ${ANSI.dim}${field.desc}${ANSI.reset}`);

  if (field.type === "bool") {
    return await ui.confirm(`Enable ${field.key}?`, Boolean(currentVal));
  }

  if (field.type === "enum") {
    const items = field.choices.map((c) => ({
      value: c,
      label: c,
      badge: c === currentVal ? `${ANSI.cyan}[current]${ANSI.reset}` : "",
    }));
    const defIdx = Math.max(0, field.choices.indexOf(currentVal));
    const picked = await ui.choose(`Select value for ${field.key}:`, items, {
      defaultIndex: defIdx,
      allowBack: true,
    });
    return picked === "__BACK__" ? currentVal : picked;
  }

  if (field.type === "secret") {
    if (currentVal) {
      ui.writeln(`  ${ANSI.dim}Current: ${maskSecret(currentVal)} (type 'clear' to remove)${ANSI.reset}`);
    }
    const entered = await ui.askSecret(`Enter ${field.envKey || field.key}`, {
      allowBack: true,
    });
    if (entered === "__BACK__") return currentVal;
    return validateAndParseFieldValue(field, entered, allValues);
  }

  while (true) {
    const defaultDisplay =
      field.type === "string_list"
        ? Array.isArray(currentVal) && currentVal.length > 0
          ? currentVal.join(", ")
          : ""
        : String(currentVal ?? "");
    const extraHint =
      field.type === "string_list"
        ? " (comma-separated, or 'clear' for [])"
        : field.allowEmpty
          ? " (type 'clear' for empty)"
          : "";
    const raw = await ui.ask(`Value for ${field.key}${extraHint}`, {
      defaultValue: defaultDisplay,
      allowEmpty: true,
    });
    const normalizedRaw =
      field.allowEmpty && raw.trim().toLowerCase() === "clear" ? "" : raw;
    try {
      return validateAndParseFieldValue(field, normalizedRaw, allValues);
    } catch (err) {
      ui.writeln(`  ${ANSI.yellow}⚠ ${err.message}${ANSI.reset}`);
    }
  }
}

async function runWebhookHeadersEditor(ui, currentHeaders) {
  while (true) {
    logSection("WhatsApp Webhook Headers (config/WhatsApp.toml [whatsapp.webhook_headers])", ui.output);
    const keys = Object.keys(currentHeaders);
    if (keys.length === 0) {
      ui.writeln(`  ${ANSI.dim}No custom webhook headers configured.${ANSI.reset}`);
    } else {
      for (const k of keys) {
        const displayVal =
          /auth|token|secret|key/i.test(k) ? maskSecret(currentHeaders[k]) : currentHeaders[k];
        ui.writeln(`  • ${k} = "${displayVal}"`);
      }
    }

    const action = await ui.choose(
      "Manage [whatsapp.webhook_headers]:",
      [
        { value: "add", label: "Add or update a header", desc: "e.g. Authorization, X-API-Key" },
        ...(keys.length > 0
          ? [{ value: "remove", label: "Remove a header", desc: "Delete an existing custom header" }]
          : []),
        { value: "back", label: "Back", desc: "Return to Webhook category" },
      ],
      { defaultIndex: keys.length > 0 ? 2 : 1 }
    );

    if (action === "back") return;
    if (action === "add") {
      const name = await ui.ask("Header name (e.g. X-API-Key)", { allowEmpty: false });
      const val = /auth|token|secret|key/i.test(name)
        ? await ui.askSecret(`Header value for '${name}'`, { allowBack: true })
        : await ui.ask(`Header value for '${name}'`, { allowEmpty: false });
      if (val && val !== "__BACK__") {
        currentHeaders[name] = val;
        ui.writeln(`  ${ANSI.green}✓ Set header '${name}'.${ANSI.reset}`);
      }
    } else if (action === "remove") {
      const target = await ui.choose(
        "Which header would you like to remove?",
        keys.map((k) => ({ value: k, label: k })),
        { allowBack: true }
      );
      if (target !== "__BACK__") {
        delete currentHeaders[target];
        ui.writeln(`  ${ANSI.green}✓ Removed header '${target}'.${ANSI.reset}`);
      }
    }
  }
}

/**
 * Interactive Advanced Configuration Studio covering every setting across
 * config/settings.toml, config/agent.toml, config/stt.toml, and config/WhatsApp.toml.
 */
export async function runAdvancedConfigMenu(
  ui,
  baselineValues,
  overrides = {},
  baselineHeaders = {},
  headerOverrides = {}
) {
  const effectiveValues = { ...baselineValues, ...overrides };
  const activeOverrides = { ...overrides };
  const activeHeaders = { ...baselineHeaders, ...headerOverrides };

  const countCategoryChanges = (cat) =>
    cat.fields.filter(
      (f) =>
        f.id in activeOverrides &&
        !valuesEqual(activeOverrides[f.id], baselineValues[f.id])
    ).length;

  while (true) {
    const totalChanged = Object.keys(activeOverrides).filter(
      (id) => !valuesEqual(activeOverrides[id], baselineValues[id])
    ).length;
    const headerChangedCount = Object.keys(activeHeaders).filter(
      (k) => activeHeaders[k] !== baselineHeaders[k]
    ).length;

    logSection("Advanced Configuration Studio (config/*.toml)", ui.output);
    ui.writeln(
      `  ${ANSI.dim}Customize any setting across settings.toml, agent.toml, stt.toml, and WhatsApp.toml.${ANSI.reset}`
    );

    const menuItems = ADVANCED_CONFIG_CATEGORIES.map((cat) => {
      const modCount = countCategoryChanges(cat);
      const badge =
        modCount > 0
          ? `${ANSI.yellow}[${modCount} modified]${ANSI.reset}`
          : `${ANSI.dim}[${cat.fields.length} options]${ANSI.reset}`;
      return {
        value: cat.id,
        label: cat.label,
        desc: cat.fileLabel,
        badge,
      };
    });

    menuItems.push({
      value: "__REVIEW__",
      label: "Review pending changes / Reset all",
      desc:
        totalChanged + headerChangedCount > 0
          ? `${totalChanged + headerChangedCount} pending customization(s)`
          : "No advanced changes yet",
    });
    menuItems.push({
      value: "__DONE__",
      label: "Done — return to setup",
      desc: "Keep current customizations and continue",
    });

    const selected = await ui.choose(
      "Choose a configuration category to inspect or customize:",
      menuItems,
      { defaultIndex: menuItems.length - 1 }
    );

    if (selected === "__DONE__") {
      break;
    }

    if (selected === "__REVIEW__") {
      const changedIds = Object.keys(activeOverrides).filter(
        (id) => !valuesEqual(activeOverrides[id], baselineValues[id])
      );
      logSection("Pending Advanced Customizations", ui.output);
      if (changedIds.length === 0 && headerChangedCount === 0) {
        ui.writeln(`  ${ANSI.dim}No advanced overrides set (all values match current config files).${ANSI.reset}`);
      } else {
        for (const id of changedIds) {
          const field = ADVANCED_FIELDS_BY_ID.get(id);
          if (!field) continue;
          ui.writeln(
            `  • ${ANSI.cyan}${field.file ? `config/${field.file}` : ".env"}${ANSI.reset} [${field.section}] ${field.key}: ${ANSI.dim}${formatConfigFieldValue(field, baselineValues[id])}${ANSI.reset} → ${ANSI.green}${formatConfigFieldValue(field, activeOverrides[id])}${ANSI.reset}`
          );
        }
        for (const [k, v] of Object.entries(activeHeaders)) {
          if (v !== baselineHeaders[k]) {
            ui.writeln(`  • ${ANSI.cyan}config/WhatsApp.toml${ANSI.reset} [whatsapp.webhook_headers] ${k} = "${v}"`);
          }
        }
        const doReset = await ui.confirm("Reset ALL pending advanced customizations?", false);
        if (doReset) {
          for (const id of Object.keys(activeOverrides)) {
            delete activeOverrides[id];
            effectiveValues[id] = Array.isArray(baselineValues[id])
              ? [...baselineValues[id]]
              : baselineValues[id];
          }
          for (const k of Object.keys(activeHeaders)) delete activeHeaders[k];
          Object.assign(activeHeaders, baselineHeaders);
          ui.writeln(`  ${ANSI.green}✓ Reset all advanced customizations.${ANSI.reset}`);
        }
      }
      continue;
    }

    // Category sub-menu
    const category = ADVANCED_CONFIG_CATEGORIES.find((c) => c.id === selected);
    if (!category) continue;

    while (true) {
      logSection(`${category.label} (${category.fileLabel})`, ui.output);
      const fieldItems = category.fields.map((field) => {
        const val = effectiveValues[field.id];
        const modified = !valuesEqual(val, baselineValues[field.id]);
        const formatted = formatConfigFieldValue(field, val);
        const modTag = modified ? `${ANSI.yellow}*${ANSI.reset} ` : "";
        return {
          value: field.id,
          label: `${modTag}${field.key.padEnd(30, " ")} = ${ANSI.cyan}${formatted}${ANSI.reset}`,
          desc: field.desc,
        };
      });

      if (category.supportsWebhookHeaders) {
        const hdrCount = Object.keys(activeHeaders).length;
        fieldItems.push({
          value: "__HEADERS__",
          label: `webhook_headers                = ${ANSI.cyan}${hdrCount} header(s)${ANSI.reset}`,
          desc: "Custom static HTTP headers under [whatsapp.webhook_headers]",
        });
      }

      fieldItems.push({
        value: "__EDIT_ALL__",
        label: "Edit all settings in this category step-by-step",
        desc: "Press Enter on any prompt to keep its current value",
      });
      fieldItems.push({
        value: "__RESET_CAT__",
        label: "Reset this category to baseline values",
        desc: "Undo changes made in this category",
      });

      const pick = await ui.choose(
        `Select a setting to edit in '${category.label}':`,
        fieldItems,
        { defaultIndex: fieldItems.length - 2, allowBack: true }
      );

      if (pick === "__BACK__") {
        break;
      }

      if (pick === "__HEADERS__") {
        await runWebhookHeadersEditor(ui, activeHeaders);
        continue;
      }

      if (pick === "__RESET_CAT__") {
        for (const f of category.fields) {
          delete activeOverrides[f.id];
          effectiveValues[f.id] = Array.isArray(baselineValues[f.id])
            ? [...baselineValues[f.id]]
            : baselineValues[f.id];
        }
        ui.writeln(`  ${ANSI.green}✓ Reset '${category.label}'.${ANSI.reset}`);
        continue;
      }

      if (pick === "__EDIT_ALL__") {
        for (const field of category.fields) {
          const nextVal = await promptForAdvancedField(
            ui,
            field,
            effectiveValues[field.id],
            effectiveValues
          );
          effectiveValues[field.id] = nextVal;
          if (!valuesEqual(nextVal, baselineValues[field.id])) {
            activeOverrides[field.id] = nextVal;
          } else {
            delete activeOverrides[field.id];
          }
        }
        ui.writeln(`  ${ANSI.green}✓ Finished stepping through '${category.label}'.${ANSI.reset}`);
        continue;
      }

      const targetField = ADVANCED_FIELDS_BY_ID.get(pick);
      if (targetField) {
        const nextVal = await promptForAdvancedField(
          ui,
          targetField,
          effectiveValues[targetField.id],
          effectiveValues
        );
        effectiveValues[targetField.id] = nextVal;
        if (!valuesEqual(nextVal, baselineValues[targetField.id])) {
          activeOverrides[targetField.id] = nextVal;
        } else {
          delete activeOverrides[targetField.id];
        }
        ui.writeln(
          `  ${ANSI.green}✓ Set ${targetField.key} = ${formatConfigFieldValue(targetField, nextVal)}${ANSI.reset}`
        );
      }
    }
  }

  // Only return overrides that genuinely differ from baseline (or explicit --set overrides)
  const cleanHeaders = {};
  for (const [k, v] of Object.entries(activeHeaders)) {
    if (v !== baselineHeaders[k]) {
      cleanHeaders[k] = v;
    }
  }
  return {
    advancedOverrides: activeOverrides,
    webhookHeaders: cleanHeaders,
  };
}

/**
 * Interactive Guided Setup Wizard.
 * Returns a finalized execution plan ready for Steps 1–7.
 */
export async function runGuidedSetup(options, ui, envSnap, deps = {}) {
  const checkOllama = deps.checkOllama || (async () => envSnap.ollama);
  const checkRepoDir = deps.isMunimAiDir || isMunimAiDir;
  const loadConfig = deps.readExistingConfig || readExistingConfig;
  const loadAdvancedConfig = deps.readAdvancedConfigValues || readAdvancedConfigValues;
  const checkWhatsAppSession = deps.hasWhatsAppSession || hasWhatsAppSession;

  printResourceScan(ui, envSnap);

  // ── 1. Required Repository & Toolchain Resources ────────────────────────
  let targetDir = envSnap.targetDir;
  let repoFound = envSnap.repoFound;
  let existingConfig = envSnap.existingConfig;
  let advancedBaseline = envSnap.advancedConfig || loadAdvancedConfig(repoFound ? targetDir : null);
  let whatsappSessionExists = envSnap.whatsappSessionExists;

  if (!repoFound || !envSnap.uv.found || !envSnap.python.found) {
    logSection("Required Resources", ui.output);
  }

  if (!repoFound) {
    const defaultRel = options.installDir || "./MunimAI";
    const chosenDir = await ui.ask("Where should MunimAI be downloaded?", {
      defaultValue: defaultRel,
      allowEmpty: false,
    });
    targetDir = path.resolve(envSnap.cwd, chosenDir);
    if (!options.forceDownload && checkRepoDir(targetDir)) {
      repoFound = true;
      existingConfig = loadConfig(targetDir);
      advancedBaseline = loadAdvancedConfig(targetDir);
      whatsappSessionExists = checkWhatsAppSession(targetDir);
      ui.writeln(`  ${ANSI.green}✓ Found existing MunimAI repo at ${targetDir}${ANSI.reset}`);
    } else {
      const okRepo = await ui.confirm(
        `MunimAI repository not found. Download from GitHub (${REPO_URL}) into '${targetDir}'?`,
        true
      );
      if (!okRepo) {
        throw new UserCancelledError("MunimAI repository is required to continue.");
      }
    }
  }

  if (!envSnap.uv.found) {
    const okUv = await ui.confirm(
      "'uv' package manager is required to install & compile MunimAI. Download and install 'uv' now?",
      true
    );
    if (!okUv) {
      throw new UserCancelledError("'uv' is required to build and run MunimAI.");
    }
  }

  if (!envSnap.python.found) {
    const pyMsg = envSnap.python.older
      ? `Python ${envSnap.python.older.version} was found, but MunimAI requires Python >= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR}. Download Python ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} via uv?`
      : `Python >= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} was not found. Download and install it automatically via uv?`;
    const okPy = await ui.confirm(pyMsg, true);
    if (!okPy) {
      throw new UserCancelledError(
        `Python >= ${MIN_PYTHON_MAJOR}.${MIN_PYTHON_MINOR} is required to run MunimAI.`
      );
    }
  }

  // Loop so the user can choose "[e]dit choices" from the final summary screen
  let plan = null;
  let advancedOverrides = { ...(options.advancedOverrides || {}) };
  let webhookHeaders = { ...(options.webhookHeaders || {}) };

  while (!plan) {
    // ── 2. LLM Provider Selection Loop ────────────────────────────────────
    logSection("LLM Provider Setup", ui.output);

    let chosenProvider = null;
    let chosenModel = null;
    let chosenApiKey = null;
    let willDownloadOllama = false;

    while (!chosenProvider) {
      const ollamaStatus = await checkOllama();

      const providerItems = LLM_PROVIDER_ORDER.map((id) => {
        const meta = LLM_PROVIDERS[id];
        let badge = "";
        if (meta.isLocal) {
          badge = ollamaStatus.found
            ? `${ANSI.green}[Ollama installed]${ANSI.reset}`
            : `${ANSI.yellow}[Ollama not installed]${ANSI.reset}`;
        } else {
          const saved = existingConfig.apiKeys[id];
          badge = saved
            ? `${ANSI.green}[Key saved: ${maskSecret(saved)}]${ANSI.reset}`
            : `${ANSI.dim}[API key required]${ANSI.reset}`;
        }
        if (existingConfig.provider === id) {
          badge += ` ${ANSI.cyan}[current]${ANSI.reset}`;
        }
        return {
          value: id,
          label: meta.label,
          desc: `${meta.shortDesc} (default: ${meta.defaultModel})`,
          badge,
          aliases: id === "gemini" ? ["google", "google_genai"] : [],
        };
      });

      const preferredProvider =
        options.provider || existingConfig.provider || "ollama";
      const defaultIdx = Math.max(0, LLM_PROVIDER_ORDER.indexOf(preferredProvider));

      const selectedId = await ui.choose(
        "Which LLM provider would you like MunimAI to use?",
        providerItems,
        { defaultIndex: defaultIdx }
      );
      const meta = LLM_PROVIDERS[selectedId];

      // ── Ollama Branch ──
      if (meta.isLocal) {
        if (!ollamaStatus.found) {
          ui.writeln(
            `\n  ${ANSI.yellow}⚠ Ollama was not found on this machine.${ANSI.reset}`
          );
          const installOllama = await ui.confirm(
            "Would you like to download and install Ollama automatically now?",
            true
          );
          if (!installOllama) {
            ui.writeln(
              `  ${ANSI.cyan}No problem — let's pick another LLM provider.${ANSI.reset}`
            );
            continue;
          }

          const defaultOllamaModel =
            (options.ollamaModel && options.ollamaModel !== DEFAULT_OLLAMA_MODEL ? options.ollamaModel : null) ||
            (existingConfig.provider === "ollama" && existingConfig.model) ||
            DEFAULT_OLLAMA_MODEL;
          const modelInput = await ui.ask(
            "Which Ollama model should we pull? (type 'back' for providers)",
            { defaultValue: defaultOllamaModel, allowEmpty: false }
          );
          if (modelInput.toLowerCase() === "back") {
            continue;
          }
          const normalizedModel = normalizeOllamaModel(modelInput);
          const confirmDownload = await ui.confirm(
            `Download Ollama installer and pull model '${normalizedModel}'?`,
            true
          );
          if (!confirmDownload) {
            ui.writeln(
              `  ${ANSI.cyan}Returning to provider selection...${ANSI.reset}`
            );
            continue;
          }

          chosenProvider = "ollama";
          chosenModel = normalizedModel;
          chosenApiKey = null;
          willDownloadOllama = true;
        } else {
          ui.writeln(
            `\n  ${ANSI.green}✓ Ollama found${ANSI.reset}${ollamaStatus.version ? ` (${ollamaStatus.version})` : ""}${ollamaStatus.path ? ` at ${ollamaStatus.path}` : ""}`
          );

          const cachedNames = (ollamaStatus.models || [])
            .map((m) => String(m?.name || m?.model || "").trim())
            .filter(Boolean);
          if (cachedNames.length > 0) {
            ui.writeln(
              `  ${ANSI.dim}Installed Ollama models: ${cachedNames.join(", ")}${ANSI.reset}`
            );
          }

          const defaultOllamaModel =
            (options.ollamaModel && options.ollamaModel !== DEFAULT_OLLAMA_MODEL ? options.ollamaModel : null) ||
            (existingConfig.provider === "ollama" && existingConfig.model) ||
            DEFAULT_OLLAMA_MODEL;
          const modelInput = await ui.ask(
            "Which Ollama model would you like to use? (type 'back' for providers)",
            { defaultValue: defaultOllamaModel, allowEmpty: false }
          );
          if (modelInput.toLowerCase() === "back") {
            continue;
          }
          const normalizedModel = normalizeOllamaModel(modelInput);

          const alreadyCached = ollamaStatus.tags
            ? findMatchingOllamaModel(ollamaStatus.tags, normalizedModel)
            : null;
          if (alreadyCached) {
            const sizeStr = alreadyCached.size ? ` (${formatBytes(alreadyCached.size)})` : "";
            ui.writeln(
              `  ${ANSI.green}✓ Model '${alreadyCached.name}' is already downloaded${sizeStr}.${ANSI.reset}`
            );
          } else {
            const okPull = await ui.confirm(
              `Model '${normalizedModel}' is not verified locally yet. Download it automatically if missing?`,
              true
            );
            if (!okPull) {
              ui.writeln(
                `  ${ANSI.cyan}Returning to provider selection...${ANSI.reset}`
              );
              continue;
            }
          }

          chosenProvider = "ollama";
          chosenModel = normalizedModel;
          chosenApiKey = null;
          willDownloadOllama = false;
        }
        continue;
      }

      // ── Cloud API Provider Branch (Gemini, OpenAI, Anthropic, Groq) ──
      const savedKey = existingConfig.apiKeys[selectedId] || null;
      let resolvedKey = null;

      if (savedKey) {
        ui.writeln(
          `\n  ${ANSI.green}✓ Found existing ${meta.envVar}: ${maskSecret(savedKey)}${ANSI.reset}`
        );
        const keyAction = await ui.choose(
          `How would you like to provide your ${meta.label} key?`,
          [
            {
              value: "keep",
              label: `Use existing key (${maskSecret(savedKey)})`,
              desc: "Loaded from .env / environment",
            },
            {
              value: "new",
              label: "Enter a new API key",
              desc: `Will be saved to .env as ${meta.envVar}`,
            },
            {
              value: "back",
              label: "Choose a different LLM provider",
              desc: "Return to provider menu",
            },
          ],
          { defaultIndex: 0 }
        );
        if (keyAction === "back") {
          continue;
        }
        if (keyAction === "keep") {
          resolvedKey = savedKey;
        }
      }

      if (!resolvedKey) {
        if (meta.keyUrl) {
          ui.writeln(`  ${ANSI.dim}Get a ${meta.label} key at: ${meta.keyUrl}${ANSI.reset}`);
        }
        const entered = await ui.askSecret(`Enter your ${meta.envVar}`, { allowBack: true });
        if (entered === "__BACK__" || !entered) {
          ui.writeln(`  ${ANSI.cyan}Returning to provider selection...${ANSI.reset}`);
          continue;
        }
        resolvedKey = entered;
      }

      const defaultCloudModel =
        (options.provider === selectedId && options.model) ||
        (selectedId === "gemini" && options.geminiModel !== DEFAULT_GEMINI_MODEL ? options.geminiModel : null) ||
        (existingConfig.provider === selectedId && existingConfig.model) ||
        meta.defaultModel;

      const modelInput = await ui.ask(
        `Model name for ${meta.label} (type 'back' for providers)`,
        { defaultValue: defaultCloudModel, allowEmpty: false }
      );
      if (modelInput.toLowerCase() === "back") {
        continue;
      }

      chosenProvider = selectedId;
      chosenModel = modelInput.trim();
      chosenApiKey = resolvedKey;
      willDownloadOllama = false;
    }

    // ── 3. Speech-to-Text (Faster-Whisper) Resource Setup ─────────────────
    logSection("Speech-to-Text (Faster-Whisper) Model", ui.output);
    const currentWhisper =
      options.whisperModel || existingConfig.whisperModel || DEFAULT_WHISPER_MODEL;
    const whisperItems = WHISPER_MODELS.map((m) => ({
      value: m.id,
      label: `${m.id.padEnd(8, " ")} (${m.size})`,
      desc: m.desc,
      badge: currentWhisper === m.id ? `${ANSI.cyan}[current]${ANSI.reset}` : "",
    }));
    const whisperDefaultIdx = Math.max(
      0,
      WHISPER_MODELS.findIndex((m) => m.id === currentWhisper)
    );
    const chosenWhisper = await ui.choose(
      "Choose your local Faster-Whisper transcription model (auto-downloaded if not cached):",
      whisperItems,
      { defaultIndex: whisperDefaultIdx }
    );

    // ── 4. WhatsApp Integration & Browser Resource Check ──────────────────
    logSection("WhatsApp Web & Server Mode", ui.output);
    const defaultWaEnabled =
      options.whatsappEnabled !== null
        ? options.whatsappEnabled
        : existingConfig.whatsappEnabled;
    let chosenWhatsappEnabled = await ui.confirm(
      "Enable WhatsApp Web voice-note integration? (No = HTTP API & /docs only)",
      defaultWaEnabled
    );
    let chosenWhatsappHeadless = null;
    let chosenInstallChromium = false;

    if (chosenWhatsappEnabled) {
      if (envSnap.chrome.found) {
        ui.writeln(
          `  ${ANSI.green}✓ Google Chrome detected${ANSI.reset} (${envSnap.chrome.path})`
        );
      } else {
        ui.writeln(
          `  ${ANSI.yellow}⚠ Google Chrome was not found on this machine.${ANSI.reset}`
        );
        const browserAction = await ui.choose(
          "WhatsApp Web needs Chrome or Playwright Chromium. How should we proceed?",
          [
            {
              value: "chromium",
              label: "Download Playwright's bundled Chromium automatically",
              desc: 'Sets channel = "" in config/WhatsApp.toml and installs Chromium',
            },
            {
              value: "disable",
              label: "Switch to HTTP API-only mode (disable WhatsApp for now)",
              desc: "Run FastAPI + Swagger /docs without a browser",
            },
            {
              value: "continue",
              label: "Keep Chrome configured anyway",
              desc: "I will install Chrome or have it in a custom path",
            },
          ],
          { defaultIndex: 0 }
        );
        if (browserAction === "chromium") {
          chosenInstallChromium = true;
        } else if (browserAction === "disable") {
          chosenWhatsappEnabled = false;
        }
      }

      if (chosenWhatsappEnabled) {
        if (whatsappSessionExists) {
          ui.writeln(
            `  ${ANSI.green}✓ Existing WhatsApp session detected in data/whatsapp_tokens/${ANSI.reset}`
          );
          chosenWhatsappHeadless = await ui.confirm(
            "Run WhatsApp browser in headless (background) mode?",
            existingConfig.whatsappHeadless
          );
        } else {
          chosenWhatsappHeadless = false;
          ui.writeln(
            `  ${ANSI.dim}First-time setup: browser will open visibly so you can scan the WhatsApp QR code.${ANSI.reset}`
          );
        }
      }
    }

    // ── 5. Optional Advanced Configuration (all config/*.toml options) ────
    let effectiveWhisper = chosenWhisper;
    let effectiveWaHeadless = chosenWhatsappHeadless;
    let effectiveInstallChromium = chosenInstallChromium;

    const openAdvancedNow =
      Boolean(options.advanced) ||
      (await ui.confirm(
        "Customize advanced settings (all config/*.toml: language, currency, server, DB, logging, agent, STT, WhatsApp)?",
        false
      ));

    const openAdvancedStudio = async () => {
      const seededBaseline = {
        ...advancedBaseline.values,
        "stt:stt.provider.model_size": effectiveWhisper,
        ...(effectiveWaHeadless !== null
          ? { "whatsapp:whatsapp.headless": effectiveWaHeadless }
          : {}),
        ...(effectiveInstallChromium ? { "whatsapp:whatsapp.channel": "" } : {}),
      };
      const advResult = await runAdvancedConfigMenu(
        ui,
        seededBaseline,
        advancedOverrides,
        advancedBaseline.webhookHeaders || {},
        webhookHeaders
      );
      advancedOverrides = advResult.advancedOverrides;
      webhookHeaders = advResult.webhookHeaders;

      // Sync overlapping fields back to the main wizard state
      if ("stt:stt.provider.model_size" in advancedOverrides) {
        effectiveWhisper = advancedOverrides["stt:stt.provider.model_size"];
      }
      if ("whatsapp:whatsapp.headless" in advancedOverrides) {
        effectiveWaHeadless = Boolean(advancedOverrides["whatsapp:whatsapp.headless"]);
      }
      if ("whatsapp:whatsapp.channel" in advancedOverrides && advancedOverrides["whatsapp:whatsapp.channel"] !== "") {
        effectiveInstallChromium = false;
      }
    };

    if (openAdvancedNow) {
      await openAdvancedStudio();
    }

    // ── 6. Review Plan & Confirm Build / Compile / Launch ─────────────────
    while (!plan) {
      const providerMeta = LLM_PROVIDERS[chosenProvider];
      const llmSummary = providerMeta.isLocal
        ? `${providerMeta.label} (${chosenModel})${willDownloadOllama ? " — will install Ollama + pull model" : ""}`
        : `${providerMeta.label} (${chosenModel}, key=${maskSecret(chosenApiKey)})`;
      const waSummary = chosenWhatsappEnabled
        ? effectiveInstallChromium
          ? "Enabled (will download Playwright Chromium)"
          : effectiveWaHeadless
            ? "Enabled (Chrome, headless)"
            : "Enabled (Chrome, visible for QR pairing)"
        : "Disabled (HTTP API + /docs only)";

      const effectiveHost =
        advancedOverrides["settings:server.host"] ??
        advancedBaseline.values["settings:server.host"] ??
        "127.0.0.1";
      const effectivePort =
        advancedOverrides["settings:server.port"] ??
        advancedBaseline.values["settings:server.port"] ??
        8000;
      const effectiveLang =
        advancedOverrides["settings:app.language"] ??
        advancedBaseline.values["settings:app.language"] ??
        "auto";
      const effectiveCurrency =
        advancedOverrides["settings:app.currency"] ??
        advancedBaseline.values["settings:app.currency"] ??
        "INR";
      const advOverrideEntries = Object.entries(advancedOverrides);
      const headerOverrideCount = Object.keys(webhookHeaders).length;
      const totalAdvancedMods = advOverrideEntries.length + headerOverrideCount;

      ui.writeln("");
      ui.writeln(`${ANSI.bold}${ANSI.cyan}╔══════════════════════════════════════════════════════════════════╗${ANSI.reset}`);
      ui.writeln(`${ANSI.bold}${ANSI.cyan}║                      Guided Setup Summary                        ║${ANSI.reset}`);
      ui.writeln(`${ANSI.bold}${ANSI.cyan}╚══════════════════════════════════════════════════════════════════╝${ANSI.reset}`);
      ui.writeln(`  Directory       : ${targetDir}${repoFound ? "" : " (will download from GitHub)"}`);
      ui.writeln(
        `  Toolchain       : uv (${envSnap.uv.found ? "ready" : "will download"}), Python (${envSnap.python.found ? envSnap.python.version : "will install 3.13"})`
      );
      ui.writeln(`  LLM Provider    : ${llmSummary}`);
      ui.writeln(`  STT Model       : faster-whisper (${effectiveWhisper})`);
      ui.writeln(`  WhatsApp Web    : ${waSummary}`);
      ui.writeln(`  Server / App    : http://${effectiveHost}:${effectivePort} | lang=${effectiveLang} | currency=${effectiveCurrency}`);
      if (totalAdvancedMods > 0) {
        ui.writeln(
          `  Advanced Config : ${ANSI.yellow}${totalAdvancedMods} customized setting(s)${ANSI.reset}`
        );
        for (const [id, val] of advOverrideEntries.slice(0, 8)) {
          const f = ADVANCED_FIELDS_BY_ID.get(id);
          if (f) {
            ui.writeln(
              `                    • ${f.section}.${f.key} = ${formatConfigFieldValue(f, val)}`
            );
          }
        }
        if (advOverrideEntries.length > 8) {
          ui.writeln(`                    • ...and ${advOverrideEntries.length - 8} more`);
        }
      }
      ui.writeln(
        `  Auto-Compile    : uv sync --all-packages --compile-bytecode --extra ${providerMeta.uvExtra} + compileall`
      );
      ui.writeln("");

      const finalChoices = options.setupOnly
        ? [
            {
              value: "setup_only",
              label: "Download, compile & configure (setup only)",
              desc: "Runs everything automatically with live progress without starting server",
            },
            {
              value: "advanced",
              label: "Customize advanced settings (config/*.toml)",
              desc: "Edit app, server, DB, logging, agent, STT, or WhatsApp options",
            },
            {
              value: "edit",
              label: "Edit main choices (provider, Whisper, WhatsApp)",
              desc: "Restart the core wizard questions",
            },
            {
              value: "quit",
              label: "Cancel and exit",
              desc: "Make no changes",
            },
          ]
        : [
            {
              value: "go",
              label: "Download, compile, configure & launch MunimAI",
              desc: "Runs everything automatically with live progress",
            },
            {
              value: "setup_only",
              label: "Download, compile & configure only (do not start server)",
              desc: "Prepare everything without starting munim-api",
            },
            {
              value: "advanced",
              label: "Customize advanced settings (config/*.toml)",
              desc: "Edit app, server, DB, logging, agent, STT, or WhatsApp options",
            },
            {
              value: "edit",
              label: "Edit main choices (provider, Whisper, WhatsApp)",
              desc: "Restart the core wizard questions",
            },
            {
              value: "quit",
              label: "Cancel and exit",
              desc: "Make no changes",
            },
          ];

      const finalAction = await ui.choose(
        "Ready to download missing resources, compile the code, and launch?",
        finalChoices,
        { defaultIndex: 0 }
      );

      if (finalAction === "quit") {
        throw new UserCancelledError();
      }
      if (finalAction === "advanced") {
        await openAdvancedStudio();
        continue;
      }
      if (finalAction === "edit") {
        break;
      }

      plan = {
        ...options,
        installDir: targetDir,
        provider: chosenProvider,
        model: chosenModel,
        apiKey: chosenApiKey,
        geminiKey: chosenProvider === "gemini" ? chosenApiKey : null,
        geminiModel: chosenProvider === "gemini" ? chosenModel : options.geminiModel,
        ollamaModel: chosenProvider === "ollama" ? chosenModel : options.ollamaModel,
        whisperModel: effectiveWhisper,
        whatsappEnabled: chosenWhatsappEnabled,
        whatsappHeadless: effectiveWaHeadless,
        installPlaywrightChromium: effectiveInstallChromium,
        advancedOverrides,
        webhookHeaders,
        setupOnly: finalAction === "setup_only" ? true : options.setupOnly,
      };
    }
  }

  return plan;
}

/**
 * Resolve final execution plan for non-interactive / flag-driven runs.
 */
async function resolveNonInteractivePlan(options, envSnap) {
  const existing = envSnap.existingConfig;

  let provider = options.provider;
  if (!provider) {
    if (options.geminiKey) {
      provider = "gemini";
    } else if (existing.provider) {
      const existingMeta = LLM_PROVIDERS[existing.provider];
      if (existingMeta.isLocal || existing.apiKeys[existing.provider]) {
        provider = existing.provider;
      } else {
        provider = "ollama";
      }
    } else {
      provider = "ollama";
    }
  }

  const meta = getProviderMeta(provider);
  let model = options.model;
  if (!model) {
    if (provider === "ollama") {
      model =
        (options.ollamaModel && options.ollamaModel !== DEFAULT_OLLAMA_MODEL ? options.ollamaModel : null) ||
        (existing.provider === "ollama" && existing.model) ||
        meta.defaultModel;
    } else if (provider === "gemini") {
      model =
        (options.geminiModel !== DEFAULT_GEMINI_MODEL ? options.geminiModel : null) ||
        (existing.provider === "gemini" && existing.model) ||
        meta.defaultModel;
    } else {
      model = (existing.provider === provider && existing.model) || meta.defaultModel;
    }
  }
  if (provider === "ollama") {
    model = normalizeOllamaModel(model);
  }

  let apiKey = options.apiKey || (provider === "gemini" ? options.geminiKey : null) || existing.apiKeys[provider] || null;

  // If user passed e.g. `--provider=gemini` in a TTY without supplying a key, prompt cleanly for it!
  if (!meta.isLocal && !apiKey && !options.nonInteractive && process.stdin.isTTY && process.stdout.isTTY) {
    const ui = new PromptUI();
    try {
      logWarn(`${meta.label} selected, but ${meta.envVar} was not found in flags or .env.`);
      if (meta.keyUrl) {
        ui.writeln(`  ${ANSI.dim}Get a key at: ${meta.keyUrl}${ANSI.reset}`);
      }
      const entered = await ui.askSecret(`Enter your ${meta.envVar}`, { allowBack: false });
      if (entered) apiKey = entered;
    } finally {
      ui.close();
    }
  }

  if (!meta.isLocal && !apiKey) {
    throw new Error(
      `${meta.label} requires ${meta.envVar}. Pass --api-key=<key>${provider === "gemini" ? " (or --gemini-key=<key>)" : ""}, set ${meta.envVar} in .env, or run interactively without --non-interactive.`
    );
  }

  return {
    ...options,
    provider,
    model,
    apiKey,
    geminiKey: provider === "gemini" ? apiKey : null,
    whisperModel:
      options.advancedOverrides?.["stt:stt.provider.model_size"] ||
      options.whisperModel ||
      existing.whisperModel ||
      DEFAULT_WHISPER_MODEL,
  };
}

// ---------------------------------------------------------------------------
// Step 7: Launch MunimAI
// ---------------------------------------------------------------------------

async function launchMunimAi(uvBin, repoDir, plan, configResult) {
  const { whisperModel, serverHost = "127.0.0.1", serverPort = 8000 } =
    typeof configResult === "string"
      ? { whisperModel: configResult, serverHost: "127.0.0.1", serverPort: 8000 }
      : configResult;
  logStep(7, "Launch MunimAI");

  const providerMeta = getProviderMeta(plan.provider);
  console.log("");
  console.log(`${ANSI.bold}${ANSI.green}MunimAI Setup & Compilation Complete — Ready to Run!${ANSI.reset}`);
  console.log(`  Directory : ${repoDir}`);
  console.log(
    `  LLM       : ${
      providerMeta.isLocal
        ? `${providerMeta.label} (${plan.model})`
        : `${providerMeta.label} (${plan.model}, key=${maskSecret(plan.apiKey)})`
    }`
  );
  console.log(`  STT       : faster-whisper (${whisperModel})`);
  if (plan.whatsappEnabled !== null) {
    console.log(
      `  WhatsApp  : ${plan.whatsappEnabled ? "Enabled" : "Disabled (HTTP API-only)"}`
    );
  }
  console.log(`  Server    : http://${serverHost}:${serverPort} (Swagger docs: /docs)`);
  console.log("");

  if (plan.setupOnly) {
    logOk("Setup-only mode complete; exiting without starting the MunimAI server.");
    return 0;
  }

  const runEnv = { ...process.env };
  if (providerMeta.envVar && plan.apiKey) {
    runEnv[providerMeta.envVar] = plan.apiKey;
  }
  if (plan.whatsappEnabled !== null && plan.whatsappEnabled !== undefined) {
    runEnv.MUNIMAI_WHATSAPP_ENABLED = String(Boolean(plan.whatsappEnabled));
  }
  for (const [fieldId, val] of Object.entries(plan.advancedOverrides || {})) {
    const field = ADVANCED_FIELDS_BY_ID.get(fieldId);
    if (!field?.envKey) continue;
    runEnv[field.envKey] = Array.isArray(val) ? val.join(",") : String(val ?? "");
  }

  logInfo("Starting MunimAI (uv run --no-sync munim-api)...");
  return await new Promise((resolve, reject) => {
    const child = spawn(uvBin, ["run", "--no-sync", "munim-api"], {
      cwd: repoDir,
      stdio: "inherit",
      env: runEnv,
    });

    const forwardSignal = (sig) => {
      if (!child.killed) {
        child.kill(sig);
      }
    };
    process.on("SIGINT", () => forwardSignal("SIGINT"));
    process.on("SIGTERM", () => forwardSignal("SIGTERM"));

    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) {
        logWarn(`MunimAI exited due to signal ${signal}`);
        resolve(0);
      } else {
        resolve(code ?? 0);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Main Entrypoint
// ---------------------------------------------------------------------------

export async function main() {
  const options = parseArgs();

  if (options.help) {
    printHelp();
    return 0;
  }

  console.log("");
  console.log(`${ANSI.bold}${ANSI.cyan}╔══════════════════════════════════════════════════════════════════╗${ANSI.reset}`);
  console.log(`${ANSI.bold}${ANSI.cyan}║                   MunimAI Guided Auto-Launcher                   ║${ANSI.reset}`);
  console.log(`${ANSI.bold}${ANSI.cyan}╚══════════════════════════════════════════════════════════════════╝${ANSI.reset}`);
  logInfo(`Platform     : ${process.platform} (${process.arch}) | Node ${process.version}`);
  logInfo(`Repository   : ${REPO_URL}`);

  const envSnap = await inspectEnvironment(options);
  let plan;

  if (shouldRunGuidedSetup(options)) {
    const ui = new PromptUI();
    try {
      plan = await runGuidedSetup(options, ui, envSnap);
    } catch (err) {
      if (err instanceof UserCancelledError) {
        logWarn(err.message);
        return 0;
      }
      throw err;
    } finally {
      ui.close();
    }
  } else {
    plan = await resolveNonInteractivePlan(options, envSnap);
    const providerMeta = getProviderMeta(plan.provider);
    logInfo(
      `LLM Mode     : ${
        providerMeta.isLocal
          ? `${providerMeta.label} (${plan.model})`
          : `${providerMeta.label} (${plan.model}, key=${maskSecret(plan.apiKey)})`
      }`
    );
    logInfo(`STT Provider : faster-whisper (${plan.whisperModel || "from config/stt.toml"})`);
  }

  const repoDir = await ensureMunimAiRepo(plan);
  const uvBin = await ensureUv();
  await ensurePython(uvBin);
  await syncAndCompileWorkspace(uvBin, repoDir, plan);
  const configResult = await configureMunimAi(repoDir, plan);
  await ensureAllModels(uvBin, repoDir, plan, configResult.whisperModel);
  return await launchMunimAi(uvBin, repoDir, plan, configResult);
}

const selfPath = path.resolve(fileURLToPath(import.meta.url));
const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isDirectExecution =
  Boolean(entryPath) &&
  (IS_WIN ? selfPath.toLowerCase() === entryPath.toLowerCase() : selfPath === entryPath);

if (isDirectExecution) {
  main()
    .then((exitCode) => {
      process.exit(exitCode ?? 0);
    })
    .catch((err) => {
      logError(err?.message || String(err));
      process.exit(1);
    });
}
