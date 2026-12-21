import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import QRCode from 'qrcode';
import { makeStore } from './store.ts';
import { makeRecorder } from './recorder.ts';
import { whatsappFactory } from './whatsapp.ts';
import { databaseConfig, runtimeConfig } from './config.ts';
import { ControlError } from './control.ts';
import type { Logger } from './boundary.ts';
import type { Recorder } from './recorder.ts';

const page = await readFile(new URL('../dist/admin.html', import.meta.url));
const digest = (s: string) => createHash('sha256').update(s).digest();

const passwordInput = z.string().min(16);
const inputObject = z.object({}).loose();
const chunkInput = z.instanceof(Uint8Array);
type AdminRecorder = Pick<Recorder, 'link' | 'unlink' | 'older'> & { status: () => { qr: string | null } };
export function adminServer({ password, recorder, advertisedPort, log = () => {} }: { password: unknown; recorder: AdminRecorder; advertisedPort?: number; log?: Logger }) {
  const parsedPassword = passwordInput.safeParse(password);
  if (!parsedPassword.success) throw new Error('Set ADMIN_PASSWORD to a strong password (at least 16 characters).');
  const expected = digest(`Basic ${Buffer.from(`admin:${parsedPassword.data}`).toString('base64')}`);
  return createServer(async (req, res) => {
    const host = req.headers.host;
    const port = req.socket.localPort;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    function send(code: number, body: unknown, type = 'application/json; charset=utf-8') {
      res.writeHead(code, { 'Content-Type': type });
      res.end(type.startsWith('application/json') ? JSON.stringify(body) : Buffer.isBuffer(body) ? body : undefined);
    }
    const allowedHosts = [port, advertisedPort ?? port].flatMap(p => [`127.0.0.1:${p}`, `localhost:${p}`]);
    if (host === undefined || !allowedHosts.includes(host)) return send(403, { error: 'Loopback only.' });
    if (!timingSafeEqual(digest(req.headers.authorization ?? ''), expected)) {
      res.setHeader('WWW-Authenticate', 'Basic realm="WhatsApp test recorder"');
      return send(401, { error: 'Login required.' });
    }
    try {
      if (req.method === 'GET' && req.url === '/') return send(200, page, 'text/html; charset=utf-8');
      if (req.method === 'GET' && req.url === '/status') {
        const { qr, ...status } = recorder.status();
        return send(200, { ...status, qrReady: Boolean(qr) });
      }
      if (req.method === 'GET' && req.url === '/qr.png') {
        const { qr } = recorder.status();
        return qr ? send(200, await QRCode.toBuffer(qr), 'image/png') : send(404, { error: 'No active QR.' });
      }
      if (req.method !== 'POST' || (req.url !== '/link' && req.url !== '/unlink' && req.url !== '/older')) return send(404, { error: 'Not found.' });
      if (req.headers.origin !== `http://${host}`) return send(403, { error: 'Origin does not match.' });
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return send(415, { error: 'JSON required.' });
      let total = 0;
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) {
        const parsed = chunkInput.safeParse(chunk);
        if (!parsed.success) return send(400, { error: 'Invalid JSON.' });
        total += parsed.data.byteLength;
        if (total > 2048) return send(413, { error: 'Request too large.' });
        chunks.push(parsed.data);
      }
      let body: unknown;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { return send(400, { error: 'Invalid JSON.' }); }
      const input = inputObject.safeParse(body);
      if (!input.success) return send(400, { error: 'JSON object required.' });
      try {
        if (req.url === '/link') await recorder.link(input.data);
        if (req.url === '/unlink') await recorder.unlink();
        if (req.url === '/older') await recorder.older(input.data);
      } catch (error) {
        // Only deliberately authored operator messages cross the HTTP boundary.
        if (error instanceof ControlError) return send(400, { error: error.message });
        log('Admin operation failed.');
        return send(400, { error: 'Operation failed. Check local service status and try again.' });
      }
      return send(200, { ok: true });
    } catch {
      log('Could not complete HTTP request.');
      return send(500, { error: 'Internal error.' });
    }
  });
}

if (import.meta.main) {
  process.umask(0o077);
  const { port, advertisedPort, host, authDir } = runtimeConfig(process.env);
  const db = databaseConfig(process.env);
  const store = makeStore(db);
  const log: Logger = message => console.error(message);
  const recorder = makeRecorder({ makeSocket: whatsappFactory(authDir, log), store, hosted: db.hosted, log });
  const server = adminServer({ password: process.env.ADMIN_PASSWORD, recorder, advertisedPort, log });
  server.listen(port, host, () => console.log(`Recorder: http://127.0.0.1:${advertisedPort}`));
  const close = () => server.close(() => recorder.close().catch(() => { log('Could not stop the recorder cleanly.'); process.exitCode = 1; }));
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
