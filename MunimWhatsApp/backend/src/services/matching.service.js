import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';
import { normalizeName, similarity } from '../utils/normalizeName.js';
import { classifyMatches } from '../utils/nameMatching.js';

export { classifyMatches };

export async function findNameMatches(name) {
  const normalized = normalizeName(name);
  const { data, error } = await supabase
    .from('contacts')
    .select('id, canonical_name, normalized_name')
    .eq('owner_phone', env.WHATSAPP_OWNER_NUMBER);
  if (error) throw error;

  return (data || [])
    .map((contact) => ({
      id: contact.id,
      name: contact.canonical_name,
      score: similarity(normalized, contact.normalized_name || contact.canonical_name)
    }))
    .filter((match) => match.score >= 0.45)
    .sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
    .slice(0, 10);
}
