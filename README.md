# MunimAI (WhatsApp Munim)

An end-to-end WhatsApp voice & text ledger (**Munim / Khata**) system composed of three parts:

- **Frontend Launcher (`MunimWhatsApp/frontend`)** — All-in-one Node.js bootstrapper (`launcher.js`) that downloads the `MunimWhatsApp/backend` repository, sets up the required environment, installs Python, `uv`, Ollama, Whisper (`faster-whisper`), and Qwen (`qwen2.5:7b`), and runs the whole system.
- **Server A (`MunimWhatsApp/backend`)** — Node.js / Express gateway that owns the WhatsApp Web session and all Supabase database access. It receives owner messages, persists `.ogg` voice notes, forwards them to Server B, exposes internal ledger APIs, and sends Server B's final `replyText` back over WhatsApp.
- **Server B (`MunimWhatsApp/backend/fastapiAIserver`)** — Python / FastAPI agentic AI server (**MunimAgentic**) built with **LangChain v1**, **LangGraph**, **Pydantic v2**, **Ollama**, and **faster-whisper**. It transcribes voice notes, interprets natural-language English & Hinglish ledger commands with confidence-aware confirmation guardrails, executes ledger tools against Server A, and posts back a deterministic reply.

## Repository Structure

```text
MunimWhatsApp/
├── frontend/                # All-in-one bootstrapper & launcher
│   ├── launcher.js          # Downloads backend, dependencies, models, and runs MunimAI
│   └── package.json         # Launcher npm scripts (`npm run start`)
└── backend/
    ├── database/            # Supabase SQL migrations, seed, and verification scripts
    ├── scripts/             # Supabase connectivity check script
    ├── src/                 # Server A (Express API, Supabase services, WhatsApp bot)
    ├── storage/audio/       # Persisted .ogg voice notes
    ├── tests/               # Server A unit & integration tests
    ├── README.md            # Server A documentation
    └── fastapiAIserver/     # Server B (MunimAgentic library + FastAPI wrapper)
        ├── examples/        # Interactive CLI demo & mock ledger server
        ├── src/munim_agent/ # LangGraph agent, tools, providers, STT, Server A adapter
        ├── src/munim_api/   # FastAPI endpoints & async job worker
        ├── tests/           # Server B pytest suite
        ├── ledger_api.yaml  # Generic HTTP ledger provider config
        ├── server_a_api.yaml# Server A internal API config
        └── README.md        # Server B documentation
```

---

## Quick Start: Frontend Launcher (`MunimWhatsApp/frontend`)

The `MunimWhatsApp/frontend` directory contains `launcher.js` and `package.json`, providing a single-command bootstrapper and runner for the project.

### What the Launcher Does

1. **Downloads the backend** (`MunimWhatsApp/backend`) into the target workspace directory.
2. **Sets up the runtime & environment** — locates or downloads and installs **Python** (3.13+) and **`uv`**, then syncs all workspace dependencies via `uv`.
3. **Downloads AI runtimes & models** — installs **Ollama** and pulls the **Qwen** model (`qwen2.5:7b` by default), and downloads the **Whisper** (`faster-whisper`) speech-to-text model with live progress reporting. (If `--gemini-key` is provided, it skips Ollama/Qwen and configures Google Gemini instead.)
4. **Configures & launches the full stack** — writes the required configuration and starts the server automatically.

### Usage

**Prerequisites:** Node.js 18+

```powershell
cd MunimWhatsApp/frontend

# Default: download backend & local models (Python, uv, Ollama, Qwen, Whisper) and launch
npm run start

# Optional: use Google Gemini API instead of local Ollama/Qwen
npm run start -- --gemini-key=YOUR_API_KEY

# Show all available options
node launcher.js --help
```

### Launcher Options

| Option | Description |
| --- | --- |
| `--gemini-key=<key>` | Skip Ollama & Qwen; configure and run using the Google Gemini API. |
| `--gemini-model=<model>` | Gemini model name to configure (default: `gemini-3.5-flash-lite`). |
| `--ollama-model=<model>` | Ollama model to configure and pull (default: `qwen2.5:7b`). |
| `--whisper-model=<size>` | `faster-whisper` model size to download (default: `small`). |
| `--dir=<path>` | Target directory for downloading and running the backend. |
| `--force-download` | Re-download the backend into `--dir` even if files already exist. |
| `--setup-only` | Complete all downloads and environment setup without launching the server. |
| `-h`, `--help` | Display help information. |

---

## Part 1: Server A — WhatsApp & Ledger Gateway (`MunimWhatsApp/backend`)

Server A owns all Supabase access and the WhatsApp Web session. Speech-to-text and LLM processing are delegated to Server B.

### Setup

