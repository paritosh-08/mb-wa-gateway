import { expect, test } from 'bun:test';
import { z } from 'zod';
import { configuredRelay } from '../src/relay-runtime.ts';
import { makeRelayRegistration } from '../src/relay-registration.ts';
import { gatewayHandler } from '../src/gateway-api.ts';
import { makeRelayDatabase } from '../src/relay-state.ts';
import { fakeRelayDb, fixtureDb, fixtureMcpUrl } from './relay-db-fixture.ts';

const adminToken = 'test_gateway_token_not_a_real_secret_01';
const account = '+15550100300';
const alpha = { account, peer: '+15550100301', botId: '53d9038a-a851-44bb-b2d2-aae78e7707d5',
  serviceAccountId: '491ec427-1b0a-4b7a-be03-3114c7bb6dd1', mcpToken: 'pql_ut_' + 'a'.repeat(43) };
const beta = { account, peer: '+15550100302', botId: '5bded0dc-258d-401b-9f82-49526e84d374',
  serviceAccountId: '0beed84b-d6bb-468d-b32b-5f383f76c887', mcpToken: 'pql_ut_' + 'b'.repeat(43) };
const next = 'pql_ut_' + 'c'.repeat(43);
const denied = 'pql_ut_' + 'd'.repeat(43);
const key = 'ad'.repeat(32);
const base = '/api/v1/relay/dms';
const setupPath = '/api/v1/relay/setup';
const otherUrl = 'https://promptql.some-plane.pro.hasura.io/mcp-server/mcp?project-name=alternate';
const stamp = (Date.now() + 2_000) / 1_000;
const authorization = `Bearer ${adminToken}`;
const wireSchema = z.object({ method: z.string(), id: z.number().optional(), params: z.unknown() });
const toolCall = z.object({ name: z.string(), arguments: z.object({ thread_id: z.string(), query: z.string().optional(), thread_event_id: z.string().optional() }) });
const post = (id: string, peer: string, text: string, messageTimestamp: number) => ({ key: { remoteJid: `${peer.slice(1)}@s.whatsapp.net`, id, fromMe: false }, message: { conversation: text }, messageTimestamp });

