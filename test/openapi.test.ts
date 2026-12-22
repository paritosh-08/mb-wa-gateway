import { expect, test } from 'bun:test';
import { z } from 'zod';
import { gatewayHandler } from '../src/gateway-api.ts';
import { ControlError } from '../src/control.ts';
import type { RelayRegistrationControl } from '../src/relay-registration.ts';

const token = 'test_gateway_token_not_a_real_secret_01';
const origin = 'http://127.0.0.1:3000';
const specPath = '/api/v1/openapi.json';
const account = '+15550100300', peer = '+15550100301', mcpToken = 'pql_ut_' + 'a'.repeat(43);
const dm = { account, peer, botId: '53d9038a-a851-44bb-b2d2-aae78e7707d5', serviceAccountId: '491ec427-1b0a-4b7a-be03-3114c7bb6dd1' };
const view = { ...dm, tokenFingerprint: 'ab'.repeat(6), enabledAt: 1 };

// A valid body for every documented POST. A new POST route needs an entry here.
const bodies: Record<string, unknown> = {
  '/api/v1/connection/link': { mode: 'code', phone: '15550123456', cloudCapture: true },
  '/api/v1/connection/unlink': {},
  '/api/v1/history': { chatId: '15550123456@s.whatsapp.net' },
  '/api/v1/relay/dms/enable': { ...dm, mcpToken },
  '/api/v1/relay/dms/credential/rotate': { account, peer, mcpToken },
  '/api/v1/relay/dms/disable': { account, peer },
};

const jsonSchema = z.record(z.string(), z.unknown());
const content = z.object({ 'application/json': z.object({ schema: jsonSchema }) });
const operation = z.object({
  operationId: z.string(), security: z.array(z.unknown()).optional(),
  requestBody: z.object({ content }).optional(),
  responses: z.record(z.string(), z.object({ description: z.string(), content })),
});
const documentSchema = z.object({
  openapi: z.literal('3.1.0'), security: z.array(z.unknown()),
  paths: z.record(z.string(), z.partialRecord(z.enum(['get', 'post']), operation)),
});
const compile = (schema: Record<string, unknown>) => z.fromJSONSchema(schema);

const relay: RelayRegistrationControl = {
  async list() { return [view]; },
  async enable() { return { kind: 'enabled', registration: view }; },
  async rotate() { return { kind: 'enabled', registration: view }; },
  async disable() { return true; },
};

function handlerFor({ relayOn = false, page = false, writable = true } = {}) {
  const recorder: Parameters<typeof gatewayHandler>[0]['recorder'] = {
    status: () => ({ connection: 'pairing', disconnectReason: null, hosted: true, code: 'TEST1234', historyBatches: 1,
      writeFailures: 0, groupSyncFailures: 0, dmSyncFailures: 0, mediaFailures: 0, mediaSkipped: 0, mediaFailureReasons: {}, lastError: null }),
    async link() {}, async older() {}, async unlink() {}, relayLink: () => () => true,
  };
  const adminPage = page ? { advertisedPort: 3100, html: new TextEncoder().encode('page') } : undefined;
  const handle = gatewayHandler({ recorder, token, storageWritable: async () => writable, adminPage, relay: relayOn ? relay : undefined });
  const call = (method: string, path: string, body?: unknown, extra: Record<string, string> = { authorization: `Bearer ${token}`, origin }) =>
    handle(new Request(origin + path, { method, headers: { host: '127.0.0.1:3000', 'content-type': 'application/json', ...extra },
      body: body === undefined ? undefined : JSON.stringify(body) }), 3000);
  const read = async () => documentSchema.parse(await (await call('GET', specPath)).json());
  return { call, read, recorder };
}

type Document = z.infer<typeof documentSchema>;
function operationsIn(document: Document) {
  return Object.entries(document.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, value]) => ({ path, method: method.toUpperCase(), ...value })));
}

