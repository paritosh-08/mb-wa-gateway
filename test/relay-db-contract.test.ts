import { expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { makeRelayDatabase } from '../src/relay-state.ts';
import { makeRelayRegistration } from '../src/relay-registration.ts';

const adapterTest = process.env.RELAY_DB_CONTRACT_TEST === '1' ? test : test.skip;
const key = Buffer.from('79'.repeat(32), 'hex');
const alpha = { account: '+15550100300', peer: '+15550100301', botId: '53d9038a-a851-44bb-b2d2-aae78e7707d5',
  serviceAccountId: '491ec427-1b0a-4b7a-be03-3114c7bb6dd1', mcpToken: 'pql_ut_' + 'a'.repeat(43) };
function auth(role: string) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ role })}`;
  return `Bearer ${body}.${createHmac('sha256', 'relay-local-test-signing-key-not-for-deployment').update(body).digest('base64url')}`;
}
const endpoint = 'http://rest:3000';
const db = makeRelayDatabase({ url: endpoint, key: 'sb_secret_test_only' }, (url, request) => {
  const headers = new Headers(request.headers);
  headers.delete('apikey');
  headers.set('authorization', auth('service_role'));
  return fetch(new URL(url.pathname.replace(/^\/rest\/v1/, ''), endpoint), { ...request, headers });
});

adapterTest('Supabase relay contract: restricted roles, encrypted PAT, restart, rotation and atomic claims', async () => {
  for (let i = 0; i < 60; i++) {
    try { await db.ready(); break; }
    catch (error) { if (i === 59) throw error; await Bun.sleep(100); }
  }
  for (const role of ['anon', 'authenticated']) {
    const headers = { 'Content-Type': 'application/json', ...(role === 'authenticated' ? { authorization: auth(role) } : {}) };
    for (const path of ['version', 'list', 'get', 'claim']) {
      const body = path === 'get' ? { p_account: alpha.account, p_peer: alpha.peer } :
        path === 'claim' ? { p_revision: alpha.botId, p_digest: 'a'.repeat(64), p_key: 'b'.repeat(64) } : {};
      expect((await fetch(`${endpoint}/rpc/wa_relay_v1_${path}`, { headers, method: 'POST', body: JSON.stringify(body) })).ok).toBe(false);
    }
    expect((await fetch(`${endpoint}/dms`, { headers: { ...headers, 'Accept-Profile': 'wa_relay_private' } })).ok).toBe(false);
  }
  const mcpUrl = 'https://data.prompt.ql.app/promptql/mcp-server/mcp?project-name=fixture';
  const alternate = 'https://promptql.test-plane.pro.hasura.io/mcp-server/mcp?project-name=alternate';
  const registration = (endpoint = mcpUrl) => makeRelayRegistration(db, key, { endpoint, async validate() { return true; } });
  const first = registration();
  expect(await first.list()).toEqual([]);
  expect((await first.enable(alpha, () => true)).kind).toBe('enabled');
  const saved = await db.get(alpha.account, alpha.peer);
  expect(saved?.ciphertext).toMatch(/^[a-f0-9]{156}$/);
  expect(saved?.mcpUrl).toBe(mcpUrl);
  expect(await db.save({ ...saved!, mcpUrl: alternate }, saved!.digest)).toBe('endpoint_mismatch');
  expect(JSON.stringify(saved)).not.toContain(alpha.mcpToken);
  const route = (await first.routes())[0]!;
  expect(await db.enqueue(route.revision, '36', '1111@lid')).toBe(true);
  expect(await db.enqueue(route.revision, '37', '1111@lid')).toBe(false);
  const claim = 'fa'.repeat(32);
  expect((await Promise.all([db.claim(route.revision, saved!.digest, claim), db.claim(route.revision, saved!.digest, claim)])).sort()).toEqual(['claimed', 'duplicate']);
  first.close();
  const restored = registration();
  expect((await restored.credential(route))?.token).toBe(alpha.mcpToken);
  const wrong = registration(alternate);
  expect(await wrong.routes()).toEqual([]);
  expect(await wrong.credential(route)).toBeUndefined();
  expect((await wrong.enable(alpha, () => true)).kind).toBe('endpoint_mismatch');
  expect(await db.job(route.revision)).toEqual({ eventId: '36', address: '1111@lid', expired: false });
  expect((await restored.rotate({ account: alpha.account, peer: alpha.peer, mcpToken: 'pql_ut_' + 'b'.repeat(43) })).kind).toBe('enabled');
  expect(await restored.routes()).toEqual([route]);
  expect(await db.claim(route.revision, saved!.digest, '45'.repeat(32))).toBe('inactive');
  expect(await (await restored.credential(route))?.claim(claim)).toBe(false);
  expect(await db.complete(route.revision, '37')).toBe(false);
  expect(await restored.disable(alpha)).toBe(true);
  expect(await db.job(route.revision)).toBeUndefined();
  expect(await db.get(alpha.account, alpha.peer)).toBeUndefined();
  expect(await db.claim(route.revision, saved!.digest, '76'.repeat(32))).toBe('inactive');
  expect((await wrong.enable(alpha, () => true)).kind).toBe('enabled');
  expect(await wrong.disable(alpha)).toBe(true);
  wrong.close();
  restored.close();
}, 15_000);