test('the authenticated relay API checks scoped bot access over MCP, persists encrypted PATs, and routes each DM on its own identity', async () => {
  const db = fakeRelayDb();
  const users = new Map([[alpha.mcpToken, alpha], [beta.mcpToken, beta], [next, alpha], [denied, alpha]]);
  const calls: string[][] = [];
  const messages: string[][] = [];
  const identityStarted = Promise.withResolvers<void>(), identityRelease = Promise.withResolvers<void>();
  let connected = true, blockIdentity = false;
  const origin = 'http://127.0.0.1:3100';
  const settings = { ...fixtureDb, API_ACCESS_TOKEN: adminToken, RELAY_DATA_ENCRYPTION_KEY: key, RELAY_MCP_URL: fixtureMcpUrl };
  const network: NonNullable<Parameters<typeof configuredRelay>[2]> = {
    databaseFetch: db.databaseFetch,
    async mcpFetch(url, req) {
      expect(String(url)).toBe(fixtureMcpUrl);
      const pat = new Headers(req?.headers).get('authorization')?.slice(4) ?? '';
      const owner = users.get(pat);
      if (!owner) return new Response(null, { status: 401 });
      if (req?.method !== 'POST') return new Response(null, { status: 405 });
      const rpc = wireSchema.parse(JSON.parse(String(req.body)));
      const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: rpc.id, result });
      switch (rpc.method) {
        case 'initialize': return ok({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } });
        case 'notifications/initialized': return new Response(null, { status: 202 });
        case 'tools/call': {
          const tool = toolCall.parse(rpc.params);
          calls.push([pat, tool.name]);
          if (tool.arguments.thread_id !== owner.botId || pat === denied) return ok({ content: [], isError: true });
          if (tool.name === 'get_promptql_thread_detail') {
            expect(tool.arguments.thread_event_id).toBe('9223372036854775807');
            if (blockIdentity) { identityStarted.resolve(); await identityRelease.promise; }
            return ok({ content: [], structuredContent: { project_name: 'fixture', interactions: [], artifacts: [] } });
          }
          expect(tool.name).toBe('ask_promptql');
          messages.push([pat, tool.arguments.thread_id, z.string().parse(tool.arguments.query)]);
          return ok({ content: [], structuredContent: { status: 'success', thread_id: owner.botId, thread_event_id: '4' } });
        }
        default: throw new Error('unexpected write');
      }
    },
  };
  let relay = configuredRelay(settings, () => {}, network)!;
  const recorder = { relayLink: (value: string) => value === account && connected ? () => connected : undefined, status: () => { throw new Error('unused'); }, async link() {}, async unlink() {}, async older() {} };
  const request = (path: string, body?: unknown, token = authorization) => new Request(`${origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: token, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const doRequest = (path: string, body?: unknown, token?: string) => gatewayHandler({ recorder, token: adminToken, storageWritable: async () => true, relay: relay.registrations })(request(path, body, token), 3100);
  const link = new AbortController();
  try {
    expect((await doRequest(setupPath)).status).toBe(404);
    expect((await doRequest(setupPath, { mcpUrl: otherUrl })).status).toBe(404);
    expect((await doRequest(`${base}/enable`, alpha, '')).status).toBe(401);
    expect(calls).toEqual([]);
    const mismatched = await doRequest(`${base}/enable`, { ...alpha, account: '+15550100999' });
    expect(mismatched.status).toBe(409);
    expect(await mismatched.text()).toContain('relay_account_not_linked');
    connected = false;
    expect((await doRequest(`${base}/enable`, alpha)).status).toBe(409);
    connected = true;
    expect(calls).toEqual([]);
    for (const peer of ['1001@g.us', '1001@lid', '15550100301@s.whatsapp.net', '1 555 010 0301', '005550100301']) {
      expect((await doRequest(`${base}/enable`, { ...alpha, peer })).status).toBe(422);
    }
    expect((await doRequest(`${base}/enable`, { ...alpha, account: '15550100300@s.whatsapp.net' })).status).toBe(422);
    blockIdentity = true;
    const pending = doRequest(`${base}/enable`, alpha);
    await identityStarted.promise;
    connected = false;
    identityRelease.resolve();
    expect((await pending).status).toBe(409);
    expect(await (await doRequest(base)).json()).toEqual({ dms: [] });
    blockIdentity = false;
    connected = true;
    expect((await doRequest(`${base}/enable`, { ...alpha, mcpToken: denied })).status).toBe(422);
    expect((await doRequest(`${base}/enable`, { ...alpha, mcpToken: beta.mcpToken })).status).toBe(422);
    for (const input of [{ ...alpha, account: alpha.account.slice(1), peer: alpha.peer.slice(1) }, beta]) {
      const response = await doRequest(`${base}/enable`, input);
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain(input.mcpToken);
    }
    expect((await doRequest(`${base}/enable`, { ...alpha, peer: '+15550100303' })).status).toBe(409);
    expect((await doRequest(`${base}/enable`, { ...alpha, mcpToken: next })).status).toBe(409);
    expect((await doRequest(base)).headers.get('cache-control')).toBe('no-store');
    const active = await (await doRequest(base)).text();
    expect(active).toContain(alpha.serviceAccountId);
    for (const phone of [account, alpha.peer, beta.peer]) expect(active).toContain(`"${phone}"`);
    expect(active).not.toMatch(/@(?:lid|s\.whatsapp\.net)/);
    expect(active).not.toContain(alpha.mcpToken);
    expect(active).not.toContain(beta.mcpToken);
    for (const credential of db.secretRows()) expect(credential.ciphertext).toMatch(/^[a-f0-9]{156}$/);
    expect(JSON.stringify(db.secretRows())).not.toContain(alpha.mcpToken);
    expect(JSON.stringify(db.secretRows())).not.toContain(beta.mcpToken);
    db.outage.add('list');
    expect((await doRequest(base)).status).toBe(503);
    db.outage.clear();
    relay.close();
    relay = configuredRelay(settings, () => {}, network)!;
    expect(await (await doRequest(base)).text()).toBe(active);
    const wrong = configuredRelay({ ...settings, RELAY_MCP_URL: otherUrl }, () => {}, network)!;
    const validated = calls.length;
    await expect(wrong.ready()).rejects.toThrow('RELAY_MCP_URL does not match');
    expect((await wrong.registrations.rotate({ account, peer: alpha.peer, mcpToken: next })).kind).toBe('endpoint_mismatch');
    expect((await wrong.registrations.enable({ ...alpha, mcpToken: next }, () => true)).kind).toBe('endpoint_mismatch');
    const wrongFeed = wrong.feed({ account, signal: link.signal, current: () => true, peerPhone: async () => alpha.peer, async send() { throw new Error('must not send'); } });
    expect(await wrong.ingress({ account, current: () => true, signal: link.signal, submit: wrongFeed.submit, download: async () => { throw new Error('no media fixture required'); },
      event: { type: 'notify', messages: [post('wrong-plane', alpha.peer, 'must not send', Math.ceil(stamp))] } })).toEqual([]);
    expect(calls).toHaveLength(validated);
    wrong.close();
    expect((await doRequest(`${base}/credential/rotate`, { account, peer: alpha.peer, mcpToken: beta.mcpToken })).status).toBe(422);
    expect((await doRequest(`${base}/credential/rotate`, { account, peer: alpha.peer, mcpToken: next })).status).toBe(200);
    const nowBucket = Math.ceil(stamp);
    await Bun.sleep(Math.max(0, nowBucket * 1_000 - Date.now() + 15));
    const feed = relay.feed({ account, signal: link.signal, current: () => true, peerPhone: async jid => jid.endsWith('@s.whatsapp.net') ? `+${jid.split('@')[0]}` : undefined, async send() { throw new Error('no WhatsApp fixture required'); } });
    const push = (...rows: ReturnType<typeof post>[]) => relay.ingress({ account, current: () => true, signal: link.signal, submit: feed.submit, download: async () => { throw new Error('no media fixture required'); },
      event: { type: 'notify', messages: rows } });
    expect(await push(post('same', alpha.peer, 'alpha message', nowBucket), post('same', beta.peer, 'beta message', nowBucket))).toEqual(['posted', 'posted']);
    expect(messages.sort()).toEqual([[beta.mcpToken, beta.botId, 'beta message'], [next, alpha.botId, 'alpha message']].sort());
    expect(await (await doRequest(`${base}/disable`, { account, peer: alpha.peer })).json()).toEqual({ disabled: true });
    expect((await doRequest(`${base}/credential/rotate`, { account, peer: alpha.peer, mcpToken: next })).status).toBe(404);
    const betaRoute = db.secretRows().find(row => row.peer === beta.peer)!;
    await makeRelayDatabase({ url: fixtureDb.SUPABASE_URL, key: fixtureDb.SUPABASE_SECRET_KEY }, db.databaseFetch).complete(betaRoute.revision, '4');
    expect(await push(post('next-a', alpha.peer, 'must not send', nowBucket), post('next-b', beta.peer, 'beta still enabled', nowBucket))).toEqual(['posted']);
    expect(messages.at(-1)).toEqual([beta.mcpToken, beta.botId, 'beta still enabled']);
    const count = messages.length;
    await makeRelayDatabase({ url: fixtureDb.SUPABASE_URL, key: fixtureDb.SUPABASE_SECRET_KEY }, db.databaseFetch).complete(betaRoute.revision, '4');
    db.outage.add('claim');
    expect(await push(post('outage', beta.peer, 'must not send', nowBucket))).toEqual(['claim-failed']);
    expect(messages).toHaveLength(count);
    await doRequest(`${base}/disable`, { account, peer: beta.peer });
  } finally { link.abort(); relay.close(); }
}, 8_000);

test('disable cancels an in-flight enable; rotation invalidates the old lease but preserves the registration', async () => {
  const fixture = fakeRelayDb();
  const db = makeRelayDatabase({ url: fixtureDb.SUPABASE_URL, key: fixtureDb.SUPABASE_SECRET_KEY }, fixture.databaseFetch);
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<boolean>();
  let block = true;
  const registry = makeRelayRegistration(db, Buffer.from(key, 'hex'), { endpoint: fixtureMcpUrl, async validate() {
    if (block) { started.resolve(); return finish.promise; }
    return true;
  } });
  try {
    const enabling = registry.enable(alpha, () => true);
    await started.promise;
    expect(await registry.disable(alpha)).toBe(false);
    finish.resolve(true);
    expect(await enabling).toEqual({ kind: 'superseded' });
    expect(await registry.routes()).toEqual([]);
    block = false;
    expect((await registry.enable(alpha, () => true)).kind).toBe('enabled');
    const old = (await registry.routes())[0]!;
    const lease = await registry.credential(old);
    expect(lease?.token).toBe(alpha.mcpToken);
    expect((await registry.rotate({ account, peer: alpha.peer, mcpToken: next })).kind).toBe('enabled');
    expect(lease?.signal.aborted).toBe(true);
    expect((await registry.routes())[0]).toEqual(old);
    expect((await registry.credential(old))?.token).toBe(next);
    expect(await registry.disable(alpha)).toBe(true);
    expect(await registry.routes()).toEqual([]);
  } finally { registry.close(); }
});


test('two deployments configured for different endpoints cannot interleave registrations', async () => {
  const fake = fakeRelayDb();
  const db = makeRelayDatabase({ url: fixtureDb.SUPABASE_URL, key: fixtureDb.SUPABASE_SECRET_KEY }, fake.databaseFetch);
  const began = Promise.withResolvers<void>(), release = Promise.withResolvers<boolean>();
  const first = makeRelayRegistration(db, Buffer.from(key, 'hex'), { endpoint: fixtureMcpUrl, async validate() {
    began.resolve();
    return release.promise;
  } });
  const second = makeRelayRegistration(db, Buffer.from(key, 'hex'), { endpoint: otherUrl, async validate() { return true; } });
  try {
    const call = first.enable(alpha, () => true);
    await began.promise;
    expect((await second.enable(beta, () => true)).kind).toBe('enabled');
    release.resolve(true);
    expect(await call).toEqual({ kind: 'endpoint_mismatch' });
    expect(await first.routes()).toEqual([]);
    expect(fake.secretRows().map(row => row.mcpUrl)).toEqual([otherUrl]);
  } finally { release.resolve(false); first.close(); second.close(); }
});
