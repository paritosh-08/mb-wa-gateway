import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDmRelay } from '../src/dm-relay.ts';
import { fileClaims } from '../src/relay.ts';

const stamp = 1_800_000_000_000;
const account = '+15550100100';
const alice = { account, peer: '+15550100101', botId: '4ee0b20f-9862-4ddb-b344-f723bffb878a', revision: 'alice-1', enabledAt: stamp - 1 };
const bob = { account, peer: '+15550100102', botId: 'c05c070a-a591-4ba8-82af-7a16de87ea20', revision: 'bob-1', enabledAt: stamp - 1 };
const packet = (id: string, peer = alice.peer, message: unknown = { conversation: `text-${id}` }, stampMs = stamp) => ({
  key: { remoteJid: peer.startsWith('+') ? `${peer.slice(1)}@s.whatsapp.net` : peer, id, fromMe: false }, message, messageTimestamp: stampMs / 1000,
});
const event = (...messages: unknown[]) => ({ type: 'notify', messages });
function fixture(options: Partial<Parameters<typeof makeDmRelay>[0]> = {}) {
  const seen: unknown[][] = [], reacted: unknown[][] = [], claimed = new Set<string>();
  const state = { entries: [alice, bob], time: stamp, socket: account, link: new AbortController() };
  const relay = makeDmRelay({ readBindings: () => state.entries, now: () => state.time,
    claim: async key => { if (claimed.has(key)) return false; claimed.add(key); return true; },
    async ask(route, { text }) {
      seen.push([route.botId, text]);
      return { kind: 'accepted', handle: { botId: route.botId, eventId: String(seen.length) } };
    }, ...options,
  });
  return { state, seen, reacted, run: (value: unknown, linked = account, peerPhone?: (address: string) => Promise<string | undefined>) => relay({ account: linked, event: value, signal: state.link.signal,
    current: id => id === state.socket, submit: async (_, __, ask) => Boolean(await ask(() => {})), peerPhone, download: async () => { throw new Error('no media expected'); },
    react: async (...args) => { reacted.push(args); throw new Error('reaction failed'); },
  }) };
}

test('reads unmentioned opted-in traffic within exact account and DM; siblings can reuse the same WA ID', async () => {
  const f = fixture();
  expect(await f.run(event(packet('same'), packet('same', bob.peer), packet('next')))).toEqual(['posted', 'posted', 'posted']);
  expect(f.seen).toEqual([[alice.botId, 'text-same'], [bob.botId, 'text-same'], [alice.botId, 'text-next']]);
  expect(await f.run(event(packet('same')))).toEqual(['duplicate']);
  const mapped = packet('same', '1111@lid');
  const lid = { ...mapped, key: { ...mapped.key, remoteJidAlt: '15550100101@s.whatsapp.net' } };
  expect(await f.run(event(lid))).toEqual(['duplicate']);
  expect(await f.run(event({ ...lid, key: { ...lid.key, id: 'verified' } }))).toEqual(['posted']);
  expect(f.seen.at(-1)).toEqual([alice.botId, 'text-same']);
});

test('reacts once to each message the bot accepted, and a failed reaction does not stop the relay', async () => {
  const f = fixture();
  expect(await f.run(event(packet('one'), packet('two'), packet('other', '+15550100109')))).toEqual(['posted', 'posted']);
  expect(await f.run(event(packet('one')))).toEqual(['duplicate']);
  await Bun.sleep(0);
  expect(f.reacted).toEqual([['15550100101@s.whatsapp.net', 'one'], ['15550100101@s.whatsapp.net', 'two']]);
  const rejected = fixture({ ask: async () => ({ kind: 'rejected' }) });
  expect(await rejected.run(event(packet('one')))).toEqual(['ask-rejected']);
  await Bun.sleep(0);
  expect(rejected.reacted).toEqual([]);
});

