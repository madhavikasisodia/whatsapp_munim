import { client } from './whatsapp.client.js';
import { env } from '../config/env.js';
import { log } from '../utils/logger.js';

export async function replyToOwner(message, text) {
  if (!client.info?.wid?._serialized) return;
  const target = `${env.WHATSAPP_OWNER_NUMBER}@c.us`;
  try {
    await client.sendMessage(target, text, { quotedMessageId: message.id._serialized });
  } catch (error) {
    log('error', 'WhatsApp reply failed', { messageId: message.id?._serialized, error: error.message });
  }
}
