import { test, expect } from 'bun:test';
import { gatewayHandler } from '../src/gateway-api.ts';
import type { Recorder } from '../src/recorder.ts';
import type { Logger } from '../src/boundary.ts';
import { StoreError } from '../src/store.ts';
import { ControlError } from '../src/control.ts';

const token = 'test_gateway_token_not_a_real_secret_01';
const bearer = `Bearer ${token}`;
const basic = 'Basic ' + Buffer.from(`admin:${token}`).toString('base64');
const origin = 'http://127.0.0.1:3000';
const statusPath = '/api/v1/status';
const pairingPath = '/api/v1/connection/pairing';
const qrPath = '/api/v1/connection/qr.png';
const linkPath = '/api/v1/connection/link';
const unlinkPath = '/api/v1/connection/unlink';
const historyPath = '/api/v1/history';
const testCode = 'TEST1234';
const storageWritable = async () => true;
const codeLink = { mode: 'code', phone: '15550123456', cloudCapture: true };

function fixture() {
  const operations: Array<[string, unknown]> = [];
  const status: ReturnType<Recorder['status']> = {
    connection: 'pairing', disconnectReason: null, hosted: true, code: testCode,
    historyBatches: 1, writeFailures: 2, groupSyncFailures: 0, dmSyncFailures: 0,
    mediaFailures: 0, mediaSkipped: 0, mediaFailureReasons: {}, lastError: null,
  };
  const recorder: Pick<Recorder, 'status' | 'link' | 'unlink' | 'older'> = {
    status: () => status,
    async link(input) { operations.push(['link', input]); },
    async older(input) { operations.push(['older', input]); },
    async unlink() { operations.push(['unlink', undefined]); },
  };
  const logs: string[] = [];
  const requests: Array<Parameters<Logger>[1]> = [];
  const api = gatewayHandler({ recorder, token, storageWritable, log: (message, fields) => {
    if (message === 'Gateway API request.') requests.push(fields); else logs.push(message);
  } });
  const adminPage = { advertisedPort: 3100, html: new TextEncoder().encode('local page') };
  const local = gatewayHandler({ recorder, token, storageWritable, adminPage });
  return { recorder, status, operations, logs, requests, api, local, adminPage };
}

type Options = { authorization?: string; host?: string; from?: string; body?: string; contentType?: string };
function request(path: string, { authorization, host = '127.0.0.1:3000', from, body, contentType = 'application/json' }: Options = {}) {
  const headers = new Headers({ host });
  if (authorization) headers.set('authorization', authorization);
  if (from) headers.set('origin', from);
  if (body !== undefined) headers.set('content-type', contentType);
  return new Request(`${origin}${path}`, { method: body === undefined ? 'GET' : 'POST', body, headers });
}

function post(path: string, value: unknown, authorization = bearer, from?: string) {
  return request(path, { authorization, from, body: JSON.stringify(value) });
}

test('API liveness does not read recorder status or expose a UI', async () => {
  const { api, recorder } = fixture();
  recorder.status = () => { throw new Error('liveness must not inspect the recorder'); };
  expect(await (await api(request('/health'), 3000)).json()).toEqual({ status: 'ok' });
  expect((await api(request('/', { authorization: bearer }), 3000)).status).toBe(404);
  expect((await api(request(qrPath, { authorization: bearer }), 3000)).status).toBe(404);
});

test('health reports storage that cannot be written, without authentication or recorder state', async () => {
  const { recorder } = fixture();
  recorder.status = () => { throw new Error('health must not inspect the recorder'); };
  const api = gatewayHandler({ recorder, token, storageWritable: async () => false });
  const response = await api(request('/health'), 3000);
  expect(response.status).toBe(503);
  expect(await response.json()).toHaveProperty('reason', 'storage_not_writable');
});

