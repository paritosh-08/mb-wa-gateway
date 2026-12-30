import { expect, test } from 'bun:test';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { makeRelayFeed } from '../src/relay-feed.ts';
import { makeRelayArtifacts } from '../src/relay-artifacts.ts';
import { whatsappText } from '../src/relay-format.ts';
import { configuredRelay } from '../src/relay-runtime.ts';
import { makeRelaySendPolicy } from '../src/relay-send-policy.ts';
import { makeRelayTyping } from '../src/relay-typing.ts';
import { whatsappRelaySender } from '../src/whatsapp-relay-send.ts';
import { fakeRelayDb, fixtureDb, fixtureMcpUrl, memoryRelayState } from './relay-db-fixture.ts';
import type { McpReply } from '../src/promptql-relay-mcp.ts';
const account = '+15550100200';
const alpha = { account, peer: '+15550100201', botId: '53d9038a-a851-44bb-b2d2-aae78e7707d5', revision: '976e193b-bbfc-4eb0-8e07-7f44122082cf', enabledAt: 1 };
const beta = { account, peer: '+15550100202', botId: '5bded0dc-258d-401b-9f82-49526e84d374', revision: 'd67554c4-65ed-4e7e-b53b-dd9c83fa7aa5', enabledAt: 1 };
const alphaJid = '1111@lid', betaJid = '15550100202@s.whatsapp.net';
const doc = '14cb096e-c719-4d23-9ac4-6690c3c5b655';
const missing = '15cb096e-c719-4d23-9ac4-6690c3c5b655';
const completed = (message: string): McpReply => ({ status: 'completed', message, artifacts: [] });
const ask = (cursor: string) => async (posting: () => void) => { posting(); return cursor; };
async function until(predicate: () => boolean | Promise<boolean>) {
  for (let n = 0; n < 120; n++) { if (await predicate()) return; await Bun.sleep(5); }
  throw new Error('Expected relay test transition did not occur');
}
function fixture(wait: (botId: string, cursor: string, signal: AbortSignal) => Promise<McpReply | undefined>, botFiles: unknown[] = [], session: Partial<Pick<Parameters<ReturnType<typeof makeRelayFeed>>[0], 'send' | 'typing'>> = {}) {
  let socket = new AbortController();
  const state = memoryRelayState();
  const claims = new Set<string>();
  const wires: unknown[][] = [], downloads: unknown[][] = [], logs: string[] = [], lookups: string[][] = [];
  let routes = [alpha, beta];
  let lease = new AbortController();
  let alphaPhone = alpha.peer;
  let uncertain = false;
  let hold: Promise<void> | undefined;
  let now = 0;
  const call: Parameters<typeof makeRelayArtifacts>[0] = async (name, args) => {
    downloads.push([name, args]);
    if (name === 'list_promptql_thread_artifact_metadata') return { called: true, result: { content: [], structuredContent: { artifacts: botFiles } } };
    return { called: true, result: { content: [{ type: 'text', text: 'fixture bytes' }] } };
  };
  const open = () => makeRelayFeed({ state, now: () => now, bindings: () => routes, log: line => logs.push(line), async transports(route) {
    const signal = lease.signal;
    return { signal,
      async current() { return !signal.aborted && routes.some(x => x.revision === route.revision); },
      async claim(key) {
        if (signal.aborted || !routes.some(x => x.revision === route.revision)) return undefined;
        if (claims.has(key)) return false;
        claims.add(key); return true;
      },
      wait: async (id, cursor, signal) => { lookups.push([id, cursor]); return wait(id, cursor, signal); },
      render: makeRelayArtifacts(call, route.botId, line => logs.push(line)) };
  } })({ account, signal: socket.signal, current: () => true,
    peerPhone: async address => address === alphaJid ? alphaPhone : address === betaJid ? beta.peer : undefined,
    typing: session.typing,
    send: session.send ?? (async (peer, phone, content, guard) => {
      expect(await guard()).toBe(true);
      wires.push([peer, phone, content.text, content.files.map(file => file.bytes.toString())]);
      await hold;
      if (uncertain) throw new Error('unknown');
      return { kind: 'sent' };
    }),
  });
  return { state, open, wires, downloads, logs, lookups, socket, reconnect() { socket.abort(); socket = new AbortController(); }, advance: () => { now += 5_000; },
    revoke() { routes = [beta]; }, rotate() { lease.abort(); lease = new AbortController(); },
    misroute() { alphaPhone = beta.peer; }, uncertain() { uncertain = true; }, holdSend(until: Promise<void>) { hold = until; } };
}

