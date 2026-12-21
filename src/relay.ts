import { createHash } from 'node:crypto';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { errorMetadata, wireNumber } from './boundary.ts';
import type { CaptureRow } from './media.ts';

type Post = { botId: string; requestId: string; text: string };
type RelayOptions = {
  peer: string; botId: string; serviceId: string; now?: () => number;
  consent: () => Promise<unknown>; claim: (key: string) => Promise<boolean>;
  postAndWait: (input: Post) => Promise<unknown>;
  reply: (input: Post & { peer: string; serviceId: string }) => Promise<unknown>;
};
type RelayInput = { event?: unknown; stored?: boolean; active?: () => boolean; storedRows?: CaptureRow[] };
type RelayResult = { state: 'not-authorized' | 'duplicate' | 'claim-failed' | 'delivery-unknown' | 'rejected-reply' | 'replied' };

const peerId = z.string().regex(/^[0-9]{1,30}@(?:lid|s\.whatsapp\.net)$/);
const fixtureId = z.string().max(128).regex(/^fixture-[a-z0-9-]+$/);
const requestId = z.string().regex(/^[0-9a-f]{64}$/);
const textBody = z.string().max(4_000).refine(text => Boolean(text.trim()));
const messageId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const exactTarget = z.object({ peer: peerId, botId: fixtureId, serviceId: fixtureId });
const grantSchema = exactTarget.extend({ enabled: z.literal(true), enabledAt: z.number().finite() }).strict();
const responseSchema = z.object({ botId: fixtureId, serviceId: fixtureId, requestId, text: textBody });
const eventSchema = z.object({ type: z.literal('notify'), requestId: z.nullish(z.literal('')), messages: z.array(z.unknown()) });
const packetSchema = z.object({
  key: z.object({ remoteJid: peerId, fromMe: z.literal(false), id: messageId }),
  message: z.union([
    z.object({ conversation: textBody }).strict(),
    z.object({ extendedTextMessage: z.object({ text: textBody }) }).strict(),
  ]),
  messageTimestamp: wireNumber,
});

export function fileClaims(dir: string) {
  return async (key: string) => {
    if (!requestId.safeParse(key).success) throw new Error('Invalid relay claim key');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    if (!st.isDirectory() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) throw new Error('Claim directory must be private');
    let file;
    try { file = await open(join(dir, key), 'wx', 0o600); }
    catch (error) {
      if (errorMetadata.safeParse(error).data?.code === 'EEXIST') return false;
      throw error;
    }
    await file.close();
    // Persist the claim before sending. Never release an ambiguous attempt.
    const directory = await open(dir, 'r');
    try { await directory.sync(); }
    finally { await directory.close(); }
    return true;
  };
}

// Only fixture transports are supplied in this release. The executable server
// never injects this relay, and the real WhatsApp socket has no reply adapter.
export function makeTestRelay({ peer, botId, serviceId, consent, claim, postAndWait, reply, now = Date.now }: RelayOptions) {
  if (!exactTarget.safeParse({ peer, botId, serviceId }).success ||
      ![consent, claim, postAndWait, reply, now].every(fn => typeof fn === 'function')) throw new Error('Use a synthetic peer, fixture bot and fixture service account');

  async function authorized(sentAt: number, active: () => boolean) {
    try {
      const grant = grantSchema.safeParse(await consent());
      if (!active() || !grant.success) return false;
      const g = grant.data;
      return g.peer === peer && g.botId === botId && g.serviceId === serviceId && sentAt >= g.enabledAt && g.enabledAt <= now();
    } catch { return false; }
  }

  async function onText(text: string, sentAt: number, id: string, active: () => boolean): Promise<RelayResult> {
    if (!await authorized(sentAt, active)) return { state: 'not-authorized' };
    const correlation = createHash('sha256').update(JSON.stringify([peer, id])).digest('hex');
    try { if (!await claim(correlation)) return { state: 'duplicate' }; }
    catch { return { state: 'claim-failed' }; }
    if (!await authorized(sentAt, active)) return { state: 'not-authorized' };
    let result;
    try { result = await postAndWait({ botId, requestId: correlation, text }); }
    catch { return { state: 'delivery-unknown' }; }
    const response = responseSchema.safeParse(result);
    if (!response.success || response.data.botId !== botId || response.data.requestId !== correlation || response.data.serviceId !== serviceId) {
      return { state: 'rejected-reply' };
    }
    if (!await authorized(sentAt, active)) return { state: 'not-authorized' };
    try { await reply({ peer, botId, serviceId, requestId: correlation, text: response.data.text }); }
    catch { return { state: 'delivery-unknown' }; }
    return { state: 'replied' };
  }

  return async ({ event, stored, active = () => true, storedRows }: RelayInput = {}) => {
    const batch = eventSchema.safeParse(event);
    if (stored !== true || !active() || !batch.success) return [];
    const results = [];
    const captured = storedRows && new Map(storedRows.filter(row => row.source === 'live' && row.chat_id === peer && !row.from_me && row.media_kind === null).map(row => [row.message_id, row.text]));
    for (const packet of batch.data.messages) {
      if (!active()) break;
      const parsed = packetSchema.safeParse(packet);
      if (!parsed.success || parsed.data.key.remoteJid !== peer) continue;
      const { key, message, messageTimestamp } = parsed.data;
      const text = 'conversation' in message ? message.conversation : message.extendedTextMessage.text;
      // The recorder passes the actual normalized rows it just wrote.
      if (captured && captured.get(key.id) !== text) continue;
      const sentAt = messageTimestamp * 1000;
      const age = now() - sentAt;
      if (!Number.isFinite(sentAt) || age < -10_000 || age > 60_000) continue;
      results.push(await onText(text, sentAt, key.id, active));
    }
    return results;
  };
}