**Prerequisites:**
- Node.js 20+
- A Supabase project with migrations `001_initial_schema.sql` and `002_voice_processing_results.sql` applied
- A WhatsApp account for the configured owner

```powershell
cd MunimWhatsApp/backend
Copy-Item .env.example .env
npm install
npm test
npm start
```

Configure Supabase credentials, `WHATSAPP_OWNER_NUMBER`, and a random `INTERNAL_API_KEY` in `.env` (never expose the Supabase service-role key to Server B). On startup, scan the QR code printed in the terminal with the owner's WhatsApp account. LocalAuth session files are excluded from Git. If Puppeteer cannot find its downloaded browser, install Chromium/Chrome and set `PUPPETEER_EXECUTABLE_PATH` to its absolute path.

- `GET /api/health` reports HTTP and WhatsApp connection state.
- Protected `GET /api/whatsapp/status` and `POST /api/whatsapp/logout` provide status and logout controls.

### WhatsApp Intake

- Only direct messages from `WHATSAPP_OWNER_NUMBER` are handled; groups, broadcasts, status messages, and all other senders are rejected before media download.
- Message IDs are claimed in `whatsapp_messages` before processing to prevent duplicate or concurrent handling.
- Authorized text messages are recorded as received metadata; voice notes are persisted as `.ogg` under `AUDIO_STORAGE_PATH` (non-OGG audio and files larger than `MAX_AUDIO_BYTES` are rejected).
- Metadata stored in Supabase includes sender, message timestamp, MIME type, file path, generated `voiceNoteId`, and generated `correlationId`.

### Server A Internal API

Every `/api/internal/*` and `/api/whatsapp/*` route requires `X-Internal-API-Key`. Owner identity is resolved from `WHATSAPP_OWNER_NUMBER`, never from Server B request data.

- `GET /api/internal/users/exists?name=Naman`
- `POST /api/internal/users`
- `POST /api/internal/transactions/borrow`
- `POST /api/internal/transactions/return`
- `GET /api/internal/records?names=Naman&names=Raman&start_date=2026-01-01&end_date=2026-01-31`
- `GET /api/internal/balances?names=Naman&names=Raman`
- `POST /api/internal/confirm`
- `POST /api/internal/server-b/results` (or configured `SERVER_B_RESULT_CALLBACK_PATH`)

Amounts and balances are integer paise represented as strings to preserve `BIGINT` precision. Borrow entries increase the balance and return entries decrease it. The SQL RPC is atomic, transaction rows are append-only, and unique WhatsApp message IDs are idempotent.

### Database & Verification

Apply `database/migrations/001_initial_schema.sql`, then `database/migrations/002_voice_processing_results.sql`. Run `database/seed.sql` for sample contacts and `database/verify_operations.sql` to verify idempotency, append-only enforcement, and confirmation restrictions inside a rollback transaction.

```powershell
npm test        # Endpoint tests with mocked Supabase client
npm run test:db # Live Supabase check (requires configured .env)
```

---

## Part 2: Server B — FastAPI AI Server / MunimAgentic (`MunimWhatsApp/backend/fastapiAIserver`)

An agentic ledger AI system built in Python using **LangChain v1**, **LangGraph**, **Pydantic v2**, **Ollama**, and **faster-whisper**. It accepts natural-language ledger commands alongside an ASR/NLU `confidence` score (`0.0` to `1.0`), enforces low-confidence human confirmation via LangGraph `interrupt()` + middleware guardrails, disambiguates fuzzy user matches (e.g., `"naman"` vs `"raman"`), and outputs a deterministic JSON envelope (`AgentResponse`).

### Key Features

- **Natural Language Ledger Operations (English & Hinglish)**:
  - `"add 500 rs to Naman's account"`, `"Naman ko 500 rs diye chai ke liye"` -> `borrow_money`
  - `"received 300 from Naman"`, `"Raman se do sau mile"` -> `return_money`
  - `"show all records for Naman"`, `"Naman ka hisaab dikhao"` -> `get_record`
  - `"show balance"`, `"sabka balance batao"` -> `get_balance`
- **Pluggable `LedgerProvider` Protocol**: Delegates tool calls to any backend/DB provider (`InMemoryLedgerProvider`, `HttpLedgerProvider`, or `ServerALedgerProvider`).
- **Confidence-Aware Guardrails**: `ConfidenceGuardMiddleware` intercepts mutating tools (`borrow_money`, `return_money`, `create_user`) whenever `confidence < low_confidence_threshold` and pauses via LangGraph `interrupt()` until confirmed.
- **Fuzzy Name Disambiguation**: `user_exists(name)` returns all close matches above `fuzzy_match_threshold` so ambiguous inputs trigger confirmation.
- **Deterministic JSON Output**: `AgentResponse` combines structured `AgentOutcome` metadata with verified tool calls (`actions_taken`) and authoritative tool payloads (`data`).
- **Hinglish Support**: Handles romanized Hinglish vocabulary, Hindi number words (`sau`, `do sau`, `paanch sau`, `dedh sau`, `dhai sau`, `hazaar`, `lakh`), and relative dates (`aaj`, `kal`, `is mahine`). For noisy Hinglish inputs with Ollama, `qwen2.5:14b` is recommended over `qwen2.5:7b`.

