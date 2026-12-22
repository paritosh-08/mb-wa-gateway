import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { rowsFrom } from '../src/messages.ts';
import { makeRecorder } from '../src/recorder.ts';
import { makeStore } from '../src/store.ts';

const DM = '1000@s.whatsapp.net';
const GROUP = '2000@g.us';
function msg(id, jid = DM, message = { conversation: 'Hello' }, timestamp = 1800000000) {
  return { key: { id, remoteJid: jid, fromMe: false }, message, messageTimestamp: timestamp };
}

function fakeWhatsApp({ registered = false, listGroups = async () => ({}), groupMetadata = async () => null } = {}) {
  const sockets = [];
  let clears = 0;
  async function makeSocket() {
    const e = new EventEmitter();
    const calls = [];
    let rejectConnection;
    const socket = {
      calls,
      emit: (...args) => e.emit(...args),
      on: (...args) => e.on(...args),
      connect: () => { calls.push('connect'); return new Promise((_, reject) => { rejectConnection = reject; }); },
      registered: () => registered,
      requestCode: async phone => { calls.push(['requestCode', phone]); return 'CODE1234'; },
      close: async () => { calls.push('close'); rejectConnection?.(new Error('closed')); },
      logout: async () => { calls.push('logout'); },
      flushAuth: async () => { calls.push('flushAuth'); },
      fetchHistory: async (...args) => { calls.push(['fetchHistory', ...args]); },
      listGroups,
      groupMetadata,
      isOnDemand: event => Boolean(event.peerDataRequestSessionId),
      classifyDisconnect: update => update.restart === true ? 'restart_required' : update.kind ?? 'unknown',
    };
    sockets.push(socket);
    return socket;
  }
  makeSocket.clearAuth = async () => { clears++; };
  return { makeSocket, sockets, cleared: () => clears };
}

function fakeStore() {
  const rows = new Map();
  return {
    rows,
    async listRecordedDms() { return []; },
    async writeDmNames() {},
    async writeRows(batch) {
      for (const row of batch) {
        const key = `${row.chat_id}:${row.message_id}`;
        if (!rows.has(key)) rows.set(key, row);
      }
    },
    async oldest(chatId) {
      return [...rows.values()].filter(r => r.chat_id === chatId).sort((a, b) => a.sent_at.localeCompare(b.sent_at))[0] ?? null;
    },
  };
}

test('normalizes DM, group, sent-by-self and wrapped text without retaining raw payloads', () => {
  const group = msg('g', GROUP, { extendedTextMessage: { text: '@AIswini test', contextInfo: { quotedMessage: { conversation: 'not retained' } } } });
  group.key.fromMe = true;
  group.key.participant = '3000@lid';
  const direct = msg('d', '4000@lid', { ephemeralMessage: { message: { conversation: ' keep original spaces ' } } }, { toString: () => '1800000000' });
  const rows = rowsFrom([group, group, direct], 'history');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].chat_type, 'group');
  assert.equal(rows[0].sender_id, '3000@lid');
  assert.equal(rows[0].from_me, true);
  assert.equal(rows[0].sent_at, '2027-01-15T08:00:00.000Z');
  assert.equal(rows[0].source, 'history');
  assert.equal(rows[1].chat_type, 'dm');
  assert.equal(rows[1].text, ' keep original spaces ');
  assert.equal(rows[1].sender_id, '4000@lid');
  assert.equal('raw' in rows[0], false);
});

test('skips media/captions, view-once content, protocol payloads, status, and empty/malformed text', () => {
  assert.deepEqual(rowsFrom([
    msg('media', DM, { imageMessage: { caption: 'not in slice 1' } }),
    msg('view', DM, { viewOnceMessage: { message: { conversation: 'not retained' } } }),
    msg('edit', DM, { protocolMessage: { editedMessage: { conversation: 'edit' } } }),
    msg('react', DM, { reactionMessage: { text: 'reaction' } }),
    msg('status', 'status@broadcast'),
    msg('empty', GROUP, { conversation: '  ' }),
    msg('', GROUP),
    msg('timestamp', GROUP, { conversation: 'skip' }, 'garbage'),
  ], 'live'), []);
});

