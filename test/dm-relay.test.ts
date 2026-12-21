import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeDmRelay } from '../src/dm-relay.ts';
import { fileClaims } from '../src/relay.ts';

const stamp = 1_800_000_000_000;
const account = '5555550010@s.whatsapp.net';
const alice = { account, peer: '1111@lid', botId: '4ee0b20f-9862-4ddb-b344-f723bffb878a', revision: 'alice-1', enabledAt: stamp - 1 };
const bob = { account, peer: '2222@s.whatsapp.net', botId: 'c05c070a-a591-4ba8-82af-7a16de87ea20', revision: 'bob-1', enabledAt: stamp - 1 };
const packet = (id: string, peer = alice.peer, message: unknown = { conversation: `text-${id}` }, stampMs = stamp) => ({
  key: { remoteJid: peer, id, fromMe: false }, message, messageTimestamp: stampMs / 1000,
});
const event = (...messages: unknown[]) => ({ type: 'notify', messages });

type Options = Parameters<typeof makeDmRelay>[0];
const echoFinal: Options['exchange']['readFinal'] = async (_, handle) => ({ kind: 'exact-final', ...handle, text: `answer-${handle.eventId}` });
function fixture({ readFinal = echoFinal, claim, reply }: Partial<Pick<Options, 'claim' | 'reply'>> & { readFinal?: Options['exchange']['readFinal'] } = {}) {
  const questions: unknown[][] = [], replies: unknown[][] = [], claimed = new Set<string>(), reads: unknown[][] = [];
  const state = { entries: [alice, bob], time: stamp, socket: account, link: new AbortController() };
  const relay = makeDmRelay({ readBindings: () => state.entries, now: () => state.time,
    claim: claim ?? (async key => { if (claimed.has(key)) return false; claimed.add(key); return true; }),
    exchange: {
      async ask(route, text) {
        questions.push([route.botId, text]);
        return { kind: 'accepted', handle: { botId: route.botId, eventId: String(questions.length) } };
      },
      async readFinal(route, handle, signal) {
        reads.push([route.botId, handle.eventId]);
        return readFinal(route, handle, signal);
      },
    },
    reply: reply ?? (async (target, text) => { replies.push([target, text]); return { kind: 'sent' }; }),
  });
  return { state, questions, replies, reads, run: (value: unknown, linked = account) =>
    relay({ account: linked, event: value, signal: state.link.signal, current: id => id === state.socket }) };
}

test('interleaved DMs post without a trigger, are FIFO per peer, and return only to the originating account and peer', async () => {
  const start = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = fixture({ readFinal: async (route, handle, signal) => {
    if (handle.eventId === '1') { start.resolve(); await release.promise; }
    return echoFinal(route, handle, signal);
  } });
  const blocked = f.run(event(packet('same'), packet('next')));
  await start.promise;
  try {
    expect(await f.run(event(packet('same', bob.peer, { extendedTextMessage: { text: 'ordinary message' } })))).toEqual(['replied']);
    expect(f.questions).toEqual([[alice.botId, 'text-same'], [bob.botId, 'ordinary message']]);
    expect(f.replies).toEqual([[{ account, peer: bob.peer }, 'answer-2']]);
  } finally { release.resolve(); }
  expect(await blocked).toEqual(['replied', 'replied']);
  expect(f.questions.at(-1)).toEqual([alice.botId, 'text-next']);
  expect(f.replies.slice(1)).toEqual([[{ account, peer: alice.peer }, 'answer-1'], [{ account, peer: alice.peer }, 'answer-3']]);
});

test('unconsented, alias, self, own, group, historical, disappearing, contextual and nontext packets never reach the service', async () => {
  const f = fixture();
  const p = packet('excluded');
  for (const value of [
    { type: 'append', messages: [p] }, { ...event(p), requestId: 'replay' },
    { ...event(p), syncType: 0 }, { ...event(p), peerDataRequestSessionId: 'history' },
    event(packet('group', '1111@g.us'), packet('self', account), packet('other', '9999@lid'),
      { ...p, key: { ...p.key, remoteJid: '2222@lid', remoteJidAlt: bob.peer } },
      { ...p, key: { ...p.key, fromMe: true } }, { ...p, key: { ...p.key, fromMe: undefined } },
      { ...p, ephemeralDuration: 86400 }, { ...p, ephemeralStartTimestamp: 1 }, { ...p, keepInChat: {} },
      packet('expiration', alice.peer, { extendedTextMessage: { text: 'no', contextInfo: { expiration: 86400 } } }),
      packet('ephemeral', alice.peer, { ephemeralMessage: { message: { conversation: 'no' } } }),
      packet('view-once', alice.peer, { viewOnceMessageV2: { message: { conversation: 'no' } } }),
      packet('image', alice.peer, { imageMessage: { caption: 'no' } }),
      packet('expired', alice.peer, { conversation: 'no' }, stamp - 61_000),
      packet('future', alice.peer, { conversation: 'no' }, stamp + 1_000)),
  ]) expect(await f.run(value)).toEqual([]);
  expect(await f.run(event(p), '999999@s.whatsapp.net')).toEqual([]);
  f.state.entries = [{ ...alice, enabledAt: stamp }];
  expect(await f.run(event(p))).toEqual([]);
  f.state.entries = [alice, { ...bob, botId: alice.botId }];
  expect(await f.run(event(p))).toEqual([]);
  f.state.entries = [alice, { ...alice, botId: bob.botId }];
  expect(await f.run(event(p))).toEqual([]);
  expect(f.questions).toEqual([]);
});

