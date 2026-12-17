import { createHash } from 'node:crypto';
import { toRow } from './messages.js';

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
  return {
    row: { ...base, media_kind: kind, media_mime: safeMime, media_status: 'pending' },
    path,
    declaredBytes,
    // Pass only the chosen approved media kind to Baileys; no quoted, view-once, or other payloads.
    message: { key: message.key, message: { [field]: media } },
  };
}

export async function boundedMedia(job, download) {
  if (job.declaredBytes > MAX_MEDIA_BYTES) throw new Error('Attachment exceeds size limit.');
  const signal = AbortSignal.timeout(20_000);
  const stream = await download(job.message, signal);
  const stop = () => stream.destroy();
  signal.addEventListener('abort', stop, { once: true });
  let bytes = 0;
  const chunks = [];
  try {
    signal.throwIfAborted();
    for await (const piece of stream) {
      const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
      bytes += chunk.byteLength;
      if (bytes > MAX_MEDIA_BYTES) throw new Error('Attachment exceeds size limit.');
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    if (!bytes) throw new Error('Empty attachment.');
    return Buffer.concat(chunks, bytes);
  } finally {
    signal.removeEventListener('abort', stop);
    stream.destroy();
  }
}
