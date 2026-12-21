import { createHash } from 'node:crypto';
import { z } from 'zod';
import { botId, eventId, relayBindings } from './dm-relay.ts';
import type { RelayRoute, RelayQuote } from './dm-relay.ts';
import type { OutboundPost } from './relay-artifacts.ts';
import type { VisiblePostReader } from './relay-visible-posts.ts';
import type { RelayState } from './relay-state.ts';

const sent = z.object({ kind: z.literal('sent') }).strict();
const linkId = z.string().regex(/^[0-9]{1,30}@(?:lid|s\.whatsapp\.net)$/);
const page = z.object({ posts: z.array(z.object({ eventId, text: z.string().max(32_000), postedAt: z.number().int(), quoteId: botId.optional() })).max(32),
  floor: z.union([eventId, z.literal('0')]), more: z.boolean() });
const scopeKey = (route: RelayRoute) => createHash('sha256').update(JSON.stringify([route.account, route.peer, route.botId, route.revision, route.enabledAt])).digest('hex');
const cursorSchema = z.union([eventId, z.literal('0')]);
type Session = {
  account: string; signal: AbortSignal; current: () => boolean;
  send: (peer: string, content: OutboundPost, quote: RelayQuote | undefined, authorized: () => boolean) => Promise<unknown>;
};
type Slot = { floor?: string; tail: Promise<void> };

export function makeRelayFeed({ bindings, reader, render, claim, log, state }: {
  bindings: () => unknown; reader: VisiblePostReader; state: Omit<RelayState, 'close'>;
  render: (id: string, text: string, postedAt: number, signal: AbortSignal) => Promise<OutboundPost>;
  claim: (key: string) => Promise<boolean>; log: (safe: string) => void;
}) {
  return function open(session: Session) {
    const slots = new Map<string, Slot>();
    function routes() {
      try {
        if (session.signal.aborted || !session.current() || !linkId.safeParse(session.account).success) return [];
        return (relayBindings.safeParse(bindings()).data ?? []).filter(route => route.account === session.account && route.peer !== session.account && route.enabledAt < Date.now());
      } catch { return []; }
    }
    function active(route: RelayRoute) { return routes().some(current => scopeKey(current) === scopeKey(route)); }
    async function ordered<T>(route: RelayRoute, use: (slot: Slot) => Promise<T>): Promise<T | undefined> {
      if (!active(route)) return undefined;
      const key = scopeKey(route);
      const slot = slots.get(key) ?? { floor: state.floor(key), tail: Promise.resolve() };
      slots.set(key, slot);
      const next = slot.tail.then(async () => active(route) && slots.get(key) === slot ? use(slot) : undefined);
      slot.tail = next.then(() => {}, () => {});
      return next;
    }
    async function prepare(route: RelayRoute, slot: Slot) {
      if (slot.floor !== undefined) return true;
      const watermark = cursorSchema.safeParse(await reader.watermark(route.botId, session.signal)).data;
      if (watermark === undefined || !active(route)) return false;
      state.putFloor(scopeKey(route), watermark);
      slot.floor = watermark;
      return true;
    }
    async function scan(route: RelayRoute) {
      await ordered(route, async slot => {
        // New grants start at the present; the same grant resumes its saved cursor.
        if (slot.floor === undefined) { await prepare(route, slot); return; }
        for (let i = 0; i < 4 && active(route); i++) {
          const start: string = slot.floor;
          const fetched: z.infer<typeof page> | undefined = page.safeParse(await reader.page(route.botId, start, session.signal)).data;
          if (!fetched || BigInt(fetched.floor) < BigInt(start)) return;
          let latest = BigInt(start);
          if (!fetched.posts.every(post => {
            const id = BigInt(post.eventId);
            if (id <= latest || id > BigInt(fetched.floor)) return false;
            latest = id;
            return true;
          })) return;
          for (const post of fetched.posts) {
            if (!active(route)) return;
            if (post.postedAt <= route.enabledAt) continue;
            const sendKey = createHash('sha256').update(JSON.stringify(['dm-mcp-out-v1', route.account, route.peer, route.botId, post.eventId])).digest('hex');
            let content: OutboundPost;
            let quote: RelayQuote | undefined;
            try {
              if (!await reader.isPrivate(route.botId, session.signal) || !active(route)) return;
              content = await render(route.botId, post.text, post.postedAt, session.signal);
              if (!active(route)) return;
              if (!content.text && !content.files.length) continue;
              if (!await reader.isPrivate(route.botId, session.signal) || !active(route)) return;
              quote = post.quoteId ? state.quote(scopeKey(route), post.quoteId) : undefined;
              if (!await claim(sendKey) || !active(route)) continue;
            } catch { log('DM relay could not prepare a post.'); return; }
            try {
              const result = await session.send(route.peer, content, quote, () => active(route));
              if (!sent.safeParse(result).success) log('DM relay send outcome unknown.');
            } catch { log('DM relay send outcome unknown.'); }
          }
          if (!active(route)) return;
          state.putFloor(scopeKey(route), fetched.floor);
          slot.floor = fetched.floor;
          if (!fetched.more) return;
        }
      });
    }
    let polling = false;
    let offset = 0;
    let lastPruned = 0;
    async function tick() {
      if (polling) return;
      polling = true;
      try {
        const all = routes();
        const valid = new Set(all.map(scopeKey));
        if (Date.now() - lastPruned >= 60_000) {
          const configured = relayBindings.safeParse(bindings()).data ?? [];
          state.prune(configured.map(scopeKey));
          lastPruned = Date.now();
        }
        for (const key of slots.keys()) if (!valid.has(key)) slots.delete(key);
        if (!all.length) return;
        offset %= all.length;
        const some = all.concat(all).slice(offset, offset + Math.min(all.length, 4));
        offset += some.length;
        await Promise.all(some.map(route => scan(route).catch(() => log('DM relay could not read new posts.'))));
      } finally { polling = false; }
    }
    return {
      tick,
      // Serialize watermark/ask/quote registration against the read for this route.
      submit: (route: RelayRoute, quote: RelayQuote, ask: () => Promise<string | undefined>) => ordered(route, async slot => {
        if (!await prepare(route, slot) || !await reader.isPrivate(route.botId, session.signal) || !active(route)) return false;
        const event = await ask();
        if (!event || !active(route)) return false;
        const message = botId.safeParse(await reader.inputMessageId(route.botId, event, session.signal)).data;
        if (message && active(route)) state.putQuote(scopeKey(route), message, quote);
        return true;
      }),
    };
  };
}
