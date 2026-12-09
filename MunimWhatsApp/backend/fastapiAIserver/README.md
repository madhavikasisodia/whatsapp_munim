# MunimAgentic

An agentic ledger ("Munim / Khata") AI system built in Python using **LangChain v1**, **LangGraph**, **Pydantic v2**, and **Ollama** (with pluggable LLM and database provider interfaces).

It accepts natural-language ledger commands alongside an ASR/NLU `confidence` score (`0.0` to `1.0`), enforces low-confidence human confirmation via LangGraph `interrupt()` + middleware guardrails, disambiguates fuzzy user matches (e.g., `"naman"` vs `"raman"`), and outputs a **deterministic JSON** envelope (`AgentResponse`).

---

## Key Features

- **Natural Language Ledger Operations**:
  - `"add 500 rs to Naman's account"`, `"Naman borrowed 200 for lunch"` -> `borrow_money`
  - `"received 300 from Naman"`, `"Naman returned 300"` -> `return_money`
  - `"show all records"`, `"show all records for Naman"`, date-filtered queries -> `get_record`
  - `"show balance"`, `"show balance of Naman"` -> `get_balance`
- **Pluggable `LedgerProvider` Protocol**: Tool calls delegate directly to your backend/DB provider (`user_exists`, `create_user`, `borrow_money`, `return_money`, `get_record`, `get_balance`). Includes `InMemoryLedgerProvider` out of the box.
- **Confidence-Aware Guardrails**:
  - `ConfidenceGuardMiddleware` intercepts mutating tools (`borrow_money`, `return_money`, `create_user`) whenever `confidence < low_confidence_threshold` and blocks execution until `confirm(...)` succeeds.
  - `confirm(question, options, reason)` pauses execution via LangGraph `interrupt()` and resumes cleanly via `MunimAgent.resume(thread_id, selection)`.
- **Fuzzy Name Disambiguation**: `user_exists(name)` returns all close matches above `fuzzy_match_threshold` (e.g., both `Naman` and `Raman`) so ambiguous or low-confidence inputs trigger confirmation.
- **Deterministic JSON Output**: `AgentResponse` merges structured `AgentOutcome` metadata with verified tool calls (`actions_taken`) and authoritative tool payloads (`data`)—no hallucinated numbers.

---

## Balance Sign Convention

| Balance Value | `direction` | Meaning |
| --- | --- | --- |
| `balance > 0` | `"owes_you"` | The user owes you money (`borrow_money` adds `+amount`). |
| `balance < 0` | `"you_owe"` | You owe the user / advance credit (`return_money` subtracts `-amount`). |
| `balance == 0` | `"settled"` | Account is settled. |

---

## Setup & Installation

```powershell
# 1. Create and activate virtual environment
python -m venv .venv
.venv\Scripts\Activate.ps1

# 2. Install package with STT, FastAPI, and dev dependencies
pip install -e ".[all,dev]"

# Or install only what you need:
# pip install -e .              # Core text agent library only
# pip install -e ".[stt]"       # Core library + faster-whisper STT
# pip install -e ".[api]"       # Core library + FastAPI wrapper

# 3. Copy environment template (all settings live in .env; endpoint URLs live in ledger_api.yaml)
copy .env.example .env
```

### Local Ollama Setup (Default LLM)

```powershell
ollama serve
ollama pull qwen2.5:7b
```

Run the interactive CLI demo:

```powershell
python examples\cli_demo.py
```

---

## Tools Reference

| Tool | Arguments | Purpose |
| --- | --- | --- |
| `user_exists` | `name: str` | Fuzzy-match a user against the ledger and return candidate scores. |
| `create_user` | `name: str` | Create a new user account with `0.0` initial balance. |
| `confirm` | `question: str, options: list[str], reason: str` | Delegates confirmation/disambiguation to `provider.confirm(...)` (`InMemoryLedgerProvider` prompts via `confirm_handler` or pauses via LangGraph `interrupt()`). |
| `borrow_money` | `name: str, amount: float, reason: str \| None` | Add `+amount` to the user's tab. |
| `return_money` | `name: str, amount: float, reason: str \| None` | Subtract `-amount` from the user's tab. |
| `get_record` | `names: list[str] \| None, start_date: str \| None, end_date: str \| None` | Fetch transaction records (all users if `names` is empty/omitted, optional `YYYY-MM-DD` range). |
| `get_balance` | `names: list[str] \| None` | Fetch current balances (all users if `names` is empty/omitted). |

