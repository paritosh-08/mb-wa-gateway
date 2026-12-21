import { expect, test } from 'bun:test';
import { makeRelayFeed } from '../src/relay-feed.ts';
import { makeRelayArtifacts } from '../src/relay-artifacts.ts';
import { configuredRelay } from '../src/relay-runtime.ts';
import { fakeRelayDb, fixtureDb, fixtureMcpUrl, memoryRelayState } from './relay-db-fixture.ts';
import type { McpReply } from '../src/promptql-relay-mcp.ts';
const account = '+15550100200';
const alpha = { account, peer: '+15550100201', botId: '53d9038a-a851-44bb-b2d2-aae78e7707d5', revision: '976e193b-bbfc-4eb0-8e07-7f44122082cf', enabledAt: 1 };
const beta = { account, peer: '+15550100202', botId: '5bded0dc-258d-401b-9f82-49526e84d374', revision: 'd67554c4-65ed-4e7e-b53b-dd9c83fa7aa5', enabledAt: 1 };
const alphaJid = '1111@lid', betaJid = '15550100202@s.whatsapp.net';
const doc = '14cb096e-c719-4d23-9ac4-6690c3c5b655';
const missing = '15cb096e-c719-4d23-9ac4-6690c3c5b655';
const completed = (message: string): McpReply => ({ status: 'completed', message, artifacts: [] });
async function until(predicate: () => boolean | Promise<boolean>) {
  for (let n = 0; n < 120; n++) { if (await predicate()) return; await Bun.sleep(5); }
  throw new Error('Expected relay test transition did not occur');
}
function fixture(wait: (botId: string, cursor: string, signal: AbortSignal) => Promise<McpReply | undefined>) {
  const socket = new AbortController();
  const state = memoryRelayState();
  const claims = new Set<string>();
  const wires: unknown[][] = [], downloads: unknown[][] = [], logs: string[] = [], lookups: string[][] = [];
  let routes = [alpha, beta];
  let lease = new AbortController();
  let alphaPhone = alpha.peer;
  let uncertain = false;
  const render = makeRelayArtifacts(async (name, args) => {
    downloads.push([name, args]);
    return { called: true, result: { content: [{ type: 'text', text: 'fixture bytes' }] } };
  });
  const open = () => makeRelayFeed({ state, bindings: () => routes, log: line => logs.push(line), async transports(route) {
    const signal = lease.signal;
    return { signal,
      async current() { return !signal.aborted && routes.some(x => x.revision === route.revision); },
      async claim(key) {
        if (signal.aborted || !routes.some(x => x.revision === route.revision)) return undefined;
        if (claims.has(key)) return false;
        claims.add(key); return true;
      },
      wait: async (id, cursor, signal) => { lookups.push([id, cursor]); return wait(id, cursor, signal); }, render };
  } })({ account, signal: socket.signal, current: () => true,
    peerPhone: async address => address === alphaJid ? alphaPhone : address === betaJid ? beta.peer : undefined,
    async send(peer, phone, content, guard) {
      expect(await guard()).toBe(true);
      wires.push([peer, phone, content.text, content.files.map(file => file.bytes.toString())]);
      if (uncertain) throw new Error('unknown');
      return { kind: 'sent' };
    },
  });
  return { state, open, wires, downloads, logs, lookups, socket, revoke() { routes = [beta]; }, rotate() { lease.abort(); lease = new AbortController(); },
    misroute() { alphaPhone = beta.peer; }, uncertain() { uncertain = true; } };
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
  expect(await one.submit(alpha, alphaJid, async () => { throw new Error('overlapped ask'); })).toBe(false);
  expect(await one.submit(beta, betaJid, async () => '8')).toBe(true);
  await one.tick();
  await until(() => f.wires.length === 1 && f.lookups.length === 2);
  const betaWire = [betaJid, beta.peer, '  beta answer\n\n\n  next paragraph  ', []];
  expect(f.wires[0]).toEqual(betaWire);
  const restarted = f.open();
  await restarted.tick();
  await until(async () => !await f.state.job(alpha.revision));
  expect(f.wires).toEqual([betaWire,
    [alphaJid, alpha.peer, 'alpha answer `<artifact identifier="literal" />`  \n\n(1 attachment could not be sent.)', ['fixture bytes']]]);
  expect(f.downloads).toEqual([['download_promptql_artifact', { artifact_id: doc, version: 0 }]]);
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

test('normal runtime defaults off; configured relay requires the installed Supabase schema', async () => {
  expect(configuredRelay({}, () => {})).toBeUndefined();
  expect(() => configuredRelay({ RELAY_DATA_ENCRYPTION_KEY: 'invalid' }, () => {})).toThrow('Incomplete');
  const env = { ...fixtureDb, RELAY_DATA_ENCRYPTION_KEY: 'a'.repeat(64), RELAY_MCP_URL: fixtureMcpUrl };
  expect(() => configuredRelay({ ...env, RELAY_MCP_URL: undefined }, () => {})).toThrow('Incomplete');
  expect(() => configuredRelay({ ...env, RELAY_DATA_ENCRYPTION_KEY: undefined }, () => {})).toThrow('Incomplete');
  for (const RELAY_MCP_URL of ['https://example.test/mcp?project-name=fixture', fixtureMcpUrl.replace('https:', 'http:'),
    fixtureMcpUrl + '&token=not-allowed', fixtureMcpUrl + '#fragment', 'https://data.prompt.ql.app/']) {
    expect(() => configuredRelay({ ...env, RELAY_MCP_URL }, () => {})).toThrow('Incomplete');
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
