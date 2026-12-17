import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import QRCode from 'qrcode';
import { makeStore } from './store.js';
import { makeRecorder } from './recorder.js';
import { whatsappFactory } from './whatsapp.js';
import { databaseConfig } from './config.js';

const page = await readFile(new URL('./admin.html', import.meta.url));
const digest = s => createHash('sha256').update(s).digest();

export function adminServer({ password, recorder, advertisedPort }) {
  if (typeof password !== 'string' || password.length < 16) throw new Error('Set ADMIN_PASSWORD to a strong password (at least 16 characters).');
  const expected = digest(`Basic ${Buffer.from(`admin:${password}`).toString('base64')}`);
  return createServer(async (req, res) => {
    const host = req.headers.host;
    const port = res.socket.localPort;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    function send(code, body, type = 'application/json; charset=utf-8') {
      res.writeHead(code, { 'Content-Type': type });
      res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
    }
    const allowedHosts = [port, advertisedPort ?? port].flatMap(p => [`127.0.0.1:${p}`, `localhost:${p}`]);
    if (!allowedHosts.includes(host)) return send(403, { error: 'Loopback only.' });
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
      if (req.method !== 'POST' || !['/link', '/unlink', '/older'].includes(req.url)) return send(404, { error: 'Not found.' });
      if (req.headers.origin !== `http://${host}`) return send(403, { error: 'Origin does not match.' });
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) return send(415, { error: 'JSON required.' });
      let total = 0;
      const chunks = [];
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 2048) return send(413, { error: 'Request too large.' });
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { return send(400, { error: 'Invalid JSON.' }); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: 'JSON object required.' });
      try {
        if (req.url === '/link') await recorder.link(body);
        if (req.url === '/unlink') await recorder.unlink();
        if (req.url === '/older') await recorder.older(body);
      } catch (error) {
        // Allow controlled operator messages, not transport or database payloads.
        const safe = /^(Confirm this|Enter an |A link |No saved |A saved |Wait for |Enter one |Link a test |An older-history |No text anchor |The link changed)/.test(error.message);
        return send(400, { error: safe ? error.message : 'Operation failed. Check local service status and try again.' });
      }
      return send(200, { ok: true });
    } catch {
      return send(500, { error: 'Internal error.' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set PORT to a TCP port between 1 and 65535.');
  const db = databaseConfig(process.env);
  const store = makeStore(db);
  const recorder = makeRecorder({
    makeSocket: whatsappFactory(process.env.WA_AUTH_DIR ?? '.wa-auth'), store, hosted: db.hosted,
  });
  const advertisedPort = Number(process.env.ADMIN_HTTP_PORT ?? port);
  if (!Number.isInteger(advertisedPort) || advertisedPort < 1 || advertisedPort > 65535) throw new Error('Invalid admin port.');
  const server = adminServer({ password: process.env.ADMIN_PASSWORD, recorder, advertisedPort });
  server.listen(port, process.env.BIND_HOST ?? '127.0.0.1', () => console.log(`Recorder: http://127.0.0.1:${advertisedPort}`));
  const close = () => server.close(() => recorder.close().catch(() => { process.exitCode = 1; }));
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
