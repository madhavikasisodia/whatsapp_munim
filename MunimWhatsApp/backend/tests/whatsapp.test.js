import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';

const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'munim-whatsapp-test-'));
const ingestRequests = [];
let failNextIngest = false;
const ingestServer = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  ingestRequests.push({
    headers: req.headers,
    body: Buffer.concat(chunks).toString('utf8')
  });
  if (failNextIngest) {
    failNextIngest = false;
    res.writeHead(503).end('temporary failure');
    return;
  }
  res.writeHead(202).end();
});

await new Promise((resolve) => ingestServer.listen(0, '127.0.0.1', resolve));
const endpoint = `http://127.0.0.1:${ingestServer.address().port}/voice`;

process.env.NODE_ENV = 'test';
process.env.SUPABASE_URL = 'https://unit-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.WHATSAPP_OWNER_NUMBER = '919876543210';
process.env.INTERNAL_API_KEY = 'test-internal-api-key-with-at-least-thirty-two-characters';
process.env.WHATSAPP_SESSION_PATH = path.join(tempRoot, 'auth');
process.env.AUDIO_STORAGE_PATH = path.join(tempRoot, 'audio');
process.env.SERVER_B_VOICE_ENDPOINT = endpoint;
process.env.SERVER_B_API_KEY = '';
process.env.SERVER_B_MAX_RETRIES = '1';
process.env.SERVER_B_REQUEST_TIMEOUT_MS = '2000';

const { supabase } = await import('../src/config/supabase.js');
const { client } = await import('../src/bot/whatsapp.client.js');
const { handleIncomingMessage } = await import('../src/bot/message.handler.js');
const { clearWhitelistCache } = await import('../src/bot/whitelist.js');
const { registerWhatsAppEvents } = await import('../src/bot/whatsapp.events.js');
const { receiveServerBResult } = await import('../src/services/serverBResult.service.js');

const originalGetContactLidAndPhone = client.getContactLidAndPhone;
const originalGetContactById = client.getContactById;

const tables = { whatsapp_messages: [], voice_notes: [] };

class MockQuery {
  constructor(table) {
    this.table = table;
    this.filters = [];
    this.operation = 'select';
    this.values = null;
  }

  select() { return this; }
  eq(column, value) { this.filters.push((row) => row[column] === value); return this; }
  is(column, value) { this.filters.push((row) => row[column] === value); return this; }
  insert(values) { this.operation = 'insert'; this.values = values; return this; }
  update(values) { this.operation = 'update'; this.values = values; return this; }
  maybeSingle() { return this.execute(true); }
  then(resolve, reject) { return this.execute().then(resolve, reject); }

  async execute(single = false) {
    const rows = tables[this.table];
    if (this.operation === 'insert') {
      if (rows.some((row) => row.whatsapp_message_id === this.values.whatsapp_message_id)) {
        return { data: null, error: { code: '23505', message: 'duplicate key' } };
      }
      const inserted = { ...this.values };
      rows.push(inserted);
      return { data: inserted, error: null };
    }

    const matching = rows.filter((row) => this.filters.every((filter) => filter(row)));
    if (this.operation === 'update') {
      for (const row of matching) Object.assign(row, this.values);
    }
    return { data: single ? matching[0] || null : matching, error: null };
  }
}

supabase.from = (table) => new MockQuery(table);

beforeEach(() => {
  tables.whatsapp_messages.length = 0;
  tables.voice_notes.length = 0;
  ingestRequests.length = 0;
  failNextIngest = false;
  clearWhitelistCache();
  client.getContactLidAndPhone = originalGetContactLidAndPhone;
  client.getContactById = originalGetContactById;
});

after(async () => {
  await new Promise((resolve) => ingestServer.close(resolve));
  await rm(tempRoot, { recursive: true, force: true });
});

test('rejects groups and unauthorized senders before media download or database claim', async () => {
  let downloadCount = 0;
  const baseMessage = {
    id: { _serialized: 'blocked-message' },
    type: 'ptt',
    timestamp: Math.floor(Date.now() / 1000),
    downloadMedia: async () => {
      downloadCount += 1;
      return null;
    }
  };

  await handleIncomingMessage({ ...baseMessage, from: '120363000000000000@g.us' });
  await handleIncomingMessage({ ...baseMessage, from: '14155550123@c.us' });
  await handleIncomingMessage({
    ...baseMessage,
    id: { _serialized: 'blocked-status' },
    from: `${process.env.WHATSAPP_OWNER_NUMBER}@c.us`,
    type: 'status',
    isStatus: true
  });

  assert.equal(downloadCount, 0);
  assert.equal(tables.whatsapp_messages.length, 0);
});

test('records authorized text messages without downloading media', async () => {
  let downloadCount = 0;
  await handleIncomingMessage({
    id: { _serialized: 'owner-text-1' },
    from: `${process.env.WHATSAPP_OWNER_NUMBER}@c.us`,
    type: 'chat',
    timestamp: Math.floor(Date.now() / 1000),
    body: 'hello',
    downloadMedia: async () => {
      downloadCount += 1;
      return null;
    }
  });

  assert.equal(downloadCount, 0);
  assert.equal(tables.whatsapp_messages[0].status, 'processed');
  assert.equal(tables.whatsapp_messages[0].kind, 'chat');
});

