import { randomUUID } from 'node:crypto';
import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

export async function createConfirmation({ question, options, request_id, expires_in_seconds }) {
  const confirmationId = randomUUID();
  const expiresAt = new Date(Date.now() + (expires_in_seconds || env.CONFIRMATION_TTL_SECONDS) * 1000).toISOString();
  const { error } = await supabase.from('pending_confirmations').insert({
    id: confirmationId,
    owner_phone: env.WHATSAPP_OWNER_NUMBER,
    request_id: request_id || null,
    question,
    options,
    status: 'pending',
    expires_at: expiresAt
  });
  if (error?.code === '23505') {
    throw new ApiError(409, 'CONFIRMATION_PENDING', 'A confirmation is already pending for the owner.');
  }
  if (error) throw error;
  return {
    confirmation_id: confirmationId,
    status: 'pending',
    expires_at: expiresAt
  };
}