test('only completed MCP replies are forwarded, by saved cursor and DM, with exact cited artifact versions', async () => {
  let alphaWaits = 0;
  const f = fixture(async (id, cursor) => {
    if (id === beta.botId) { expect(cursor).toBe('8'); return completed('  beta answer\n\n\n  next paragraph  '); }
    expect(cursor).toBe('4');
    if (++alphaWaits === 1) return { status: 'analyzing', message: 'not a final answer', artifacts: [] };
    return { ...completed('alpha answer `<artifact identifier="literal" />` <artifact identifier="cited" /> <artifact identifier="missing" />'),
      artifacts: [{ identifier: 'cited', artifact_reference: { artifact_id: doc, version: 0 } },
        { identifier: 'missing', artifact_reference: { artifact_id: missing } },
        { identifier: 'uncited', artifact_reference: { artifact_id: missing, version: 3 } }] };
  });
  const one = f.open();
  await one.tick();
  expect(f.wires).toEqual([]);
  expect(await one.submit(alpha, alphaJid, async () => '4')).toBe(true);
  expect(await one.submit(alpha, alphaJid, ask('5'))).toBe(true);
  expect(await one.submit(beta, betaJid, async () => '8')).toBe(true);
  await one.tick();
  await until(() => f.wires.length === 1 && f.lookups.length === 2);
  const betaWire = [betaJid, beta.peer, '  beta answer\n\n\n  next paragraph  ', []];
  expect(f.wires[0]).toEqual(betaWire);
  const restarted = f.open();
  await restarted.tick();
  await until(async () => !await f.state.job(alpha.revision));
  expect(f.wires).toEqual([betaWire,
    [alphaJid, alpha.peer, 'alpha answer `<artifact identifier="literal" />`\n\n(1 attachment could not be sent.)', ['fixture bytes']]]);
  expect(f.downloads).toEqual([['list_promptql_thread_artifact_metadata', { thread_id: alpha.botId }], ['download_promptql_artifact', { artifact_id: doc, version: 0 }]]);
  expect(f.logs).toContain('DM relay left out a reply attachment (not_found).');
  f.socket.abort();
});

test('a cited file missing from the reply is found in the bot list, and a file saved twice uses its last version', async () => {
  const f = fixture(async () => ({ ...completed('**Graph:**\n\n<artifact type="file" identifier="graph" />\n\nDone. <artifact identifier="twice" />'),
    artifacts: [0, 1].map(version => ({ identifier: 'twice', artifact_reference: { artifact_id: missing, version } })) }),
  [{ identifier: null, artifact_id: missing, version: 9 }, { identifier: 'graph', artifact_id: doc, version: 2, size_bytes: 111_040 }]);
  const feed = f.open();
  await feed.submit(alpha, alphaJid, ask('4'));
  await feed.tick();
  await until(async () => !await f.state.job(alpha.revision));
  expect(f.wires).toEqual([[alphaJid, alpha.peer, '*Graph:*\n\nDone.', ['fixture bytes', 'fixture bytes']]]);
  expect(f.downloads).toEqual([['list_promptql_thread_artifact_metadata', { thread_id: alpha.botId }],
    ['download_promptql_artifact', { artifact_id: doc, version: 2 }], ['download_promptql_artifact', { artifact_id: missing, version: 1 }]]);
  f.socket.abort();
});