test('unregistered, unverified alias, self, own, group, historical and contentless packets never reach the service', async () => {
  const f = fixture();
  const p = packet('excluded');
  for (const value of [
    { type: 'append', messages: [p] }, { ...event(p), requestId: 'replay' },
    { ...event(p), syncType: 0 }, { ...event(p), peerDataRequestSessionId: 'history' },
    event(packet('group', '1111@g.us'), packet('self', account), packet('other', '9999@lid'),
      { ...p, key: { ...p.key, remoteJidAlt: '15550100102@s.whatsapp.net' } },
      { ...p, key: { ...p.key, remoteJid: '2222@lid', remoteJidAlt: '15550100999@s.whatsapp.net' } },
      { ...p, key: { ...p.key, fromMe: true } }, { ...p, key: { ...p.key, fromMe: undefined } },
      { ...p, isGroupHistoryMessage: true },
      packet('reaction', alice.peer, { reactionMessage: { text: 'no' } }), packet('blank', alice.peer, { conversation: ' ' }), packet('empty', alice.peer, null),
      packet('expired', alice.peer, { conversation: 'no' }, stamp - 61_000),
      packet('future', alice.peer, { conversation: 'no' }, stamp + 1_000)),
  ]) expect(await f.run(value)).toEqual([]);
  expect(await f.run(event(p), '+15550100999')).toEqual([]);
  f.state.entries = [{ ...alice, enabledAt: stamp }];
  expect(await f.run(event(p))).toEqual([]);
  f.state.entries = [alice, { ...bob, botId: alice.botId }];
  expect(await f.run(event(p))).toEqual([]);
  expect(f.seen).toEqual([]);
});

test('relays fresh extended text but strips embedded quote and link preview fields', async () => {
  const f = fixture();
  const messageContextInfo = { messageSecret: new Uint8Array([1]), deviceListMetadataVersion: 1 };
  expect(await f.run(event(packet('extended', alice.peer, { messageContextInfo, extendedTextMessage: { text: 'new text', title: 'preview',
    contextInfo: { expiration: 0, stanzaId: 'old', quotedMessage: { conversation: 'old history' } } } }),
  packet('context', alice.peer, { messageContextInfo, conversation: 'plain with device metadata' })))).toEqual(['posted', 'posted']);
  expect(f.seen).toEqual([[alice.botId, 'new text'], [alice.botId, 'plain with device metadata']]);
});

test('rechecks authorization after claiming, before any question leaves the gateway', async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<boolean>();
  const f = fixture({ claim: async () => { started.resolve(); return release.promise; } });
  const running = f.run(event(packet('one')));
  await started.promise;
  f.state.entries = [bob];
  release.resolve(true);
  expect(await running).toEqual(['not-authorized']);
  expect(f.seen).toEqual([]);
});

test('rejects conflicting LID mappings, accepts socket-resolved LIDs, and rechecks after the claim', async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<boolean>();
  let resolved = bob.peer;
  const f = fixture({ claim: async () => { started.resolve(); return release.promise; } });
  const peerPhone = async () => resolved;
  const p = packet('alternate', '1111@lid');
  const withAlt = { ...p, key: { ...p.key, remoteJidAlt: '15550100101@s.whatsapp.net' } };
  expect(await f.run(event(withAlt), account, peerPhone)).toEqual(['not-authorized']);
  expect(f.seen).toEqual([]);
  resolved = alice.peer;
  const running = f.run(event(packet('changes', '1111@lid')), account, peerPhone);
  await started.promise;
  resolved = bob.peer;
  release.resolve(true);
  expect(await running).toEqual(['not-authorized']);
  expect(f.seen).toEqual([]);
  resolved = alice.peer;
  expect(await f.run(event(packet('confirmed', '1111@lid')), account, peerPhone)).toEqual(['posted']);
  expect(f.seen).toEqual([[alice.botId, 'text-confirmed']]);
});

test('a lost ask cannot be retried across restart using the same durable claims', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dm-mcp-relay-'));
  try {
    const claim = fileClaims(join(tmp, 'claims'));
    const first = fixture({ claim, ask: async () => { throw new Error('uncertain'); } });
    expect(await first.run(event(packet('one')))).toEqual(['delivery-unknown']);
    const second = fixture({ claim });
    expect(await second.run(event(packet('one')))).toEqual(['duplicate']);
    expect(second.seen).toEqual([]);
  } finally { await rm(tmp, { force: true, recursive: true }); }
});