---

## Plugging in Your Own Provider & LLM

```python
from munim_agent import LedgerProvider, MunimAgent, MunimConfig

class MySqlLedgerProvider:
    # Implement user_exists, create_user, borrow_money, return_money, get_record, get_balance, confirm
    ...

provider: LedgerProvider = MySqlLedgerProvider()

# Default: local Ollama via MunimConfig
agent = MunimAgent(provider=provider, config=MunimConfig(model_name="qwen2.5:7b"))

# Or pass any LangChain BaseChatModel (e.g., ChatOpenAI, ChatGoogleGenerativeAI)
# agent = MunimAgent(provider=provider, model=custom_chat_model)

res = agent.process("add 500 rs to naman's account", confidence=0.55)
print(res.to_json())

if res.status == "needs_confirmation":
    res = agent.resume(thread_id=res.thread_id, selection="Naman")
    print(res.to_json())
```

---

## Hinglish Support

The system prompt includes romanized Hinglish vocabulary, Hindi number words (`sau`, `do sau`, `paanch sau`, `dedh sau`, `dhai sau`, `hazaar`, `lakh`), relative date resolution (`aaj`, `kal`, `is mahine`), and few-shot tool-calling examples:

- `"Naman ko 500 rs diye chai ke liye"` -> `borrow_money(name="Naman", amount=500, reason="chai")`
- `"Raman se do sau mile"` -> `return_money(name="Raman", amount=200)`
- `"Priya ke khate me 1000 likh do"` -> `borrow_money(name="Priya", amount=1000)`
- `"Amit ne 300 wapas kar diye"` -> `return_money(name="Amit", amount=300)`
- `"Naman ka hisaab dikhao"` -> `get_record(names=["Naman"])`
- `"sabka balance batao"` -> `get_balance(names=None)`

**Caveats**:
- `summary` and `confirm` questions mirror the user's language (Hinglish in -> Hinglish out), while deterministic JSON enum fields (`status`, `action`) always remain English.
- Romanized Hinglish is targeted; Devanagari script is not specifically handled.
- For noisy or complex Hinglish inputs with local Ollama, a larger model such as `qwen2.5:14b` is recommended over `qwen2.5:7b`.

---

## Connecting Your Own Tool-Provider API

All HTTP endpoint URLs and headers live in a single configurable file: [`ledger_api.yaml`](ledger_api.yaml).

To enable the HTTP provider, set `MUNIM_LEDGER_PROVIDER=http` (and optionally `MUNIM_LEDGER_API_CONFIG=ledger_api.yaml` and `LEDGER_API_TOKEN=...` in `.env`) and use `build_provider(config)` or `HttpLedgerProvider.from_yaml("ledger_api.yaml")`.

- `${VAR}` placeholders in `base_url` and `headers` are expanded from environment variables / `.env`. Any header whose `${VAR}` is unset or empty is automatically omitted.
- Path templates support `{param}` placeholders (e.g. `/users/{name}/balance`), which are URL-encoded and stripped from the query string / JSON body.

### Default Endpoint Contract