test('files of any type are sent, up to 8 files and 10 MiB per reply', async () => {
  const png = Buffer.from('png'), big = Buffer.alloc(6 * 1024 * 1024, 1);
  const file = (type: 'image' | 'audio', mimeType: string, bytes = png) => ({ type, mimeType, data: bytes.toString('base64') });
  const blob = (mimeType: string, bytes = png) => ({ type: 'resource', resource: { uri: 'artifact://fixture', mimeType, blob: bytes.toString('base64') } });
  const render = async (cited: Record<string, unknown>) => {
    const ids = Object.keys(cited), logs: string[] = [];
    const id = (n: number) => `14cb096e-c719-4d23-9ac4-${String(n).padStart(12, '0')}`;
    const post = await makeRelayArtifacts(async (_, args) => ({ called: true, result: CallToolResultSchema.parse({ content: [cited[ids[Number(String(args.artifact_id).slice(-12))] ?? '']] }) }),
      alpha.botId, line => logs.push(line))(ids.map(name => `<artifact identifier="${name}" />`).join('\n'),
      ids.map((identifier, n) => ({ identifier, artifact_reference: { artifact_id: id(n), version: 0 } })), new AbortController().signal);
    return { text: post.text, files: post.files.map(x => [x.fileName, x.mimeType, x.bytes.length]), logs };
  };
  expect(await render({ curves: file('image', 'image/png'), anim: file('image', 'image/gif'), 'clip.mp4': blob('video/mp4'), tones: file('audio', 'audio/mpeg'),
    notes: blob('application/pdf'), model: blob('model/stl'), 'part.stl': blob('model/stl') })).toEqual({ text: '', logs: [], files: [
    ['artifact-curves.png', 'image/png', 3], ['artifact-anim.gif', 'image/gif', 3], ['clip.mp4', 'video/mp4', 3], ['artifact-tones.mp3', 'audio/mpeg', 3],
    ['artifact-notes.pdf', 'application/pdf', 3], ['artifact-model.bin', 'model/stl', 3], ['part.stl', 'model/stl', 3]] });
  const large = await render({ one: blob('video/mp4', big), two: blob('video/mp4', big), three: file('image', 'image/png') });
  expect(large).toEqual({ text: '(1 attachment could not be sent.)', logs: ['DM relay left out a reply attachment (too_large).'],
    files: [['artifact-one.mp4', 'video/mp4', big.length], ['artifact-three.png', 'image/png', 3]] });
  const many = await render(Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`f${n}`, file('image', 'image/png')])));
  expect(many.files).toHaveLength(8);
  expect(many.text).toBe('(2 attachments could not be sent.)');
});

test('Markdown becomes WhatsApp formatting outside code', () => {
  for (const [markdown, sent] of [
    ['**Roots of ln(x) = tan(x)** and __more__', '*Roots of ln(x) = tan(x)* and *more*'],
    ['## **Result**\n* item\n- ***x***', '*Result*\n* item\n- *x*'],
    ['~~old~~ [docs](https://example.com/a) [https://example.com](https://example.com)', '~old~ docs (https://example.com/a) https://example.com'],
    ['**run `a**b**c`**\n```\n# **raw**\n```', '*run `a**b**c`*\n```\n# **raw**\n```'],
    ['2**3 and 4**5, a * b, snake__case__name, *kept*', '2**3 and 4**5, a * b, snake__case__name, *kept*'],
  ] as const) expect(whatsappText(markdown)).toBe(sent);
});

test('a question asked while a reply is pending goes out at once and both get one reply', async () => {
  for (const first of [completed('answer to the first only'), { status: 'server_cancelled', artifacts: [] } satisfies McpReply]) {
    for (const timing of ['asked', 'asking'] as const) {
      const waiting = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
      const receipt = Promise.withResolvers<string>();
      let waits = 0;
      const f = fixture(async () => {
        if (++waits > 1) return completed('answer to both');
        waiting.resolve();
        await finish.promise;
        return first;
      });
      const feed = f.open();
      await feed.submit(alpha, alphaJid, async () => '5');
      await feed.tick();
      await waiting.promise;
      let asked = false;
      const second = feed.submit(alpha, alphaJid, async posting => { posting(); asked = true; return receipt.promise; });
      await until(() => asked);
      if (timing === 'asked') { receipt.resolve('6'); await second; }
      finish.resolve();
      await Bun.sleep(15);
      receipt.resolve('6');
      expect(await second).toBe(true);
      expect(f.wires).toEqual([]);
      expect((await f.state.job(alpha.revision))?.eventId).toBe('5');
      f.advance();
      await feed.tick();
      await until(async () => !await f.state.job(alpha.revision));
      expect(f.lookups).toEqual([[alpha.botId, '5'], [alpha.botId, '5']]);
      expect(f.wires.map(wire => wire[2])).toEqual(['answer to both']);
      f.socket.abort();
    }
  }
});