test('stores and forwards OGG audio with JSON metadata, retrying the same correlation ID', async () => {
  const ogg = Buffer.from('OggSmunim-voice-note');
  failNextIngest = true;
  let downloadCount = 0;
  const message = {
    id: { _serialized: 'owner-voice-1' },
    from: `${process.env.WHATSAPP_OWNER_NUMBER}@c.us`,
    type: 'ptt',
    timestamp: Math.floor(Date.now() / 1000),
    downloadMedia: async () => {
      downloadCount += 1;
      return { data: ogg.toString('base64'), mimetype: 'audio/ogg; codecs=opus' };
    }
  };

  await handleIncomingMessage(message);

  assert.equal(tables.whatsapp_messages[0].status, 'processed');
  assert.equal(tables.voice_notes.length, 1);
  const note = tables.voice_notes[0];
  assert.equal(note.status, 'forwarded');
  assert.ok(note.audio_path.endsWith('.ogg'));
  assert.deepEqual(await readFile(note.audio_path), ogg);
  assert.equal(ingestRequests.length, 2);
  for (const request of ingestRequests) {
    assert.match(request.headers['content-type'], /^multipart\/form-data; boundary=/);
    assert.match(request.body, /name="audio"; filename="[^"]+\.ogg"/);
    assert.match(request.body, /Content-Type: audio\/ogg/);
    assert.match(request.body, /name="metadata"; filename="metadata\.json"/);
    assert.equal(request.headers['x-api-key'], undefined);
  }
  const parsedMetadata = ingestRequests.map((request) => {
    const metadataMatch = request.body.match(/Content-Type: application\/json\r\n\r\n(\{[^\r]+\})\r\n/);
    assert.ok(metadataMatch);
    return JSON.parse(metadataMatch[1]);
  });
  assert.deepEqual(parsedMetadata[0], parsedMetadata[1]);
  const metadata = parsedMetadata[1];
  assert.equal(metadata.voiceNoteId, note.id);
  assert.equal(metadata.correlationId, note.correlation_id);
  assert.equal(metadata.whatsappMessageId, message.id._serialized);

  await handleIncomingMessage(message);
  assert.equal(ingestRequests.length, 2);
  assert.equal(tables.voice_notes.length, 1);
  assert.equal(downloadCount, 1);
});

test('correlates Server B result, sends reply once, and ignores duplicate callbacks', async () => {
  const voiceNoteId = randomUUID();
  const correlationId = randomUUID();
  tables.voice_notes.push({
    id: voiceNoteId,
    correlation_id: correlationId,
    server_b_result: null,
    reply_status: 'pending'
  });
  const sentMessages = [];
  client.info = { wid: { _serialized: `${process.env.WHATSAPP_OWNER_NUMBER}@c.us` } };
  client.sendMessage = async (target, text) => {
    sentMessages.push({ target, text });
  };
  const result = {
    success: true,
    correlationId,
    voiceNoteId,
    status: 'processed',
    transcript: 'Naman ke naam pe 500 rupaye udhaar',
    replyText: 'Naman ke khate mein 500 rupaye jod diye.'
  };

  const first = await receiveServerBResult(result);
  const duplicate = await receiveServerBResult(result);

  assert.deepEqual(first, { status: 'sent', duplicate: false });
  assert.deepEqual(duplicate, { status: 'sent', duplicate: true });
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].target, `${process.env.WHATSAPP_OWNER_NUMBER}@c.us`);
  assert.equal(sentMessages[0].text, result.replyText);
  assert.equal(tables.voice_notes[0].reply_status, 'sent');
});

async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for async WhatsApp event processing');
}

test('forwards self-chat voice note when recipient is owner @lid', async () => {
  const ogg = Buffer.from('OggSmunim-self-lid');
  const ownerLid = '74273406329082@lid';
  const ownerPn = `${process.env.WHATSAPP_OWNER_NUMBER}@c.us`;
  client.getContactLidAndPhone = async (userIds) => userIds.map((id) => (
    id === ownerLid ? { lid: ownerLid, pn: ownerPn } : { lid: null, pn: null }
  ));

  await handleIncomingMessage({
    id: { _serialized: `true_${ownerLid}_SELF_LID_1_out` },
    from: ownerPn,
    to: ownerLid,
    fromMe: true,
    type: 'ptt',
    hasMedia: true,
    timestamp: Math.floor(Date.now() / 1000),
    downloadMedia: async () => ({ data: ogg.toString('base64'), mimetype: 'audio/ogg; codecs=opus' })
  });

  assert.equal(tables.whatsapp_messages.length, 1);
  assert.equal(tables.whatsapp_messages[0].status, 'processed');
  assert.equal(tables.voice_notes.length, 1);
  assert.equal(tables.voice_notes[0].status, 'forwarded');
  assert.equal(ingestRequests.length, 1);
  const metadataMatch = ingestRequests[0].body.match(/Content-Type: application\/json\r\n\r\n(\{[^\r]+\})\r\n/);
  assert.ok(metadataMatch);
  assert.equal(JSON.parse(metadataMatch[1]).senderNumber, process.env.WHATSAPP_OWNER_NUMBER);
});

