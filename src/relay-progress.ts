import type { Logger } from './boundary.ts';

export type RelayPresence = (address: string, preparation: 'composing' | 'paused') => Promise<void>;

// One short, best-effort pulse for a fresh job. Never refresh it or hold the reply for it.
export function relayProgress({ allowed, update, signal, log }: {
  allowed: () => Promise<boolean>; update: (state: 'composing' | 'paused') => Promise<void>;
  signal: AbortSignal; log: Logger;
}) {
  let preparing = true;
  let attempted = false;
  const stop = () => {
    if (!preparing) return;
    preparing = false;
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    void show.then(async () => {
      if (attempted && !signal.aborted && await allowed() && !signal.aborted) await update('paused');
    }).catch(() => log('DM relay preparation indicator could not be cleared.'));
  };
  const timer = setTimeout(stop, 8_000);
  timer.unref();
  const show = Promise.resolve().then(async () => {
    if (!preparing || signal.aborted || !await allowed() || !preparing || signal.aborted) return;
    attempted = true;
    await update('composing');
  }).catch(() => log('DM relay preparation indicator could not be shown.'));
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  return stop;
}