test('a question asked while a reply is being sent goes out at once and gets its own reply', async () => {
  const release = Promise.withResolvers<void>();
  const f = fixture(async (_, cursor) => completed(`answer from ${cursor}`));
  f.holdSend(release.promise);
  const feed = f.open();
  await feed.submit(alpha, alphaJid, async () => '5');
  await feed.tick();
  await until(() => f.wires.length === 1);
  let asked = false;
  const second = feed.submit(alpha, alphaJid, async posting => { posting(); asked = true; return '6'; });
  await until(() => asked);
  release.resolve();
  expect(await second).toBe(true);
  expect((await f.state.job(alpha.revision))?.eventId).toBe('6');
  await until(async () => { await feed.tick(); return !await f.state.job(alpha.revision); });
  expect(f.wires.map(wire => wire[2])).toEqual(['answer from 5', 'answer from 6']);
  f.socket.abort();
});

test('a finished reply does not wait for a later question whose file is still downloading', async () => {
  const downloaded = Promise.withResolvers<void>();
  const f = fixture(async (_, cursor) => completed(`answer from ${cursor}`));
  const feed = f.open();
  await feed.submit(alpha, alphaJid, ask('5'));
  const second = feed.submit(alpha, alphaJid, async posting => { await downloaded.promise; return ask('6')(posting); });
  await feed.tick();
  await until(async () => !await f.state.job(alpha.revision));
  downloaded.resolve();
  expect(await second).toBe(true);
  await until(async () => { await feed.tick(); return !await f.state.job(alpha.revision); });
  expect(f.wires.map(wire => wire[2])).toEqual(['answer from 5', 'answer from 6']);
  f.socket.abort();
});

test('a question asked after a restart is answered even when the earlier reply had already been sent', async () => {
  const f = fixture(async (_, cursor) => completed(`answer from ${cursor}`));
  const feed = f.open();
  await feed.submit(alpha, alphaJid, ask('5'));
  await feed.tick();
  await until(async () => !await f.state.job(alpha.revision));
  // The gateway stopped after sending, before it could close the job.
  await f.state.enqueue(alpha.revision, '5', alphaJid);
  const restarted = f.open();
  await restarted.submit(alpha, alphaJid, ask('6'));
  await until(async () => { await restarted.tick(); return !await f.state.job(alpha.revision); });
  expect(f.wires.map(wire => wire[2])).toEqual(['answer from 5', 'answer from 6']);
  f.socket.abort();
});

test('when the first question expires, the latest one is still awaited', async () => {
  const f = fixture(async (_, cursor) => completed(`answer from ${cursor}`));
  const feed = f.open();
  await feed.submit(alpha, alphaJid, ask('5'));
  await feed.submit(alpha, alphaJid, ask('6'));
  (await f.state.job(alpha.revision))!.expired = true;
  await feed.tick();
  await until(async () => (await f.state.job(alpha.revision))?.eventId === '6');
  await until(async () => { await feed.tick(); return !await f.state.job(alpha.revision); });
  expect(f.wires.map(wire => wire[2])).toEqual(['answer from 6']);
  f.socket.abort();
});

test('a changed mapping, revocation or disconnect blocks a response in flight; rotation keeps the receipt', async () => {
  for (const change of ['misroute', 'revoke', 'disconnect', 'rotate'] as const) {
    const running = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    const waited = Promise.withResolvers<void>();
    let call = 0;
    const f = fixture(async () => {
      if (++call === 1) { running.resolve(); await finish.promise; }
      waited.resolve();
      return completed('guarded reply');
    });
    const feed = f.open();
    await feed.submit(alpha, alphaJid, async () => '5');
    await feed.tick();
    await running.promise;
    if (change === 'disconnect') f.socket.abort(); else f[change]();
    finish.resolve();
    await waited.promise;
    await Bun.sleep(15);
    expect(f.wires).toEqual([]);
    if (change === 'rotate') {
      await feed.tick();
      await until(async () => !await f.state.job(alpha.revision));
      expect(f.lookups).toEqual([[alpha.botId, '5'], [alpha.botId, '5']]);
      expect(f.wires).toHaveLength(1);
    }
    f.socket.abort();
  }
});

