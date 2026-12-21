import { boundedMedia, MediaError } from './media.js';

const WORKERS = 4;
const CAPACITY = 8192;
const LIVE_RESERVE = 128;

// Queue only attachment descriptors, never complete history events or downloaded bytes.
export function makeMediaQueue(run) {
  const live = new Map();
  const history = new Map();
  const active = new Set();
  const workers = new Set();

  function pump() {
    while (workers.size < WORKERS && (live.size || history.size)) {
      const queue = live.size ? live : history;
      const [key, job] = queue.entries().next().value;
      queue.delete(key);
      active.add(key);
      const worker = Promise.resolve().then(() => run(job)).finally(() => {
        active.delete(key);
        workers.delete(worker);
        pump();
      });
      workers.add(worker);
    }
  }

  return {
    add(key, job, isLive) {
      if (active.has(key) || live.has(key)) return 'duplicate';
      if (history.has(key)) {
        if (isLive) {
          live.set(key, history.get(key));
          history.delete(key);
        }
        return 'duplicate';
      }
      const limit = isLive ? CAPACITY : CAPACITY - LIVE_RESERVE;
      if (active.size + live.size + history.size >= limit) return 'full';
      (isLive ? live : history).set(key, job);
      pump();
      return 'queued';
    },
    async drain() {
      while (workers.size) await Promise.all(workers);
    },
  };
}

export async function saveMedia({ job, active, written, download, signal, store, status, log }) {
  if (!active() || !await written || !active()) return;
  const { row, path } = job;
  let stage = 'status_read';
  try {
    const saved = await store.mediaStatus(row);
    if (!['pending', 'failed', 'skipped'].includes(saved) || !active()) return;
    stage = 'download';
    const bytes = await boundedMedia(job, download, signal);
    if (!active()) return;
    stage = 'upload';
    await store.uploadMedia(path, row.media_mime, bytes);
    stage = 'status_write';
    await store.markMedia(row, { media_status: 'stored', media_path: path, media_size: bytes.length });
  } catch (error) {
    if (!active()) return;
    let reason = stage;
    if (stage === 'download') {
      const code = error?.output?.statusCode ?? error?.status;
      if (error instanceof MediaError) reason = error.reason;
      else if (error?.name === 'TimeoutError') reason = 'download_timeout';
      else if (code === 404 || code === 410) reason = 'download_unavailable';
    }
    status.mediaFailures++;
    status.mediaFailureReasons[reason] = (status.mediaFailureReasons[reason] ?? 0) + 1;
    log(`Could not save a WhatsApp attachment (${reason}).`);
    if (stage !== 'status_read') {
      await store.markMedia(row, { media_status: 'failed' }).catch(() => log('Could not record attachment failure status.'));
    }
  }
}
