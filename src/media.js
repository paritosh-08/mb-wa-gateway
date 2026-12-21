import { createHash } from 'node:crypto';
import { z } from 'zod';
import { toRow } from './messages.js';

const mediaLocator = z.object({
  url: z.string().min(1).max(4096).nullish(),
  directPath: z.string().min(1).max(4096).nullish(),
  mediaKey: z.instanceof(Uint8Array).refine(key => key.byteLength === 32),
}).refine(fields => Boolean(fields.url || fields.directPath));

export class MediaError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const ALLOWED = {
  image: new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
  voice_note: new Set(['audio/ogg', 'audio/opus', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'audio/wav']),
  document: new Set(['application/pdf']),
};

export function getAttachment(message, source) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(message?.key?.id ?? '')) return null;
  let content = message.message;
  let media, kind, field;
  for (let i = 0; content && i < 8; i++) {
    if (content.viewOnceMessage || content.viewOnceMessageV2 || content.viewOnceMessageV2Extension) return null;
    if (content.imageMessage) { kind = 'image'; field = 'imageMessage'; break; }
    if (content.audioMessage?.ptt === true) { kind = 'voice_note'; field = 'audioMessage'; break; }
    if (content.documentMessage) { kind = 'document'; field = 'documentMessage'; break; }
    content = content.ephemeralMessage?.message ?? content.deviceSentMessage?.message ?? content.documentWithCaptionMessage?.message;
  }
  if (!field) return null;
  media = content[field];
  if (media.viewOnce) return null;
  const base = toRow(message, source, typeof media.caption === 'string' ? media.caption : '');
  if (!base) return null;
  const mime = typeof media.mimetype === 'string' ? media.mimetype.split(';', 1)[0].trim().toLowerCase() : '';
  const safeMime = ALLOWED[kind].has(mime) ? mime : 'application/octet-stream';
  const declaredBytes = Number(media.fileLength?.toString());
  const path = createHash('sha256').update(JSON.stringify([base.chat_id, base.message_id])).digest('hex');
  const parsed = mediaLocator.safeParse(media);
  // Baileys resolves and validates the media host. Keep only the bytes and pointers its downloader uses.
  const packet = parsed.success ? {
    key: { id: base.message_id },
    message: { [field]: { url: parsed.data.url ?? undefined, directPath: parsed.data.directPath ?? undefined, mediaKey: Uint8Array.from(parsed.data.mediaKey) } },
  } : null;
  return {
    row: { ...base, media_kind: kind, media_mime: safeMime, media_status: 'pending' },
    path,
    declaredBytes,
    message: packet,
  };
}

export async function boundedMedia(job, download, sessionSignal) {
  if (job.declaredBytes > MAX_MEDIA_BYTES) throw new MediaError('size_limit', 'Attachment exceeds size limit.');
  if (!job.message) throw new MediaError('invalid_metadata', 'Missing or invalid attachment metadata.');
  const deadline = AbortSignal.timeout(20_000);
  const signal = sessionSignal ? AbortSignal.any([deadline, sessionSignal]) : deadline;
  let stream;
  const stop = () => stream?.destroy();
  let bytes = 0;
  const chunks = [];
  try {
    signal.throwIfAborted();
    stream = await download(job.message, signal);
    signal.addEventListener('abort', stop, { once: true });
    signal.throwIfAborted();
    for await (const piece of stream) {
      const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
      bytes += chunk.byteLength;
      if (bytes > MAX_MEDIA_BYTES) throw new MediaError('size_limit', 'Attachment exceeds size limit.');
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    if (!bytes) throw new MediaError('empty', 'Empty attachment.');
    return Buffer.concat(chunks, bytes);
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
  }
}
