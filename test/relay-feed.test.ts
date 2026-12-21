import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { makeDmRelay } from '../src/dm-relay.ts';
import type { RelayQuote } from '../src/dm-relay.ts';
import { makeRelayFeed } from '../src/relay-feed.ts';
import { openRelayState } from '../src/relay-state.ts';
import { fileClaims } from '../src/relay.ts';
import { makeRelayArtifacts } from '../src/relay-artifacts.ts';
import { configuredRelay } from '../src/relay-runtime.ts';
import type { VisiblePost } from '../src/relay-visible-posts.ts';
import type { OutboundPost } from '../src/relay-artifacts.ts';

const account = '+15550100200';
const stamp = Math.floor(Date.now() / 1_000) * 1_000;
const alpha = { account, peer: '+15550100201', botId: '53d9038a-a851-44bb-b2d2-aae78e7707d5', revision: 'a1', enabledAt: stamp - 5_000 };
const beta = { account, peer: '+15550100202', botId: '5bded0dc-258d-401b-9f82-49526e84d374', revision: 'b1', enabledAt: stamp - 5_000 };
const alphaJid = '1111@lid';
const betaJid = '15550100202@s.whatsapp.net';
const peerPhone = async (address: string) => address === alphaJid ? alpha.peer : address === betaJid ? beta.peer : undefined;
const alphaInput = '491ec427-1b0a-4b7a-be03-3114c7bb6dd1';
const betaInput = '0beed84b-d6bb-468d-b32b-5f383f76c887';
const document = '14cb096e-c719-4d23-9caf-1699a90c4e15';
const laterDocument = '6444d9bb-0af5-447e-894c-668c82052acd';
const uncitedDocument = '1da2cd6a-7ee4-44f9-b525-feacd28ca592';
const post = (eventId: string, text: string, rest: Partial<VisiblePost> = {}): VisiblePost => ({ eventId, text, postedAt: stamp + 10, ...rest });
const row = (remoteJid: string, id: string, text: string) => ({ key: { remoteJid, remoteJidAlt: remoteJid === alphaJid ? '15550100201@s.whatsapp.net' : undefined, id, fromMe: false }, message: { conversation: text }, messageTimestamp: stamp / 1_000 });

