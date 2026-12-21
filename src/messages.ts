import { z } from 'zod';
import { wireNumber } from './boundary.ts';

function classify(jid: string) {
  if (!/^[^@\s]+@[^@\s]+$/.test(jid)) return null;
  if (jid.endsWith('@g.us')) return 'group';
  if (/@(?:s\.whatsapp\.net|lid|hosted|hosted\.lid|c\.us)$/.test(jid)) return 'dm';
  return null;
}

export const chatIdSchema = z.string().refine(id => classify(id) !== null);
export function chatType(jid: unknown) {
  return typeof jid === 'string' ? classify(jid) : null;
}
export type Source = 'live' | 'history' | 'on_demand';
export type MessageRef = { chat_id: string; message_id: string };
export type MessageRow = MessageRef & {
  chat_type: NonNullable<ReturnType<typeof classify>>;
  sender_id: string | null;
  sender_name: string | null;
  from_me: boolean;
  sent_at: string;
  text: string;
  source: Source;
};
export const optionalText = z.string().nullish().catch(undefined);
const messageEnvelope = z.object({
  key: z.object({
    remoteJid: chatIdSchema,
    id: z.string().min(1),
    participant: optionalText,
    fromMe: z.boolean().nullish().catch(undefined),
  }),
  message: z.unknown(),
  messageTimestamp: wireNumber,
  participant: optionalText,
  pushName: optionalText,
});
const wrapper = z.object({ message: z.unknown() }).nullish().catch(undefined);
const textPayload = z.object({
  conversation: optionalText,
  extendedTextMessage: z.object({ text: optionalText }).nullish().catch(undefined),
  ephemeralMessage: wrapper,
  deviceSentMessage: wrapper,
});

function textOf(message: unknown) {
  for (let hops = 0; message && hops < 8; hops++) {
    const result = textPayload.safeParse(message);
    if (!result.success) return null;
    const content = result.data;
    const text = content.conversation ?? content.extendedTextMessage?.text;
    if (typeof text === 'string') return text.trim() ? text : null;
    // Do not open view-once, protocol, media, or quoted payloads.
    message = content.ephemeralMessage?.message ?? content.deviceSentMessage?.message;
  }
  return null;
}

export function toRow(message: unknown, source: Source, explicitText?: string): MessageRow | null {
  const parsed = messageEnvelope.safeParse(message);
  if (!parsed.success) return null;
  const { key, messageTimestamp: seconds, participant, pushName, message: content } = parsed.data;
  const chat_type = classify(key.remoteJid);
  const text = explicitText ?? textOf(content);
  const sentAt = new Date(seconds * 1_000);
  if (!chat_type || text === null || seconds <= 0 || !Number.isFinite(sentAt.getTime())) return null;
  const author = key.participant ?? participant ?? (!key.fromMe && chat_type === 'dm' ? key.remoteJid : null);
  return {
    chat_id: key.remoteJid,
    message_id: key.id,
    chat_type,
    sender_id: author,
    sender_name: pushName ?? null,
    from_me: key.fromMe === true,
    sent_at: sentAt.toISOString(),
    text,
    source,
  };
}

export const rowKey = (row: MessageRef) => JSON.stringify([row.chat_id, row.message_id]);

export function rowsFrom(messages: readonly unknown[] | undefined, source: Source) {
  const seen = new Map<string, MessageRow>();
  for (const message of messages ?? []) {
    const row = toRow(message, source);
    if (!row) continue;
    const key = rowKey(row);
    if (!seen.has(key)) seen.set(key, row);
  }
  return [...seen.values()];
}
