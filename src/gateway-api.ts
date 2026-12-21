import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { linkInput, gatewayStatus, olderInput, pairingView, ControlError } from './control.ts';
import type { ControlFailure } from './control.ts';
import type { Logger } from './boundary.ts';
import type { Recorder } from './recorder.ts';

const secret = z.string().min(16);
const bearerToken = z.string().min(32).max(256).regex(/^[A-Za-z0-9_-]+$/);
const emptyBody = z.strictObject({});
const prefix = '/api/v1';
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
const digest = (value: string) => createHash('sha256').update(value).digest();
const json = (body: unknown, status = 200, extra?: Record<string, string>) => Response.json(body, { status, headers: { ...headers, ...extra } });
const failure = (status: number, reason: string, error: string, extra?: Record<string, string>) => json({ reason, error }, status, extra);
const notFound = () => failure(404, 'not_found', 'Not found.');
const controlStatus: Record<ControlFailure, number> = {
  link_confirmation: 422, phone: 422, chat_id: 422,
  link_active: 409, no_saved_link: 409, saved_link: 409, revoked_link: 409, transition: 409,
  not_connected: 409, history_pending: 409, no_anchor: 404, link_changed: 409,
};

type Control = Pick<Recorder, 'status' | 'link' | 'unlink' | 'older'>;
type Mode = { kind: 'api'; token: unknown } | {
  kind: 'local'; password: unknown; advertisedPort: number;
  page: Uint8Array<ArrayBuffer>;
};

async function readInput<T>(req: Request, schema: z.ZodType<T>): Promise<{ data: T } | { response: Response }> {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type') ?? '')) {
    return { response: failure(415, 'json_required', 'JSON required.') };
  }
  const reader = req.body?.getReader();
  if (!reader) return { response: failure(400, 'invalid_json', 'Invalid JSON.') };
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
        return { response: failure(413, 'body_too_large', 'Request too large.') };
      }
      chunks.push(chunk);
    }
    const input: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    const parsed = schema.safeParse(input);
    return parsed.success ? { data: parsed.data } : { response: failure(422, 'invalid_input', 'Request fields are invalid.') };
  } catch {
    return { response: failure(400, 'invalid_json', 'Invalid JSON.') };
  } finally {
    reader.releaseLock();
  }
}

export function gatewayHandler({ recorder, mode, log = () => {} }: { recorder: Control; mode: Mode; log?: Logger }) {
  const credential = mode.kind === 'local' ? secret.safeParse(mode.password) : bearerToken.safeParse(mode.token);
  if (!credential.success) throw new Error(mode.kind === 'local'
    ? 'Set ADMIN_PASSWORD to a strong password (at least 16 characters).'
    : 'Set GATEWAY_ADMIN_TOKEN to a private random token (32-256 letters, digits, underscores or hyphens).');
  const expected = digest(mode.kind === 'local' ? `Basic ${Buffer.from(`admin:${credential.data}`).toString('base64')}` : `Bearer ${credential.data}`);
  const localHosts = (port: number) => mode.kind === 'local' && [port, mode.advertisedPort]
    .flatMap(p => [`127.0.0.1:${p}`, `localhost:${p}`]);

  return async (req: Request, port: number): Promise<Response> => {
    const host = req.headers.get('host');
    const allowedHosts = localHosts(port);
    if (allowedHosts && (host === null || !allowedHosts.includes(host))) return failure(403, 'loopback_only', 'Loopback only.');
    const path = new URL(req.url).pathname;
    if (req.method === 'GET' && path === '/health') return json({ status: 'ok' });
    const localPage = mode.kind === 'local' && req.method === 'GET' && path === '/';
    if (!localPage && !path.startsWith(`${prefix}/`)) return notFound();
    if (!timingSafeEqual(digest(req.headers.get('authorization') ?? ''), expected)) {
      const challenge = mode.kind === 'local' ? 'Basic realm="WhatsApp test recorder"' : 'Bearer';
      return failure(401, 'unauthorized', 'Authentication required.', { 'WWW-Authenticate': challenge });
    }
    try {
      if (mode.kind === 'local' && localPage) return new Response(mode.page, { headers: {
        ...headers, 'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      } });
      if (req.method === 'GET') {
        if (path === `${prefix}/status`) {
          return json(gatewayStatus.parse(recorder.status()));
        }
        if (path === `${prefix}/connection/pairing`) return json(pairingView.parse({ code: recorder.status().code }));
        return notFound();
      }
      if (req.method !== 'POST') return notFound();
      const operation = path === `${prefix}/connection/link` ? 'link' : path === `${prefix}/connection/unlink` ? 'unlink' : path === `${prefix}/history` ? 'older' : null;
      if (!operation) return notFound();
      if (mode.kind === 'local' && req.headers.get('origin') !== `http://${host}`) return failure(403, 'origin_mismatch', 'Origin does not match.');
      if (operation === 'link') {
        const input = await readInput(req, linkInput);
        if ('response' in input) return input.response;
        await recorder.link(input.data);
        return json({ ok: true }, 202);
      }
      if (operation === 'older') {
        const input = await readInput(req, olderInput);
        if ('response' in input) return input.response;
        await recorder.older(input.data);
        return json({ ok: true }, 202);
      }
      const input = await readInput(req, emptyBody);
      if ('response' in input) return input.response;
      await recorder.unlink();
      return json({ ok: true });
    } catch (error) {
      if (error instanceof ControlError) {
        return failure(controlStatus[error.reason], error.reason, error.message);
      }
      // Never log the request, response, or underlying provider error.
      log('Gateway API operation failed.');
      return failure(500, 'operation_failed', 'Operation failed. Check gateway logs.');
    }
  };
}
