import { closeSync, constants, openSync, readSync, writeFileSync } from 'node:fs';
import { WAMessageStatus } from 'baileys';
import { join } from 'node:path';
import { z } from 'zod';
import { errorMetadata } from './boundary.ts';
import type { Logger } from './boundary.ts';
import { providerRelayPause } from './control.ts';
import type { relaySendPause } from './control.ts';

type ProviderPause = z.infer<typeof providerRelayPause>;
export const relaySendSuppression = z.object({ kind: z.literal('suppressed'),
  reason: z.enum(['busy', 'account_limit', 'paused', 'authorization_changed']),
}).strict();
export type RelaySendSuppression = z.infer<typeof relaySendSuppression>;
type Suppression = RelaySendSuppression['reason'];
export type RelaySendResult = { kind: 'sent' } | { kind: 'delivery-unknown' } | RelaySendSuppression;
export const suppressed = (reason: Suppression): RelaySendResult => ({ kind: 'suppressed', reason });

const codes = z.union([z.literal(429), z.literal(463), z.literal('429'), z.literal('463')]);
const rejected = z.object({ data: z.unknown(), status: z.unknown(), output: z.object({ statusCode: z.unknown() }).optional() });
const reachoutTimeLock = z.object({ reachoutTimeLock: z.object({ isActive: z.literal(true) }) });
const errorAck = z.object({ key: z.object({ fromMe: z.literal(true), id: z.string().min(1) }),
  update: z.object({ status: z.literal(WAMessageStatus.ERROR), messageStubParameters: z.tuple([codes]).rest(z.unknown()) }),
});
const messageUpdates = z.array(z.unknown());
const disconnectError = z.object({ lastDisconnect: z.object({ error: z.unknown() }) });
function pauseCode(input: unknown): ProviderPause | undefined {
  const code = codes.safeParse(input).data;
  if (code === 429 || code === '429') return 'provider_rate_limited';
  // Baileys 7.2 can report 463 for an account restriction or a missing privacy token. Pause for review either way.
  if (code === 463 || code === '463') return 'provider_restriction';
  return undefined;
}

export const relayPauseMarker = '.relay-send-paused';
export function relayPauseFile(authDir: string) {
  const path = join(authDir, relayPauseMarker);
  return {
    read(): unknown {
      let fd: number;
      try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
      catch (error) {
        if (errorMetadata.safeParse(error).data?.code === 'ENOENT') return null;
        throw error;
      }
      try {
        const buffer = Buffer.alloc(64);
        const length = readSync(fd, buffer);
        return length < buffer.length ? buffer.toString('utf8', 0, length) : undefined;
      } finally { closeSync(fd); }
    },
    // Do not overwrite a pause or follow symlinks. A partially written marker also stops sending on startup.
    write: (reason: ProviderPause) => writeFileSync(path, reason, { mode: 0o600, flag: 'wx', flush: true }),
  };
}

type PauseFile = ReturnType<typeof relayPauseFile>;
type Attempt = (authorized: () => Promise<boolean>, send: () => Promise<boolean>,
  beforeSend?: () => Promise<RelaySendSuppression | undefined>) => Promise<RelaySendResult>;
const maxStarts = 10, windowMs = 60_000, minSpacingMs = 2_000;
export function makeRelaySendPolicy(file: PauseFile, log: Logger, now = () => performance.now(), wait = (ms: number) => Bun.sleep(ms)) {
  let pause: z.infer<typeof relaySendPause> | null = null;
  try {
    const saved = file.read();
    if (saved !== null) pause = providerRelayPause.safeParse(saved).data ?? 'pause_state_unavailable';
  } catch { pause = 'pause_state_unavailable'; }
  if (pause === 'pause_state_unavailable') log('DM relay sends are paused: pause state is unreadable. Inspect the auth volume.');

  function stop(reason: ProviderPause | undefined) {
    if (!reason || pause) return;
    pause = reason;
    log(`DM relay sends paused: ${reason}.`);
    try { file.write(reason); }
    catch { log('Could not persist the DM relay send pause. Keep relay disabled at restart until the auth volume is checked.'); }
  }
  function observeError(value: unknown) {
    const error = rejected.safeParse(value).data;
    if (error) stop(pauseCode(error.data) ?? pauseCode(error.output?.statusCode) ?? pauseCode(error.status));
  }
  function observeConnection(update: unknown) {
    if (reachoutTimeLock.safeParse(update).success) stop('provider_restriction');
    const error = disconnectError.safeParse(update).data?.lastDisconnect.error;
    observeError(error);
  }
  function observeMessageUpdates(raw: unknown) {
    for (const row of messageUpdates.safeParse(raw).data ?? []) {
      const ack = errorAck.safeParse(row).data;
      if (ack) stop(pauseCode(ack.update.messageStubParameters[0]));
    }
  }

  const starts: number[] = [];
  let lastStart: number | undefined;
  let active = false;
  const full = () => {
    const boundary = now() - windowMs;
    while (starts[0] !== undefined && starts[0] <= boundary) starts.shift();
    return starts.length >= maxStarts;
  };
  const attempt: Attempt = async (authorized, send, beforeSend) => {
    if (pause) return suppressed('paused');
    if (full()) return suppressed('account_limit');
    if (lastStart !== undefined) {
      const earliest = lastStart + minSpacingMs;
      while (!pause && now() < earliest) await wait(Math.ceil(earliest - now()));
    }
    // Check immediately before crossing the outbound boundary, including after a wait.
    if (pause) return suppressed('paused');
    if (!await authorized()) return suppressed('authorization_changed');
    if (pause) return suppressed('paused');
    if (beforeSend !== undefined) {
      const stopped = await beforeSend();
      if (stopped) return stopped;
      if (pause) return suppressed('paused');
      if (!await authorized()) return suppressed('authorization_changed');
      if (pause) return suppressed('paused');
    }
    lastStart = now();
    starts.push(lastStart);
    try {
      return await send() ? { kind: 'sent' } : { kind: 'delivery-unknown' };
    } catch (error) {
      observeError(error);
      return { kind: 'delivery-unknown' };
    }
  };
  return { status: () => pause, observeConnection, observeMessageUpdates, observeError,
    async sendReply(run: (send: Attempt) => Promise<RelaySendResult>): Promise<RelaySendResult> {
      if (pause) return suppressed('paused');
      // One reply at a time across the linked number. No backlog to replay after a pause.
      if (active) return suppressed('busy');
      active = true;
      try { return await run(attempt); }
      finally { active = false; }
    },
  };
}
export type RelaySendPolicy = ReturnType<typeof makeRelaySendPolicy>;
