import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRecorder } from '../src/recorder.ts';
import { fileClaims, makeTestRelay } from '../src/relay.ts';

const peer = '1001@lid';
const target = { peer, botId: 'fixture-private-bot', serviceId: 'fixture-aiswini' };
const now = 1_800_000_000_000;
const packet = (id, jid = peer) => ({ key: { remoteJid: jid, fromMe: false, id }, message: { conversation: id }, messageTimestamp: now / 1000 });

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gateway-relay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = [], lines = [];
  const stored = new Set();
  let onQuestion = () => {};
  let writeFails = false;
  return { log, lines, setFailure: () => { writeFails = true; }, onQuestion: cb => { onQuestion = cb; },
    async start({ relayOn = true, hosted = false } = {}) {
      const socket = new EventEmitter();
      Object.assign(socket, {
        registered: () => false, connect: async () => {}, close: async () => {}, flushAuth: async () => {},
        isOnDemand: () => false, classifyDisconnect: () => 'unknown', listGroups: async () => ({}), groupMetadata: async () => null,
      });
      const store = {
        async writeRows(rows, { identifyNew = false } = {}) {
          if (writeFails) throw new Error('fixture write error');
          const added = [];
          for (const { chat_id, message_id } of rows) {
            const key = JSON.stringify([chat_id, message_id]);
            if (stored.has(key)) continue;
            stored.add(key);
            added.push({ chat_id, message_id });
            log.push(`stored:${message_id}`);
          }
          return identifyNew ? added : [];
        },
        async listRecordedDms() { return []; }, async writeDmNames() {}, async writeGroups() {},
      };
      const relay = relayOn ? makeTestRelay({ ...target, now: () => now,
        consent: async () => ({ ...target, enabled: true, enabledAt: now - 1000 }),
        claim: fileClaims(join(dir, 'claims')),
        async postAndWait({ requestId, text }) {
          log.push(`posted:${text}`);
          await onQuestion();
          return { ...target, requestId, text: 'fixture answer' };
        },
        async reply(reply) { lines.push(reply); },
      }) : undefined;
      const recorder = makeRecorder({ makeSocket: async () => socket, store, relay, hosted, log: () => {} });
      await recorder.link({ mode: 'code', phone: '15550123456', testOnly: true, cloudCapture: true });
      socket.emit('connection.update', { connection: 'open' });
      return { recorder, socket, batch: (type, ...messages) => socket.emit('messages.upsert', { type, messages }) };
    },
  };
}

test('local recorder stores first, forwards only the configured live DM, and preserves the claim across restart', async t => {
  const f = await fixture(t);
  let app = await f.start();
  app.batch('append', packet('history'));
  app.batch('notify', packet('history'), packet('group', '2000@g.us'), packet('other', '9999@lid'), packet('allowed'));
  await app.recorder.drain();
  assert.deepEqual(f.log, ['stored:history', 'stored:group', 'stored:other', 'stored:allowed', 'posted:allowed']);
  assert.equal(f.lines.length, 1);
  assert.equal(f.lines[0].peer, peer);
  await app.recorder.close();
  app = await f.start();
  app.batch('notify', packet('allowed'));
  await app.recorder.drain();
  await app.recorder.close();
  assert.equal(f.lines.length, 1);
  assert.equal(f.log.filter(s => s === 'posted:allowed').length, 1);
});

test('no default relay, no hosted relay, and no forwarding on a failed database write', async t => {
  const f = await fixture(t);
  for (const options of [{ relayOn: false }, { hosted: true }, {}]) {
    const app = await f.start(options);
    if (options.hosted === undefined && options.relayOn === undefined) f.setFailure();
    app.batch('notify', packet('allowed'));
    await app.recorder.drain();
    await app.recorder.close();
  }
  assert.deepEqual(f.log, ['stored:allowed']);
  assert.deepEqual(f.lines, []);
});

test('provider pause stops new DM relay asks without stopping archive writes', async () => {
  const socket = Object.assign(new EventEmitter(), {
    registered: () => false, connect: async () => {}, close: async () => {}, flushAuth: async () => {},
    isOnDemand: () => false, classifyDisconnect: () => 'unknown', listGroups: async () => ({}), groupMetadata: async () => null,
    relayAccount: () => '+15550100200', relayPeerPhone: async () => '+15550100201', relaySend: async () => {},
  });
  let pause = null;
  const makeSocket = Object.assign(async () => socket, { relaySendPause: () => pause });
  const saved = [], accepted = [];
  const recorder = makeRecorder({ makeSocket, hosted: true, dmRelay: {
    feed: () => ({ tick: async () => {}, submit: async () => true }),
    async ingress({ event, account, current }) {
      assert.equal(current(account), true);
      accepted.push(event.messages[0].key.id);
      return [];
    },
  }, store: {
    async writeRows(rows) { saved.push(...rows.map(row => row.message_id)); return []; },
    async listRecordedDms() { return []; }, async writeDmNames() {}, async writeGroups() {},
  } });
  try {
    await recorder.link({ mode: 'code', phone: '15550123456', cloudCapture: true });
    socket.emit('connection.update', { connection: 'open' });
    assert.equal(recorder.status().relaySendPause, null);
    socket.emit('messages.upsert', { type: 'notify', messages: [packet('before')] });
    pause = 'provider_restriction';
    socket.emit('messages.upsert', { type: 'notify', messages: [packet('after')] });
    await recorder.drain();
    assert.equal(recorder.status().relaySendPause, 'provider_restriction');
    assert.deepEqual(accepted, ['before']);
    assert.deepEqual(saved, ['before', 'after']);
  } finally { await recorder.close(); }
});

test('disconnect while awaiting a final reply stops delivery to the old socket', async t => {
  const f = await fixture(t);
  const app = await f.start();
  f.onQuestion(() => app.socket.emit('connection.update', { connection: 'close' }));
  app.batch('notify', packet('allowed'));
  await app.recorder.drain();
  assert.deepEqual(f.log, ['stored:allowed', 'posted:allowed']);
  assert.deepEqual(f.lines, []);
  await app.recorder.close();
});
