import { client } from '../bot/whatsapp.client.js';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

export async function sendOwnerMessage(text) {
  if (!client.info?.wid?._serialized) {
    throw new ApiError(503, 'WHATSAPP_NOT_READY', 'WhatsApp is not connected.');
  }
  const chatId = `${env.WHATSAPP_OWNER_NUMBER}@c.us`;
  return client.sendMessage(chatId, text);
}
