import { createHash } from 'node:crypto';
import { z } from 'zod';
import { botId, eventId, relayBindings } from './dm-relay.ts';
import type { RelayRoute, RelayQuote } from './dm-relay.ts';
import type { OutboundPost } from './relay-artifacts.ts';
import type { VisiblePostReader } from './relay-visible-posts.ts';
import type { RelayState } from './relay-state.ts';
import { relayPhone } from './relay-address.ts';

const sent = z.object({ kind: z.literal('sent') }).strict();
const page = z.object({ posts: z.array(z.object({ eventId, text: z.string().max(32_000), postedAt: z.number().int(), quoteId: botId.optional() })).max(32),
  floor: z.union([eventId, z.literal('0')]), more: z.boolean() });
const scopeKey = (route: RelayRoute) => createHash('sha256').update(JSON.stringify([route.account, route.peer, route.botId, route.revision, route.enabledAt])).digest('hex');
const cursorSchema = z.union([eventId, z.literal('0')]);
type Session = {
  account: string; signal: AbortSignal; current: () => boolean;
  peerPhone: (address: string) => Promise<string | undefined>;
  send: (address: string, expectedPhone: string, content: OutboundPost, quote: RelayQuote | undefined, authorized: () => boolean) => Promise<unknown>;
};
type Slot = { floor?: string; tail: Promise<void> };

type Transports = {
  signal?: AbortSignal;
  reader: Pick<VisiblePostReader, 'isPrivate' | 'watermark' | 'inputMessageId' | 'page'>;
  render: (id: string, text: string, postedAt: number, signal: AbortSignal) => Promise<OutboundPost>;
};
export function makeRelayFeed({ bindings, transports, claim, log, state }: {
  bindings: () => unknown; state: Omit<RelayState, 'close'>;
  transports: (route: RelayRoute) => Transports | undefined;
  claim: (key: string) => Promise<boolean>; log: (safe: string) => void;
}) {
  return function open(session: Session) {
    const slots = new Map<string, Slot>();
    function routes() {
      try {
        if (session.signal.aborted || !session.current() || !relayPhone.safeParse(session.account).success) return [];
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
    const taskSignal = (selected: Transports) => selected.signal ? AbortSignal.any([session.signal, selected.signal]) : session.signal;
    async function prepare(route: RelayRoute, slot: Slot, reader: Transports['reader'], signal: AbortSignal) {
      if (signal.aborted) return false;
      if (slot.floor !== undefined) return true;
      const watermark = cursorSchema.safeParse(await reader.watermark(route.botId, signal)).data;
      if (watermark === undefined || signal.aborted || !active(route)) return false;
      state.putFloor(scopeKey(route), watermark);
      slot.floor = watermark;
      return true;
    }
    async function scan(route: RelayRoute) {
      await ordered(route, async slot => {
        const selected = transports(route);
        if (!selected) return;
        const { reader, render } = selected;
        const signal = taskSignal(selected);
        // New registrations start at the present; reconnects and PAT rotations retain their cursor.
        if (slot.floor === undefined) { await prepare(route, slot, reader, signal); return; }
        const address = state.address(scopeKey(route));
        if (!address || await session.peerPhone(address) !== route.peer || signal.aborted || !active(route)) return;
        for (let i = 0; i < 4 && !signal.aborted && active(route); i++) {
          const start: string = slot.floor;
          const fetched: z.infer<typeof page> | undefined = page.safeParse(await reader.page(route.botId, start, signal)).data;
          if (!fetched || signal.aborted || BigInt(fetched.floor) < BigInt(start)) return;
          let latest = BigInt(start);
          if (!fetched.posts.every(post => {
            const id = BigInt(post.eventId);
            if (id <= latest || id > BigInt(fetched.floor)) return false;
            latest = id;
            return true;
          })) return;
          for (const post of fetched.posts) {
            if (signal.aborted || !active(route)) return;
            if (post.postedAt <= route.enabledAt) continue;
            const sendKey = createHash('sha256').update(JSON.stringify(['dm-mcp-out-v1', route.account, route.peer, route.botId, post.eventId])).digest('hex');
            let content: OutboundPost;
            let quote: RelayQuote | undefined;
            try {
              if (!await reader.isPrivate(route.botId, signal) || signal.aborted || !active(route)) return;
              content = await render(route.botId, post.text, post.postedAt, signal);
              if (signal.aborted || !active(route)) return;
              if (!content.text && !content.files.length) continue;
              if (!await reader.isPrivate(route.botId, signal) || signal.aborted || !active(route)) return;
              quote = post.quoteId ? state.quote(scopeKey(route), post.quoteId) : undefined;
              if (await session.peerPhone(address) !== route.peer || signal.aborted || !active(route)) return;
              if (!await claim(sendKey) || !active(route)) continue;
              // If the PAT changed during the local claim, verify the same bot under
              // the new lease. A rotation does not replace the registration.
              if (signal.aborted) {
                const replacement = transports(route);
                if (!replacement) return;
                const currentSignal = taskSignal(replacement);
                if (!await replacement.reader.isPrivate(route.botId, currentSignal) || currentSignal.aborted || !active(route)) return;
              }
            } catch { log('DM relay could not prepare a post.'); return; }
            try {
              const sameChatQuote = quote?.key.remoteJid === address ? quote : undefined;
              const result = await session.send(address, route.peer, content, sameChatQuote, () => active(route));
              if (!sent.safeParse(result).success) log('DM relay send outcome unknown.');
            } catch { log('DM relay send outcome unknown.'); }
          }
          if (signal.aborted || !active(route)) return;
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
        const selected = transports(route);
        if (!selected) return false;
        const { reader } = selected;
        const signal = taskSignal(selected);
        if (!await prepare(route, slot, reader, signal) || !await reader.isPrivate(route.botId, signal) || signal.aborted || !active(route)) return false;
        const address = quote.key.remoteJid;
        if (await session.peerPhone(address) !== route.peer || signal.aborted || !active(route)) return false;
        state.putAddress(scopeKey(route), address);
        const event = await ask();
        if (!event || !active(route)) return false;
        const next = transports(route);
        if (!next) return false;
        const quoteSignal = taskSignal(next);
        const message = botId.safeParse(await next.reader.inputMessageId(route.botId, event, quoteSignal)).data;
        if (message && !quoteSignal.aborted && active(route)) state.putQuote(scopeKey(route), message, quote);
        return true;
      }),
    };
  };
}
