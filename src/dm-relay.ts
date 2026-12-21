import { createHash } from 'node:crypto';
import { z } from 'zod';
import { wireNumber } from './boundary.ts';

import { relayAddress, relayPhone, senderPhone } from './relay-address.ts';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const botId = z.uuid().transform(value => value.toLowerCase());
export const eventId = z.string().regex(/^[0-9]{1,40}$/).refine(value => /[1-9]/.test(value));
export const relayText = z.string().max(4_000).refine(value => Boolean(value.trim()));
const surface = z.object({ account: relayPhone, peer: relayPhone });
export const relayTarget = surface.strict().refine(({ account, peer }) => account !== peer);
const binding = surface.extend({ botId, revision: id, enabledAt: z.number().int().nonnegative() }).strict();
// A private bot is reserved for one originating DM. Fail closed on ambiguous configuration.
export const relayBindings = z.array(binding).max(256).refine(entries =>
  new Set(entries.map(entry => entry.botId)).size === entries.length &&
  new Set(entries.map(routeKey)).size === entries.length);
const batchSchema = z.object({
  type: z.literal('notify'), requestId: z.nullish(z.literal('')),
  peerDataRequestSessionId: z.nullish(z.literal('')), syncType: z.nullish(z.never()),
  messages: z.array(z.unknown()).max(64),
});
const absent = z.nullish(z.never());
const neutral = z.literal(0).nullish();
const off = z.literal(false).nullish();
const messageContextInfo = z.object({ messageAddOnDurationInSecs: neutral, messageAddOnExpiryType: neutral,
  limitSharing: absent, limitSharingV2: absent }).nullish();
const packetSchema = z.object({
  key: z.object({ remoteJid: relayAddress, remoteJidAlt: z.string().max(128).nullish(), fromMe: z.literal(false), id, participant: z.nullish(z.literal('')) }),
  message: z.union([
    z.object({ conversation: relayText, messageContextInfo }).strict().transform(({ conversation }) => ({ conversation })),
    // Retain only new text from ordinary previews/quotes. Never unwrap a payload.
    z.object({ messageContextInfo, extendedTextMessage: z.object({
      text: relayText, viewOnce: off,
      contextInfo: z.object({ expiration: neutral, ephemeralSettingTimestamp: absent,
        ephemeralSharedSecret: absent, disappearingMode: absent }).nullish(),
    }).transform(({ text }) => ({ text })) }).strict().transform(({ extendedTextMessage }) => ({ extendedTextMessage })),
  ]),
  messageTimestamp: wireNumber,
  ephemeralStartTimestamp: absent, ephemeralExpirationTimestamp: absent, ephemeralDuration: neutral,
  ephemeralOffToOn: off, ephemeralOutOfSync: off, keepInChat: absent, isGroupHistoryMessage: off,
});
export const askHandle = z.object({ botId, eventId }).strict();
const askOutcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('accepted'), handle: askHandle }).strict(),
  z.object({ kind: z.enum(['rejected', 'delivery-unknown']) }).strict(),
]);

export type RelayRoute = Readonly<z.infer<typeof binding>>;
export const relayQuote = packetSchema.pick({ key: true, message: true }).extend({ key: packetSchema.shape.key.omit({ remoteJidAlt: true }) });
export type RelayQuote = Readonly<z.infer<typeof relayQuote>>;
type Route = RelayRoute;
type Surface = Readonly<z.infer<typeof surface>>;
export type AskHandle = Readonly<z.infer<typeof askHandle>>;
export type AskOutcome = z.infer<typeof askOutcome>;
export type RelaySubmit = (route: RelayRoute, quote: RelayQuote, ask: () => Promise<string | undefined>) => Promise<boolean | undefined>;
type Source = {
  submit: RelaySubmit;
  account: unknown;
  event: unknown;
  // Bound by the caller to the original linked account and socket generation; abort on unlink/disconnect.
  signal: AbortSignal;
  current: (account: string) => boolean;
  peerPhone?: (address: string) => Promise<string | undefined>;
};
type State = 'not-authorized' | 'busy' | 'duplicate' | 'claim-failed' | 'ask-rejected' | 'delivery-unknown' | 'posted';
type Options = {
  readBindings: () => unknown; // Fresh management registrations, never archive data.
  claim: (key: string) => Promise<boolean>; // Must persist before resolving true.
  ask: (route: Route, text: string, signal: AbortSignal, authorized: () => Promise<boolean>) => Promise<unknown>;
  now?: () => number;
};

function routeKey({ account, peer }: Surface) { return JSON.stringify([account, peer]); }
const maxAge = 60_000;
const maxPending = 16;
const maxPerDm = 4;
const exchangeMs = 60_000;

