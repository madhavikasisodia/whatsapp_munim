import { env } from '../config/env.js';
import { log } from '../utils/logger.js';

const resolvedLidPhones = new Map();

export function clearWhitelistCache() {
  resolvedLidPhones.clear();
}

export function extractPhoneNumber(id) {
  if (typeof id !== 'string' || !id.endsWith('@c.us')) {
    return '';
  }
  return id.slice(0, -5).replace(/\D/g, '');
}

function isBlockedTarget(message) {
  return (
    !message
    || message.isStatus
    || message.type === 'status'
    || message.from === 'status@broadcast'
    || message.to === 'status@broadcast'
  );
}

export function isAuthorizedSender(message) {
  if (isBlockedTarget(message)) {
    return false;
  }
  if (extractPhoneNumber(message.from) !== env.WHATSAPP_OWNER_NUMBER) {
    return false;
  }
  if (message.fromMe) {
    return extractPhoneNumber(message.to) === env.WHATSAPP_OWNER_NUMBER;
  }
  return true;
}

async function isOwnerIdentifier(id, whatsappClient, { allowIsMeFallback = false } = {}) {
  if (
    typeof id !== 'string'
    || !id
    || id === 'status@broadcast'
    || id.endsWith('@g.us')
    || id.endsWith('@broadcast')
    || id.endsWith('@newsletter')
  ) {
    return false;
  }

  if (id.endsWith('@c.us')) {
    return extractPhoneNumber(id) === env.WHATSAPP_OWNER_NUMBER;
  }

  if (!id.endsWith('@lid')) {
    return false;
  }

  if (resolvedLidPhones.has(id)) {
    return resolvedLidPhones.get(id) === env.WHATSAPP_OWNER_NUMBER;
  }

  if (typeof whatsappClient?.getContactLidAndPhone === 'function') {
    try {
      const [entry] = (await whatsappClient.getContactLidAndPhone([id])) || [];
      const pn = extractPhoneNumber(entry?.pn);
      if (pn) {
        resolvedLidPhones.set(id, pn);
        return pn === env.WHATSAPP_OWNER_NUMBER;
      }

      const [ownerEntry] = (await whatsappClient.getContactLidAndPhone([`${env.WHATSAPP_OWNER_NUMBER}@c.us`])) || [];
      if (ownerEntry?.lid) {
        resolvedLidPhones.set(ownerEntry.lid, env.WHATSAPP_OWNER_NUMBER);
        if (ownerEntry.lid === id) {
          return true;
        }
      }
    } catch (error) {
      log('warn', 'Could not resolve WhatsApp LID via getContactLidAndPhone', { id, error: error.message });
    }
  }

  if (typeof whatsappClient?.getContactById === 'function') {
    try {
      const contact = await whatsappClient.getContactById(id);
      const contactPhone = extractPhoneNumber(contact?.id?._serialized)
        || String(contact?.number || '').replace(/\D/g, '');
      if (contactPhone) {
        resolvedLidPhones.set(id, contactPhone);
        return contactPhone === env.WHATSAPP_OWNER_NUMBER;
      }
      if (allowIsMeFallback && contact?.isMe) {
        resolvedLidPhones.set(id, env.WHATSAPP_OWNER_NUMBER);
        return true;
      }
    } catch (error) {
      log('warn', 'Could not resolve WhatsApp LID via getContactById', { id, error: error.message });
    }
  }

  return false;
}

export async function isAuthorizedMessage(message, whatsappClient) {
  if (isBlockedTarget(message)) {
    return false;
  }

  const fromIsOwner = await isOwnerIdentifier(message.from, whatsappClient);
  if (!fromIsOwner) {
    return false;
  }

  if (!message.fromMe) {
    return true;
  }

  return isOwnerIdentifier(message.to, whatsappClient, { allowIsMeFallback: true });
}