test('two DMs mirror separate posts, exact quote targets, and only cited pinned artifacts across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-relay-feed-'));
  let state = openRelayState(dir);
  let controller = new AbortController();
  try {
    const events = new Map<string, VisiblePost[]>([[alpha.botId, [post('2', 'pre-existing, not backfill')]], [beta.botId, [post('3', 'also not backfill')]]]);
    const requests: unknown[][] = [];
    const wires: { peer: string; text: string; files: string[]; quote?: RelayQuote }[] = [];
    const logs: string[] = [];
    const bindings = () => [alpha, beta];
    const claim = fileClaims(dir);
    const ask = makeDmRelay({ readBindings: bindings, claim, async ask(route, text) {
      requests.push([route.botId, text]);
      return { kind: 'accepted', handle: { botId: route.botId, eventId: route.botId === alpha.botId ? '4' : '5' } };
    } });
    const render = makeRelayArtifacts(async (name, args) => {
      requests.push([name, args]);
      if (name === 'list_promptql_thread_artifact_metadata') {
        expect(args).toEqual({ thread_id: beta.botId });
        return { called: true, result: { content: [], structuredContent: { artifacts: [
          { identifier: 'cited', version: 0, artifact_id: document, size_bytes: 12, created_at: new Date(stamp).toISOString() },
          { identifier: 'changed', version: 1, artifact_id: laterDocument, size_bytes: 12, created_at: new Date(stamp + 100).toISOString() },
          { identifier: 'uncited', version: 0, artifact_id: uncitedDocument, size_bytes: 12, created_at: new Date(stamp).toISOString() },
        ] } } };
      }
      expect(name).toBe('download_promptql_artifact');
      expect(args).toEqual({ artifact_id: document, version: 0 });
      return { called: true, result: { content: [{ type: 'text', text: 'cited bytes' }] } };
    });
    const reader = {
      async isPrivate(id: string) { return events.has(id); },
      async watermark(id: string) { return events.get(id)?.at(-1)?.eventId; },
      async inputMessageId(id: string, eventId: string) {
        return id === alpha.botId && eventId === '4' ? alphaInput : id === beta.botId && eventId === '5' ? betaInput : undefined;
      },
      async page(id: string, floor: string) {
        const posts = (events.get(id) ?? []).filter(p => BigInt(p.eventId) > BigInt(floor));
        return { posts, floor: posts.at(-1)?.eventId ?? floor, more: false };
      },
    };
    const open = () => makeRelayFeed({ bindings, transports: () => ({ reader, render }), claim, state, log: item => logs.push(item) })({ account, signal: controller.signal, current: () => true, peerPhone,
      async send(peer, expectedPhone, content, quote, authorized) {
        expect(authorized()).toBe(true);
        expect(await peerPhone(peer)).toBe(expectedPhone);
        wires.push({ peer, text: content.text, files: content.files.map(file => file.bytes.toString()), quote });
        return { kind: 'sent' };
      },
    });
    const first = open();
    const upsert = () => ask({ account, signal: controller.signal, current: id => id === account, submit: first.submit,
      event: { type: 'notify', messages: [row(alphaJid, 'input-a', 'alpha prompt'), row(betaJid, 'input-b', 'beta prompt')] } });
    await first.tick();
    expect(wires).toEqual([]);
    expect(await upsert()).toEqual(['posted', 'posted']);
    expect(await upsert()).toEqual(['duplicate', 'duplicate']);
    events.get(alpha.botId)?.push(post('6', 'alpha progress', { quoteId: alphaInput }), post('9', 'alpha final', { quoteId: betaInput }));
    events.get(beta.botId)?.push(post('7', 'beta progress'), post('8', 'too old', { postedAt: beta.enabledAt }));
    await first.tick();
    expect(wires.filter(w => w.peer === alphaJid).map(w => [w.text, w.quote?.key.id])).toEqual([['alpha progress', 'input-a'], ['alpha final', undefined]]);
    expect(wires.filter(w => w.peer === betaJid).map(w => w.text)).toEqual(['beta progress']);
    controller.abort();
    state.close();
    state = openRelayState(dir);
    controller = new AbortController();
    events.get(beta.botId)?.push(post('10', 'beta final `<artifact identifier="uncited" />` <artifact identifier="cited" /> <artifact identifier="changed" />', { quoteId: betaInput }));
    const second = open();
    await second.tick();
    await second.tick();
    expect(wires).toHaveLength(4);
    expect(wires.at(-1)).toEqual({ peer: betaJid, text: 'beta final `<artifact identifier="uncited" />`\n\n(1 attachment could not be sent.)',
      files: ['cited bytes'], quote: { key: { id: 'input-b', remoteJid: betaJid, fromMe: false }, message: { conversation: 'beta prompt' } } });
    expect(requests.slice(0, 2).sort()).toEqual([[alpha.botId, 'alpha prompt'], [beta.botId, 'beta prompt']].sort());
    expect(requests.slice(2)).toEqual([['list_promptql_thread_artifact_metadata', { thread_id: beta.botId }], ['download_promptql_artifact', { artifact_id: document, version: 0 }]]);
    expect(logs).toEqual([]);
  } finally { controller.abort(); state.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('rebind or disconnect during a slow outbound operation prevents send; ambiguous sends never repeat', async () => {
  for (const stop of ['rebind', 'disconnect', 'lid-changed', 'send-unknown'] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-relay-guard-'));
    const state = openRelayState(dir);
    const controller = new AbortController();
    try {
      let routes = [alpha];
      let sends = 0, mappedPeer = alpha.peer;
      const started = Promise.withResolvers<void>(), proceed = Promise.withResolvers<OutboundPost>();
      const notices: string[] = [];
      const feed = makeRelayFeed({ bindings: () => routes, state, claim: fileClaims(dir), log: line => notices.push(line),
        transports: () => ({
          reader: { async isPrivate() { return true; }, async inputMessageId() { return undefined; }, async watermark() { return '4'; },
            async page(_, floor) { return { posts: floor === '4' ? [post('5', 'one post')] : [], floor: '5', more: false }; } },
          render: async () => { started.resolve(); return proceed.promise; },
        }),
      })({ account, signal: controller.signal, current: () => true, peerPhone: async () => mappedPeer, async send() { sends++; throw new Error('uncertain'); } });
      await feed.tick();
      await feed.tick();
      expect(sends).toBe(0);
      await feed.submit(alpha, { key: { id: 'observed', remoteJid: alphaJid, fromMe: false }, message: { conversation: 'input' } }, async () => '4');
      const scan = feed.tick();
      await started.promise;
      if (stop === 'rebind') routes = [{ ...alpha, revision: 'a2', botId: beta.botId }];
      if (stop === 'disconnect') controller.abort();
      if (stop === 'lid-changed') mappedPeer = beta.peer;
      proceed.resolve({ text: 'one post', files: [] });
      await scan;
      if (stop === 'send-unknown') await feed.tick();
      expect(sends).toBe(stop === 'send-unknown' ? 1 : 0);
      expect(notices).toEqual(stop === 'send-unknown' ? ['DM relay send outcome unknown.'] : []);
    } finally { controller.abort(); state.close(); rmSync(dir, { recursive: true, force: true }); }
  }
});

test('rotating a PAT aborts an old read but keeps its cursor, queued post and quote anchor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-relay-rotation-'));
  const state = openRelayState(dir);
  const socket = new AbortController();
  let lease = new AbortController();
  const reading = Promise.withResolvers<void>(), unpause = Promise.withResolvers<void>();
  const floors: string[] = [], delivered: string[][] = [];
  const reader = {
    async isPrivate() { return true; }, async inputMessageId() { return alphaInput; },
    async watermark() { return '4'; },
    async page(_id: string, floor: string, signal: AbortSignal) {
      floors.push(floor);
      if (floors.length === 1) {
        reading.resolve();
        await unpause.promise;
        expect(signal.aborted).toBe(true);
      }
      return { posts: floor === '4' ? [post('5', 'quoted progress', { quoteId: alphaInput })] : [], floor: '5', more: false };
    },
  };
  try {
    const feed = makeRelayFeed({ bindings: () => [alpha], state, claim: fileClaims(dir), log: () => {},
      transports: () => ({ reader, signal: lease.signal, render: async (_, text) => ({ text, files: [] }) }),
    })({ account, signal: socket.signal, current: () => true, peerPhone, async send(peer, _phone, content, quote) {
      delivered.push([peer, content.text, quote?.key.id ?? 'no quote']);
      return { kind: 'sent' };
    } });
    await feed.submit(alpha, { key: { id: 'original', remoteJid: alphaJid, fromMe: false }, message: { conversation: 'incoming' } }, async () => '5');
    const oldWork = feed.tick();
    await reading.promise;
    lease.abort();
    lease = new AbortController();
    unpause.resolve();
    await oldWork;
    expect(delivered).toEqual([]);
    await feed.tick();
    expect(floors).toEqual(['4', '4']);
    expect(delivered).toEqual([[alphaJid, 'quoted progress', 'original']]);
  } finally { socket.abort(); lease.abort(); state.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('normal runtime defaults off and a configured gateway starts with no enabled DMs', () => {
  expect(configuredRelay({}, () => {})).toBeUndefined();
  expect(() => configuredRelay({ RELAY_PROJECT_ID: alpha.botId }, () => {})).toThrow('Incomplete');
  const dir = mkdtempSync(join(tmpdir(), 'mcp-relay-settings-'));
  try {
    const wa = join(dir, 'wa');
    mkdirSync(wa);
    const env = { RELAY_CLAIMS_DIR: join(wa, 'claims'), WA_AUTH_DIR: wa, RELAY_GRAPHQL_URL: 'https://fixture.invalid/v1/graphql',
      RELAY_MCP_URL: 'https://fixture.invalid/mcp?project-name=fixture', RELAY_DATA_ENCRYPTION_KEY: 'a'.repeat(64), RELAY_PROJECT_ID: alpha.botId };
    expect(() => configuredRelay({ ...env, API_ACCESS_TOKEN: env.RELAY_DATA_ENCRYPTION_KEY }, () => {})).toThrow('own key');
    expect(() => configuredRelay(env, () => {})).toThrow('separate private directory');
    const relay = configuredRelay({ ...env, RELAY_CLAIMS_DIR: join(dir, 'relay') }, () => {});
    expect(relay?.registrations.list()).toEqual([]);
    relay?.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
