import { RelayStoreError } from './relay-state.ts';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { ControlError } from './control.ts';
import type { Logger } from './boundary.ts';
import { StoreError } from './store.ts';
import type { Recorder } from './recorder.ts';
import type { RelayRegistrationControl } from './relay-registration.ts';
import { apiPrefix, failureStatus, findOperation, operations } from './gateway-operations.ts';
import type { FailureReason, OperationId } from './gateway-operations.ts';
import { openApiDocument } from './openapi.ts';

const bearerToken = z.string().min(32).max(256).regex(/^[A-Za-z0-9_-]+$/);
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const digest = (value: string) => createHash('sha256').update(value).digest();
const json = (body: unknown, status = 200, extra?: Record<string, string>) => Response.json(body, { status, headers: { ...headers, ...extra } });
// Lets the request log name the failure without reading the response body.
const failureReasons = new WeakMap<Response, FailureReason>();
const failure = (reason: FailureReason, error: string, extra?: Record<string, string>) => {
  const response = json({ reason, error }, failureStatus[reason], extra);
  failureReasons.set(response, reason);
  return response;
};
const notFound = () => failure('not_found', 'Not found.');
// Parsing with the documented schema keeps undocumented fields out of responses.
const succeed = <K extends OperationId>(id: K, body: z.input<(typeof operations)[K]['success']['schema']>) => {
  const { schema, status } = operations[id].success;
  return json(schema.parse(body), status);
};

type Control = Pick<Recorder, 'status' | 'link' | 'unlink' | 'older'> & Partial<Pick<Recorder, 'relayLink'>>;
type AdminPage = { advertisedPort: number; html: Uint8Array<ArrayBuffer> };

async function readInput<T>(req: Request, schema: z.ZodType<T>): Promise<{ data: T } | { response: Response }> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type') ?? '')) {
    return { response: failure('json_required', 'JSON required.') };
  }
  const reader = req.body?.getReader();
  if (!reader) return { response: failure('invalid_json', 'Invalid JSON.') };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      const chunk = z.instanceof(Uint8Array).parse(result.value);
      total += chunk.byteLength;
      if (total > 2048) {
        void reader.cancel().catch(() => {});
        return { response: failure('body_too_large', 'Request too large.') };
      }
      chunks.push(chunk);
    }
    const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    const parsed = schema.safeParse(input);
    return parsed.success ? { data: parsed.data } : { response: failure('invalid_input', 'Request fields are invalid.') };
  } catch {
    return { response: failure('invalid_json', 'Invalid JSON.') };
  } finally {
    reader.releaseLock();
  }
}

type RelayOperation = { [K in OperationId]: (typeof operations)[K]['group'] extends 'relay' ? K : never }[OperationId];

async function relayResponse(operation: RelayOperation, req: Request, recorder: Control, relay: RelayRegistrationControl): Promise<Response> {
  switch (operation) {
    case 'listRelayDms': return succeed(operation, { dms: await relay.list() });
    case 'disableRelayDm': {
      const input = await readInput(req, operations[operation].body);
      if ('response' in input) return input.response;
      return succeed(operation, { disabled: await relay.disable(input.data) });
    }
    case 'enableRelayDm': {
      const input = await readInput(req, operations[operation].body);
      if ('response' in input) return input.response;
      const link = recorder.relayLink?.(input.data.account);
      if (!link) return failure('relay_account_not_linked', 'The supplied account number must match the active WhatsApp link.');
      return registrationResponse(operation, await relay.enable(input.data, link));
    }
    case 'rotateRelayCredential': {
      const input = await readInput(req, operations[operation].body);
      if ('response' in input) return input.response;
      return registrationResponse(operation, await relay.rotate(input.data));
    }
  }
}

function registrationResponse(operation: 'enableRelayDm' | 'rotateRelayCredential', result: Awaited<ReturnType<RelayRegistrationControl['enable']>>) {
  switch (result.kind) {
    case 'enabled': return succeed(operation, { dm: result.registration });
    case 'credential_rejected': return failure(result.kind, 'The supplied credential could not read the specified bot through MCP.');
    case 'conflict': return failure(result.kind, 'Registration already exists, reuses a bot or service account, or exceeds the limit.');
    case 'not_found': return failure(result.kind, 'This DM does not have an active relay registration.');
    case 'busy': return failure(result.kind, 'Relay registration is busy. Try again.');
    case 'endpoint_mismatch': return failure(result.kind, 'The configured MCP URL does not match existing DM registrations.');
    case 'superseded': return failure(result.kind, 'Relay registration was interrupted by disable or a link change.');
  }
}

