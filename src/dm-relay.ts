import { createHash } from 'node:crypto';
import { z } from 'zod';
import { wireNumber } from './boundary.ts';

const dm = z.string().regex(/^[0-9]{1,30}@(?:lid|s\.whatsapp\.net)$/);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const botId = z.uuid().transform(value => value.toLowerCase());
export const eventId = z.string().regex(/^[0-9]{1,40}$/).refine(value => /[1-9]/.test(value));
export const relayText = z.string().max(4_000).refine(value => Boolean(value.trim()));
const surface = z.object({ account: dm, peer: dm });
const binding = surface.extend({ botId, revision: id, enabledAt: z.number().int().nonnegative() }).strict();
// A private bot is reserved for one originating DM. Fail closed on ambiguous configuration.
const bindings = z.array(binding).max(256).refine(entries =>
  new Set(entries.map(entry => entry.botId)).size === entries.length &&
  new Set(entries.map(routeKey)).size === entries.length);
const batchSchema = z.object({
  type: z.literal('notify'), requestId: z.nullish(z.literal('')),
  peerDataRequestSessionId: z.nullish(z.literal('')), syncType: z.nullish(z.never()),
  messages: z.array(z.unknown()).max(64),
});
const absent = z.nullish(z.never());
const packetSchema = z.object({
  key: z.object({ remoteJid: dm, fromMe: z.literal(false), id, participant: z.nullish(z.literal('')) }),
  message: z.union([
    z.object({ conversation: relayText }).strict(),
    // No quoted/context-bearing text or wrapper variants. Do not normalize away evidence.
    z.object({ extendedTextMessage: z.object({ text: relayText }).strict() }).strict(),
  ]),
  messageTimestamp: wireNumber,
  ephemeralStartTimestamp: absent, ephemeralDuration: absent, ephemeralOffToOn: absent, keepInChat: absent,
});
export const askHandle = z.object({ botId, eventId }).strict();
const provenFinal = askHandle.extend({ kind: z.literal('exact-final'), text: relayText }).strict();
const unavailable = ['unsupported', 'rejected', 'delivery-unknown'] as const;
const askOutcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('accepted'), handle: askHandle }).strict(),
  z.object({ kind: z.enum(unavailable) }).strict(),
]);
const sent = z.object({ kind: z.literal('sent') }).strict();

type Route = Readonly<z.infer<typeof binding>>;
type Surface = Readonly<z.infer<typeof surface>>;
export type AskHandle = Readonly<z.infer<typeof askHandle>>;
export type AskOutcome = z.infer<typeof askOutcome>;
// Only a trusted, final-only server read may implement readFinal. Current PromptQL MCP cannot.
export type ExactExchange = {
  ask: (route: Route, text: string, signal: AbortSignal) => Promise<unknown>;
  readFinal: (route: Route, handle: AskHandle, signal: AbortSignal) => Promise<unknown>;
};
type Source = {
  account: unknown;
  event: unknown;
  // Bound by the caller to the original linked account and socket generation; abort on unlink/disconnect.
  signal: AbortSignal;
  current: (account: string) => boolean;
};
type State = 'not-authorized' | 'busy' | 'duplicate' | 'claim-failed' | 'unsupported' |
  'ask-rejected' | 'delivery-unknown' | 'unverified-final' | 'replied';
