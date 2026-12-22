import { createHash } from 'node:crypto';
import { z } from 'zod';
import { wireNumber } from './boundary.ts';
import type { Logger } from './boundary.ts';
import { boundedMedia, MediaError } from './media.ts';
import type { DownloadMedia } from './media.ts';
import { MAX_RELAY_FILE_BYTES, relayContent } from './relay-content.ts';
import type { RelayAttachment, RelayContent, RelayFile } from './relay-content.ts';

import { relayAddress, relayPhone, senderPhone } from './relay-address.ts';
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const botId = z.uuid().toLowerCase();
export const eventId = z.string().regex(/^[0-9]{1,40}$/).refine(value => /[1-9]/.test(value));
// WhatsApp's own text limit.
export const relayText = z.string().max(65_536).refine(value => Boolean(value.trim()));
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
// Check only what routing and freshness need. relayContent reads the body, so a
// field WhatsApp adds to a message cannot stop the relay.
const packetSchema = z.object({
  key: z.object({ remoteJid: relayAddress, remoteJidAlt: z.string().max(128).nullish(), fromMe: z.literal(false), id, participant: z.nullish(z.literal('')) }),
  message: z.unknown(),
  messageTimestamp: wireNumber,
  isGroupHistoryMessage: z.literal(false).nullish(),
});
export const askHandle = z.object({ botId, eventId }).strict();
const askOutcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('accepted'), handle: askHandle }).strict(),
  z.object({ kind: z.enum(['rejected', 'delivery-unknown']) }).strict(),
]);

export type RelayRoute = Readonly<z.infer<typeof binding>>;
type Route = RelayRoute;
type Surface = Readonly<z.infer<typeof surface>>;
export type AskHandle = Readonly<z.infer<typeof askHandle>>;
export type AskOutcome = z.infer<typeof askOutcome>;
export type RelayQuestion = { text: string; file?: RelayFile };
// The ask calls `posting` just before it can reach the bot.
export type RelaySubmit = (route: RelayRoute, address: string, ask: (posting: () => void) => Promise<string | undefined>) => Promise<boolean | undefined>;
type Source = {
  submit: RelaySubmit;
  account: unknown;
  event: unknown;
  // Bound by the caller to the original linked account and socket generation; abort on unlink/disconnect.
  signal: AbortSignal;
  current: (account: string) => boolean;
  peerPhone?: (address: string) => Promise<string | undefined>;
  download: DownloadMedia;
  react?: (address: string, messageId: string) => Promise<unknown>;
};
type State = 'not-authorized' | 'busy' | 'duplicate' | 'claim-failed' | 'ask-rejected' | 'delivery-unknown' | 'posted';
type Options = {
  readBindings: () => unknown | Promise<unknown>; // Fresh management registrations, never archive data.
  claim: (key: string, route: Route) => Promise<boolean | undefined>; // Must persist before resolving true.
  ask: (route: Route, question: RelayQuestion, signal: AbortSignal, authorized: () => Promise<boolean>) => Promise<unknown>;
  now?: () => number;
  log?: Logger;
};

function routeKey({ account, peer }: Surface) { return JSON.stringify([account, peer]); }
const maxAge = 60_000;
const maxPending = 16;
const maxPerDm = 4;
const exchangeMs = 60_000;

