import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.SUPABASE_URL = 'https://unit-test.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
process.env.WHATSAPP_OWNER_NUMBER = '919876543210';
process.env.INTERNAL_API_KEY = 'test-internal-api-key-with-at-least-thirty-two-characters';
process.env.CORS_ORIGINS = '';

const { app } = await import('../src/app.js');
const { supabase } = await import('../src/config/supabase.js');
const { client } = await import('../src/bot/whatsapp.client.js');
const ownerPhone = process.env.WHATSAPP_OWNER_NUMBER;
const apiKey = process.env.INTERNAL_API_KEY;
let contacts;
let transactions;
let confirmations;
let voiceNotes;
let server;
let baseUrl;

function contact(name) {
  return {
    id: randomUUID(),
    owner_phone: ownerPhone,
    canonical_name: name,
    normalized_name: name.toLowerCase(),
    whatsapp_number: null,
    created_at: '2026-01-01T00:00:00.000Z'
  };
}

class Query {
  constructor(table) {
    this.table = table;
    this.filters = [];
    this.operation = 'select';
    this.payload = null;
  }

  select() { return this; }
  eq(column, value) { this.filters.push((row) => row[column] === value); return this; }
  is(column, value) { this.filters.push((row) => row[column] === value); return this; }
  in(column, values) {
    this.filters.push((row) => {
      const field = column === 'contacts.canonical_name'
        ? row.contacts?.canonical_name ?? contacts.find((item) => item.id === row.contact_id)?.canonical_name
        : row[column];
      return values.includes(field);
    });
    return this;
  }
  gte(column, value) { this.filters.push((row) => row[column] >= value); return this; }
  lt(column, value) { this.filters.push((row) => row[column] < value); return this; }
  order() { return this; }
  limit(count) { this.count = count; return this; }
  insert(payload) { this.operation = 'insert'; this.payload = payload; return this; }
  update(payload) { this.operation = 'update'; this.payload = payload; return this; }
  maybeSingle() { return this.execute(true); }
  single() { return this.execute(true, true); }
  then(resolve, reject) { return this.execute().then(resolve, reject); }

  async execute(single = false, required = false) {
    const rows = this.table === 'contacts'
      ? contacts
      : this.table === 'transactions'
        ? transactions
        : this.table === 'pending_confirmations'
          ? confirmations
          : this.table === 'voice_notes'
            ? voiceNotes
          : [];

    if (this.operation === 'insert') {
      const inserted = { id: randomUUID(), created_at: new Date().toISOString(), ...this.payload };
      rows.push(inserted);
      return { data: inserted, error: null };
    }

    if (this.operation === 'update') {
      const matching = rows.filter((row) => this.filters.every((filter) => filter(row)));
      for (const row of matching) Object.assign(row, this.payload);
      return { data: single ? matching[0] || null : matching, error: null };
    }

    let matching = rows.filter((row) => this.filters.every((filter) => filter(row)));
    if (this.table === 'transactions') {
      matching = matching.map((row) => ({
        ...row,
        contacts: { canonical_name: contacts.find((item) => item.id === row.contact_id)?.canonical_name }
      }));
    }
    if (this.count) matching = matching.slice(0, this.count);
    if (single) {
      if (required && !matching.length) return { data: null, error: { code: 'PGRST116', message: 'No row found.' } };
      return { data: matching[0] || null, error: null };
    }
    return { data: matching, error: null };
  }
}

supabase.from = (table) => new Query(table);
supabase.rpc = async (functionName, args) => {
  if (functionName === 'record_transaction') {
    const duplicate = args.p_whatsapp_message_id
      ? transactions.find((row) => row.whatsapp_message_id === args.p_whatsapp_message_id)
      : null;
    if (duplicate) return { data: { ...duplicate, duplicate: true }, error: null };
    const row = {
      id: randomUUID(),
      owner_phone: args.p_owner_phone,
      contact_id: args.p_contact_id,
      kind: args.p_kind,
      amount_paise: String(args.p_amount_paise),
      reason: args.p_reason,
      whatsapp_message_id: args.p_whatsapp_message_id,
      confirmation_id: args.p_confirmation_id,
      created_at: new Date().toISOString()
    };
    transactions.push(row);
    return { data: { ...row, duplicate: false }, error: null };
  }
  if (functionName === 'get_contact_balances') {
    const result = contacts
      .filter((row) => row.owner_phone === args.p_owner_phone && (!args.p_names || args.p_names.includes(row.canonical_name)))
      .map((row) => {
        const total = transactions
          .filter((item) => item.contact_id === row.id)
          .reduce((balance, item) => balance + (item.kind === 'borrow' ? 1n : -1n) * BigInt(item.amount_paise), 0n);
        return { canonical_name: row.canonical_name, balance_paise: total.toString() };
      });
    return { data: result, error: null };
  }
  return { data: null, error: { message: `Unexpected RPC ${functionName}` } };
};

