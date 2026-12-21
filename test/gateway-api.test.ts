import { test, expect } from 'bun:test';
import { gatewayHandler } from '../src/gateway-api.ts';
import type { Recorder } from '../src/recorder.ts';
import { ControlError } from '../src/control.ts';

const token = 'test_gateway_token_not_a_real_secret_01';
const password = 'synthetic-test-password';
const bearer = `Bearer ${token}`;
const basic = `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`;
const origin = 'http://127.0.0.1:3000';
const statusPath = '/api/v1/status';
const pairingPath = '/api/v1/connection/pairing';
const qrPath = '/api/v1/connection/qr.png';
const linkPath = '/api/v1/connection/link';
const unlinkPath = '/api/v1/connection/unlink';
const historyPath = '/api/v1/history';
const testCode = 'TEST1234';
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
  const api = gatewayHandler({ recorder, mode: { kind: 'api', token }, log: message => logs.push(message) });
  const local = gatewayHandler({ recorder, mode: {
    kind: 'local', advertisedPort: 3000, password, page: new TextEncoder().encode('local page'),
  } });
  return { recorder, status, operations, logs, api, local };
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

test('API requires the gateway credential for every management route', async () => {
  const { api, operations } = fixture();
  for (const authorization of ['', 'Bearer invalid', basic]) {
    for (const path of [statusPath, pairingPath]) {
      const res = await api(request(path, { authorization }), 3000);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe('Bearer');
    }
    for (const path of [linkPath, unlinkPath, historyPath]) {
      expect((await api(post(path, {}, authorization), 3000)).status).toBe(401);
    }
  }
  expect(operations).toEqual([]);
});

test('status never returns pairing material; only the authenticated pairing route returns a code', async () => {
  const { api, local } = fixture();
  for (const [handle, authorization] of [[api, bearer], [local, basic]] as const) {
    const status = await handle(request(statusPath, { authorization }), 3000);
    const view = await status.json();
    expect(status.headers.get('cache-control')).toBe('no-store');
    expect(view).toMatchObject({ connection: 'pairing', writeFailures: 2 });
    expect(JSON.stringify(view)).not.toContain(testCode);
    expect(view).not.toHaveProperty('code');
    expect(view).not.toHaveProperty('qr');
    const pairing = await handle(request(pairingPath, { authorization }), 3000);
    expect(pairing.headers.get('cache-control')).toBe('no-store');
    expect(await pairing.json()).toEqual({ code: testCode });
  }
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

test('local browser keeps Basic auth, loopback host checks, same-origin mutations, and code-only pairing', async () => {
  const { local, operations } = fixture();
  expect((await local(request('/'), 3000)).status).toBe(401);
  expect((await local(request('/', { authorization: basic, host: 'external.invalid' }), 3000)).status).toBe(403);
  expect(await (await local(request('/', { authorization: basic }), 3000)).text()).toBe('local page');
  expect((await local(request(qrPath, { authorization: basic }), 3000)).status).toBe(404);
  expect((await local(post(linkPath, { mode: 'qr' }, basic, origin), 3000)).status).toBe(422);
  const localLink = { mode: 'code', phone: '15550123456', testOnly: true };
  expect((await local(post(linkPath, localLink, basic, 'https://external.invalid'), 3000)).status).toBe(403);
  expect((await local(post(linkPath, localLink, basic, origin), 3000)).status).toBe(202);
  expect(operations).toEqual([['link', localLink]]);
});

test('API fails at construction without a correctly shaped credential', () => {
  const { recorder } = fixture();
  expect(() => gatewayHandler({ recorder, mode: { kind: 'api', token: 'too-short' } })).toThrow('GATEWAY_ADMIN_TOKEN');
});
