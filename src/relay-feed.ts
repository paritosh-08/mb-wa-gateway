import { createHash } from 'node:crypto';
import { z } from 'zod';
import { relayBindings } from './dm-relay.ts';
import type { RelayRoute, RelaySubmit } from './dm-relay.ts';
import type { OutboundPost } from './relay-artifacts.ts';
import type { McpReply } from './promptql-relay-mcp.ts';
import type { RelayState } from './relay-state.ts';
import { relaySendSuppression } from './relay-send-policy.ts';

const sent = z.object({ kind: z.literal('sent') }).strict();
type Session = {
  account: string; signal: AbortSignal; current: () => boolean;
  peerPhone: (address: string) => Promise<string | undefined>;
  send: (address: string, expectedPhone: string, content: OutboundPost, authorized: () => Promise<boolean>) => Promise<unknown>;
};
type Transports = {
  signal: AbortSignal;
  current: () => Promise<boolean>;
  claim: (key: string) => Promise<boolean | undefined>;
  wait: (botId: string, cursor: string, signal: AbortSignal) => Promise<McpReply | undefined>;
  render: (text: string, artifacts: unknown[], signal: AbortSignal) => Promise<OutboundPost>;
};
export function makeRelayFeed({ bindings, transports, log, state }: {
  bindings: () => unknown | Promise<unknown>; state: RelayState;
  transports: (route: RelayRoute) => Promise<Transports | undefined>;
  log: (safe: string) => void;
}) {
  return function open(session: Session) {
    const busy = new Set<string>();
    const nextCheck = new Map<string, number>();
    const waiting = new Set<Promise<void>>();
    const linked = (route: RelayRoute) => !session.signal.aborted && session.current() && route.account === session.account && route.peer !== session.account;
    const validPeer = async (route: RelayRoute, address: string) => linked(route) && await session.peerPhone(address) === route.peer && linked(route);
    async function scan(route: RelayRoute) {
      if (!linked(route) || busy.has(route.revision)) return;
      busy.add(route.revision);
      try {
        const job = await state.job(route.revision);
        if (!job || !linked(route)) return;
        if (job.expired) { await state.complete(route.revision, job.eventId); return; }
        if (!await validPeer(route, job.address)) return;
        const selected = await transports(route);
        if (!selected) return;
        const signal = AbortSignal.any([session.signal, selected.signal]);
        if (signal.aborted) return;
        const result = await selected.wait(route.botId, job.eventId, signal);
        if (signal.aborted || !linked(route)) return;
        if (!result || result.status === 'analyzing' || result.status === 'waiting_approval') {
          // A transport failure or requested approval may return immediately.
          nextCheck.set(route.revision, Date.now() + 5_000);
          return;
        }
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
        if (claim) {
          const authorized = async () => !signal.aborted && linked(route) && await selected.current() && !signal.aborted && linked(route);
          if (!await authorized() || !await validPeer(route, job.address)) return;
          try {
            const receipt = await session.send(job.address, route.peer, content, authorized);
            const skipped = relaySendSuppression.safeParse(receipt).data;
            if (skipped) log(`DM relay skipped reply or remainder: ${skipped.reason}.`);
            else if (!sent.safeParse(receipt).success) log('DM relay send outcome unknown.');
          } catch { log('DM relay send outcome unknown.'); }
        }
        await state.complete(route.revision, job.eventId);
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
        if (!all.length) return;
        offset %= all.length;
        let considered = 0;
        for (; considered < all.length && waiting.size < 4; considered++) {
          const route = all[(offset + considered) % all.length];
          if (!route || busy.has(route.revision) || (nextCheck.get(route.revision) ?? 0) > Date.now()) continue;
          nextCheck.delete(route.revision);
          const work = scan(route).catch(() => log('DM relay could not read an MCP response.'));
          waiting.add(work);
          void work.finally(() => waiting.delete(work));
        }
        offset = (offset + considered) % all.length;
      } finally { scheduling = false; }
    }
    const submit: RelaySubmit = async (route, address, ask) => {
      if (!linked(route) || busy.has(route.revision)) return false;
      busy.add(route.revision);
      try {
        const existing = await state.job(route.revision);
        if (existing && !existing.expired) return false; // Never overlap MCP asks on one bot.
        if (existing && !await state.complete(route.revision, existing.eventId)) return false;
        if (!await validPeer(route, address)) return false;
        nextCheck.delete(route.revision);
        const cursor = await ask();
        if (!cursor) return false;
        // Keep the receipt through a link loss, but never deliver without a
        // matching active WhatsApp link and a freshly checked registration.
        return await state.enqueue(route.revision, cursor, address);
      } finally { busy.delete(route.revision); }
    };
    return { tick, submit };
  };
}
