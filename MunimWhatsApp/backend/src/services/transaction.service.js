import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { validatePaise } from '../utils/currency.js';
import { normalizeName } from '../utils/normalizeName.js';

export async function recordTransaction({ name, amount_paise, reason, whatsapp_message_id, confirmation_id }, kind) {
  const amount = validatePaise(amount_paise);
  const normalized = normalizeName(name);
  const { data: contact, error: contactError } = await supabase
    .from('contacts')
    .select('id, canonical_name')
    .eq('owner_phone', env.WHATSAPP_OWNER_NUMBER)
    .eq('normalized_name', normalized)
    .maybeSingle();

  if (contactError) throw contactError;
  if (!contact) throw new ApiError(404, 'USER_NOT_FOUND', 'No matching contact was found.');

  const { data, error } = await supabase.rpc('record_transaction', {
    p_contact_id: contact.id,
    p_owner_phone: env.WHATSAPP_OWNER_NUMBER,
    p_kind: kind,
    p_amount_paise: amount,
    p_reason: reason || null,
    p_whatsapp_message_id: whatsapp_message_id || null,
    p_confirmation_id: confirmation_id || null
  });

  if (error?.message?.includes('CONFIRMATION_NOT_APPROVED')) {
    throw new ApiError(403, 'CONFIRMATION_NOT_APPROVED', 'This operation does not have an approved WhatsApp confirmation.');
  }
  if (error?.code === '23505') {
    if (error.constraint?.includes('confirmation_once')) {
      throw new ApiError(409, 'CONFIRMATION_ALREADY_USED', 'This confirmation has already been used.');
    }
    throw new ApiError(409, 'DUPLICATE_TRANSACTION', 'This WhatsApp message has already been recorded.');
  }
  if (error?.message?.includes('IDEMPOTENCY_CONFLICT')) {
    throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This WhatsApp message ID is already associated with a different transaction.');
  }
  if (error) throw error;
  return {
    transaction: {
      ...data,
      contact_name: contact.canonical_name,
      amount_paise: String(data.amount_paise)
    },
    duplicate: Boolean(data.duplicate)
  };
}

export async function getRecords({ names, start_date, end_date, limit }) {
  let query = supabase
    .from('transactions')
    .select('id, contact_id, kind, amount_paise, reason, created_at, whatsapp_message_id, contacts!inner(canonical_name)')
    .eq('owner_phone', env.WHATSAPP_OWNER_NUMBER)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (names?.length) query = query.in('contacts.canonical_name', names);
  if (start_date) query = query.gte('created_at', `${start_date}T00:00:00.000Z`);
  if (end_date) {
    const nextDay = new Date(`${end_date}T00:00:00.000Z`);
    nextDay.setUTCDate(nextDay.getUTCDate() + 1);
    query = query.lt('created_at', nextDay.toISOString());
  }
  const { data, error } = await query;
  if (error) throw error;
  return (data || []).map((row) => ({
    id: row.id,
    customer_name: row.contacts.canonical_name,
    type: row.kind,
    amount_paise: String(row.amount_paise),
    reason: row.reason,
    created_at: row.created_at,
    whatsapp_message_id: row.whatsapp_message_id
  }));
}
