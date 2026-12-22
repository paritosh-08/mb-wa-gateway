import { boundedMedia, MediaError } from './media.ts';
import type { DownloadMedia, MediaFailureReason, MediaJob } from './media.ts';
import { errorMetadata } from './boundary.ts';
import type { Logger } from './boundary.ts';
import type { Store } from './store.ts';

type MediaCounters = { mediaFailures: number; mediaFailureReasons: Partial<Record<MediaFailureReason, number>> };
export type MediaWork = { job: MediaJob; active: () => boolean; written: Promise<boolean>; download: DownloadMedia; signal: AbortSignal; status: MediaCounters };

const WORKERS = 4;
const CAPACITY = 8192;
const LIVE_RESERVE = 128;

// Queue only attachment descriptors, never complete history events or downloaded bytes.
export function makeMediaQueue<Job extends object>(run: (job: Job) => Promise<void>) {
  const live = new Map<string, Job>();
  const history = new Map<string, Job>();
  const active = new Set<string>();
  const workers = new Set<Promise<void>>();

  function pump() {
    while (workers.size < WORKERS && (live.size || history.size)) {
      const queue = live.size ? live : history;
      const entry = queue.entries().next();
      if (entry.done) return;
      const [key, job] = entry.value;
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
    add(key: string, job: Job, isLive: boolean) {
      if (active.has(key) || live.has(key)) return 'duplicate';
      if (history.has(key)) {
        if (isLive) {
          const existing = history.get(key);
          if (existing !== undefined) live.set(key, existing);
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

export async function saveMedia({ job, active, written, download, signal, store, status, log }: MediaWork & { store: Pick<Store, 'mediaStatus' | 'uploadMedia' | 'markMedia'>; log: Logger }) {
  if (!active() || !await written || !active()) return;
  const { row, path } = job;
  let stage: 'status_read' | 'download' | 'upload' | 'status_write' = 'status_read';
  try {
    const saved = await store.mediaStatus(row);
    if ((saved !== 'pending' && saved !== 'failed' && saved !== 'skipped') || !active()) return;
    stage = 'download';
    const bytes = await boundedMedia(job, download, signal);
    if (!active()) return;
    stage = 'upload';
    await store.uploadMedia(path, row.media_mime, bytes);
    stage = 'status_write';
    await store.markMedia(row, { media_status: 'stored', media_path: path, media_size: bytes.length });
    log('Saved a WhatsApp attachment.', { level: 'debug', kind: row.media_kind ?? undefined, bytes: bytes.length });
  } catch (error) {
    if (!active()) return;
    let reason: MediaFailureReason = stage;
    if (stage === 'download') {
      const metadata = errorMetadata.safeParse(error).data;
      const code = metadata?.output?.statusCode ?? metadata?.status;
      if (error instanceof MediaError) reason = error.reason;
      else if ((error instanceof DOMException ? error.name : metadata?.name) === 'TimeoutError') reason = 'download_timeout';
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
