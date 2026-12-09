import { supabase } from '../config/supabase.js';
import { ApiError } from '../utils/ApiError.js';
import { log } from '../utils/logger.js';
import { sendOwnerMessage } from './whatsapp.service.js';

function sameResult(left, right) {
  return left.success === right.success
    && left.correlationId === right.correlationId
    && left.voiceNoteId === right.voiceNoteId
    && left.status === right.status
    && left.transcript === right.transcript
    && left.replyText === right.replyText;
}

async function getVoiceNote(result) {
  const { data, error } = await supabase
    .from('voice_notes')
    .select('id, correlation_id, server_b_result, reply_status')
    .eq('id', result.voiceNoteId)
    .eq('correlation_id', result.correlationId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new ApiError(404, 'VOICE_NOTE_NOT_FOUND', 'No voice note matches this result.');
  return data;
}

async function storeAndClaimResult(result) {
  const replyStatus = result.success ? 'sending' : 'not_sent';
  const { data, error } = await supabase
    .from('voice_notes')
    .update({
      server_b_status: result.status,
      server_b_result: result,
      result_received_at: new Date().toISOString(),
      reply_status: replyStatus
    })
    .eq('id', result.voiceNoteId)
    .eq('correlation_id', result.correlationId)
    .is('server_b_result', null)
    .select('id')
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function claimRetry(id) {
  const { data, error } = await supabase
    .from('voice_notes')
    .update({ reply_status: 'sending' })
    .eq('id', id)
    .eq('reply_status', 'failed')
    .select('id')
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function setReplyStatus(id, replyStatus) {
  const { error } = await supabase
    .from('voice_notes')
    .update({ reply_status: replyStatus })
    .eq('id', id);
  if (error) throw error;
}

export async function receiveServerBResult(result) {
  let note = await getVoiceNote(result);

  if (note.server_b_result) {
    if (!sameResult(note.server_b_result, result)) {
      throw new ApiError(409, 'RESULT_CONFLICT', 'A different result was already recorded for this voice note.');
    }
    if (!result.success || note.reply_status === 'sent' || note.reply_status === 'not_sent') {
      return { status: note.reply_status === 'sent' ? 'sent' : 'recorded', duplicate: true };
    }
    if (note.reply_status === 'sending') {
      return { status: 'sending', duplicate: true };
    }
    if (note.reply_status === 'failed') {
      const claimed = await claimRetry(note.id);
      if (!claimed) return { status: 'sending', duplicate: true };
    }
  } else {
    const claimed = await storeAndClaimResult(result);
    if (!claimed) {
      note = await getVoiceNote(result);
      if (!note.server_b_result || !sameResult(note.server_b_result, result)) {
        throw new ApiError(409, 'RESULT_CONFLICT', 'A different result was already recorded for this voice note.');
      }
      if (!result.success || note.reply_status !== 'failed') {
        return { status: note.reply_status, duplicate: true };
      }
      const retryClaim = await claimRetry(note.id);
      if (!retryClaim) return { status: 'sending', duplicate: true };
    } else if (!result.success) {
      return { status: 'recorded', duplicate: false };
    }
  }

  try {
    await sendOwnerMessage(result.replyText);
    await setReplyStatus(result.voiceNoteId, 'sent');
    log('info', 'Sent Server B processing result to WhatsApp owner', {
      voiceNoteId: result.voiceNoteId,
      correlationId: result.correlationId
    });
    return { status: 'sent', duplicate: false };
  } catch (error) {
    await setReplyStatus(result.voiceNoteId, 'failed').catch((statusError) => {
      log('error', 'Could not save failed WhatsApp reply status', {
        voiceNoteId: result.voiceNoteId,
        error: statusError.message
      });
    });
    throw error;
  }
}
