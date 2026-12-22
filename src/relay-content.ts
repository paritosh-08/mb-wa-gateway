import { normalizeMessageContent } from 'baileys';
import type { proto } from 'baileys';
import { z } from 'zod';
import { wireNumber } from './boundary.ts';
import { mediaPacket } from './media.ts';
import type { MediaSource } from './media.ts';
import { optionalText } from './messages.ts';

// Reads an inbound message the way hasura/sept-wa-gateway does: open the wrapper
// (disappearing, view-once, captioned document), then take the text or caption.
// Media without a caption is described by its kind.

// Base64 adds a third and PromptQL caps the whole MCP request.
export const MAX_RELAY_FILE_BYTES = 7 * 1024 * 1024;
export type RelayFile = { fileName: string; mimeType: string; bytes: Buffer };
export type RelayAttachment = MediaSource & Omit<RelayFile, 'bytes'>;
export type RelayContent = { text: string; attachment?: RelayAttachment };

const part = z.object({
  text: optionalText, caption: optionalText, mimetype: optionalText, fileName: optionalText,
  ptt: z.boolean().nullish().catch(undefined), fileLength: wireNumber.catch(0),
}).nullish().catch(undefined);
const body = z.object({
  conversation: optionalText, extendedTextMessage: part,
  imageMessage: part, videoMessage: part, audioMessage: part, documentMessage: part, stickerMessage: part,
  contactMessage: part, contactsArrayMessage: part, locationMessage: part, liveLocationMessage: part,
});
const wireMessage = z.custom<proto.IMessage>(value => typeof value === 'object' && value !== null);
const mimeType = z.string().max(255).regex(/^[\w!#$&^.+-]+\/[\w!#$&^.+-]+(?:;[^\x00-\x1f\x7f]*)?$/);

const files = [['imageMessage', 'image'], ['videoMessage', 'video'], ['audioMessage', 'audio'],
  ['documentMessage', 'document'], ['stickerMessage', 'sticker']] as const;
const cards = [['contactMessage', 'contact card'], ['contactsArrayMessage', 'contact card'],
  ['locationMessage', 'location'], ['liveLocationMessage', 'location']] as const;
const extensions = new Map(Object.entries({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'video/mp4': '.mp4', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'application/pdf': '.pdf' }));

// The sender chooses this name. Drop any path and control characters.
function documentName(name?: string | null) {
  const safe = name?.split(/[\/\\]/).pop()?.replace(/[\x00-\x1f\x7f\u2028\u2029]/g, '_').trim().slice(0, 255);
  return safe && safe !== '.' && safe !== '..' ? safe : undefined;
}

export function relayContent(id: string, message: unknown): RelayContent | undefined {
  const wire = wireMessage.safeParse(message).data;
  const inner = wire && normalizeMessageContent(wire);
  const fields = body.safeParse(inner).data;
  if (!inner || !fields) return undefined;
  const written = fields.conversation ?? fields.extendedTextMessage?.text ?? fields.imageMessage?.caption ??
    fields.videoMessage?.caption ?? fields.documentMessage?.caption ?? '';
  for (const [field, kind] of files) {
    const found = fields[field];
    if (!found) continue;
    const mime = mimeType.safeParse(found.mimetype).data ?? 'application/octet-stream';
    const given = field === 'documentMessage' ? documentName(found.fileName) : undefined;
    const label = kind === 'audio' && found.ptt ? 'voice note' : given ? `${kind}: ${given}` : kind;
    return { text: written.trim() ? written : `(${label})`, attachment: {
      fileName: given ?? `whatsapp-${kind}-${id}${extensions.get(mime.split(';')[0]?.trim() ?? '') ?? ''}`,
      mimeType: mime, declaredBytes: found.fileLength || null, message: mediaPacket(id, field, inner[field]),
    } };
  }
  if (written.trim()) return { text: written };
  const card = cards.find(([field]) => fields[field]);
  return card && { text: `(${card[1]})` };
}
