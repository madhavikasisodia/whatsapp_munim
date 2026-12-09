import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';
import { normalizeName } from '../utils/normalizeName.js';

export async function getBalances(names = []) {
  const { data, error } = await supabase.rpc('get_contact_balances', {
    p_owner_phone: env.WHATSAPP_OWNER_NUMBER,
    p_names: names.length ? names : null
  });
  if (error) throw error;
  return (data || []).map((contact) => {
    return { customer_name: contact.canonical_name, balance_paise: String(contact.balance_paise) };
  });
}

export async function findContactByName(name) {
  const normalized = normalizeName(name);
  const { data, error } = await supabase
    .from('contacts')
    .select('id, canonical_name')
    .eq('owner_phone', env.WHATSAPP_OWNER_NUMBER)
    .eq('normalized_name', normalized)
    .maybeSingle();
  if (error) throw error;
  return data;
}
