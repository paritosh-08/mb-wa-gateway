import { setTimeout as delay } from 'node:timers/promises';

export type RelayTyping = (address: string, text: string, signal: AbortSignal) => Promise<void>;

// Length-based typing pause after a completed reply arrives, capped at 10s.
// 0.5s plus 20ms per character gives a brief pause for short replies.
export function relayTypingDelay(text: string) {
  return Math.min(10_000, 500 + text.length * 20);
}

// An abort only ends the wait early. The caller must recheck the link before it sends.
const untilAborted = (ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }).catch(() => {});

export function makeRelayTyping({ blocked, show, wait = untilAborted }: {
  blocked: () => string | undefined; show: (address: string) => Promise<void>;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}): RelayTyping {
  return async (address, text, signal) => {
    // The send guard would skip this reply, so do not announce or delay it.
    if (signal.aborted || blocked()) return;
    // Presence is best effort; the bounded pause is the delay the user expects.
    void show(address).catch(() => {});
    await wait(relayTypingDelay(text), signal);
  };
}
