import { setTimeout as wait } from 'node:timers/promises';

export type SavedLink = 'absent' | 'saved' | 'blocked';
export type Recovery = {
  automatic: boolean;
  savedLink: () => Promise<SavedLink>;
  revoked: () => Promise<boolean>;
  blockRevoked: () => Promise<void>;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
};

export const stableConnectionMs = 60_000;
const backoffMs = [2_000, 4_000, 8_000] as const;
export const retryDelay = (attempt: number): number | undefined => backoffMs[attempt];
export const recoveryDelay = (ms: number, signal: AbortSignal) => wait(ms, undefined, { signal });
