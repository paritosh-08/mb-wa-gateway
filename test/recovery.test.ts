import { expect, test } from 'bun:test';
import { setImmediate as tick } from 'node:timers/promises';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRecorder } from '../src/recorder.ts';
import type { Socket, SocketFactory } from '../src/recorder.ts';
import type { DisconnectKind } from '../src/control.ts';
import { classifyDisconnect, savedWhatsAppLink } from '../src/whatsapp.ts';
import { gatewayHandler } from '../src/gateway-api.ts';
import { makeStore } from '../src/store.ts';
import type { SavedLink } from '../src/recovery.ts';

const message = (id: string) => ({ key: { id, remoteJid: '15550123456@s.whatsapp.net', fromMe: false }, message: { conversation: 'synthetic message' }, messageTimestamp: 1800000000 });
const resume = { mode: 'resume', cloudCapture: true };

function fixture({ saved = 'saved' as SavedLink } = {}) {
  const attempts: Array<{ emit: (name: string, event: unknown) => void; connect: number; closed: number; flushed: number; logout: number }> = [];
  const messages = new Map<string, unknown>();
  const logs: string[] = [];
  const waits: Array<{ ms: number; signal: AbortSignal; release: () => void }> = [];
  let time = 0;
  let registered = saved === 'saved';
  let pairingCalls = 0;
  let cleared = 0;
  const delay = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    waits.push({ ms, signal, release() { signal.removeEventListener('abort', abort); resolve(); } });
  });
  async function makeSocket(): Promise<Socket> {
    const handlers = new Map<string, (event: unknown) => void>();
    const attempt = { emit(name: string, event: unknown) { handlers.get(name)?.(event); }, connect: 0, closed: 0, flushed: 0, logout: 0 };
    attempts.push(attempt);
    return {
      on(name, handle) { handlers.set(name, handle); },
      async connect() { attempt.connect++; },
      registered: () => registered,
      async close() { attempt.closed++; },
      async flushAuth() { attempt.flushed++; },
      async logout() { attempt.logout++; },
      async requestCode() { pairingCalls++; return 'synthetic-code'; },
      async fetchHistory() {},
      async listGroups() { return {}; },
      async groupMetadata() { return null; },
      async downloadMedia() { throw new Error('text-only fixture'); },
      isOnDemand: () => false,
      classifyDisconnect,
    };
  }
  const factory: SocketFactory = Object.assign(makeSocket, { async clearAuth() { cleared++; saved = 'absent'; registered = false; } });
  const store = makeStore({ url: 'http://supabase:54321', key: 'sb_secret_fixture', fetchImpl: async (req, init) => {
    const url = new URL(String(req));
    if (url.pathname === '/rest/v1/wa_messages' && init?.method === 'POST') {
      expect(url.searchParams.get('on_conflict')).toBe('chat_id,message_id');
      expect(new Headers(init.headers).get('prefer')).toContain('resolution=ignore-duplicates');
      const rows = JSON.parse(String(init.body)) as Array<{chat_id: string; message_id: string}>;
      for (const row of rows) {
        const key = `${row.chat_id}/${row.message_id}`;
        if (!messages.has(key)) messages.set(key, row);
      }
      return new Response(null, { status: 201 });
    }
    return new Response('[]');
  } });
  const startRecorder = () => makeRecorder({ makeSocket: factory, store, hosted: true, now: () => time, log: (msg, { level = 'warn' } = {}) => { if (level !== 'info' && level !== 'debug') logs.push(msg); }, recovery: {
    delay, savedLink: async () => saved, revoked: async () => saved === 'blocked',
    blockRevoked: async () => { saved = 'blocked'; },
  } });
  const recorder = startRecorder();
  function socket(index: number) {
    const current = attempts[index];
    if (!current) throw new Error(`Missing fake socket ${index}`);
    return current;
  }
  const open = (index: number) => socket(index).emit('connection.update', { connection: 'open' });
  const close = (index: number, statusCode: number | undefined) => socket(index).emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode, payload: 'private upstream payload' } } } });
  async function release(index: number) {
    const item = waits[index];
    if (!item) throw new Error(`Missing retry delay ${index}`);
    item.release(); await tick();
  }
  return { recorder, startRecorder, socket, open, close, attempts, waits, release, logs, messages, setTime: (value: number) => { time = value; }, pairingCalls: () => pairingCalls, cleared: () => cleared, saved: () => saved, setRegistered: (value: boolean) => { registered = value; } };
}

