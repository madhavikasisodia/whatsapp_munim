# Munim Server A

Server A owns all Supabase access and the WhatsApp Web session. It receives owner messages, stores OGG voice notes, forwards them to Server B, and sends Server B's final `replyText` back through WhatsApp. Speech-to-text and Ollama processing are Server B responsibilities and are not implemented here.

## Setup

- Node.js 20+
- A Supabase project with migrations `001_initial_schema.sql` and `002_voice_processing_results.sql` applied
- WhatsApp account for the configured owner

```powershell
cd server
Copy-Item .env.example .env
npm install
npm test
npm start
```

Set Supabase credentials, `WHATSAPP_OWNER_NUMBER`, and a random `INTERNAL_API_KEY` in `.env`. Never expose the Supabase service-role key to Server B. On startup, scan the QR code printed in the terminal with the owner's WhatsApp account. LocalAuth session files are excluded from Git.
If Puppeteer cannot find its downloaded browser, install Chromium/Chrome and set `PUPPETEER_EXECUTABLE_PATH` to its absolute path.

`GET /api/health` reports the HTTP and WhatsApp connection state. The protected `GET /api/whatsapp/status` and `POST /api/whatsapp/logout` routes provide status and logout controls.

## WhatsApp intake

Only direct messages from `WHATSAPP_OWNER_NUMBER` are handled. Groups, broadcasts, status messages, and all other senders are rejected before media download. Message IDs are claimed in `whatsapp_messages` before processing, preventing concurrent or repeat handling. Authorized text messages are recorded as received metadata; voice-note audio and its metadata are stored in Supabase.

Voice-note files are persisted as `.ogg` under `AUDIO_STORAGE_PATH`. Non-OGG audio and files larger than `MAX_AUDIO_BYTES` are rejected. The database stores the sender, message timestamp, MIME type, file path, generated voice-note ID, and generated correlation ID.

## Server B integration

`SERVER_B_VOICE_ENDPOINT` must be set to the URL provided by the Server B teammate. No endpoint URL is hard-coded. The request is multipart form data containing:

- `audio` (configurable with `SERVER_B_AUDIO_FIELD_NAME`): the OGG file.
- `metadata` (configurable with `SERVER_B_METADATA_FIELD_NAME`): an `application/json` part containing `correlationId`, `voiceNoteId`, `whatsappMessageId`, `senderNumber`, `messageTimestamp` (ISO 8601), and `mimeType`.

The multipart field names are configurable to match the agreed contract. `SERVER_B_API_KEY` is optional and is sent only if provided; use `SERVER_B_API_KEY_HEADER` for the agreed header name. Without an endpoint URL, voice notes are stored but forwarding fails explicitly. Network, timeout, 429, and 5xx failures receive bounded retries using the same correlation ID; non-retryable 4xx responses fail immediately.

Server B sends its result to the configured Server A callback path (`SERVER_B_RESULT_CALLBACK_PATH`, default `/api/internal/server-b/results`) using `X-Internal-API-Key`. The callback validates and correlates the result by both IDs. It accepts the agreed shape:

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

Successful results are recorded before sending `replyText` to the authorized owner. Duplicate callbacks do not send a second reply; a failed WhatsApp send is recorded and can be retried by resending the same result. Failed Server B results are recorded but are not automatically replied to. The callback's database update is conditional, so concurrent duplicate callbacks cannot both claim the same result.

The connection/authentication details for the outbound Server B endpoint were not supplied; populate them when agreed. Server A does not assume or parse an HTTP response schema from the voice endpoint.

## Internal API

Every `/api/internal/*` route and `/api/whatsapp/*` route requires `X-Internal-API-Key`. Owner identity is resolved from `WHATSAPP_OWNER_NUMBER`, never from Server B request data.

- `GET /api/internal/users/exists?name=Naman`
- `POST /api/internal/users`
- `POST /api/internal/transactions/borrow`
- `POST /api/internal/transactions/return`
- `GET /api/internal/records?names=Naman&names=Raman&start_date=2026-01-01&end_date=2026-01-31`
- `GET /api/internal/balances?names=Naman&names=Raman`
- `POST /api/internal/confirm`
- `POST /api/internal/server-b/results` (or configured callback path)

Amounts and balances are integer paise represented as strings to preserve `BIGINT` precision. Borrow entries increase the balance and return entries decrease it. The SQL RPC is atomic; transaction rows are append-only and unique WhatsApp message IDs are idempotent.

## Database and verification

Apply `database/migrations/001_initial_schema.sql`, then `database/migrations/002_voice_processing_results.sql`. Run `database/seed.sql` for isolated sample contacts and expected balances. `database/verify_operations.sql` verifies ledger idempotency, append-only enforcement, and confirmation restrictions inside a rollback transaction.

```powershell
npm test
npm run test:db
```

Endpoint tests use a mocked Supabase client. `npm run test:db` checks live Supabase credentials, required tables, and the balance RPC; it requires a configured `.env`.