### Balance Sign Convention

| Balance Value | `direction` | Meaning |
| --- | --- | --- |
| `balance > 0` | `"owes_you"` | The user owes you money (`borrow_money` adds `+amount`). |
| `balance < 0` | `"you_owe"` | You owe the user / advance credit (`return_money` subtracts `-amount`). |
| `balance == 0` | `"settled"` | Account is settled. |

### Setup & Installation

```powershell
cd MunimWhatsApp/backend/fastapiAIserver

# 1. Create and activate virtual environment
python -m venv .venv
.venv\Scripts\Activate.ps1

# 2. Install package with STT, FastAPI, and dev dependencies
pip install -e ".[all,dev]"
# Optional subsets: pip install -e . | ".[stt]" | ".[api]"

# 3. Copy environment template
copy .env.example .env
```

**Local Ollama Setup (Default LLM):**

```powershell
ollama serve
ollama pull qwen2.5:7b
```

Run the interactive CLI demo or mock ledger server:

```powershell
# Interactive CLI demo (in-memory)
python examples\cli_demo.py

# Or test against the bundled mock HTTP ledger server (http://127.0.0.1:8000/api)
.venv\Scripts\python.exe examples\mock_ledger_server.py
```

### Tools Reference

| Tool | Arguments | Purpose |
| --- | --- | --- |
| `user_exists` | `name: str` | Fuzzy-match a user against the ledger and return candidate scores. |
| `create_user` | `name: str` | Create a new user account with `0.0` initial balance. |
| `confirm` | `question: str, options: list[str], reason: str` | Delegates confirmation/disambiguation to `provider.confirm(...)` or pauses via LangGraph `interrupt()`. |
| `borrow_money` | `name: str, amount: float, reason: str \| None` | Add `+amount` to the user's tab. |
| `return_money` | `name: str, amount: float, reason: str \| None` | Subtract `-amount` from the user's tab. |
| `get_record` | `names: list[str] \| None, start_date: str \| None, end_date: str \| None` | Fetch transaction records (optional `YYYY-MM-DD` range). |
| `get_balance` | `names: list[str] \| None` | Fetch current balances (all users if `names` is empty/omitted). |

### Whisper STT & Library Usage (`MunimService`)

`munim_agent` can be used directly as a Python library combining `faster-whisper` STT (`STTConfig` / `MUNIM_STT_*` env vars), `LedgerProvider`, and `MunimAgent`:

```python
from munim_agent import MunimConfig, MunimService, STTConfig

with MunimService(
    config=MunimConfig.from_env(),
    stt_config=STTConfig(model_size="small", shaky_threshold=0.5),
    initial_users=["Naman", "Raman"],
) as service:
    res = service.process_text("Naman ko 500 diye", confidence=0.92)
    audio_bytes = open("voice_note.ogg", "rb").read()
    transcription, agent_res = service.process_audio_bytes(audio_bytes, filename="voice_note.ogg", lang="hi")
```

- `lang="hi"` (or `"hinglish"`) nudges Whisper toward romanized Hinglish; `lang="auto"` / `None` auto-detects.
- Words with probability `< shaky_threshold` are flagged in `low_confidence_words`; when `MUNIM_TREAT_SHAKY_WORDS_AS_LOW_CONFIDENCE=true`, they trigger confirmation even if overall `confidence` is above `0.75`.

### Custom HTTP Ledger Provider

Set `MUNIM_LEDGER_PROVIDER=http` and configure routes/headers in [`MunimWhatsApp/backend/fastapiAIserver/ledger_api.yaml`](MunimWhatsApp/backend/fastapiAIserver/ledger_api.yaml) (`${VAR}` env expansion and `{param}` path templates are supported). HTTP errors map cleanly: `404` -> `KeyError`, `400/409/422` -> `ValueError`, other failures -> `LedgerProviderError`.

### FastAPI Endpoints (`munim_api`)

Start the FastAPI service (default `0.0.0.0:8001`):

```powershell
.venv\Scripts\munim-api
# Or: .venv\Scripts\python.exe -m uvicorn munim_api.main:app --host 0.0.0.0 --port 8001
```

