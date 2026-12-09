import { readFile } from 'node:fs/promises';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { log } from '../utils/logger.js';

export async function forwardVoiceNote({
  audioPath,
  messageId,
  senderNumber,
  messageTimestamp,
  mimeType,
  voiceNoteId,
  correlationId
}) {
  if (!env.SERVER_B_VOICE_ENDPOINT) {
    throw new ApiError(503, 'SERVER_B_NOT_CONFIGURED', 'Configure SERVER_B_VOICE_ENDPOINT before forwarding audio.');
  }

  const bytes = await readFile(audioPath);
  const metadata = {
    correlationId,
    voiceNoteId,
    whatsappMessageId: messageId,
    senderNumber,
    messageTimestamp,
    mimeType
  };
  let lastError;

  for (let attempt = 0; attempt <= env.SERVER_B_MAX_RETRIES; attempt += 1) {
    const form = new FormData();
    form.set(
      env.SERVER_B_AUDIO_FIELD_NAME,
      new Blob([bytes], { type: 'audio/ogg' }),
      `${voiceNoteId}.ogg`
    );
    form.set(
      env.SERVER_B_METADATA_FIELD_NAME,
      new Blob([JSON.stringify(metadata)], { type: 'application/json' }),
      'metadata.json'
    );

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), env.SERVER_B_REQUEST_TIMEOUT_MS);
    try {
      const headers = {};
      if (env.SERVER_B_API_KEY) headers[env.SERVER_B_API_KEY_HEADER] = env.SERVER_B_API_KEY;
      const response = await fetch(env.SERVER_B_VOICE_ENDPOINT, {
        method: 'POST',
        headers,
        body: form,
        signal: controller.signal
      });

      if (response.ok) {
        log('info', 'Voice note accepted by Server B', {
          voiceNoteId,
          correlationId,
          attempt: attempt + 1,
          status: response.status
        });
        return { status: response.status };
      }

      const responseStatus = response.status;
      if (response.body) {
        await response.body.cancel().catch((error) => {
          log('warn', 'Could not discard Server B error response body', {
            voiceNoteId,
            error: error.message
          });
        });
      }
      lastError = new Error(`Server B returned HTTP ${responseStatus}`);
      if (response.status < 500 && response.status !== 429) {
        throw new ApiError(502, 'SERVER_B_REJECTED', lastError.message);
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      lastError = error;
    } finally {
      clearTimeout(timeout);
    }

    log('warn', 'Server B voice forwarding attempt failed', {
      voiceNoteId,
      correlationId,
      attempt: attempt + 1,
      error: lastError?.message || 'Unknown error'
    });
    if (attempt < env.SERVER_B_MAX_RETRIES) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (2 ** attempt), 8000)));
    }
  }

  throw new ApiError(
    502,
    'SERVER_B_REQUEST_FAILED',
    `Could not forward voice note after retries: ${lastError?.message || 'unknown error'}`
  );
}
