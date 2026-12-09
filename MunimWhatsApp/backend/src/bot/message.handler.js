import { randomUUID } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { supabase } from '../config/supabase.js';
import { env } from '../config/env.js';
import { client } from './whatsapp.client.js';
import { extractPhoneNumber, isAuthorizedMessage } from './whitelist.js';
import { replyToOwner } from './reply.service.js';
import { forwardVoiceNote } from '../services/serverB.service.js';
import { log } from '../utils/logger.js';

const processing = new Set();

async function claimMessage(message, kind) {
  const { error } = await supabase.from('whatsapp_messages').insert({
    owner_phone: env.WHATSAPP_OWNER_NUMBER,
    whatsapp_message_id: message.id._serialized,
    kind,
    status: 'processing',
    sender_number: getSenderNumber(message),
    message_timestamp: new Date(message.timestamp * 1000).toISOString()
  });
  if (error?.code === '23505') return false;
  if (error) throw error;
  return true;
}

async function updateMessage(messageId, status) {
  const { error } = await supabase
    .from('whatsapp_messages')
    .update({ status, updated_at: new Date().toISOString() })
    .eq('whatsapp_message_id', messageId);
  if (error) throw error;
}

export function isVoiceNote(message) {
  return message?.type === 'ptt' || message?.type === 'audio';
}

function getSenderNumber(message) {
  return extractPhoneNumber(message?.from) || env.WHATSAPP_OWNER_NUMBER;
}

async function processVoiceNote(message, messageId) {
  log('info', 'Detected authorized WhatsApp voice note', {
    messageId,
    from: message.from,
    type: message.type,
    isVoice: isVoiceNote(message),
    timestamp: message.timestamp
  });
  const media = await message.downloadMedia();
  if (!media?.data) throw new Error('WhatsApp voice note media could not be downloaded.');
  log('info', 'Downloaded WhatsApp voice note media', {
    messageId,
    mimeType: media.mimetype || null
  });
  if (!media.mimetype?.toLowerCase().startsWith('audio/ogg')) {
    throw new Error(`Unsupported voice note media type: ${media.mimetype || 'unknown'}`);
  }
  const bytes = Buffer.from(media.data, 'base64');
  log('info', 'Validated WhatsApp voice note payload', {
    messageId,
    bytes: bytes.length
  });
  if (bytes.length < 4 || bytes.toString('ascii', 0, 4) !== 'OggS') {
    throw new Error('Downloaded voice note is not a valid OGG stream.');
  }
  if (bytes.length > env.MAX_AUDIO_BYTES) throw new Error('Voice note exceeds MAX_AUDIO_BYTES.');

  const voiceNoteId = randomUUID();
  const correlationId = randomUUID();
  const directory = path.resolve(env.AUDIO_STORAGE_PATH);
  await mkdir(directory, { recursive: true });
  const audioPath = path.join(directory, `${voiceNoteId}.ogg`);
  const mimeType = media.mimetype;
  const messageTimestamp = new Date(message.timestamp * 1000).toISOString();
  await writeFile(audioPath, bytes, { flag: 'wx', mode: 0o600 });

  const { error } = await supabase.from('voice_notes').insert({
    id: voiceNoteId,
    correlation_id: correlationId,
    owner_phone: env.WHATSAPP_OWNER_NUMBER,
    whatsapp_message_id: messageId,
    sender_number: getSenderNumber(message),
    message_timestamp: messageTimestamp,
    mime_type: mimeType,
    audio_path: audioPath,
    status: 'stored'
  });
  if (error) {
    await unlink(audioPath).catch((cleanupError) => {
      log('warn', 'Could not remove untracked voice note file', { audioPath, error: cleanupError.message });
    });
    throw error;
  }

  try {
    await forwardVoiceNote({
      audioPath,
      messageId,
      senderNumber: getSenderNumber(message),
      messageTimestamp,
      mimeType,
      voiceNoteId,
      correlationId
    });
    const { error: updateError } = await supabase.from('voice_notes').update({ status: 'forwarded' }).eq('id', voiceNoteId);
    if (updateError) throw updateError;
  } catch (error) {
    const { error: updateError } = await supabase.from('voice_notes')
      .update({ status: 'forward_failed', error_message: error.message })
      .eq('id', voiceNoteId);
    if (updateError) {
      log('error', 'Could not save failed voice note forwarding status', {
        voiceNoteId,
        error: updateError.message
      });
    }
    throw error;
  }
}

async function processVCard(message) {
  const contact = await message.getContact();
  log('info', 'Received authorized WhatsApp contact card', {
    contactName: contact.pushname || contact.name || null,
    contactNumber: contact.number || null
  });
  await replyToOwner(message, 'Contact card received.');
}

export async function handleIncomingMessage(message) {
  const messageId = message.id?._serialized;
  log('debug', 'Incoming WhatsApp message event', {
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
  if (!messageId || processing.has(messageId)) return;
  if (!(await isAuthorizedMessage(message, client))) {
    log('debug', 'Ignored WhatsApp message from unauthorized sender or chat', {
      from: message?.from || null,
      to: message?.to || null,
      fromMe: Boolean(message?.fromMe)
    });
    return;
  }
  if (processing.has(messageId)) return;

  processing.add(messageId);
  try {
    if (!(await claimMessage(message, isVoiceNote(message) ? 'voice' : message.type))) return;

    if (isVoiceNote(message)) {
      await processVoiceNote(message, messageId);
      await updateMessage(messageId, 'processed');
    } else if (message.type === 'vcard' || message.type === 'multi_vcard') {
      await processVCard(message);
      await updateMessage(messageId, 'processed');
    } else if (message.type === 'chat') {
      log('info', 'Received authorized WhatsApp text message', { messageId, timestamp: message.timestamp });
      await updateMessage(messageId, 'processed');
    } else {
      await updateMessage(messageId, 'ignored');
    }
  } catch (error) {
    await updateMessage(messageId, 'failed').catch((updateError) => {
      log('error', 'Could not save WhatsApp message failure status', { messageId, error: updateError.message });
    });
    log('error', 'WhatsApp message processing failed', { messageId, error: error.message });
    if (isVoiceNote(message)) await replyToOwner(message, 'The voice note could not be processed. Please try again later.');
  } finally {
    processing.delete(messageId);
  }
}