type Options = {
  readBindings: () => unknown; // Synchronous trusted consent snapshot; fresh on each gate.
  claim: (key: string) => Promise<boolean>; // Must persist before resolving true.
  exchange: ExactExchange;
  reply: (target: Surface, text: string, signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
};

function routeKey({ account, peer }: Surface) { return JSON.stringify([account, peer]); }
const maxAge = 60_000;
const maxPending = 16;
const maxPerDm = 4;
const exchangeMs = 60_000;

// Offline injection only. No executable wires in a production consent source,
// final reader, or WhatsApp sender. This module has no archive store or credentials.
export function makeDmRelay({ readBindings, claim, exchange, reply, now = Date.now }: Options) {
  const queues = new Map<string, { tail: Promise<State>; size: number }>();
  let pending = 0;

  function routeFor(target: Surface, sentAt: number, source: Source): Route | undefined {
    try {
      const clock = now();
      if (!source.current(target.account) || source.signal.aborted || !Number.isSafeInteger(clock) ||
          !Number.isSafeInteger(sentAt) || clock - sentAt < 0 || clock - sentAt > maxAge) return;
      const parsed = bindings.safeParse(readBindings());
      if (!parsed.success) return;
      const route = parsed.data.find(entry => entry.account === target.account && entry.peer === target.peer);
      // Use strict ordering because WhatsApp timestamps have only whole-second precision.
      if (route && sentAt > route.enabledAt) return Object.freeze(route);
    } catch { /* A broken link or consent source fails closed. */ }
    return undefined;
  }

  async function dispatch(source: Source, target: Surface, initial: Route, sentAt: number, messageId: string, text: string): Promise<State> {
    const signal = AbortSignal.any([source.signal, AbortSignal.timeout(exchangeMs)]);
    function authorized() {
      const route = routeFor(target, sentAt, source);
      return !signal.aborted && route?.botId === initial.botId && route.revision === initial.revision && route.enabledAt === initial.enabledAt;
    }
    if (!authorized()) return 'not-authorized';
    // Do not put the assignment/revision in the key: rebinding doesn't replay old events.
    const key = createHash('sha256').update(JSON.stringify(['dm-mcp-v1', target.account, target.peer, messageId])).digest('hex');
    try {
      const result = await claim(key);
      if (result === false) return 'duplicate';
      if (result !== true) return 'claim-failed';
    } catch { return 'claim-failed'; }
    if (!authorized()) return 'not-authorized';
    let outcome;
    try { outcome = askOutcome.safeParse(await exchange.ask(initial, text, signal)); }
    catch { return 'delivery-unknown'; }
    if (!outcome.success || outcome.data.kind === 'delivery-unknown') return 'delivery-unknown';
    if (outcome.data.kind === 'unsupported') return 'unsupported';
    if (outcome.data.kind === 'rejected') return 'ask-rejected';
    if (outcome.data.kind !== 'accepted' || outcome.data.handle.botId !== initial.botId) return 'unverified-final';
    if (!authorized()) return 'not-authorized';
    const handle = Object.freeze(outcome.data.handle);
    let final;
    try { final = provenFinal.safeParse(await exchange.readFinal(initial, handle, signal)); }
    catch { return 'unverified-final'; }
    if (!final.success || final.data.botId !== handle.botId || final.data.eventId !== handle.eventId) return 'unverified-final';
    if (!authorized()) return 'not-authorized';
    try { return sent.safeParse(await reply(target, final.data.text, signal)).success ? 'replied' : 'delivery-unknown'; }
    catch { return 'delivery-unknown'; }
  }

  function submit(source: Source, target: Surface, initial: Route, sentAt: number, messageId: string, text: string): Promise<State> {
    const key = routeKey(target);
    const queue = queues.get(key) ?? { tail: Promise.resolve<State>('busy'), size: 0 };
    if (pending >= maxPending || queue.size >= maxPerDm) return Promise.resolve('busy');
    pending++;
    queue.size++;
    queue.tail = queue.tail.then(() => dispatch(source, target, initial, sentAt, messageId, text)).finally(() => {
      pending--;
      if (--queue.size === 0) queues.delete(key);
    });
    queues.set(key, queue);
    return queue.tail;
  }

  return function onUpsert(source: Source): Promise<State[]> {
    const account = dm.safeParse(source.account);
    const batch = batchSchema.safeParse(source.event);
    if (!account.success || !batch.success) return Promise.resolve([]);
    const work: Promise<State>[] = [];
    for (const raw of batch.data.messages) {
      const parsed = packetSchema.safeParse(raw);
      if (!parsed.success || !Number.isSafeInteger(parsed.data.messageTimestamp)) continue;
      const { key, message, messageTimestamp } = parsed.data;
      const target = Object.freeze({ account: account.data, peer: key.remoteJid });
      if (target.account === target.peer) continue;
      const sentAt = messageTimestamp * 1000;
      const route = routeFor(target, sentAt, source);
      if (!route) continue;
      const text = 'conversation' in message ? message.conversation : message.extendedTextMessage.text;
      work.push(submit(source, target, route, sentAt, key.id, text));
    }
    return Promise.all(work);
  };
}