test('the OpenAPI document requires the bearer token', async () => {
  const { call } = handlerFor();
  expect((await call('GET', specPath, undefined, {})).status).toBe(401);
  const response = await call('GET', specPath);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

test('every documented operation is served, accepts its documented body and answers as documented', async () => {
  for (const page of [false, true]) {
    const { call, read } = handlerFor({ relayOn: true, page });
    const documented = operationsIn(await read());
    expect(documented.filter(one => one.method === 'POST').map(one => one.path).sort()).toEqual(Object.keys(bodies).sort());
    for (const { path, method, requestBody, responses } of documented) {
      const body = method === 'POST' ? bodies[path] : undefined;
      if (requestBody) expect(compile(requestBody.content['application/json'].schema).safeParse(body).success).toBe(true);
      const response = await call(method, path, body);
      expect([path, response.ok]).toEqual([path, true]);
      const schema = responses[response.status]?.content['application/json'].schema;
      expect([path, response.status, schema !== undefined]).toEqual([path, response.status, true]);
      expect(compile(schema!).safeParse(await response.json()).success).toBe(true);
    }
  }
});

test('only health is documented and served without authentication', async () => {
  const { call, read } = handlerFor({ relayOn: true });
  const document = await read();
  expect(document.security).toEqual([{ bearerAuth: [] }]);
  for (const { path, method, security, responses } of operationsIn(document)) {
    const { status } = await call(method, path, bodies[path], {});
    expect([path, status]).toEqual([path, path === '/health' ? 200 : 401]);
    expect(security).toEqual(path === '/health' ? [] : undefined);
    expect('401' in responses).toBe(path !== '/health');
  }
});

test('relay routes are documented only when the relay is configured', async () => {
  const relayPaths = async (relayOn: boolean) => Object.keys((await handlerFor({ relayOn }).read()).paths).filter(path => path.includes('/relay/'));
  expect(await relayPaths(false)).toEqual([]);
  expect(await relayPaths(true)).toHaveLength(4);
});

test('loopback and origin errors are documented only with the browser page', async () => {
  const forbidden = async (page: boolean) => operationsIn(await handlerFor({ page }).read()).filter(one => '403' in one.responses).length;
  expect(await forbidden(false)).toBe(0);
  expect(await forbidden(true)).toBeGreaterThan(0);
});

test('a typed failure uses a status and reason documented for its route', async () => {
  const { call, read, recorder } = handlerFor();
  const { paths } = await read();
  recorder.link = async () => { throw new ControlError('saved_link', 'Reconnect or unlink first.'); };
  recorder.older = async () => { throw new ControlError('no_anchor', 'No stored message.'); };
  recorder.unlink = async () => { throw new ControlError('transition', 'Wait.'); };
  for (const [path, status] of [['/api/v1/connection/link', 409], ['/api/v1/history', 404], ['/api/v1/connection/unlink', 409]] as const) {
    const response = await call('POST', path, bodies[path]);
    expect(response.status).toBe(status);
    const schema = paths[path]?.post?.responses[status]?.content['application/json'].schema;
    expect(compile(schema!).safeParse(await response.json()).success).toBe(true);
  }
});

test('the health failure is documented', async () => {
  const { call, read } = handlerFor({ writable: false });
  const response = await call('GET', '/health', undefined, {});
  expect(response.status).toBe(503);
  const schema = (await read()).paths['/health']?.get?.responses[503]?.content['application/json'].schema;
  expect(compile(schema!).safeParse(await response.json()).success).toBe(true);
});

test('requests document rejection of unknown fields; responses leave room for new ones', async () => {
  const { paths } = await handlerFor({ relayOn: true }).read();
  const enable = paths['/api/v1/relay/dms/enable']?.post;
  expect(enable?.requestBody?.content['application/json'].schema.additionalProperties).toBe(false);
  expect(JSON.stringify(enable?.responses)).not.toContain('additionalProperties');
});