test('every management route requires the same bearer token with or without the local page', async () => {
  const { api, local, operations, recorder } = fixture();
  recorder.status = () => { throw new Error('unauthenticated requests must not inspect the recorder'); };
  for (const handle of [api, local]) {
    for (const authorization of ['', 'Bearer invalid', basic, token]) {
      for (const path of [statusPath, pairingPath]) {
        const res = await handle(request(path, { authorization }), 3000);
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer');
      }
      for (const path of [linkPath, unlinkPath, historyPath]) {
        expect((await handle(post(path, {}, authorization, origin), 3000)).status).toBe(401);
      }
    }
    expect((await handle(request(`${statusPath}?token=${token}`), 3000)).status).toBe(401);
    expect((await handle(request('/health'), 3000)).status).toBe(200);
  }
  expect(operations).toEqual([]);
});

test('status never returns pairing material; only the authenticated pairing route returns a code', async () => {
  const { api, local } = fixture();
  for (const handle of [api, local]) {
    const status = await handle(request(statusPath, { authorization: bearer }), 3000);
    const view = await status.json();
    expect(status.headers.get('cache-control')).toBe('no-store');
    expect(view).toMatchObject({ connection: 'pairing', writeFailures: 2 });
    expect(JSON.stringify(view)).not.toContain(testCode);
    expect(view).not.toHaveProperty('code');
    expect(view).not.toHaveProperty('qr');
    const pairing = await handle(request(pairingPath, { authorization: bearer }), 3000);
    expect(pairing.headers.get('cache-control')).toBe('no-store');
    expect(await pairing.json()).toEqual({ code: testCode });
  }
});

test('authenticated status defaults to a null relay pause and preserves explicit pause reasons', async () => {
  const { api, status, recorder } = fixture();
  const read = async () => (await api(request(statusPath, { authorization: bearer }), 3000)).json();
  expect(await read()).toHaveProperty('relaySendPause', null);
  for (const reason of [null, 'provider_rate_limited', 'provider_restriction', 'pause_state_unavailable'] as const) {
    recorder.status = () => ({ ...status, relaySendPause: reason });
    expect(await read()).toHaveProperty('relaySendPause', reason);
  }
  expect((await api(request(statusPath), 3000)).status).toBe(401);
});

test('API dispatches phone pairing, manual resume, history and unlink to the same recorder', async () => {
  const { api, operations } = fixture();
  const history = { chatId: '15550123456@s.whatsapp.net' };
  expect((await api(post(linkPath, codeLink), 3000)).status).toBe(202);
  expect((await api(post(linkPath, { mode: 'resume', cloudCapture: true }), 3000)).status).toBe(202);
  expect((await api(post(historyPath, history), 3000)).status).toBe(202);
  expect((await api(post(unlinkPath, {}), 3000)).status).toBe(200);
  expect(operations).toEqual([['link', codeLink], ['link', { mode: 'resume', cloudCapture: true }], ['older', history], ['unlink', undefined]]);
});

test('invalid requests do not reach recorder controls', async () => {
  const { api, operations } = fixture();
  expect((await api(post(linkPath, { mode: 'qr', cloudCapture: true }), 3000)).status).toBe(422);
  expect((await api(post(linkPath, { ...codeLink, phone: 'bad' }), 3000)).status).toBe(422);
  expect((await api(post(linkPath, { ...codeLink, extra: true }), 3000)).status).toBe(422);
  expect((await api(post(historyPath, { chatId: 'bad' }), 3000)).status).toBe(422);
  expect((await api(post(unlinkPath, { unexpected: true }), 3000)).status).toBe(422);
  expect((await api(request(linkPath, { authorization: bearer, body: '{' }), 3000)).status).toBe(400);
  expect((await api(request(linkPath, { authorization: bearer, body: 'x'.repeat(2049) }), 3000)).status).toBe(413);
  expect((await api(request(linkPath, { authorization: bearer, body: '{}', contentType: 'text/plain' }), 3000)).status).toBe(415);
  expect(operations).toEqual([]);
});