| Operation | Method & Path | Request Params / Body | Expected JSON Response Schema |
| --- | --- | --- | --- |
| `user_exists` | `GET /users/search` | Query: `name=<str>` | `UserExistsResult` (`query`, `status`, `matches`, `needs_confirmation`) |
| `create_user` | `POST /users` | Body: `{"name": "<str>"}` | `CreateUserResult` (`created`, `name`, `balance`, `message`) |
| `borrow_money` | `POST /transactions/borrow` | Body: `{"name", "amount", "reason"?}` | `TransactionRecord` (`id`, `name`, `type`, `amount`, `reason`, `timestamp`, `balance_after`) |
| `return_money` | `POST /transactions/return` | Body: `{"name", "amount", "reason"?}` | `TransactionRecord` |
| `get_record` | `GET /records` | Query: `names` (repeated, omitted for all), `start_date`?, `end_date`? | `GetRecordsResult` (`names`, `start_date`, `end_date`, `count`, `records`) |
| `get_balance` | `GET /balances` | Query: `names` (repeated, omitted for all) | `GetBalanceResult` (`names`, `balances`, `total_balance`) |
| `confirm` | `POST /confirm` (`timeout_seconds: 120`) | Body: `{"question", "options", "reason"}` | `ConfirmResult` (`confirmed`, `cancelled`?, `selected_option`?) |

### HTTP Error Mapping

- `404` -> `KeyError` (user/resource not found, returned to the agent as a structured tool error)
- `400`, `409`, `422` -> `ValueError` (validation/conflict error, returned to the agent as a structured tool error)
- Any other non-2xx status or transport/JSON error -> `LedgerProviderError` (captured by tools as a structured error so `actions_taken[i].success` is `false` without crashing the agent)

---

## Mock Server

A stdlib reference server implementing all 7 routes in `ledger_api.yaml` is included at `examples/mock_ledger_server.py`:

```powershell
# Terminal 1: start the mock ledger API on http://127.0.0.1:8000/api
.venv\Scripts\python.exe examples\mock_ledger_server.py

# Terminal 2: point the CLI at the HTTP provider
$env:MUNIM_LEDGER_PROVIDER="http"
.venv\Scripts\python.exe examples\cli_demo.py
```

---

## Example Deterministic JSON Output

### Paused for Low-Confidence Disambiguation

```json
{
  "status": "needs_confirmation",
  "thread_id": "2c8c2a60-...",
  "input": {
    "text": "add 500 rs to naman's account",
    "confidence": 0.55,
    "confidence_level": "low"
  },
  "action": "confirmation_required",
  "summary": "Multiple matching accounts found and input confidence is low. Please confirm who should receive +500 Rs.",
  "confirmation": {
    "question": "Multiple matching accounts found and input confidence is low. Please confirm who should receive +500 Rs.",
    "options": ["Naman", "Raman", "Cancel"],
    "reason": "low_confidence"
  },
  "actions_taken": [
    {
      "tool": "user_exists",
      "args": {"name": "naman"},
      "result": {
        "query": "naman",
        "status": "exact_match",
        "matches": [
          {"name": "Naman", "score": 1.0},
          {"name": "Raman", "score": 0.8}
        ],
        "needs_confirmation": false
      },
      "success": true
    }
  ],
  "data": null,
  "error": null
}
```

### Completed After `agent.resume(thread_id, "Naman")`

```json
{
  "status": "completed",
  "thread_id": "2c8c2a60-...",
  "input": {
    "text": "add 500 rs to naman's account",
    "confidence": 0.55,
    "confidence_level": "low"
  },
  "action": "borrow_money",
  "summary": "Added 500.0 Rs to Naman's account.",
  "confirmation": null,
  "actions_taken": ["..."],
  "data": {
    "confirmation_result": {
      "confirmed": true,
      "cancelled": false,
      "selected_option": "Naman"
    },
    "transaction": {
      "id": "txn_0001",
      "name": "Naman",
      "type": "borrow",
      "amount": 500.0,
      "reason": null,
      "timestamp": "2026-12-09T10:15:00Z",
      "balance_after": 500.0
    }
  },
  "error": null
}
```

---

## Library Usage (`MunimService`)

`munim_agent` can be imported directly as a Python library combining `faster-whisper` STT, `LedgerProvider`, and `MunimAgent`:

```python
from munim_agent import MunimConfig, MunimService, STTConfig

with MunimService(
    config=MunimConfig.from_env(),
    stt_config=STTConfig(model_size="small", shaky_threshold=0.5),
    initial_users=["Naman", "Raman"],
) as service:
    # Text + confidence
    res = service.process_text("Naman ko 500 diye", confidence=0.92)
    print(res.to_json())

    # Audio bytes -> Whisper STT (with shaky-word detection) -> MunimAgent
    audio_bytes = open("voice_note.ogg", "rb").read()
    transcription, agent_res = service.process_audio_bytes(audio_bytes, filename="voice_note.ogg", lang="hi")
    print(transcription.model_dump_json(indent=2))
    print(agent_res.to_json())
```

### Whisper STT (`STTConfig`)

Configured via `STTConfig` or environment variables (`MUNIM_STT_MODEL_SIZE`, `MUNIM_STT_DEVICE`, `MUNIM_STT_COMPUTE_TYPE`, `MUNIM_STT_SHAKY_THRESHOLD`, `MUNIM_STT_BEAM_SIZE`, `MUNIM_STT_PRELOAD`):
- `lang="hi"` (or `"hinglish"`) passes `initial_prompt` to nudge Whisper toward romanized Hinglish.
- `lang="auto"` / `None` lets Whisper auto-detect the language.
- Any word with probability `< shaky_threshold` is returned in `low_confidence_words`; when `MUNIM_TREAT_SHAKY_WORDS_AS_LOW_CONFIDENCE=true`, non-empty `low_confidence_words` triggers low-confidence confirmation even if overall `confidence` is above `0.75`.

---

## FastAPI Wrapper (`munim_api`)

Start the FastAPI service after installing `.[all]` (or `.[api,stt]`):

```powershell
# Using the installed script (reads MUNIM_API_HOST / MUNIM_API_PORT, default 0.0.0.0:8001)
.venv\Scripts\munim-api

# Or directly with uvicorn
.venv\Scripts\python.exe -m uvicorn munim_api.main:app --host 0.0.0.0 --port 8001
```

### Endpoints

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

Example request:

```powershell
curl.exe -X POST http://localhost:8001/v1/audio/process `
  -F "file=@voice_note.ogg" `
  -F "lang=hi"
```

---

## Server A ↔ Server B Integration

To connect this FastAPI server (**Server B**) with the Node/Supabase WhatsApp gateway (**Server A**):

### Server B `.env`

```env
MUNIM_LEDGER_PROVIDER=server_a
MUNIM_LEDGER_API_CONFIG=server_a_api.yaml
INTERNAL_API_KEY=<same-secret-as-Server-A-INTERNAL_API_KEY>

# Match Server A's SERVER_B_API_KEY / SERVER_B_API_KEY_HEADER (optional)
MUNIM_API_KEY=<shared-server-b-key>
MUNIM_API_KEY_HEADER=X-API-Key

MUNIM_API_PORT=8001
```

Endpoint URLs and `confirmation_ttl_seconds` live in [`server_a_api.yaml`](server_a_api.yaml).

### Server A `.env`

```env
SERVER_B_VOICE_ENDPOINT=http://localhost:8001/v1/voice
SERVER_B_API_KEY=<same-as-MUNIM_API_KEY>
SERVER_B_API_KEY_HEADER=X-API-Key
SERVER_B_AUDIO_FIELD_NAME=audio
SERVER_B_METADATA_FIELD_NAME=metadata
SERVER_B_RESULT_CALLBACK_PATH=/api/internal/server-b/results
```

### Confirmation Reply Forwarding (Server A → Server B)

When Server B needs disambiguation or low-confidence confirmation, it calls Server A's `POST /api/internal/confirm` (receiving `{confirmation_id, status: "pending", expires_at}`), pauses the job (`status: "awaiting_confirmation"`), and waits to send the final `/api/internal/server-b/results` callback until the owner replies.

In Server A, once the owner replies on WhatsApp to a pending confirmation, forward the decision to Server B:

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

Server B then resumes the paused agent thread, calls `/api/internal/transactions/borrow` (or `return`) with `amount_paise`, `whatsapp_message_id`, and `confirmation_id`, and delivers the final `replyText` to Server A's `/api/internal/server-b/results`.

---

## Running Tests

```powershell
.venv\Scripts\python.exe -m pytest -v
```