test('forwards self-chat voice note when recipient is owner @c.us without LID lookup', async () => {
  const ogg = Buffer.from('OggSmunim-self-cus');
  const ownerPn = `${process.env.WHATSAPP_OWNER_NUMBER}@c.us`;
  let lidLookups = 0;
  client.getContactLidAndPhone = async () => {
    lidLookups += 1;
    return [];
  };

  await handleIncomingMessage({
    id: { _serialized: `true_${ownerPn}_SELF_CUS_1_out` },
    from: ownerPn,
    to: ownerPn,
    fromMe: true,
    type: 'ptt',
    hasMedia: true,
    timestamp: Math.floor(Date.now() / 1000),
    downloadMedia: async () => ({ data: ogg.toString('base64'), mimetype: 'audio/ogg; codecs=opus' })
  });

  assert.equal(lidLookups, 0);
  assert.equal(tables.whatsapp_messages[0].status, 'processed');
  assert.equal(tables.voice_notes[0].status, 'forwarded');
  assert.equal(ingestRequests.length, 1);
});

test('rejects outgoing voice notes sent to other contacts, groups, or status', async () => {
  const ownerPn = `${process.env.WHATSAPP_OWNER_NUMBER}@c.us`;
  const otherLid = '99999999999999@lid';
  client.getContactLidAndPhone = async (userIds) => userIds.map((id) => (
    id === otherLid ? { lid: otherLid, pn: '14155550123@c.us' } : { lid: null, pn: null }
  ));

  let downloadCount = 0;
  const baseMessage = {
    from: ownerPn,
    fromMe: true,
    type: 'ptt',
    hasMedia: true,
    timestamp: Math.floor(Date.now() / 1000),
    downloadMedia: async () => {
      downloadCount += 1;
      return null;
    }
  };

  await handleIncomingMessage({ ...baseMessage, id: { _serialized: 'out-other-cus' }, to: '14155550123@c.us' });
  await handleIncomingMessage({ ...baseMessage, id: { _serialized: 'out-other-lid' }, to: otherLid });
  await handleIncomingMessage({ ...baseMessage, id: { _serialized: 'out-group' }, to: '120363000000000000@g.us' });
  await handleIncomingMessage({
    ...baseMessage,
    id: { _serialized: 'out-status' },
    to: 'status@broadcast',
    isStatus: true
  });

  assert.equal(downloadCount, 0);
  assert.equal(tables.whatsapp_messages.length, 0);
  assert.equal(ingestRequests.length, 0);
});

test('registerWhatsAppEvents forwards self-chat voice notes on message_create and media_uploaded', async () => {
  const ogg = Buffer.from('OggSmunim-events');
  const ownerLid = '74273406329082@lid';
  const ownerPn = `${process.env.WHATSAPP_OWNER_NUMBER}@c.us`;
  client.getContactLidAndPhone = async (userIds) => userIds.map((id) => (
    id === ownerLid ? { lid: ownerLid, pn: ownerPn } : { lid: null, pn: null }
  ));

  registerWhatsAppEvents();
  try {
    client.emit('message_create', {
      id: { _serialized: `true_${ownerLid}_EVT_1_out` },
      from: ownerPn,
      to: ownerLid,
      fromMe: true,
      type: 'ptt',
      hasMedia: true,
      timestamp: Math.floor(Date.now() / 1000),
      downloadMedia: async () => ({ data: ogg.toString('base64'), mimetype: 'audio/ogg; codecs=opus' })
    });

    await waitFor(() => ingestRequests.length === 1 && tables.whatsapp_messages[0]?.status === 'processed');

    let unsentDownloadCalls = 0;
    const deferredMessage = {
      id: { _serialized: `true_${ownerLid}_EVT_2_out` },
      from: ownerPn,
      to: ownerLid,
      fromMe: true,
      type: 'ptt',
      hasMedia: false,
      timestamp: Math.floor(Date.now() / 1000),
      downloadMedia: async () => {
        unsentDownloadCalls += 1;
        return { data: ogg.toString('base64'), mimetype: 'audio/ogg; codecs=opus' };
      }
    };

    client.emit('message_create', deferredMessage);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(unsentDownloadCalls, 0);
    assert.equal(ingestRequests.length, 1);

    client.emit('media_uploaded', { ...deferredMessage, hasMedia: true });
    await waitFor(() => ingestRequests.length === 2 && tables.whatsapp_messages[1]?.status === 'processed');
    assert.equal(unsentDownloadCalls, 1);
  } finally {
    client.removeAllListeners('message');
    client.removeAllListeners('message_create');
    client.removeAllListeners('media_uploaded');
  }
});
