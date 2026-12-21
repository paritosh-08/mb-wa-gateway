import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { databaseConfig } from '../src/config.ts';
import { getAttachment, boundedMedia, MAX_MEDIA_BYTES } from '../src/media.ts';
import { makeRecorder } from '../src/recorder.ts';
import { makeStore } from '../src/store.ts';

const dm = '1000@lid';
const group = '2000@g.us';
const epoch = 1_800_000_000_000;
const text = { conversation: 'fixture' };
const locator = { directPath: '/synthetic-media', mediaKey: Buffer.alloc(32) };
const photo = { imageMessage: { ...locator, mimetype: 'image/jpeg', caption: 'Attachment caption' } };
const msg = (id, jid = dm, message = text, ts = epoch / 1_000 + 10) => ({ key: { id, remoteJid: jid, fromMe: false }, message, messageTimestamp: ts });
const voice = { audioMessage: { ...locator, mimetype: 'audio/ogg; codecs=opus', ptt: true } };
const document = { documentWithCaptionMessage: { message: { documentMessage: { mimetype: 'text/html', caption: 'Fixture doc', fileName: 'unsafe.html' } } } };

test('one config accepts either hosted Supabase or the exact Docker-local endpoint', () => {
  const key = 'sb_secret_fixture';
  const remote = { SUPABASE_URL: 'https://testproject.supabase.co', SUPABASE_SECRET_KEY: key };
  assert.deepEqual(databaseConfig(remote), { url: 'https://testproject.supabase.co/', key, hosted: true });
  assert.deepEqual(databaseConfig({ ...remote, SUPABASE_URL: 'http://supabase:54321' }), { url: 'http://supabase:54321/', key, hosted: false });
  for (const SUPABASE_SECRET_KEY of ['', 'legacy.jwt.fixture', 'sb_publishable_fixture']) {
    assert.throws(() => databaseConfig({ ...remote, SUPABASE_SECRET_KEY }), /SUPABASE_SECRET_KEY/);
  }
  for (const SUPABASE_URL of ['https://test.supabase.co.other.invalid', 'http://test.supabase.co', 'http://example.org:54321', 'https://user:secret@testproject.supabase.co']) {
    assert.throws(() => databaseConfig({ ...remote, SUPABASE_URL }), /Supabase project origin/);
  }
  assert.throws(() => databaseConfig({ SUPABASE_URL: 'invalid' }), /Set SUPABASE_URL/);
});

test('recognizes only supported attachments and does not retain user-supplied filenames or unsafe MIME', () => {
  assert.equal(getAttachment(msg('p', dm, photo), 'live').row.text, 'Attachment caption');
  assert.equal(getAttachment(msg('v', dm, voice), 'live').row.media_mime, 'audio/ogg');
  const doc = getAttachment(msg('d', dm, document), 'live');
  assert.equal(doc.row.media_kind, 'document');
  assert.match(doc.path, /^[0-9a-f]{64}$/);
  assert.equal(doc.row.media_mime, 'application/octet-stream');
  assert.equal('file_name' in doc.row, false);
  for (const content of [
    { viewOnceMessageV2: { message: photo } }, { imageMessage: { viewOnce: true } },
    { audioMessage: { mimetype: 'audio/ogg' } }, { videoMessage: {} },
    { extendedTextMessage: { contextInfo: { quotedMessage: photo } } },
  ]) assert.equal(getAttachment(msg('no', dm, content), 'live'), null);
});

test('media processing checks declared and actual lengths and never yields partial bytes', async () => {
  const job = getAttachment(msg('p', dm, photo), 'live');
  assert.deepEqual(await boundedMedia(job, async () => Readable.from([Buffer.from('a'), Buffer.from('b')])), Buffer.from('ab'));
  await assert.rejects(() => boundedMedia({ ...job, declaredBytes: MAX_MEDIA_BYTES + 1 }, () => assert.fail('download not allowed')), /size limit/);
  await assert.rejects(() => boundedMedia(job, async () => Readable.from([Buffer.alloc(MAX_MEDIA_BYTES + 1)])), /size limit/);
  await assert.rejects(() => boundedMedia(job, async () => Readable.from([])), /Empty/);
});