// This module has no archive store or credentials.
export function makeDmRelay({ readBindings, claim, ask, now = Date.now }: Options) {
  const queues = new Map<string, { tail: Promise<State>; size: number }>();
  let pending = 0;

  function routeFor(target: Surface, sentAt: number, source: Source): Route | undefined {
    try {
      const clock = now();
      if (!source.current(target.account) || source.signal.aborted || !Number.isSafeInteger(clock) ||
          !Number.isSafeInteger(sentAt) || clock - sentAt < 0 || clock - sentAt > maxAge) return;
      const parsed = relayBindings.safeParse(readBindings());
      if (!parsed.success) return;
      const route = parsed.data.find(entry => entry.account === target.account && entry.peer === target.peer);
      // Use strict ordering because WhatsApp timestamps have only whole-second precision.
      if (route && sentAt > route.enabledAt) return Object.freeze(route);
    } catch { /* A broken link or registration source fails closed. */ }
    return undefined;
  }

  async function dispatch(source: Source, target: Surface, initial: Route, sentAt: number, quote: RelayQuote, text: string): Promise<State> {
    const signal = AbortSignal.any([source.signal, AbortSignal.timeout(exchangeMs)]);
    function authorized() {
      const route = routeFor(target, sentAt, source);
      return !signal.aborted && route?.botId === initial.botId && route.revision === initial.revision && route.enabledAt === initial.enabledAt;
    }
    async function authorizedPeer() {
      if (!authorized()) return false;
      if (source.peerPhone && await source.peerPhone(quote.key.remoteJid) !== target.peer) return false;
      return authorized();
    }
    if (!authorized()) return 'not-authorized';
    // Do not put the assignment/revision in the key: rebinding doesn't replay old events.
    const key = createHash('sha256').update(JSON.stringify(['dm-mcp-v1', target.account, target.peer, quote.key.id])).digest('hex');
    let state: State = 'not-authorized';
    try {
      await source.submit(initial, quote, async () => {
        if (!await authorizedPeer()) return undefined;
        try {
          const claimed = await claim(key);
          if (claimed !== true) { state = claimed === false ? 'duplicate' : 'claim-failed'; return undefined; }
        } catch { state = 'claim-failed'; return undefined; }
        if (!await authorizedPeer()) return undefined;
        state = 'delivery-unknown';
        const outcome = askOutcome.safeParse(await ask(initial, text, signal, authorizedPeer)).data;
        if (outcome?.kind === 'rejected') state = 'ask-rejected';
        if (outcome?.kind !== 'accepted' || outcome.handle.botId !== initial.botId) return undefined;
        state = 'posted';
        return outcome.handle.eventId;
      });
    } catch { /* Do not retry even if acknowledgement was lost. */ }
    return state;
  }

  function submit(source: Source, target: Surface, initial: Route, sentAt: number, quote: RelayQuote, text: string): Promise<State> {
    const key = routeKey(target);
    const queue = queues.get(key) ?? { tail: Promise.resolve<State>('busy'), size: 0 };
    if (pending >= maxPending || queue.size >= maxPerDm) return Promise.resolve('busy');
    pending++;
    queue.size++;
    queue.tail = queue.tail.then(() => dispatch(source, target, initial, sentAt, quote, text)).finally(() => {
      pending--;
      if (--queue.size === 0) queues.delete(key);
    });
    queues.set(key, queue);
    return queue.tail;
  }

  return async function onUpsert(source: Source): Promise<State[]> {
    const account = relayPhone.safeParse(source.account);
    const batch = batchSchema.safeParse(source.event);
    if (!account.success || !batch.success) return Promise.resolve([]);
    const work: Promise<State>[] = [];
    for (const raw of batch.data.messages) {
      const parsed = packetSchema.safeParse(raw);
      if (!parsed.success || !Number.isSafeInteger(parsed.data.messageTimestamp)) continue;
      const { key, message, messageTimestamp } = parsed.data;
      const { remoteJidAlt, ...quoteKey } = key;
      let peer = senderPhone(key.remoteJid, remoteJidAlt);
      if (!peer && !remoteJidAlt && key.remoteJid.endsWith('@lid') && source.current(account.data) && !source.signal.aborted) {
        peer = relayPhone.safeParse(await source.peerPhone?.(key.remoteJid).catch(() => undefined)).data;
      }
      if (!peer || account.data === peer) continue;
      const target = Object.freeze({ account: account.data, peer });
      const sentAt = messageTimestamp * 1000;
      const route = routeFor(target, sentAt, source);
      if (!route) continue;
      const text = 'conversation' in message ? message.conversation : message.extendedTextMessage.text;
      work.push(submit(source, target, route, sentAt, { key: quoteKey, message }, text));
    }
    return Promise.all(work);
  };
}
