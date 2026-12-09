import { env } from '../src/config/env.js';
import { supabase } from '../src/config/supabase.js';

const tables = [
  { name: 'contacts', columns: 'id, normalized_name, created_at' },
  { name: 'transactions', columns: 'id, contact_id, amount_paise, whatsapp_message_id, created_at' },
  { name: 'voice_notes', columns: 'id, correlation_id, server_b_result, reply_status, whatsapp_message_id' },
  { name: 'pending_confirmations', columns: 'id, status, expires_at' },
  { name: 'whatsapp_messages', columns: 'id, sender_number, message_timestamp, whatsapp_message_id' }
];

try {
  for (const table of tables) {
    const { error } = await supabase.from(table.name).select(table.columns).limit(1);
    if (error) throw new Error(`Could not query ${table.name}: ${error.message}`);
  }

  const { error } = await supabase.rpc('get_contact_balances', {
    p_owner_phone: env.WHATSAPP_OWNER_NUMBER,
    p_names: null
  });
  if (error) throw new Error(`Could not call get_contact_balances: ${error.message}`);

  console.log('Supabase connection, required tables, and balance RPC are available.');
} catch (error) {
  console.error(`Supabase check failed: ${error.message}`);
  process.exitCode = 1;
}