test('boot recovery never pairs and requires a saved link', async () => {
  for (const saved of ['absent', 'blocked'] as const) {
    const f = fixture({ saved });
    await f.recorder.resumeOnStartup();
    expect(f.attempts).toHaveLength(0);
    expect(f.pairingCalls()).toBe(0);
    expect(f.recorder.status().disconnectReason).toBe(saved === 'blocked' ? 'recovery_blocked' : null);
    await f.recorder.close();
  }
  const f = fixture();
  await f.recorder.resumeOnStartup();
  f.socket(0).emit('connection.update', { qr: 'not-to-be-used' });
  f.open(0);
  expect(f.recorder.status().connection).toBe('connected');
  expect(f.pairingCalls()).toBe(0);
  await f.recorder.close();
  expect([f.socket(0).closed, f.socket(0).flushed, f.socket(0).logout, f.cleared()]).toEqual([1, 1, 0, 0]);
});

test('recovery has one socket at a time and does not duplicate archive rows or accept stale events', async () => {
  const f = fixture();
  await f.recorder.resumeOnStartup(); f.open(0);
  f.socket(0).emit('messages.upsert', { messages: [message('already-recorded')], type: 'notify' });
  await f.recorder.drain();
  f.close(0, 408); f.close(0, 408);
  f.socket(0).emit('messages.upsert', { messages: [message('stale')], type: 'notify' });
  f.open(0);
  await tick();
  expect(f.recorder.status().connection).toBe('connecting');
  expect(f.attempts).toHaveLength(1);
  expect(f.waits.map(wait => wait.ms)).toEqual([2000]);
  expect([f.socket(0).closed, f.socket(0).flushed]).toEqual([1, 1]);
  await f.release(0); f.open(1);
  f.socket(1).emit('messaging-history.set', { messages: [message('already-recorded'), message('new-history')] });
  await f.recorder.drain();
  expect([...f.messages.keys()].map(key => key.split('/').at(-1))).toEqual(['already-recorded', 'new-history']);
  expect(f.pairingCalls()).toBe(0);
  await f.recorder.close();
});

test('a flapping link spends the retry budget; one minute connected resets it', async () => {
  const f = fixture();
  await f.recorder.resumeOnStartup();
  for (let i = 0; i < 3; i++) {
    f.open(i); f.close(i, 503); await tick(); await f.release(i);
  }
  expect(f.waits.map(wait => wait.ms)).toEqual([2000, 4000, 8000]);
  f.open(3); f.close(3, 408); await tick();
  expect(f.attempts).toHaveLength(4);
  expect(f.recorder.status().disconnectReason).toBe('retry_exhausted');
  await f.recorder.link(resume); f.open(4); f.close(4, 408); await tick(); await f.release(3);
  f.open(5); f.setTime(60_000); f.close(5, 408); await tick();
  expect(f.waits.map(wait => wait.ms)).toEqual([2000, 4000, 8000, 2000, 2000]);
  await f.recorder.close();
});

test('revoked saved links are blocked without retries or clearing the auth file', async () => {
  const f = fixture();
  await f.recorder.resumeOnStartup(); f.open(0); f.close(0, 401); await tick();
  expect(f.recorder.status().disconnectReason).toBe('revoked');
  expect(f.saved()).toBe('blocked');
  expect(f.waits).toHaveLength(0);
  expect(f.cleared()).toBe(0);
  expect(f.logs).toEqual(['WhatsApp connection: revoked.']);
  await expect(f.recorder.link(resume)).rejects.toMatchObject({ reason: 'revoked_link' });
  await f.recorder.unlink();
  expect(f.cleared()).toBe(1);
  await f.recorder.close();
});

test('a manual link cannot reuse revoked credentials before startup recovery', async () => {
  const f = fixture({ saved: 'blocked' });
  await expect(f.recorder.link(resume)).rejects.toMatchObject({ reason: 'revoked_link' });
  expect(f.recorder.status().disconnectReason).toBe('recovery_blocked');
  expect(f.attempts).toHaveLength(0);
  await f.recorder.close();
});