test('hosted recorder imports history automatically, dedupes replay, and stores private media without a directory sync', async () => {
  const events = new EventEmitter();
  const order = [];
  const rows = new Map();
  const sockets = {
    on: (name, fn) => events.on(name, fn), connect: async () => {}, close: async () => {}, flushAuth: async () => {}, registered: () => true,
    downloadMedia: async packet => {
      order.push(`download:${packet.key.id}`);
      assert.equal(rows.get(packet.key.id).media_status, 'pending');
      if (packet.key.id === 'failed') throw new Error('invalid attachment');
      return Readable.from([Buffer.from('fixture bytes')]);
    },
    isOnDemand: event => Boolean(event.peerDataRequestSessionId),
    listGroups: () => assert.fail('group directory not read'),
    groupMetadata: async () => null,
    fetchHistory: (...args) => order.push(['fetchHistory', ...args]),
  };
  const store = {
    writeRows: async batch => {
      for (const row of batch) { order.push(`write:${row.message_id}`); if (!rows.has(row.message_id)) rows.set(row.message_id, { ...row }); }
    },
    mediaStatus: async row => rows.get(row.message_id)?.media_status,
    oldest: async () => rows.get('dm-history'),
    listRecordedDms: async () => [],
    writeDmNames: async () => {},
    writeGroups: async () => {},
    uploadMedia: async (path, mime, bytes) => { order.push('upload'); assert.match(path, /^[0-9a-f]{64}$/); assert.equal(mime, 'image/jpeg'); assert.equal(bytes.toString(), 'fixture bytes'); },
    markMedia: async (row, patch) => Object.assign(rows.get(row.message_id), patch),
  };
  const recorder = makeRecorder({ makeSocket: async () => sockets, store, log: () => {}, hosted: true });
  await assert.rejects(() => recorder.link({ mode: 'resume', testOnly: true }), /Confirm this capture/);
  await recorder.link({ mode: 'resume', cloudCapture: true });
  events.emit('connection.update', { connection: 'open' });
  const oldest = epoch / 1_000 - 3600;
  events.emit('messaging-history.set', { chats: [{ id: dm, name: 'not imported' }], contacts: [{id: dm, name: 'not imported'}], messages: [msg('dm-history', dm, text, oldest), msg('group-history', group, photo, oldest)] });
  events.emit('messages.upsert', { type: 'notify', requestId: 'offline-recovery', messages: [msg('recovered', dm, text, oldest)] });
  events.emit('contacts.upsert', [{ id: dm, name: 'not imported' }]);
  events.emit('groups.update', [{ id: group, subject: 'not imported' }]);
  events.emit('messages.upsert', { type: 'append', messages: [msg('append')] });
  events.emit('messages.upsert', { type: 'notify', messages: [msg('regular'), msg('file', dm, photo), msg('failed', dm, voice), msg('group', group), msg('status', 'status@broadcast', photo)] });
  await recorder.drain();
  events.emit('messages.upsert', { type: 'notify', messages: [msg('file', dm, photo)] });
  await recorder.drain();
  assert.deepEqual([...rows.keys()], ['dm-history', 'group-history', 'recovered', 'append', 'regular', 'group', 'file', 'failed']);
  assert.deepEqual(order.filter(step => step.startsWith('write:')), ['write:dm-history', 'write:group-history', 'write:recovered', 'write:append', 'write:regular', 'write:group', 'write:file', 'write:failed', 'write:file']);
  assert.deepEqual(order.filter(step => step.startsWith('download:')).sort(), ['download:failed', 'download:file', 'download:group-history']);
  assert.equal(order.filter(step => step === 'upload').length, 2);
  assert.equal(rows.get('dm-history').source, 'history');
  assert.equal(rows.get('group-history').source, 'history');
  assert.equal(rows.get('group-history').media_status, 'stored');
  assert.equal(rows.get('recovered').source, 'history');
  assert.equal(rows.get('append').source, 'history');
  assert.equal(rows.get('regular').source, 'live');
  assert.equal(rows.get('regular').media_status, null);
  assert.equal(rows.get('file').media_status, 'stored');
  assert.equal(rows.get('failed').media_status, 'failed');
  assert.equal(rows.get('failed').text, '');
  assert.equal(rows.get('file').text, 'Attachment caption');
  assert.equal(recorder.status().mediaFailures, 1);
  assert.equal(recorder.status().groupSyncFailures, 0);
  assert.equal(recorder.status().dmSyncFailures, 0);
  assert.equal(recorder.status().historyBatches, 3);
  await recorder.older({ chatId: dm });
  assert.deepEqual(order.at(-1), ['fetchHistory', 50, { id: 'dm-history', remoteJid: dm, fromMe: false }, oldest * 1_000]);
  events.emit('messaging-history.set', { peerDataRequestSessionId: 'older-request', messages: [msg('older', dm, text, oldest - 3600)] });
  await recorder.drain();
  assert.equal(rows.get('older').source, 'on_demand');
  await recorder.close();
});