test('neither latest, progress, approval, unknown, nor another exact turn is outbound proof', async () => {
  for (const result of [
    { status: 'completed', message: 'joined progress and final' },
    { kind: 'progress', botId: alice.botId, eventId: '1', text: 'progress' },
    { status: 'waiting_approval', message: 'approval' },
    { kind: 'exact-final', botId: bob.botId, eventId: '1', text: 'other bot' },
    { kind: 'exact-final', botId: alice.botId, eventId: '2', text: 'other event' },
    { kind: 'exact-final', botId: alice.botId, text: 'missing cursor' },
    { kind: 'exact-final', botId: alice.botId, eventId: '1', text: 'nonexclusive', posts: ['progress', 'answer'] },
  ]) {
    const f = fixture({ readFinal: async () => result });
    expect(await f.run(event(packet('one')))).toEqual(['unverified-final']);
    expect(f.reads).toEqual([[alice.botId, '1']]);
    expect(f.replies).toEqual([]);
  }
});

test('revocation, rebinding, account/socket change and expiry during a read suppress the old answer', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.state.entries = [bob]; },
    (f: ReturnType<typeof fixture>) => { f.state.entries = [{ ...alice, botId: bob.botId, revision: 'new' }]; },
    (f: ReturnType<typeof fixture>) => { f.state.entries = [{ ...alice, revision: 'opted-in-again' }]; },
    (f: ReturnType<typeof fixture>) => { f.state.socket = '999999@s.whatsapp.net'; },
    (f: ReturnType<typeof fixture>) => { f.state.link.abort(); },
    (f: ReturnType<typeof fixture>) => { f.state.time += 61_000; },
  ]) {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const f = fixture({ readFinal: async (route, handle, signal) => { started.resolve(); await release.promise; return echoFinal(route, handle, signal); } });
    const running = f.run(event(packet('one')));
    await started.promise;
    change(f);
    release.resolve();
    expect(await running).toEqual(['not-authorized']);
    expect(f.replies).toEqual([]);
  }
});

test('rechecks authorization after claiming, before any question leaves the gateway', async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<boolean>();
  const f = fixture({ claim: async () => { started.resolve(); return release.promise; } });
  const running = f.run(event(packet('one')));
  await started.promise;
  f.state.entries = [bob];
  release.resolve(true);
  expect(await running).toEqual(['not-authorized']);
  expect(f.questions).toEqual([]);
});

test('a lost ask or send never retries across an instance restart using the same durable claims', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'dm-mcp-relay-'));
  try {
    const claim = fileClaims(join(tmp, 'claims'));
    let attempts = 0;
    const first = fixture({ claim, reply: async () => { attempts++; throw new Error('outcome uncertain'); } });
    expect(await first.run(event(packet('one')))).toEqual(['delivery-unknown']);
    const second = fixture({ claim });
    expect(await second.run(event(packet('one')))).toEqual(['duplicate']);
    expect(second.questions).toEqual([]);
    expect(attempts).toBe(1);
  } finally { await rm(tmp, { force: true, recursive: true }); }
});

test('one slow DM has a capped backlog and cannot stop another DM', async () => {
  const wait = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const f = fixture({ readFinal: async (route, handle, signal) => {
    if (handle.eventId === '1') { started.resolve(); await wait.promise; }
    return echoFinal(route, handle, signal);
  } });
  const queued = f.run(event(...['1', '2', '3', '4'].map(key => packet(key))));
  await started.promise;
  try {
    expect(await f.run(event(packet('5')))).toEqual(['busy']);
    expect(await f.run(event(packet('6', bob.peer)))).toEqual(['replied']);
  } finally { wait.resolve(); }
  expect(await queued).toEqual(['replied', 'replied', 'replied', 'replied']);
  expect(await f.run(event(packet('7')))).toEqual(['replied']);
});
