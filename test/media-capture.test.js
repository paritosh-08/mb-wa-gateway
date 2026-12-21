import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import test from 'node:test';
import { makeRecorder } from '../src/recorder.ts';

const chat = '1000@lid';
const image = (id, extra = {}) => ({
  key: { id, remoteJid: chat }, messageTimestamp: 1_800_000_000,
  message: { imageMessage: { mimetype: 'image/jpeg', url: 'https://fixture.invalid/media', mediaKey: new Uint8Array(32), ...extra } },
});

async function fixture({ download, upload, mark, lookup } = {}) {
  const events = new EventEmitter();
  const logs = [];
  const rows = new Map();
  const downloads = [];
  const socket = {
    on: events.on.bind(events), connect: async () => {}, close: async () => {}, flushAuth: async () => {}, registered: () => true,
    isOnDemand: () => false, classifyDisconnect: () => 'unknown', groupMetadata: async () => null,
    async downloadMedia(packet, signal) {
      assert.ok(rows.has(packet.key.id), 'download follows the backing insert');
      downloads.push(packet);
      return download ? download(packet, signal) : Readable.from(['fixture']);
    },
  };
  const store = {
    async writeRows(batch) {
      for (const row of batch) if (!rows.has(row.message_id)) rows.set(row.message_id, { ...row });
    },
    async mediaStatus(row) { await lookup?.(row); return rows.get(row.message_id).media_status; },
    async uploadMedia(...args) { return upload?.(...args); },
    async markMedia(row, patch) { await mark?.(row, patch); Object.assign(rows.get(row.message_id), patch); },
    async listRecordedDms() { return []; },
    async writeDmNames() {},
  };
  const recorder = makeRecorder({ makeSocket: async () => socket, store, log: (...args) => logs.push(args), hosted: true });
  await recorder.link({ mode: 'resume', cloudCapture: true });
  events.emit('connection.update', { connection: 'open' });
  return {
    recorder, rows, downloads, logs,
    history: messages => events.emit('messaging-history.set', { messages }),
    live: messages => events.emit('messages.upsert', { type: 'notify', messages }),
    disconnect: () => events.emit('connection.update', { connection: 'close' }),
  };
}

test('drains a 2,618-attachment burst with four workers, dedupes replay, and lets live media jump the queue', async () => {
  const gate = Promise.withResolvers();
  let working = 0;
  let peak = 0;
  const run = await fixture({ download: async () => {
    peak = Math.max(peak, ++working);
    await gate.promise;
    --working;
    return Readable.from(['fixture']);
  } });
  const history = Array.from({ length: 2618 }, (_, i) => image(`history_${i}`, { jpegThumbnail: Buffer.from('not retained') }));
  run.history(history);
  run.history(history);
  await tick();
  run.live([image('live')]);
  await tick();
  gate.resolve();
  await run.recorder.drain();
  assert.equal(run.rows.size, 2619);
  assert.equal([...run.rows.values()].filter(row => row.media_status === 'stored').length, 2619);
  assert.equal(run.downloads.length, 2619);
  assert.equal(peak, 4);
  assert.equal(run.downloads[4].key.id, 'live');
  assert.equal('jpegThumbnail' in run.downloads[0].message.imageMessage, false);
  assert.equal(run.recorder.status().mediaFailures, 0);
  assert.equal(run.recorder.status().mediaSkipped, 0);
  await run.recorder.close();
});

test('bounds a much larger history burst, reserves live capacity, and stops queued downloads on disconnect', async () => {
  let canceled = 0;
  const run = await fixture({ download: (_, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { canceled++; reject(signal.reason); }, { once: true });
  }) });
  run.history(Array.from({ length: 9000 }, (_, i) => image(`history_${i}`)));
  run.live([image('live')]);
  await tick();
  assert.equal(run.downloads.length, 4);
  assert.equal(run.rows.get('live').media_status, 'pending');
  assert.equal(run.rows.get('history_8999').media_status, 'skipped');
  assert.equal(run.recorder.status().mediaSkipped, 9000 - (8192 - 128));
  assert.equal(run.recorder.status().mediaFailures, 0);
  run.disconnect();
  await run.recorder.drain();
  assert.equal(canceled, 4);
  assert.equal(run.downloads.length, 4);
  assert.ok([...run.rows.values()].every(row => ['pending', 'skipped'].includes(row.media_status)));
  await run.recorder.close();
});

test('reports safe failure reasons without leaking provider details and still processes later attachments', async () => {
  const concealed = 'raw URL / private chat / test key';
  const run = await fixture({
    download: async ({ key }) => {
      if (key.id === 'expired') throw Object.assign(new Error(concealed), { output: { statusCode: 410 } });
      if (key.id === 'download') throw new Error(concealed);
      if (key.id === 'timeout') throw new DOMException(concealed, 'TimeoutError');
      if (key.id === 'empty') return Readable.from([]);
      return Readable.from([key.id]);
    },
    upload: async (_, __, bytes) => { if (bytes.toString() === 'upload') throw new Error(concealed); },
    lookup: async row => { if (row.message_id === 'lookup') throw new Error(concealed); },
    mark: async (row, patch) => { if (row.message_id === 'mark' && patch.media_status === 'stored') throw new Error(concealed); },
  });
  run.history([
    ...['expired', 'download', 'timeout', 'empty', 'upload', 'lookup', 'mark', 'saved'].map(id => image(id)),
    image('oversized', { fileLength: 10 * 1024 * 1024 + 1 }), image('invalid', { url: 'x'.repeat(5000) }),
  ]);
  await run.recorder.drain();
  const state = run.recorder.status();
  assert.equal(state.mediaFailures, 9);
  assert.equal(state.mediaSkipped, 0);
  assert.deepEqual(state.mediaFailureReasons, {
    download_unavailable: 1, download: 1, download_timeout: 1, empty: 1, upload: 1, status_read: 1, status_write: 1, size_limit: 1, invalid_metadata: 1,
  });
  assert.equal(run.rows.get('saved').media_status, 'stored');
  assert.equal(run.rows.get('mark').media_status, 'failed');
  assert.equal(run.rows.get('lookup').media_status, 'pending', 'no failure stamp without a confirmed row kind');
  assert.ok([...run.rows.values()].filter(row => row.media_status === 'failed').length === 8);
  assert.doesNotMatch(JSON.stringify(run.logs), /raw URL|private chat|test key|fixture\.invalid/);
  await run.recorder.close();
});
