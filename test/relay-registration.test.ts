import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { configuredRelay } from '../src/relay-runtime.ts';
import { makeRelayRegistration } from '../src/relay-registration.ts';
import { gatewayHandler } from '../src/gateway-api.ts';

const adminToken = 'test_gateway_token_not_a_real_secret_01';
const account = '+15550100300';
const alpha = { account, peer: '+15550100301', botId: '53d9038a-a851-44bb-b2d2-aae78e7707d5',
  serviceAccountId: '491ec427-1b0a-4b7a-be03-3114c7bb6dd1', mcpToken: 'pql_ut_' + 'a'.repeat(43) };
const beta = { account, peer: '+15550100302', botId: '5bded0dc-258d-401b-9f82-49526e84d374',
  serviceAccountId: '0beed84b-d6bb-468d-b32b-5f383f76c887', mcpToken: 'pql_ut_' + 'b'.repeat(43) };
const next = 'pql_ut_' + 'c'.repeat(43);
const denied = 'pql_ut_' + 'd'.repeat(43);
const project = '1da2cd6a-7ee4-44f9-b525-feacd28ca592';
const key = 'ad'.repeat(32);
const base = '/api/v1/relay/dms';
const stamp = (Date.now() + 2_000) / 1_000;
const authorization = `Bearer ${adminToken}`;
const inputSchema = z.object({ query: z.string(), variables: z.record(z.string(), z.unknown()) });
const wireSchema = z.object({ method: z.string(), id: z.number().optional(), params: z.unknown() });
const toolCall = z.object({ name: z.string(), arguments: z.object({ thread_id: z.string(), query: z.string() }) });
const post = (id: string, peer: string, text: string, messageTimestamp: number) => ({ key: { remoteJid: `${peer.slice(1)}@s.whatsapp.net`, id, fromMe: false }, message: { conversation: text }, messageTimestamp });