test('API never uses provider error details; preserves safe typed conflicts', async () => {
  const { api, recorder, logs } = fixture();
  recorder.link = async () => { throw new ControlError('saved_link', 'Reconnect or unlink first.'); };
  const conflict = await api(post(linkPath, codeLink), 3000);
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ reason: 'saved_link', error: 'Reconnect or unlink first.' });
  recorder.link = async () => { throw new Error('secret phone or pairing code'); };
  const failed = await api(post(linkPath, codeLink), 3000);
  expect(failed.status).toBe(500);
  expect(await failed.text()).not.toContain('secret phone or pairing code');
  expect(logs).toEqual(['Gateway API operation failed.']);
});

test('the static local page opens without a token and contains no recorder state', async () => {
  const { local, recorder } = fixture();
  recorder.status = () => { throw new Error('the static page must not inspect the recorder'); };
  expect((await local(request('/', { host: 'external.invalid' }), 3000)).status).toBe(403);
  for (const host of ['127.0.0.1:3000', 'localhost:3100']) {
    const page = await local(request('/', { host }), 3000);
    expect(page.status).toBe(200);
    expect(page.headers.get('www-authenticate')).toBeNull();
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(await page.text()).toBe('local page');
  }
});

test('local recorder retains loopback Host and same-origin mutation checks after authentication', async () => {
  const { local, operations } = fixture();
  expect((await local(request(statusPath, { authorization: bearer, host: 'external.invalid' }), 3000)).status).toBe(403);
  expect((await local(request(qrPath, { authorization: bearer }), 3000)).status).toBe(404);
  expect((await local(post(linkPath, { mode: 'qr' }, bearer, origin), 3000)).status).toBe(422);
  const localLink = { mode: 'code', phone: '15550123456', testOnly: true };
  for (const [path, value] of [[linkPath, localLink], [unlinkPath, {}], [historyPath, { chatId: '15550123456@s.whatsapp.net' }]] as const) {
    for (const from of [undefined, 'https://external.invalid']) {
      expect((await local(post(path, value, bearer, from), 3000)).status).toBe(403);
    }
  }
  expect(operations).toEqual([]);
  expect((await local(post(linkPath, localLink, bearer, origin), 3000)).status).toBe(202);
  expect(operations).toEqual([['link', localLink]]);
});

test('both configurations fail closed without a correctly shaped API access token', () => {
  const { recorder, adminPage } = fixture();
  for (const page of [undefined, adminPage]) {
    for (const token of [undefined, '', 'too-short', 'x'.repeat(257), 'x'.repeat(32) + ' ']) {
      expect(() => gatewayHandler({ recorder, token, storageWritable, adminPage: page })).toThrow('API_ACCESS_TOKEN');
    }
  }
});

test('each request logs its operation, status and reason without request data', async () => {
  const { api, requests, recorder } = fixture();
  await api(request('/health'), 3000);
  await api(request(statusPath), 3000);
  await api(post(linkPath, codeLink), 3000);
  await api(request(`/api/v1/${codeLink.phone}?token=${token}`, { authorization: bearer }), 3000);
  recorder.older = async () => { throw new StoreError('http', 'Supabase HTTP 500'); };
  await api(post(historyPath, { chatId: '15550123456@s.whatsapp.net' }), 3000);
  const durationMs = expect.any(Number);
  expect(requests).toEqual([
    { level: 'debug', operation: 'getHealth', status: 200, reason: undefined, durationMs },
    { level: 'info', operation: 'getStatus', status: 401, reason: 'unauthorized', durationMs },
    { level: 'info', operation: 'linkConnection', status: 202, reason: undefined, durationMs },
    { level: 'info', operation: 'unmatched', status: 404, reason: 'not_found', durationMs },
    { level: 'error', operation: 'requestHistory', status: 500, reason: 'operation_failed', durationMs },
  ]);
  expect(JSON.stringify(requests)).not.toMatch(/15550123456|test_gateway_token/);
});