test('requires a test-only link, returns before linking, and stops a pending code', async () => {
  const wa = fakeWhatsApp();
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store: fakeStore() });
  assert.equal(wa.sockets.length, 0);
  await assert.rejects(() => recorder.link({ mode: 'code', phone: '15550123456' }), /spare test number/);
  await recorder.link({ mode: 'code', phone: '15550123456', testOnly: true });
  wa.sockets[0].emit('connection.update', { qr: 'fixture-qr' });
  await tick();
  assert.equal(recorder.status().code, 'CODE1234');
  assert.equal('qr' in recorder.status(), false);
  await assert.rejects(() => recorder.link({ mode: 'code', phone: '15550123456', testOnly: true }), /already active/);
  await recorder.unlink();
  assert.equal(recorder.status().code, null);
  assert.deepEqual(wa.sockets[0].calls, ['connect', ['requestCode', '15550123456'], 'close', 'flushAuth']);
  assert.equal(wa.cleared(), 1);
});

test('requests one pairing code and reopens once after a pairing restart', async () => {
  const wa = fakeWhatsApp();
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store: fakeStore() });
  await assert.rejects(() => recorder.link({ mode: 'code', phone: '+not-a-number', testOnly: true }), /international/);
  await recorder.link({ mode: 'code', phone: '15550123456', testOnly: true });
  const first = wa.sockets[0];
  first.emit('connection.update', { qr: 'first' });
  first.emit('connection.update', { qr: 'second' });
  await tick();
  assert.deepEqual(first.calls, ['connect', ['requestCode', '15550123456']]);
  assert.equal(recorder.status().code, 'CODE1234');
  first.emit('connection.update', { connection: 'close', restart: true });
  await tick();
  assert.equal(wa.sockets.length, 2);
  wa.sockets[1].emit('connection.update', { connection: 'open' });
  assert.equal(recorder.status().connection, 'connected');
  assert.equal(recorder.status().code, null);
  await recorder.close();
});

test('expires the displayed pairing code without starting a new attempt', async () => {
  let now = 1000;
  const wa = fakeWhatsApp();
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store: fakeStore(), now: () => now });
  await recorder.link({ mode: 'code', phone: '15550123456', testOnly: true });
  const socket = wa.sockets[0];
  socket.emit('connection.update', { qr: 'fixture-qr' });
  await tick();
  assert.equal(recorder.status().code, 'CODE1234');
  now += 60_000;
  assert.equal(recorder.status().code, null);
  assert.equal(socket.calls.filter(c => Array.isArray(c) && c[0] === 'requestCode').length, 1);
  await recorder.close();
});

test('fresh phone pairing cannot overwrite a saved link', async () => {
  const wa = fakeWhatsApp({ registered: true });
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store: fakeStore(), hosted: true });
  await assert.rejects(recorder.link({ mode: 'code', phone: '15550123456', cloudCapture: true }), { reason: 'saved_link' });
  assert.equal(wa.cleared(), 0);
  assert.equal(wa.sockets[0].calls.includes('connect'), false);
  await recorder.close();
});

test('records live and backfill without duplicates and requests more history from oldest row', async () => {
  const wa = fakeWhatsApp({ registered: true });
  const store = fakeStore();
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store });
  await recorder.link({ mode: 'resume', testOnly: true });
  const socket = wa.sockets[0];
  socket.emit('connection.update', { connection: 'open' });
  socket.emit('messages.upsert', { type: 'notify', messages: [msg('d'), msg('g', GROUP)] });
  socket.emit('messaging-history.set', { messages: [msg('h', DM, { conversation: 'Earlier' }, 1799990000), msg('d')] });
  await recorder.drain();
  await recorder.older({ chatId: DM });
  assert.deepEqual(socket.calls.at(-1), ['fetchHistory', 50, { id: 'h', remoteJid: DM, fromMe: false }, 1799990000000]);
  socket.emit('messaging-history.set', { peerDataRequestSessionId: 'older-request', messages: [msg('o')] });
  await recorder.drain();
  assert.deepEqual([...store.rows.values()].map(r => r.source), ['live', 'live', 'history', 'on_demand']);
  assert.equal(recorder.status().historyBatches, 2);
  await recorder.unlink();
  assert.equal(socket.calls.includes('logout'), true);
  socket.emit('messages.upsert', { type: 'notify', messages: [msg('late')] });
  await recorder.drain();
  assert.equal(store.rows.size, 4);
});