// This module has no archive store or credentials.
export function makeDmRelay({ readBindings, claim, ask, now = Date.now, log = () => {} }: Options) {
  const queues = new Map<string, { tail: Promise<State>; size: number }>();
  let pending = 0;

  function currentLink(target: Surface, sentAt: number, source: Source) {
    const clock = now();
    return source.current(target.account) && !source.signal.aborted && Number.isSafeInteger(clock) &&
      Number.isSafeInteger(sentAt) && clock - sentAt >= 0 && clock - sentAt <= maxAge;
  }

  function routeFor(target: Surface, sentAt: number, routes: Route[]): Route | undefined {
    const route = routes.find(entry => entry.account === target.account && entry.peer === target.peer);
    // WhatsApp timestamps have only whole-second precision.
    return route && sentAt > route.enabledAt ? Object.freeze(route) : undefined;
  }

  // The bytes stay in memory for this one ask. If they cannot be fetched, the text still goes.
  async function fetchFile({ fileName, mimeType, ...media }: RelayAttachment, download: DownloadMedia, signal: AbortSignal): Promise<RelayFile | undefined> {
    try { return { fileName, mimeType, bytes: await boundedMedia(media, download, signal, MAX_RELAY_FILE_BYTES) }; }
    catch (error) {
      log(`DM relay left out an attachment (${error instanceof MediaError ? error.reason : 'download'}).`);
      return undefined;
    }
  }

  async function dispatch(source: Source, target: Surface, initial: Route, sentAt: number, messageId: string, address: string, { text, attachment }: RelayContent): Promise<State> {
    const signal = AbortSignal.any([source.signal, AbortSignal.timeout(exchangeMs)]);
    const linked = () => !signal.aborted && currentLink(target, sentAt, source);
    async function authorizedPeer() {
      if (!linked()) return false;
      // A route change or storage outage never authorizes a send.
      const routes = relayBindings.safeParse(await readBindings());
      const route = routes.success ? routeFor(target, sentAt, routes.data) : undefined;
      if (route?.botId !== initial.botId || route.revision !== initial.revision || route.enabledAt !== initial.enabledAt) return false;
      if (source.peerPhone && await source.peerPhone(address) !== target.peer) return false;
      return linked();
    }
    if (!linked()) return 'not-authorized';
    // Do not put the assignment/revision in the key: rebinding doesn't replay old events.
    const key = createHash('sha256').update(JSON.stringify(['dm-mcp-v1', target.account, target.peer, messageId])).digest('hex');
    let state: State = 'not-authorized';
    try {
      await source.submit(initial, address, async posting => {
        if (!await authorizedPeer()) return undefined;
        try {
          const claimed = await claim(key, initial);
          if (claimed !== true) { state = claimed === false ? 'duplicate' : 'claim-failed'; return undefined; }
        } catch { state = 'claim-failed'; return undefined; }
        const file = attachment && await fetchFile(attachment, source.download, signal);
        if (!await authorizedPeer()) return undefined;
        state = 'delivery-unknown';
        posting();
        const outcome = askOutcome.safeParse(await ask(initial, { text, file }, signal, authorizedPeer)).data;
        if (outcome?.kind === 'rejected') state = 'ask-rejected';
        if (outcome?.kind !== 'accepted' || outcome.handle.botId !== initial.botId) return undefined;
        state = 'posted';
        // Never hold up the relay for a reaction.
        void (async () => { if (source.react && await authorizedPeer()) await source.react(address, messageId); })()
          .catch(() => log('DM relay could not react to a message.'));
        return outcome.handle.eventId;
      });
    } catch { /* Do not retry even if acknowledgement was lost. */ }
    return state;
  }

  function submit(source: Source, target: Surface, initial: Route, sentAt: number, messageId: string, address: string, content: RelayContent): Promise<State> {
    const key = routeKey(target);
    const queue = queues.get(key) ?? { tail: Promise.resolve<State>('busy'), size: 0 };
    if (pending >= maxPending || queue.size >= maxPerDm) return Promise.resolve('busy');
    pending++;
    queue.size++;
    queue.tail = queue.tail.then(() => dispatch(source, target, initial, sentAt, messageId, address, content)).finally(() => {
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
    const rows = relayBindings.safeParse(await readBindings());
    if (!rows.success || source.signal.aborted || !source.current(account.data)) return [];
    const work: Promise<State>[] = [];
    for (const raw of batch.data.messages) {
      const parsed = packetSchema.safeParse(raw);
      if (!parsed.success || !Number.isSafeInteger(parsed.data.messageTimestamp)) continue;
      const { key, message, messageTimestamp } = parsed.data;
      const { remoteJidAlt } = key;
      let peer = senderPhone(key.remoteJid, remoteJidAlt);
      if (!peer && !remoteJidAlt && key.remoteJid.endsWith('@lid') && source.current(account.data) && !source.signal.aborted) {
        peer = relayPhone.safeParse(await source.peerPhone?.(key.remoteJid).catch(() => undefined)).data;
      }
      if (!peer || account.data === peer) continue;
      const target = Object.freeze({ account: account.data, peer });
      const sentAt = messageTimestamp * 1000;
      const route = currentLink(target, sentAt, source) ? routeFor(target, sentAt, rows.data) : undefined;
      if (!route) continue;
      const content = relayContent(key.id, message);
      if (!content || !relayText.safeParse(content.text).success) continue;
      work.push(submit(source, target, route, sentAt, key.id, key.remoteJid, content));
    }
    return Promise.all(work);
  };
}
