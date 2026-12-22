import type { Logger } from './boundary.ts';

export type RelayPresence = (address: string, preparation: 'composing' | 'paused') => Promise<void>;

// WhatsApp drops the typing indicator by itself, so repeat it until stopped. Best effort: never hold the reply for it.
export function relayProgress({ allowed, update, signal, log, everyMs = 8_000 }: {
  allowed: () => Promise<boolean>; update: (state: 'composing' | 'paused') => Promise<void>;
  signal: AbortSignal; log: Logger; everyMs?: number;
}) {
  let preparing = true;
  let attempted = false;
  let showing = false;
  let last = Promise.resolve();
  async function show() {
    showing = true;
    try {
      if (signal.aborted || !await allowed() || !preparing || signal.aborted) return;
      attempted = true;
      await update('composing');
    } catch {
      clearInterval(timer);
      log('DM relay preparation indicator could not be shown.');
    } finally { showing = false; }
  }
  const stop = () => {
    if (!preparing) return;
    preparing = false;
    clearInterval(timer);
    signal.removeEventListener('abort', stop);
    void last.then(async () => {
      if (attempted && !signal.aborted && await allowed() && !signal.aborted) await update('paused');
    }).catch(() => log('DM relay preparation indicator could not be cleared.'));
  };
  const timer = setInterval(() => { if (!showing) last = show(); }, everyMs);
  timer.unref();
  if (signal.aborted) stop();
  else {
    signal.addEventListener('abort', stop, { once: true });
    last = show();
  }
  return stop;
}