| Endpoint | Method | Request | Response |
| --- | --- | --- | --- |
| `/health` | `GET` | — | `HealthResponse` (`llm_provider`, `model_name`, `ledger_provider`, `stt_model_size`, `stt_loaded`) |
| `/v1/text/process` | `POST` | JSON: `{text, confidence, thread_id?, low_confidence_words?}` | `AgentResponse` |
| `/v1/threads/{thread_id}/resume` | `POST` | JSON: `{selection}` | `AgentResponse` |
| `/v1/audio/transcribe` | `POST` | Multipart: `file`, `lang` (`auto` \| `hi` \| `en`) | `TranscriptionResult` |
| `/v1/audio/process` | `POST` | Multipart: `file`, `lang` (`auto` \| `hi` \| `en`), `thread_id?` | `AudioProcessResponse` (`transcription`, `result`) |
| `/v1/voice` | `POST` | Multipart (`audio`, `metadata` JSON from Server A, optional `lang`) | `202 Accepted` (`VoiceAcceptedResponse`; runs async + posts callback to Server A) |
| `/v1/confirmations/callback` | `POST` | JSON: `{confirmation_id?, request_id?, status?, selected_option?}` | `202 Accepted` (`JobStatusResponse`; resumes thread & delivers callback) |
| `/v1/jobs/{correlation_id}` | `GET` | — | `JobStatusResponse` |

### Running Server B Tests

```powershell
.venv\Scripts\python.exe -m pytest -v
```

---

## Part 3: Server A ↔ Server B Integration

### Environment Configuration

**Server A (`MunimWhatsApp/backend/.env`):**

```env
SERVER_B_VOICE_ENDPOINT=http://localhost:8001/v1/voice
SERVER_B_API_KEY=<same-as-MUNIM_API_KEY>
SERVER_B_API_KEY_HEADER=X-API-Key
SERVER_B_AUDIO_FIELD_NAME=audio
SERVER_B_METADATA_FIELD_NAME=metadata
SERVER_B_RESULT_CALLBACK_PATH=/api/internal/server-b/results
```

**Server B (`MunimWhatsApp/backend/fastapiAIserver/.env`):**

```env
MUNIM_LEDGER_PROVIDER=server_a
MUNIM_LEDGER_API_CONFIG=server_a_api.yaml
INTERNAL_API_KEY=<same-secret-as-Server-A-INTERNAL_API_KEY>
MUNIM_API_KEY=<shared-server-b-key>
MUNIM_API_KEY_HEADER=X-API-Key
MUNIM_API_PORT=8001
```



Endpoint URLs and `confirmation_ttl_seconds` for Server B → Server A calls are configured in [`MunimWhatsApp/backend/fastapiAIserver/server_a_api.yaml`](MunimWhatsApp/backend/fastapiAIserver/server_a_api.yaml).

### End-to-End Voice & Confirmation Flow

1. **Voice Forwarding (Server A → Server B):** Server A sends multipart form data (`audio` `.ogg` file + `metadata` JSON containing `correlationId`, `voiceNoteId`, `whatsappMessageId`, `senderNumber`, `messageTimestamp`, `mimeType`) to `SERVER_B_VOICE_ENDPOINT` with bounded retries for network, timeout, `429`, and `5xx` errors.
2. **Confirmation Loop (if needed):** If Server B requires disambiguation or low-confidence confirmation, it calls Server A's `POST /api/internal/confirm` and pauses the job (`awaiting_confirmation`). Once the owner replies on WhatsApp, Server A forwards the decision to Server B:
   ```http
   POST http://localhost:8001/v1/confirmations/callback
   X-API-Key: <MUNIM_API_KEY>
   Content-Type: application/json

   {
     "confirmation_id": "<confirmation_id>",
     "request_id": "<correlationId>",
     "status": "confirmed",
     "selected_option": "Naman"
   }
   ```
3. **Final Result Callback (Server B → Server A):** Server B resumes the agent thread, executes the ledger operation, and posts the final result to Server A's `SERVER_B_RESULT_CALLBACK_PATH` (`/api/internal/server-b/results`) with `X-Internal-API-Key`:
   ```json
   {
     "success": true,
     "correlationId": "a1b2c3d4-e5f6-7890-abcd-123456789012",
     "voiceNoteId": "b2c3d4e5-f6a7-8901-bcde-234567890123",
     "status": "processed",
     "transcript": "Naman ke naam pe 500 rupaye udhaar",
     "replyText": "Naman ke khate mein 500 rupaye jod diye."
   }
   ```
   Server A conditionally persists the result (preventing duplicate WhatsApp replies on concurrent callbacks) and sends `replyText` back to the owner on WhatsApp.

---

For full component-specific details and JSON payload examples, see:
- [`MunimWhatsApp/backend/README.md`](MunimWhatsApp/backend/README.md)
- [`MunimWhatsApp/backend/fastapiAIserver/README.md`](MunimWhatsApp/backend/fastapiAIserver/README.md)
