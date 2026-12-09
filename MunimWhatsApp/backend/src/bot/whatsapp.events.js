import { client } from './whatsapp.client.js';
import { handleIncomingMessage, isVoiceNote } from './message.handler.js';
import { log } from '../utils/logger.js';

export function registerWhatsAppEvents() {
  const logMessageEvent = (eventName, message) => {
    const messageId = message?.id?._serialized;
    log('info', `WhatsApp ${eventName} event`, {
      messageId: messageId || null,
      from: message?.from || null,
      to: message?.to || null,
      fromMe: Boolean(message?.fromMe),
      type: message?.type || null,
      isVoice: isVoiceNote(message),
      isStatus: Boolean(message?.isStatus),
      hasMedia: Boolean(message?.hasMedia),
      timestamp: message?.timestamp || null
    });
  };

  client.on('message', (message) => {
    logMessageEvent('message', message);
    handleIncomingMessage(message).catch((error) => {
      log('error', 'Unhandled incoming WhatsApp message error', { error: error.message });
    });
  });

  client.on('message_create', (message) => {
    logMessageEvent('message_create', message);
    if (!message?.fromMe) return;
    if (isVoiceNote(message) && message.hasMedia === false) return;
    handleIncomingMessage(message).catch((error) => {
      log('error', 'Unhandled self-created WhatsApp message error', { error: error.message });
    });
  });

  client.on('media_uploaded', (message) => {
    logMessageEvent('media_uploaded', message);
    if (!message?.fromMe) return;
    handleIncomingMessage(message).catch((error) => {
      log('error', 'Unhandled uploaded WhatsApp media error', { error: error.message });
    });
  });
}