test('approval is never forwarded or granted; an uncertain send is not retried', async () => {
  let answer: McpReply = { status: 'waiting_approval', message: 'private approval payload', artifacts: [] };
  const f = fixture(async () => answer);
  const feed = f.open();
  f.uncertain();
  await feed.submit(alpha, alphaJid, async () => '5');
  await feed.tick();
  await until(() => f.lookups.length === 1);
  expect(f.wires).toEqual([]);
  expect(await f.state.job(alpha.revision)).toBeDefined();
  answer = completed('one attempt');
  const restarted = f.open();
  await restarted.tick();
  await until(async () => !await f.state.job(alpha.revision));
  await feed.tick();
  expect(f.wires).toHaveLength(1);
  expect(f.logs).toEqual(['DM relay send outcome unknown.']);
  f.socket.abort();
});

test('no typing while MCP is reading or waiting for approval; the ready reply types and waits first', async () => {
  const deferred = Promise.withResolvers<McpReply>();
  const events: string[] = [];
  const policy = makeRelaySendPolicy({ read: () => null, write: () => {} }, () => {});
  const send = whatsappRelaySender(policy, async () => alpha.peer, async () => { events.push('send'); return { key: { id: 'fixture' } }; });
  const typing = makeRelayTyping({ blocked: policy.blocked, show: async () => { events.push('typing'); }, wait: async () => { events.push('wait'); } });
  let reads = 0;
  const f = fixture(async () => ++reads === 1 ? deferred.promise : completed('Ready'), [], { send, typing });
  try {
    const feed = f.open();
    await feed.submit(alpha, alphaJid, ask('7'));
    await feed.tick();
    await until(() => reads === 1);
    expect(events).toEqual([]);
    deferred.resolve({ status: 'waiting_approval', artifacts: [] });
    for (let n = 0; n < 120 && reads === 1; n++) {
      f.advance();
      await feed.tick();
      if (reads === 1) await Bun.sleep(5);
    }
    expect(reads).toBe(2);
    await until(async () => !await f.state.job(alpha.revision));
    expect(events).toEqual(['typing', 'wait', 'send']);
  } finally { f.socket.abort(); }
});

// Typing that stays open until released, one entry per call.
function heldTyping(hold: (address: string) => boolean = () => true) {
  const calls: { address: string; release: () => void }[] = [];
  return { calls, async typing(address: string) {
    const { promise, resolve } = Promise.withResolvers<void>();
    calls.push({ address, release: resolve });
    if (hold(address)) await promise;
  } };
}

test('a reply to another DM goes out while the first one is still typing', async () => {
  const typed = heldTyping(address => address === alphaJid);
  const sent: string[] = [];
  let clock = 0;
  const policy = makeRelaySendPolicy({ read: () => null, write: () => {} }, () => {}, () => clock, async ms => { clock += ms; });
  const send = whatsappRelaySender(policy, async address => address === alphaJid ? alpha.peer : beta.peer,
    async address => { sent.push(address); return { key: { id: 'fixture' } }; });
  const f = fixture(async () => completed('Ready'), [], { send, typing: typed.typing });
  try {
    const feed = f.open();
    await feed.submit(alpha, alphaJid, ask('7'));
    await feed.submit(beta, betaJid, ask('8'));
    await feed.tick();
    await until(async () => !await f.state.job(beta.revision));
    expect(sent).toEqual([betaJid]);
    typed.calls.find(call => call.address === alphaJid)?.release();
    await until(async () => !await f.state.job(alpha.revision));
    expect(sent).toEqual([betaJid, alphaJid]);
  } finally { f.socket.abort(); }
});