test('isolates failed writes, keeps draining subsequent batches, and exposes a counter', async () => {
  const wa = fakeWhatsApp();
  const saved = [];
  let attempted = 0;
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, log: () => {}, store: { async writeRows(rows) { if (++attempted === 1) throw new Error('test failed'); saved.push(...rows); } } });
  await recorder.link({ mode: 'code', phone: '15550123456', testOnly: true });
  for (const id of ['first', 'next']) wa.sockets[0].emit('messages.upsert', { type: 'notify', messages: [msg(id)] });
  await recorder.drain();
  assert.equal(recorder.status().writeFailures, 1);
  assert.deepEqual(saved.map(row => row.message_id), ['next']);
  await recorder.close();
});

test('Supabase adapter batches, retries transient errors and ignores database duplicates', async () => {
  const calls = [];
  const store = makeStore({ url: 'https://example.invalid', key: 'fake-key', delay: async () => {}, fetchImpl: async (url, init) => {
    calls.push([url, init]);
    if (calls.length === 1) return new Response('transient', { status: 503 });
    if (!init.method) return Response.json([{ message_id: 'old', from_me: false, sent_at: '2026-12-16T00:00:00Z' }]);
    return new Response(null, { status: 204 });
  } });
  await store.writeRows(rowsFrom(Array.from({ length: 101 }, (_, i) => msg(`${i}`)), 'live'));
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(([, options]) => JSON.parse(options.body).length), [100, 100, 1]);
  assert.equal(calls[0][0].searchParams.get('on_conflict'), 'chat_id,message_id');
  assert.match(calls[0][1].headers.Prefer, /ignore-duplicates/);
  assert.equal((await store.oldest(GROUP)).message_id, 'old');
  assert.equal(calls[3][0].searchParams.get('chat_id'), `eq.${GROUP}`);
});

test('records participating and joined groups, and a rename or description removal updates one row', async () => {
  const initial = { id: GROUP, subject: 'First name', desc: 'Hello group', participants: [{ id: 'not retained' }] };
  let metadata = initial;
  const queries = [];
  const wa = fakeWhatsApp({ registered: true, listGroups: async () => ({ [GROUP]: initial }), groupMetadata: async id => { queries.push(id); return metadata; } });
  const store = fakeStore();
  const rows = new Map();
  const batches = [];
  store.writeGroups = async batch => { batches.push(batch); for (const row of batch) rows.set(row.chat_id, row); };
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store });
  await recorder.link({ mode: 'resume', testOnly: true });
  const socket = wa.sockets[0];
  socket.emit('connection.update', { connection: 'open' });
  socket.emit('groups.update', [initial]); // library echoes the list through this event
  socket.emit('groups.upsert', [{ id: '3000@g.us', subject: 'Another group' }, { id: DM, subject: 'Skip direct chat' }]);
  socket.emit('messages.upsert', { type: 'notify', messages: [msg('g', GROUP), msg('d')] });
  await recorder.drain();
  assert.equal(batches.length, 2);
  assert.deepEqual(Object.keys(rows.get(GROUP)).sort(), ['chat_id', 'description', 'name', 'updated_at']);
  assert.equal(rows.get(GROUP).description, 'Hello group');
  assert.equal(rows.get('3000@g.us').description, null);
  metadata = { ...initial, subject: 'Renamed' };
  socket.emit('groups.update', [{ id: GROUP, subject: 'Renamed' }, { id: GROUP, announce: true }]);
  await recorder.drain();
  assert.deepEqual(queries, [GROUP]);
  assert.equal(rows.get(GROUP).name, 'Renamed');
  assert.equal(rows.get(GROUP).description, 'Hello group');
  metadata = { ...metadata, desc: undefined };
  socket.emit('groups.update', [{ id: GROUP, desc: undefined }]);
  await recorder.drain();
  assert.equal(rows.size, 2);
  assert.equal(rows.get(GROUP).description, null);
  assert.equal(store.rows.size, 2); // group changes do not touch message history
  await recorder.close();
});