test('replacement, terminal, and unrecognized disconnects do not retry', async () => {
  for (const [code, reason] of [[440, 'replaced'], [403, 'terminal'], [999, 'unknown']] as const) {
    const f = fixture();
    await f.recorder.resumeOnStartup(); f.open(0); f.close(0, code); await tick();
    expect(f.waits).toHaveLength(0);
    expect(f.recorder.status().disconnectReason).toBe(reason);
    await f.recorder.close();
  }
});

test('shutting down or unlinking cancels a scheduled retry', async () => {
  for (const stop of ['close', 'unlink'] as const) {
    const f = fixture();
    await f.recorder.resumeOnStartup(); f.open(0); f.close(0, 428); await tick();
    await f.recorder[stop]();
    expect(f.waits[0]?.signal.aborted).toBe(true);
    await f.release(0);
    expect(f.attempts).toHaveLength(1);
    expect(f.cleared()).toBe(stop === 'unlink' ? 1 : 0);
    expect(f.socket(0).logout).toBe(0);
  }
});

test('if the saved link disappears before retry, the replacement socket never connects', async () => {
  const f = fixture();
  await f.recorder.resumeOnStartup(); f.open(0); f.close(0, 428); await tick();
  f.setRegistered(false);
  await f.release(0);
  expect(f.socket(1).connect).toBe(0);
  expect(f.pairingCalls()).toBe(0);
  expect(f.recorder.status().disconnectReason).toBe('resume_failed');
  await f.recorder.close();
});

test('disconnect classifier accepts Baileys status only and treats unknown input conservatively', () => {
  const classify = (code: unknown): DisconnectKind => classifyDisconnect({ lastDisconnect: { error: { output: { statusCode: code } } } });
  expect([408, 428, 500, 503, 515, 401, 440, 411, 403, '401', undefined].map(classify))
    .toEqual(['transient', 'transient', 'terminal', 'transient', 'restart_required', 'revoked', 'replaced', 'terminal', 'terminal', 'unknown', 'unknown']);
});

test('the saved-link probe only reads existing credentials; revocation survives another process', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-saved-fixture-'));
  try {
    const inspection = savedWhatsAppLink(dir);
    expect(await inspection.savedLink()).toBe('absent');
    expect(await savedWhatsAppLink(join(dir, 'missing')).savedLink()).toBe('absent');
    const path = join(dir, 'creds.json');
    await writeFile(path, '{');
    await expect(inspection.savedLink()).rejects.toThrow();
    await writeFile(path, '{"registered":false}');
    expect(await inspection.savedLink()).toBe('absent');
    const original = '{"registered":true,"synthetic":"fixture"}';
    await writeFile(path, original);
    expect(await inspection.savedLink()).toBe('saved');
    await inspection.blockRevoked();
    expect(await savedWhatsAppLink(dir).savedLink()).toBe('blocked');
    expect(await readFile(path, 'utf8')).toBe(original);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('stopping preserves the link but authenticated unlink prevents startup reconnect', async () => {
  const f = fixture();
  await f.recorder.resumeOnStartup(); f.open(0);
  await f.recorder.close();
  expect(f.socket(0).logout).toBe(0);
  expect(f.cleared()).toBe(0);

  const restarted = f.startRecorder();
  await restarted.resumeOnStartup(); f.open(1);
  expect(restarted.status().connection).toBe('connected');
  const token = 'synthetic_gateway_unlink_test_token';
  const handler = gatewayHandler({ recorder: restarted, token, storageWritable: async () => true });
  const unlink = (authorization: string) => handler(new Request('http://127.0.0.1:3000/api/v1/connection/unlink', {
    method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: '{}',
  }), 3000);
  expect((await unlink('Bearer wrong')).status).toBe(401);
  expect(f.cleared()).toBe(0);
  expect(restarted.status().connection).toBe('connected');
  expect((await unlink(`Bearer ${token}`)).status).toBe(200);
  expect(f.cleared()).toBe(1);
  expect(f.socket(1).logout).toBe(1);
  await restarted.close();

  const afterUnlink = f.startRecorder();
  await afterUnlink.resumeOnStartup();
  expect(afterUnlink.status().connection).toBe('idle');
  expect(f.attempts).toHaveLength(2);
  expect(f.pairingCalls()).toBe(0);
  await afterUnlink.close();
});