export function gatewayHandler({ recorder, token, storageWritable, adminPage, log = () => {}, relay }: { recorder: Control; token: unknown; storageWritable: () => Promise<boolean>; adminPage?: AdminPage; log?: Logger; relay?: RelayRegistrationControl }) {
  const credential = bearerToken.safeParse(token);
  if (!credential.success) throw new Error('Set API_ACCESS_TOKEN to a private random token (32-256 letters, digits, underscores or hyphens).');
  const expected = digest(`Bearer ${credential.data}`);
  const openApi = openApiDocument({ relay: Boolean(relay), browserPage: Boolean(adminPage) });
  const localHosts = (port: number) => adminPage && [port, adminPage.advertisedPort]
    .flatMap(p => [`127.0.0.1:${p}`, `localhost:${p}`]);

  async function handle(req: Request, port: number): Promise<Response> {
    const host = req.headers.get('host');
    const allowedHosts = localHosts(port);
    if (allowedHosts && (host === null || !allowedHosts.includes(host))) return failure('loopback_only', 'Loopback only.');
    const path = new URL(req.url).pathname;
    const operation = findOperation(req.method, path);
    if (operation === 'getHealth') {
      return await storageWritable() ? succeed(operation, { status: 'ok' })
        : failure('storage_not_writable', 'The gateway cannot write to its link storage. Check the volume, its owner and free space.');
    }
    // The static page contains no credential or recorder state; it prompts for the token.
    if (adminPage && req.method === 'GET' && path === '/') return new Response(adminPage.html, { headers: {
      ...headers, 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    } });
    if (!path.startsWith(`${apiPrefix}/`)) return notFound();
    if (!timingSafeEqual(digest(req.headers.get('authorization') ?? ''), expected)) {
      return failure('unauthorized', 'Authentication required.', { 'WWW-Authenticate': 'Bearer' });
    }
    if (!operation) return notFound();
    if (operations[operation].group === 'relay' && !relay) return notFound();
    if (adminPage && req.method === 'POST' && req.headers.get('origin') !== `http://${host}`) return failure('origin_mismatch', 'Origin does not match.');
    try {
      switch (operation) {
        case 'getOpenApi': return succeed(operation, openApi);
        case 'getStatus': return succeed(operation, recorder.status());
        case 'getPairingCode': return succeed(operation, { code: recorder.status().code });
        case 'linkConnection': {
          const input = await readInput(req, operations[operation].body);
          if ('response' in input) return input.response;
          await recorder.link(input.data);
          return succeed(operation, { ok: true });
        }
        case 'unlinkConnection': {
          const input = await readInput(req, operations[operation].body);
          if ('response' in input) return input.response;
          await recorder.unlink();
          return succeed(operation, { ok: true });
        }
        case 'requestHistory': {
          const input = await readInput(req, operations[operation].body);
          if ('response' in input) return input.response;
          await recorder.older(input.data);
          return succeed(operation, { ok: true });
        }
        default: return relay ? await relayResponse(operation, req, recorder, relay) : notFound();
      }
    } catch (error) {
      if (error instanceof RelayStoreError) return failure('relay_storage_unavailable', 'Relay storage could not confirm the operation. Check Supabase and list registrations before retrying.');
      if (error instanceof ControlError) {
        return failure(error.reason, error.message);
      }
      // Never log the request, response, or underlying provider error.
      log('Gateway API operation failed.', { level: 'error', operation, reason: error instanceof StoreError ? error.reason : undefined });
      return failure('operation_failed', 'Operation failed. Check gateway logs.');
    }
  }

  return async (req: Request, port: number): Promise<Response> => {
    const started = performance.now();
    const response = await handle(req, port);
    // Name the operation, never the raw path or query: a caller can put anything there.
    const operation = findOperation(req.method, new URL(req.url).pathname) ?? 'unmatched';
    // Health checks and status polling succeed every few seconds, so keep them out of the default level.
    const level = response.status >= 500 ? 'error' : response.ok && req.method === 'GET' ? 'debug' : 'info';
    log('Gateway API request.', {
      level, operation, status: response.status, reason: failureReasons.get(response), durationMs: Math.round(performance.now() - started),
    });
    return response;
  };
}