test('hosted labels are restricted to recorded chats and group lookups are per ID', async () => {
  const otherGroup = '3000@g.us';
  const failedGroup = '4000@g.us';
  const otherDm = '5000@lid';
  const failedDm = '6000@lid';
  const existingDm = '7000@lid';
  const alias = '7100@s.whatsapp.net';
  const queried = [];
  let listed = false;
  const wa = fakeWhatsApp({ registered: true,
    listGroups: async () => { listed = true; throw new Error('Unexpected group list'); },
    groupMetadata: async id => {
      queried.push(id);
      return { id, subject: 'Stored title', desc: 'Discard description', participants: [{ id: 'discard' }], inviteCode: 'discard' };
    },
  });
  const store = fakeStore();
  const names = new Map();
  const groups = new Map();
  const saves = store.writeRows;
  store.writeRows = async rows => {
    if (rows.some(row => row.chat_id === failedGroup || row.chat_id === failedDm)) throw new Error('Fixture DB failure');
    await saves(rows);
  };
  store.listRecordedDms = async after => after ? [] : [{ chat_id: existingDm, name_source: null, display_name: null }];
  store.writeGroups = async values => { for (const value of values) groups.set(value.chat_id, value); };
  store.writeDmNames = async values => { for (const value of values) names.set(value.chat_id, value.display_name); };
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store, hosted: true, log: () => {} });
  await recorder.link({ mode: 'resume', cloudCapture: true });
  const socket = wa.sockets[0];
  socket.emit('connection.update', { connection: 'open' });
  socket.emit('groups.upsert', [{ id: GROUP, subject: 'Not yet recorded' }, { id: otherGroup, subject: 'Unrelated' }]);
  socket.emit('contacts.upsert', [{ id: otherDm, name: 'Unrecorded contact' }]);
  await recorder.drain();
  assert.equal(listed, false);
  assert.deepEqual([...groups], []);
  assert.deepEqual([...names], []);
  assert.deepEqual(queried, []);

  const outgoing = msg('outgoing', DM);
  outgoing.key.fromMe = true;
  outgoing.pushName = 'Owner name';
  socket.emit('messages.upsert', { type: 'notify', messages: [outgoing] });
  socket.emit('messages.upsert', { type: 'notify', messages: [msg('failed-g', failedGroup), msg('failed-d', failedDm)] });
  socket.emit('messaging-history.set', {
    messages: [msg('recorded', GROUP)],
    chats: [{id: otherDm, name: 'Unrelated history contact'}],
    contacts: [{id: alias, name: 'Existing chat name', lid: existingDm}],
  });
  await recorder.drain();
  assert.deepEqual(queried, [GROUP]);
  assert.deepEqual([...names], [[existingDm, 'Existing chat name']]);
  assert.equal(recorder.status().writeFailures, 1);
  assert.equal(groups.size, 1);
  assert.equal(groups.get(GROUP).name, 'Stored title');
  assert.equal(groups.get(GROUP).description, null);
  assert.deepEqual(Object.keys(groups.get(GROUP)).sort(), ['chat_id', 'description', 'name', 'updated_at']);

  socket.emit('groups.update', [{ id: GROUP, subject: 'Renamed title', desc: 'Discard again' }, { id: otherGroup, subject: 'Unrelated rename' }, { id: failedGroup, subject: 'Not stored' }]);
  socket.emit('contacts.update', [{ id: DM, name: 'Recorded DM name' }, { id: failedDm, name: 'Not stored' }, { id: otherDm, name: 'Unrelated rename' }]);
  socket.emit('messages.upsert', { type: 'notify', messages: [msg('duplicate', GROUP)] });
  await recorder.drain();
  assert.equal(groups.size, 1);
  assert.equal(groups.get(GROUP).name, 'Renamed title');
  assert.deepEqual([...names], [[existingDm, 'Existing chat name'], [DM, 'Recorded DM name']]);
  assert.deepEqual(queried, [GROUP]);
  assert.equal(recorder.status().groupSyncFailures, 0);
  assert.equal(recorder.status().dmSyncFailures, 0);
  await recorder.close();
});

test('hosted group metadata errors do not block message writes or re-fetch on every message', async () => {
  const store = fakeStore();
  let queries = 0;
  const wa = fakeWhatsApp({ registered: true, groupMetadata: async () => { queries++; throw new Error('Fixture metadata failure'); } });
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store, hosted: true, log: () => {} });
  await recorder.link({ mode: 'resume', cloudCapture: true });
  const socket = wa.sockets[0];
  socket.emit('connection.update', { connection: 'open' });
  for (const id of ['one','two','three']) socket.emit('messages.upsert', { type: 'notify', messages: [msg(id, GROUP)] });
  await recorder.drain();
  assert.equal(store.rows.size, 3);
  assert.equal(queries, 1);
  assert.equal(recorder.status().groupSyncFailures, 1);
  await recorder.close();
});