test('the authenticated relay API verifies ownership and scope, persists encrypted PATs, and routes each DM on its own identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-relay-api-'));
  const users = new Map([[alpha.mcpToken, alpha], [beta.mcpToken, beta], [next, alpha], [denied, alpha]]);
  const calls: string[][] = [];
  const messages: string[][] = [];
  const identityStarted = Promise.withResolvers<void>(), identityRelease = Promise.withResolvers<void>();
  let connected = true, blockIdentity = false;
  const origin = 'http://127.0.0.1:3100';
  const settings = { API_ACCESS_TOKEN: adminToken, RELAY_CLAIMS_DIR: dir, RELAY_DATA_ENCRYPTION_KEY: key,
    RELAY_GRAPHQL_URL: 'https://test.invalid/v1/graphql', RELAY_MCP_URL: 'https://test.invalid/mcp?project-name=fixture', RELAY_PROJECT_ID: project };
  const network: NonNullable<Parameters<typeof configuredRelay>[2]> = {
    async graphFetch(url, req) {
      expect(url.href).toBe(settings.RELAY_GRAPHQL_URL);
      expect(req.redirect).toBe('error');
      const headers = new Headers(req.headers);
      expect(headers.get('x-hasura-role')).toBe('user');
      expect(headers.get('x-ddn-project-id')).toBe(project);
      const pat = headers.get('authorization')?.slice(4) ?? '';
      const owner = users.get(pat);
      if (!owner) return new Response(null, { status: 401 });
      const { query, variables } = inputSchema.parse(JSON.parse(String(req.body)));
      const op = query.split(' ')[1]?.split('(')[0];
      const id = owner.botId;
      if (op === 'RelayIdentity') {
        expect(variables.prefix).toBe(pat.slice(0, 11));
        calls.push([pat, 'identity']);
        if (blockIdentity) { identityStarted.resolve(); await identityRelease.promise; }
        return Response.json({ data: { user_tokens: [{ user_id: owner.serviceAccountId,
          scope: [{ type: pat === denied ? 'unrestricted' : 'mcp' }], user: { is_bot: true, is_active: true } }] } });
      }
      if (variables.id !== id) return Response.json({ data: { threads_v2_by_pk: null } });
      calls.push([pat, op ?? '']);
      switch (op) {
        case 'RelayBoundary': return Response.json({ data: { threads_v2_by_pk: { thread_id: id, room_id: null, visibility: 'PRIVATE', agent_version: 'hydra', deleted_at: null } } });
        case 'RelayNewest': return Response.json({ data: { thread_events: [] } });
        case 'RelaySource': return Response.json({ data: { thread_events: [] } });
        default: throw new Error('unexpected read');
      }
    },
    async mcpFetch(url, req) {
      expect(String(url)).toBe(settings.RELAY_MCP_URL);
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
          expect(tool.name).toBe('ask_promptql');
          expect(tool.arguments.thread_id).toBe(owner.botId);
          messages.push([pat, tool.arguments.thread_id, tool.arguments.query]);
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
  const doRequest = (path: string, body?: unknown, token?: string) => gatewayHandler({ recorder, token: adminToken, relay: relay.registrations })(request(path, body, token), 3100);
  const link = new AbortController();
  try {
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
    expect((await doRequest(`${base}/enable`, { ...alpha, serviceAccountId: beta.serviceAccountId })).status).toBe(422);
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
    const raw = readFileSync(join(dir, 'relay.sqlite3'));
    expect(raw.includes(Buffer.from(alpha.mcpToken))).toBe(false);
    expect(raw.includes(Buffer.from(beta.mcpToken))).toBe(false);
    relay.close();
    relay = configuredRelay(settings, () => {}, network)!;
    expect(await (await doRequest(base)).text()).toBe(active);
    expect((await doRequest(`${base}/credential/rotate`, { account, peer: alpha.peer, mcpToken: beta.mcpToken })).status).toBe(422);
    expect((await doRequest(`${base}/credential/rotate`, { account, peer: alpha.peer, mcpToken: next })).status).toBe(200);
    const nowBucket = Math.ceil(stamp);
    await Bun.sleep(Math.max(0, nowBucket * 1_000 - Date.now() + 15));
    const feed = relay.feed({ account, signal: link.signal, current: () => true, peerPhone: async jid => jid.endsWith('@s.whatsapp.net') ? `+${jid.split('@')[0]}` : undefined, async send() { throw new Error('no WhatsApp fixture required'); } });
    const push = (...rows: ReturnType<typeof post>[]) => relay.ingress({ account, current: () => true, signal: link.signal, submit: feed.submit,
      event: { type: 'notify', messages: rows } });
    expect(await push(post('same', alpha.peer, 'alpha message', nowBucket), post('same', beta.peer, 'beta message', nowBucket))).toEqual(['posted', 'posted']);
    expect(messages.sort()).toEqual([[beta.mcpToken, beta.botId, 'beta message'], [next, alpha.botId, 'alpha message']].sort());
    expect(await (await doRequest(`${base}/disable`, { account, peer: alpha.peer })).json()).toEqual({ disabled: true });
    expect((await doRequest(`${base}/credential/rotate`, { account, peer: alpha.peer, mcpToken: next })).status).toBe(404);
    expect(await push(post('next-a', alpha.peer, 'must not send', nowBucket), post('next-b', beta.peer, 'beta still enabled', nowBucket))).toEqual(['posted']);
    expect(messages.at(-1)).toEqual([beta.mcpToken, beta.botId, 'beta still enabled']);
  } finally { link.abort(); relay.close(); rmSync(dir, { recursive: true, force: true }); }
}, 8_000);

test('disable cancels an in-flight enable; rotation invalidates the old lease but preserves the registration', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-relay-cancel-'));
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<boolean>();
  let block = true;
  const registry = makeRelayRegistration(dir, Buffer.from(key, 'hex'), { async validate() {
    if (block) { started.resolve(); return finish.promise; }
    return true;
  } });
  try {
    const enabling = registry.enable(alpha, () => true);
    await started.promise;
    expect(registry.disable(alpha)).toBe(false);
    finish.resolve(true);
    expect(await enabling).toEqual({ kind: 'superseded' });
    expect(registry.routes()).toEqual([]);
    block = false;
    expect((await registry.enable(alpha, () => true)).kind).toBe('enabled');
    const old = registry.routes()[0]!;
    const lease = registry.credential(old);
    expect(lease?.token).toBe(alpha.mcpToken);
    expect((await registry.rotate({ account, peer: alpha.peer, mcpToken: next })).kind).toBe('enabled');
    expect(lease?.signal.aborted).toBe(true);
    expect(registry.routes()[0]).toEqual(old);
    expect(registry.credential(old)?.token).toBe(next);
    expect(registry.disable(alpha)).toBe(true);
    expect(registry.routes()).toEqual([]);
  } finally { registry.close(); rmSync(dir, { recursive: true, force: true }); }
});