test('hosted linking checks authorization before making a socket and receives history without a separate flag', async () => {
  const events = new EventEmitter();
  const rows = [];
  let attempts = 0;
  const sockets = {
    on: (name, fn) => events.on(name, fn), connect: async () => {}, close: async () => {}, flushAuth: async () => {}, registered: () => false,
    groupMetadata: async () => null,
    isOnDemand: () => false,
  };
  const recorder = makeRecorder({
    makeSocket: async () => { attempts++; return sockets; },
    store: { writeRows: async batch => { rows.push(...batch); } }, hosted: true,
  });
  await assert.rejects(() => recorder.link({ mode: 'code', phone: '15550123456' }), /available past/);
  assert.equal(attempts, 0);
  await recorder.link({ mode: 'code', phone: '15550123456', cloudCapture: true });
  events.emit('connection.update', { connection: 'open' });
  events.emit('messaging-history.set', { messages: [msg('pairing-history', group)] });
  await recorder.drain();
  assert.equal(attempts, 1);
  assert.deepEqual(rows.map(({ message_id, source }) => [message_id, source]), [['pairing-history', 'history']]);
  await recorder.close();
});

test('storage adapter sends bytes only to the private bucket path, with no public or signed URLs', async () => {
  const calls = [];
  const secret = 'sb_secret_fake_fixture_key';
  const store = makeStore({ url: 'https://fixture.supabase.co', key: secret, fetchImpl: async (url, init) => {
    calls.push([url, init]);
    return init.method ? new Response(null, { status: 204 }) : Response.json([{ media_kind: 'image', media_status: 'pending' }]);
  } });
  const key = 'a'.repeat(64);
  const row = { chat_id: dm, message_id: 'fixture_1', media_kind: 'image' };
  assert.equal(await store.mediaStatus(row), 'pending');
  await store.uploadMedia(key, 'image/jpeg', Buffer.from('synthetic'));
  await store.markMedia(row, { media_status: 'stored', media_path: key, media_size: 9 });
  await store.writeRows([row]);
  assert.equal(calls[0][0].pathname, '/rest/v1/wa_messages');
  assert.equal(calls[1][0].pathname, `/storage/v1/object/wa-media/${key}`);
  for (const [, init] of calls) {
    const headers = new Headers(init.headers);
    assert.equal(headers.get('apikey'), secret);
    assert.equal(headers.has('authorization'), false);
  }
  assert.equal(calls[3][0].pathname, '/rest/v1/wa_messages');
  assert.equal(calls[3][1].method, 'POST');
  assert.equal(calls[1][1].redirect, 'error');
  assert.equal(calls[2][0].searchParams.get('media_status'), 'neq.stored');
  assert.equal(calls[2][1].method, 'PATCH');
  await assert.rejects(() => store.uploadMedia('../other', 'image/jpeg', Buffer.of(1)), /Invalid/);
});

test('Docker-local fixture and hosted Supabase both receive only the same apikey header', async () => {
  const key = 'sb_secret_fixture';
  for (const url of ['http://supabase:54321', 'https://testproject.supabase.co']) {
    const store = makeStore({ url, key, fetchImpl: async (destination, init) => {
      const headers = new Headers(init.headers);
      assert.equal(destination.origin, url);
      assert.equal(headers.has('authorization'), false);
      assert.equal(headers.get('apikey'), key);
      return new Response(null, { status: 204 });
    } });
    await store.writeRows([{ chat_id: dm, message_id: 'fixture_1' }]);
  }
});