test('group metadata failures are counted without interrupting text capture', async () => {
  const wa = fakeWhatsApp({ registered: true, listGroups: async () => { throw new Error('fixture failure'); } });
  const store = fakeStore();
  const logs = [];
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store, log: (message, { level = 'warn' } = {}) => { if (level === 'warn') logs.push(message); } });
  await recorder.link({ mode: 'resume', testOnly: true });
  const socket = wa.sockets[0];
  socket.emit('connection.update', { connection: 'open' });
  socket.emit('messages.upsert', { type: 'notify', messages: [msg('g', GROUP)] });
  await recorder.drain();
  assert.equal(recorder.status().groupSyncFailures, 1);
  assert.equal(store.rows.size, 1);
  assert.deepEqual(logs, ['Could not sync WhatsApp group metadata.']);
  await recorder.close();
});

test('group storage uses a separate upsert on chat ID and sends explicit null to clear a description', async () => {
  const requests = [];
  const store = makeStore({ url: 'https://example.invalid', key: 'fake-key', fetchImpl: async (url, init) => {
    requests.push({ url, init });
    return new Response(null, { status: 204 });
  } });
  const row = { chat_id: GROUP, name: 'Fixture name', description: null, updated_at: '2026-12-16T00:00:00Z' };
  await store.writeGroups([row]);
  assert.equal(requests[0].url.pathname, '/rest/v1/wa_groups');
  assert.equal(requests[0].url.searchParams.get('on_conflict'), 'chat_id');
  assert.equal(requests[0].init.headers.Prefer, 'resolution=merge-duplicates,return=minimal');
  assert.deepEqual(JSON.parse(requests[0].init.body), [row]);
});

test('records a history DM name and a later contact rename without rewriting messages', async () => {
  const wa = fakeWhatsApp({ registered: true });
  const store = fakeStore();
  const names = new Map();
  store.writeDmNames = async rows => { for (const row of rows) names.set(row.chat_id, row.display_name); };
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store });
  await recorder.link({ mode: 'resume', testOnly: true });
  const socket = wa.sockets[0];
  socket.emit('connection.update', { connection: 'open' });
  socket.emit('messaging-history.set', {
    messages: [msg('text', DM), msg('group', GROUP)],
    chats: [{ id: DM, displayName: 'Initial DM' }],
    contacts: [{ id: '123@lid', name: 'Other contact' }],
  });
  await recorder.drain();
  assert.deepEqual([...names], [[DM, 'Initial DM']]);
  socket.emit('contacts.update', [{ id: DM, name: 'Renamed DM' }]);
  await recorder.drain();
  assert.deepEqual([...names], [[DM, 'Renamed DM']]);
  assert.deepEqual([...store.rows.values()].map(row => row.sender_name), [null, null]);
  assert.equal(recorder.status().dmSyncFailures, 0);
  await recorder.close();
});

test('logs the link and message batches as counts, without numbers, chats, text or the pairing code', async () => {
  const wa = fakeWhatsApp();
  const lines = [];
  const recorder = makeRecorder({ makeSocket: wa.makeSocket, store: fakeStore(), log: (message, fields) => lines.push([message, fields]) });
  await recorder.link({ mode: 'code', phone: '15550123456', testOnly: true });
  const [socket] = wa.sockets;
  socket.emit('connection.update', { qr: 'challenge' });
  await tick();
  assert.equal(recorder.status().code, 'CODE1234');
  socket.emit('connection.update', { connection: 'open' });
  socket.emit('messaging-history.set', { messages: [msg('a'), msg('b')] });
  socket.emit('messages.upsert', { type: 'notify', messages: [msg('c')] });
  await recorder.drain();
  await recorder.unlink();
  assert.deepEqual(lines.filter(([message]) => /connection|pairing|batch|cleared/.test(message)), [
    ['WhatsApp connection: connecting.', { level: 'info', mode: 'code' }],
    ['WhatsApp pairing code issued.', { level: 'info' }],
    ['WhatsApp connection: connected.', { level: 'info', mode: 'code' }],
    ['Wrote a WhatsApp message batch.', { level: 'info', source: 'history', rows: 2 }],
    ['Wrote a WhatsApp message batch.', { level: 'debug', source: 'live', rows: 1 }],
    ['WhatsApp saved link cleared.', { level: 'info' }],
  ]);
  assert.doesNotMatch(JSON.stringify(lines), /15550123456|CODE1234|1000@|Hello|challenge/);
});