function request(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.auth !== false) headers.set('X-Internal-API-Key', apiKey);
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  return fetch(`${baseUrl}${path}`, {
    ...options,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
}

before(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
  contacts = ['Naman', 'Raman', 'Priya', 'Vikram'].map(contact);
  transactions = [];
  confirmations = [];
  voiceNotes = [];
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

test('requires the internal API key', async () => {
  const response = await request('/api/internal/users/exists?name=Naman', { auth: false });
  assert.equal(response.status, 401);
  assert.equal((await response.json()).error.code, 'UNAUTHORIZED');
});

test('GET /users/exists reports close fuzzy candidates and scores', async () => {
  const response = await request('/api/internal/users/exists?name=Namam');
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.match_type, 'fuzzy_match');
  assert.ok(result.matches.some((match) => match.name === 'Naman'));
  assert.ok(result.matches.every((match) => match.score >= 0 && match.score <= 1));
});

test('POST /users creates a contact and does not create its normalized duplicate', async () => {
  const first = await request('/api/internal/users', { method: 'POST', body: { name: 'Kiran' } });
  const duplicate = await request('/api/internal/users', {
    method: 'POST',
    body: { name: '  KIRAN  ' }
  });
  assert.equal(first.status, 201);
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).created, false);
  assert.equal(contacts.filter((item) => item.normalized_name === 'kiran').length, 1);
});

test('POST /transactions/borrow and /return are atomic, signed, and idempotent', async () => {
  const borrowBody = { name: 'Naman', amount_paise: '10000', whatsapp_message_id: 'wa:borrow:1' };
  const borrow = await request('/api/internal/transactions/borrow', { method: 'POST', body: borrowBody });
  const duplicate = await request('/api/internal/transactions/borrow', { method: 'POST', body: borrowBody });
  const returned = await request('/api/internal/transactions/return', {
    method: 'POST',
    body: { name: 'Naman', amount_paise: '2500', whatsapp_message_id: 'wa:return:1' }
  });

  assert.equal(borrow.status, 201);
  assert.equal(duplicate.status, 201);
  assert.equal((await duplicate.json()).duplicate, true);
  assert.equal(returned.status, 201);
  assert.equal(transactions.length, 2);

  const balanceResponse = await request('/api/internal/balances?names=Naman');
  const { balances } = await balanceResponse.json();
  assert.deepEqual(balances, [{ customer_name: 'Naman', balance_paise: '7500' }]);
});

test('GET /records accepts repeated names and inclusive date filters', async () => {
  const naman = contacts.find((item) => item.canonical_name === 'Naman');
  const raman = contacts.find((item) => item.canonical_name === 'Raman');
  transactions = [
    { id: randomUUID(), contact_id: naman.id, owner_phone: ownerPhone, kind: 'borrow', amount_paise: '1000', created_at: '2026-01-01T00:00:00.000Z' },
    { id: randomUUID(), contact_id: raman.id, owner_phone: ownerPhone, kind: 'return', amount_paise: '200', created_at: '2026-01-31T23:59:59.000Z' },
    { id: randomUUID(), contact_id: naman.id, owner_phone: ownerPhone, kind: 'borrow', amount_paise: '500', created_at: '2026-02-01T00:00:00.000Z' }
  ];

  const response = await request('/api/internal/records?names=Naman&names=Raman&start_date=2026-01-01&end_date=2026-01-31');
  assert.equal(response.status, 200);
  const { records } = await response.json();
  assert.equal(records.length, 2);
  assert.deepEqual(new Set(records.map((row) => row.customer_name)), new Set(['Naman', 'Raman']));
});

test('GET /balances filters multiple canonical names', async () => {
  const naman = contacts.find((item) => item.canonical_name === 'Naman');
  const priya = contacts.find((item) => item.canonical_name === 'Priya');
  transactions = [
    { contact_id: naman.id, kind: 'borrow', amount_paise: '3000' },
    { contact_id: naman.id, kind: 'return', amount_paise: '500' },
    { contact_id: priya.id, kind: 'return', amount_paise: '100' }
  ];

  const response = await request('/api/internal/balances?names=Naman&names=Priya');
  assert.equal(response.status, 200);
  const { balances } = await response.json();
  assert.deepEqual(balances, [
    { customer_name: 'Naman', balance_paise: '2500' },
    { customer_name: 'Priya', balance_paise: '-100' }
  ]);
});

test('POST /confirm persists a pending request without auto-approval', async () => {
  const response = await request('/api/internal/confirm', {
    method: 'POST',
    body: { question: 'Record this loan?', options: ['approve', 'cancel'], expires_in_seconds: 30 }
  });
  assert.equal(response.status, 202);
  const result = await response.json();
  assert.equal(result.status, 'pending');
  assert.equal(confirmations.length, 1);
  assert.equal(confirmations[0].status, 'pending');
});

test('Server B callback sends the final reply once and requires the internal key', async () => {
  const voiceNoteId = randomUUID();
  const correlationId = randomUUID();
  voiceNotes.push({
    id: voiceNoteId,
    correlation_id: correlationId,
    server_b_result: null,
    reply_status: 'pending'
  });
  const sentMessages = [];
  client.info = { wid: { _serialized: `${ownerPhone}@c.us` } };
  client.sendMessage = async (target, text) => sentMessages.push({ target, text });
  const body = {
    success: true,
    correlationId,
    voiceNoteId,
    status: 'processed',
    transcript: 'sample',
    replyText: 'Final reply'
  };

  const first = await request('/api/internal/server-b/results', { method: 'POST', body });
  const duplicate = await request('/api/internal/server-b/results', { method: 'POST', body });
  const unauthorized = await request('/api/internal/server-b/results', {
    method: 'POST',
    body,
    auth: false
  });

  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { status: 'sent', duplicate: false });
  assert.equal(duplicate.status, 200);
  assert.deepEqual(await duplicate.json(), { status: 'sent', duplicate: true });
  assert.equal(unauthorized.status, 401);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].text, body.replyText);
});

test('transaction endpoint validates amount_paise using Zod', async () => {
  const response = await request('/api/internal/transactions/borrow', {
    method: 'POST',
    body: { name: 'Naman', amount_paise: '10.25' }
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'VALIDATION_ERROR');
});