test('a link lost while typing leaves the reply unclaimed, and it is sent once after reconnecting', async () => {
  const typed = heldTyping();
  const f = fixture(async () => completed('Ready'), [], { typing: typed.typing });
  const first = f.open();
  await first.submit(alpha, alphaJid, ask('7'));
  await first.tick();
  await until(() => typed.calls.length === 1);
  f.reconnect();
  typed.calls[0]?.release();
  await Bun.sleep(15);
  expect(f.wires).toEqual([]);
  expect(await f.state.job(alpha.revision)).toBeDefined();
  const second = f.open();
  await second.tick();
  await until(() => typed.calls.length === 2);
  typed.calls[1]?.release();
  await until(async () => !await f.state.job(alpha.revision));
  expect(f.wires).toHaveLength(1);
  f.reconnect();
});

test('a restart while typing still sends the reply, and only once', async () => {
  const typed = heldTyping();
  const f = fixture(async () => completed('Ready'), [], { typing: typed.typing });
  const stopped = f.open();
  await stopped.submit(alpha, alphaJid, ask('7'));
  await stopped.tick();
  await until(() => typed.calls.length === 1);
  // The stopped process never gets past typing. Only the saved receipt and claims carry over.
  const restarted = f.open();
  await restarted.tick();
  await until(() => typed.calls.length === 2);
  typed.calls[1]?.release();
  await until(async () => !await f.state.job(alpha.revision));
  expect(f.wires).toHaveLength(1);
  // Even if both overlapped, the claim allows one send.
  typed.calls[0]?.release();
  await Bun.sleep(15);
  expect(f.wires).toHaveLength(1);
  f.socket.abort();
});

test('a registration or recipient change while typing prevents sending', async () => {
  for (const change of ['revoke', 'misroute'] as const) {
    const typed = heldTyping();
    const f = fixture(async () => completed('Ready'), [], { typing: typed.typing });
    const feed = f.open();
    await feed.submit(alpha, alphaJid, ask('7'));
    await feed.tick();
    await until(() => typed.calls.length === 1);
    f[change]();
    typed.calls[0]?.release();
    await Bun.sleep(15);
    expect(f.wires).toEqual([]);
    f.socket.abort();
  }
});

test('normal runtime defaults off; configured relay requires the installed Supabase schema', async () => {
  expect(configuredRelay({}, () => {})).toBeUndefined();
  expect(() => configuredRelay({ RELAY_DATA_ENCRYPTION_KEY: 'invalid' }, () => {})).toThrow('Incomplete');
  const env = { ...fixtureDb, RELAY_DATA_ENCRYPTION_KEY: 'a'.repeat(64), RELAY_MCP_URL: fixtureMcpUrl };
  expect(() => configuredRelay({ ...env, RELAY_MCP_URL: undefined }, () => {})).toThrow('Incomplete');
  expect(() => configuredRelay({ ...env, RELAY_DATA_ENCRYPTION_KEY: undefined }, () => {})).toThrow('Incomplete');
  expect(() => configuredRelay({ ...env, RELAY_MCP_URL: 'not a url' }, () => {})).toThrow('Incomplete');
  for (const RELAY_MCP_URL of ['https://promptql.fixture.private-ddn.hasura.app/mcp-server/mcp?project-name=fixture',
    'https://example.test/mcp', 'http://example.test:8080/mcp?project-name=fixture&other=1']) {
    const accepted = configuredRelay({ ...env, RELAY_MCP_URL }, () => {});
    expect(accepted).toBeDefined();
    accepted?.close();
  }
  const db = fakeRelayDb();
  expect(() => configuredRelay({ ...env, API_ACCESS_TOKEN: env.RELAY_DATA_ENCRYPTION_KEY }, () => {})).toThrow('own key');
  const relay = configuredRelay(env, () => {}, { databaseFetch: db.databaseFetch });
  db.outage.add('version');
  await expect(relay!.ready()).rejects.toThrow('Apply the relay migration at install time');
  db.outage.clear();
  await relay!.ready();
  expect(await relay?.registrations.list()).toEqual([]);
  relay?.close();
});
