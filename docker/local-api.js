// Dev only: PostgREST passthrough and a private, single-bucket subset of Supabase Storage.
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const { LOCAL_API_KEY: key, LOCAL_REST_SIGNING_KEY: signingKey } = process.env;
if (!key || !signingKey) throw new Error('Missing local fixture keys. Use Docker Compose.');
process.umask(0o077);
const bucket = '/data/wa-media';
await mkdir(bucket, { recursive: true, mode: 0o700 });
const max = 10 * 1024 * 1024;
const rest = 'http://rest:3000';
const hash = s => createHash('sha256').update(s).digest();
const expected = hash(key);
const head = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
const claims = Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url');
const jwt = `${head}.${claims}.${createHmac('sha256', signingKey).update(`${head}.${claims}`).digest('base64url')}`;
const serviceHeaders = { authorization: `Bearer ${jwt}` };
const verbs = {
  wa_messages: ['GET','POST','PATCH'], wa_groups: ['GET','POST'], wa_dm_names: ['GET','POST'], wa_recorded_dm_ids: ['GET'],
};

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(body);
}
async function readBody(req) {
  let n = 0;
  const chunks = [];
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    n += part.length;
    if (n > max) { req.resume(); return null; }
    chunks.push(part);
  }
  return Buffer.concat(chunks, n);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://supabase');
    if (req.method === 'GET' && url.pathname === '/health') {
      const r = await fetch(`${rest}/wa_messages?select=media_status&limit=0`, { headers: serviceHeaders, redirect: 'error', signal: AbortSignal.timeout(2_000) });
      await r.body?.cancel();
      return send(res, r.ok ? 200 : 503);
    }
    if (!timingSafeEqual(hash(req.headers.apikey ?? ''), expected)) return send(res, 401);
    const table = /^\/rest\/v1\/(wa_messages|wa_groups|wa_dm_names|wa_recorded_dm_ids)$/.exec(url.pathname)?.[1];
    if (table && verbs[table].includes(req.method)) {
      const headers = { ...serviceHeaders };
      for (const name of ['content-type', 'prefer']) if (req.headers[name]) headers[name] = req.headers[name];
      const body = req.method === 'GET' ? undefined : await readBody(req);
      if (body === null) return send(res, 413);
      const r = await fetch(`${rest}/${table}${url.search}`, { method: req.method, headers, body, redirect: 'error', signal: AbortSignal.timeout(8_000) });
      return send(res, r.status, Buffer.from(await r.arrayBuffer()), r.headers.get('content-type') ?? 'application/json');
    }
    const object = /^\/storage\/v1\/object\/wa-media\/([0-9a-f]{64})$/.exec(url.pathname)?.[1];
    if (object && req.method === 'POST' && req.headers['x-upsert'] === 'true') {
      const bytes = await readBody(req);
      if (!bytes?.length) return send(res, bytes === null ? 413 : 400);
      const temp = join(bucket, `.upload-${randomUUID()}`);
      try {
        await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
        await rename(temp, join(bucket, object));
      } finally { await rm(temp, { force: true }); }
      return send(res, 200, JSON.stringify({ Key: `wa-media/${object}` }));
    }
    if (object && req.method === 'GET') {
      const bytes = await readFile(join(bucket, object)).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (bytes === null) return send(res, 404);
      res.setHeader('Content-Disposition', 'attachment');
      return send(res, 200, bytes, 'application/octet-stream');
    }
    return send(res, 404);
  } catch {
    return send(res, 503);
  }
});
server.listen(54321, '0.0.0.0');
