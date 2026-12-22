import { createHash } from 'node:crypto';
import type { Logger } from './boundary.ts';
import { z } from 'zod';
import { relayBindings } from './dm-relay.ts';
import type { RelayRoute, RelaySubmit } from './dm-relay.ts';
import type { OutboundPost } from './relay-artifacts.ts';
import type { McpReply } from './promptql-relay-mcp.ts';
import type { RelayState } from './relay-state.ts';
import { relaySendSuppression } from './relay-send-policy.ts';
import { relayProgress } from './relay-progress.ts';
import type { RelayPresence } from './relay-progress.ts';

const sent = z.object({ kind: z.literal('sent') }).strict();
type Session = {
  account: string; signal: AbortSignal; current: () => boolean;
  peerPhone: (address: string) => Promise<string | undefined>;
  presence?: RelayPresence;
  send: (address: string, expectedPhone: string, content: OutboundPost, authorized: () => Promise<boolean>) => Promise<unknown>;
};
type Transports = {
  signal: AbortSignal;
  current: () => Promise<boolean>;
  claim: (key: string) => Promise<boolean | undefined>;
  wait: (botId: string, cursor: string, signal: AbortSignal) => Promise<McpReply | undefined>;
  render: (text: string, artifacts: unknown[], signal: AbortSignal) => Promise<OutboundPost>;
};
export function makeRelayFeed({ bindings, transports, log, state, now = Date.now }: {
  bindings: () => unknown | Promise<unknown>; state: RelayState; now?: () => number;
  transports: (route: RelayRoute) => Promise<Transports | undefined>;
  log: Logger;
}) {
  return function open(session: Session) {
    const busy = new Set<string>();
    // One job per DM covers every question since its first unanswered one.
    const posting = new Set<string>();
    const latest = new Map<string, { eventId?: string }>();
    const settling = new Map<string, Promise<void>>();
    const nextCheck = new Map<string, number>();
    const waiting = new Set<Promise<void>>();
    const progress = new Map<string, { eventId: string; stop?: () => void }>();
    const forgetProgress = (revision: string) => {
      progress.get(revision)?.stop?.();
      progress.delete(revision);
    };
    const linked = (route: RelayRoute) => !session.signal.aborted && session.current() && route.account === session.account && route.peer !== session.account;
    const validPeer = async (route: RelayRoute, address: string) => linked(route) && await session.peerPhone(address) === route.peer && linked(route);
    // Call without awaiting after the overlap check: a question asked from here on gets its own job.
    async function settle(revision: string, work: () => Promise<void>) {
      const done = work();
      settling.set(revision, done.catch(() => {}));
      try { await done; } finally { settling.delete(revision); }
    }
    async function scan(route: RelayRoute) {
      if (!linked(route) || busy.has(route.revision)) return;
      busy.add(route.revision);
      try {
        const before = latest.get(route.revision);
        const overlapped = () => posting.has(route.revision) || latest.get(route.revision) !== before;
        const job = await state.job(route.revision);
        const update = session.presence;
        const prepared = progress.get(route.revision);
        if (!job || prepared?.eventId !== job.eventId || job.expired) forgetProgress(route.revision);
        if (!job || !linked(route)) return;
        // The first question is over, but a later one may still be waiting for its answer.
        const closeAndFollow = async () => {
          const next = before?.eventId;
          if (await state.complete(route.revision, job.eventId) && next && next !== job.eventId) await state.enqueue(route.revision, next, job.address);
        };
        if (job.expired) {
          if (overlapped()) return;
          await settle(route.revision, closeAndFollow);
          return;
        }
        if (!await validPeer(route, job.address)) { forgetProgress(route.revision); return; }
        const selected = await transports(route);
        if (!selected) { forgetProgress(route.revision); return; }
        const signal = AbortSignal.any([session.signal, selected.signal]);
        if (signal.aborted) { forgetProgress(route.revision); return; }
        // The read below can block until the reply is ready, so show typing first.
        if (update && prepared?.eventId === job.eventId && !prepared.stop) {
          prepared.stop = relayProgress({ signal, log, update: phase => update(job.address, phase),
            allowed: async () => !signal.aborted && linked(route) && await selected.current() && await validPeer(route, job.address),
          });
        }
        const read = await selected.wait(route.botId, job.eventId, signal);
        // This result may not cover a question asked during the wait. Read again.
        const result: McpReply | undefined = read && read.status !== 'waiting_approval' && overlapped() ? { status: 'analyzing', artifacts: [] } : read;
        if (signal.aborted || !linked(route)) { forgetProgress(route.revision); return; }
        if (result?.status !== 'analyzing') forgetProgress(route.revision);
        if (!result || result.status === 'analyzing' || result.status === 'waiting_approval') {
          // A transport failure or requested approval may return immediately.
          nextCheck.set(route.revision, now() + 5_000);
          return;
        }
        await settle(route.revision, async () => {
          if (result.status !== 'completed') {
            await state.complete(route.revision, job.eventId);
            return;
          }
          const content = await selected.render(result.message ?? '', result.artifacts, signal);
          if (signal.aborted || !await validPeer(route, job.address)) return;
          if (!content.text && !content.files.length) { await state.complete(route.revision, job.eventId); return; }
          const key = createHash('sha256').update(JSON.stringify(['dm-mcp-answer-v1', route.revision, job.eventId])).digest('hex');
          const claim = await selected.claim(key);
          if (claim === undefined) return;
          // This answer was already sent, for example just before a restart.
          if (!claim) { await closeAndFollow(); return; }
          const authorized = async () => !signal.aborted && linked(route) && await selected.current() && !signal.aborted && linked(route);
          if (!await authorized() || !await validPeer(route, job.address)) return;
          try {
            const receipt = await session.send(job.address, route.peer, content, authorized);
            const skipped = relaySendSuppression.safeParse(receipt).data;
            if (skipped) log(`DM relay skipped reply or remainder: ${skipped.reason}.`);
            else if (!sent.safeParse(receipt).success) log('DM relay send outcome unknown.');
            else log('DM relay reply sent.', { level: 'info' });
          } catch { log('DM relay send outcome unknown.'); }
          await state.complete(route.revision, job.eventId);
        });
      } finally { busy.delete(route.revision); }
    }
    let scheduling = false;
    let offset = 0;
    async function tick() {
      if (scheduling || session.signal.aborted || !session.current() || waiting.size >= 4) return;
      scheduling = true;
      try {
        const all = relayBindings.parse(await bindings()).filter(linked);
        const revisions = new Set(all.map(route => route.revision));
        for (const revision of nextCheck.keys()) if (!revisions.has(revision)) nextCheck.delete(revision);
        for (const revision of latest.keys()) if (!revisions.has(revision)) latest.delete(revision);
        for (const revision of progress.keys()) if (!revisions.has(revision)) forgetProgress(revision);
        if (!all.length) return;
        offset %= all.length;
        let considered = 0;
        for (; considered < all.length && waiting.size < 4; considered++) {
          const route = all[(offset + considered) % all.length];
          if (!route || busy.has(route.revision) || (nextCheck.get(route.revision) ?? 0) > now()) continue;
          nextCheck.delete(route.revision);
          const work = scan(route).catch(() => {
            forgetProgress(route.revision);
            log('DM relay could not read an MCP response.');
          });
          waiting.add(work);
          void work.finally(() => waiting.delete(work));
        }
        offset = (offset + considered) % all.length;
      } finally { scheduling = false; }
    }
    // makeDmRelay runs one submit at a time per DM.
    const submit: RelaySubmit = async (route, address, ask) => {
      const { revision } = route;
      let cursor: string | undefined;
      try {
        if (!await validPeer(route, address)) return false;
        cursor = await ask(() => { posting.add(revision); });
        if (!cursor) return false;
        await settling.get(revision);
        const existing = await state.job(revision);
        if (existing && !existing.expired) return true;
        if (existing && !await state.complete(revision, existing.eventId)) return false;
        nextCheck.delete(revision);
        // Keep the receipt through a link loss, but never deliver without a
        // matching active WhatsApp link and a freshly checked registration.
        const enqueued = await state.enqueue(revision, cursor, address);
        if (enqueued && session.presence && linked(route)) {
          forgetProgress(revision);
          progress.set(revision, { eventId: cursor });
        }
        return enqueued;
      } finally {
        // Even an ask with a lost receipt may have changed what the bot is answering.
        if (posting.delete(revision)) latest.set(revision, { eventId: cursor ?? latest.get(revision)?.eventId });
      }
    };
    return { tick, submit };
  };
}
