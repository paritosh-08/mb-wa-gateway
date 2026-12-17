import test from 'node:test';
import assert from 'node:assert/strict';
import { dmMetadata, makeDmSync } from '../src/dms.js';
import { makeStore } from '../src/store.js';

const A = '1000@lid';
const PN = '15550100000@s.whatsapp.net';
const B = '2000@lid';
const OTHER = '3000@lid';
const GROUP = '4000@g.us';
const dm = chat_id => ({ chat_id, chat_type: 'dm' });
const packet = (remoteJid, pushName, fromMe = false, remoteJidAlt) => ({ key: { remoteJid, fromMe, remoteJidAlt }, pushName });

function fixture(existing = []) {
  const names = new Map();
  const pages = [];
  let active = true;
  let failures = 0;
  const sync = makeDmSync({ active: () => active, onFailure: () => { failures++; }, store: {
    async listRecordedDms(after) {
      pages.push(after);
      return after ? [] : existing;
    },
    async writeDmNames(rows) { for (const row of rows) names.set(row.chat_id, row); },
  } });
  return { names, pages, failures: () => failures, stop: () => { active = false; }, async observe(event, written = true) {
    sync.observe(dmMetadata(event), Promise.resolve(written));
    await sync.drain();
  } };
}

test('stores names only for recorded text DMs, using explicit WhatsApp aliases and not the local owner’s name', async () => {
  const f = fixture();
  await f.observe({
    rows: [dm(A), dm(B), { chat_id: GROUP, chat_type: 'group' }],
    messages: [packet(A, 'Fallback', false, PN), packet(B, 'My own account', true), packet(GROUP, 'A group author')],
    contacts: [{ id: PN, name: 'Saved peer', imgUrl: 'not saved' }, { id: OTHER, name: 'Unrecorded contact' }],
    chats: [{ id: GROUP, name: 'Another group' }], historical: true,
  });
  assert.deepEqual([...f.names.keys()], [A]);
  assert.equal(f.names.get(A).display_name, 'Saved peer');
  assert.equal(f.names.get(A).name_source, 'conversation');
  assert.deepEqual(Object.keys(f.names.get(A)).sort(), ['chat_id', 'display_name', 'name_source', 'updated_at']);
});

test('can fill a previously recorded DM from future metadata, and keeps stronger/latest names', async () => {
  const f = fixture([{ chat_id: A, display_name: 'Previous name', name_source: 'conversation' }, { chat_id: B }]);
  await f.observe({ rows: [dm(A)], messages: [packet(A, 'Untrusted fallback')], contacts: [{ id: B, notify: 'Profile only' }] });
  assert.equal(f.names.has(A), false);
  assert.equal(f.names.get(B).display_name, 'Profile only');
  await f.observe({ chats: [{ id: A, displayName: 'Current name' }] });
  await f.observe({ chats: [{ id: A, displayName: 'Old history name' }], historical: true });
  assert.equal(f.names.get(A).display_name, 'Current name');
  assert.deepEqual(f.pages, [undefined, B]);
});

test('does not admit DM IDs from failed writes or from inactive socket events', async () => {
  const f = fixture();
  await f.observe({ rows: [dm(A)], chats: [{ id: A, name: 'Write failed' }] }, false);
  await f.observe({ contacts: [{ id: A, name: 'Still not authorized by storage' }] });
  f.stop();
  await f.observe({ rows: [dm(B)], chats: [{ id: B, name: 'Inactive link' }] });
  assert.equal(f.names.size, 0);
  assert.equal(f.failures(), 0);
});

test('stores a true incoming peer push name as fallback only', async () => {
  const f = fixture();
  await f.observe({ rows: [dm(A)], messages: [packet(A, 'Incoming peer')] });
  await f.observe({ rows: [dm(A)], messages: [packet(A, 'Outgoing owner', true)] });
  assert.equal(f.names.get(A).display_name, 'Incoming peer');
  assert.equal(f.names.get(A).name_source, 'push_name');
});

test('the PostgREST adapter fetches IDs with a cursor and upserts only the name row', async () => {
  const calls = [];
  const store = makeStore({ url: 'https://example.invalid', key: 'fixture-key', fetchImpl: async (url, init) => {
    calls.push([url, init]);
    return init.method === 'POST' ? new Response(null, { status: 204 }) : Response.json([{ chat_id: B }]);
  } });
  assert.deepEqual(await store.listRecordedDms(A), [{ chat_id: B }]);
  assert.equal(calls[0][0].pathname, '/rest/v1/wa_recorded_dm_ids');
  assert.equal(calls[0][0].searchParams.get('chat_id'), `gt.${A}`);
  const row = { chat_id: B, display_name: 'Fixture', name_source: 'profile' };
  await store.writeDmNames([row]);
  assert.equal(calls[1][0].pathname, '/rest/v1/wa_dm_names');
  assert.equal(calls[1][0].searchParams.get('on_conflict'), 'chat_id');
  assert.match(calls[1][1].headers.Prefer, /merge-duplicates/);
  assert.deepEqual(JSON.parse(calls[1][1].body), [row]);
});
