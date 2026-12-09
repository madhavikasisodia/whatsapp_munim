import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';
import { normalizeName } from '../utils/normalizeName.js';
import { classifyMatches, findNameMatches } from './matching.service.js';

export async function checkUser(name) {
  const matches = await findNameMatches(name);
  return { name, ...classifyMatches(matches) };
}

export async function createUser(name, whatsappNumber) {
  const normalizedName = normalizeName(name);
  const matches = await findNameMatches(name);
  const exact = matches.find((match) => match.score === 1);
  if (exact) {
    return { user: { id: exact.id, name: exact.name }, created: false };
  }

  const { data, error } = await supabase
    .from('contacts')
    .insert({
      owner_phone: env.WHATSAPP_OWNER_NUMBER,
      canonical_name: name,
      normalized_name: normalizedName,
      whatsapp_number: whatsappNumber || null
    })
    .select('id, canonical_name')
    .single();

  if (error?.code === '23505') {
    const refreshed = await findNameMatches(name);
    const duplicate = refreshed.find((match) => match.score === 1);
    if (duplicate) return { user: { id: duplicate.id, name: duplicate.name }, created: false };
    throw new ApiError(409, 'DUPLICATE_USER', 'A contact with this name already exists.');
  }
  if (error) throw error;
  return { user: { id: data.id, name: data.canonical_name }, created: true };
}
