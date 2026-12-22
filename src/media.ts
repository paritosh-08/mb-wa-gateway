import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { WAMessage } from 'baileys';
import type { Readable } from 'node:stream';
import { optionalText, rowKey, toRow } from './messages.ts';
import type { MessageRef, MessageRow, Source } from './messages.ts';
import { wireNumber } from './boundary.ts';

export const mediaKind = z.enum(['image', 'voice_note', 'document']);
export const mediaStatus = z.enum(['pending', 'failed', 'skipped', 'stored']);
export type MediaKind = z.infer<typeof mediaKind>;
export type MediaStatus = z.infer<typeof mediaStatus>;
export type MediaRef = MessageRef & { media_kind: MediaKind; media_mime: string };
export type CaptureRow = MessageRow & (
  | { media_kind: null; media_mime: null; media_status: null }
  | { media_kind: MediaKind; media_mime: string; media_status: 'pending' | 'skipped' }
);
export type MediaPatch = { media_status: 'failed' } | { media_status: 'stored'; media_path: string; media_size: number };
export type MediaSource = { declaredBytes: number | null; message: WAMessage | null };
export type MediaJob = MediaSource & { row: MediaRef; path: string };
export type DownloadMedia = (message: WAMessage, signal: AbortSignal) => Promise<Readable>;
export type MediaFailureReason = 'status_read' | 'download' | 'download_timeout' | 'download_unavailable' |
  'upload' | 'status_write' | 'size_limit' | 'invalid_metadata' | 'empty';

const mediaLocator = z.object({
  url: z.string().min(1).max(4096).nullish(),
  directPath: z.string().min(1).max(4096).nullish(),
  mediaKey: z.instanceof(Uint8Array).refine(key => key.byteLength === 32),
}).refine(fields => Boolean(fields.url || fields.directPath));

export class MediaError extends Error {
  constructor(readonly reason: Extract<MediaFailureReason, 'size_limit' | 'invalid_metadata' | 'empty'>, message: string) {
    super(message);
  }
}

export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
const ALLOWED = {
  image: new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']),
  voice_note: new Set(['audio/ogg', 'audio/opus', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr', 'audio/wav']),
  document: new Set(['application/pdf']),
};

const attachmentEnvelope = z.object({ key: z.object({ id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/) }), message: z.unknown() });
const voiceFields = z.object({ ptt: z.literal(true) });
const streamChunk = z.union([z.string(), z.instanceof(Uint8Array)]);
const wrapper = z.object({ message: z.unknown() }).nullish().catch(undefined);
const attachmentPayload = z.object({
  viewOnceMessage: z.unknown(), viewOnceMessageV2: z.unknown(), viewOnceMessageV2Extension: z.unknown(),
  imageMessage: z.unknown(), audioMessage: z.unknown(), documentMessage: z.unknown(),
  ephemeralMessage: wrapper, deviceSentMessage: wrapper, documentWithCaptionMessage: wrapper,
});
const attachmentFields = z.object({
  caption: optionalText, mimetype: optionalText, fileLength: wireNumber.catch(0),
  viewOnce: z.unknown(),
});

function findMedia(message: unknown) {
  let payload = message;
  for (let i = 0; payload && i < 8; i++) {
    const parsed = attachmentPayload.safeParse(payload);
    if (!parsed.success) return null;
    const content = parsed.data;
    if (content.viewOnceMessage || content.viewOnceMessageV2 || content.viewOnceMessageV2Extension) return null;
    const { imageMessage, audioMessage, documentMessage } = content;
    if (imageMessage) return { kind: 'image', field: 'imageMessage', raw: imageMessage } as const;
    if (voiceFields.safeParse(audioMessage).success) return { kind: 'voice_note', field: 'audioMessage', raw: audioMessage } as const;
    if (documentMessage) return { kind: 'document', field: 'documentMessage', raw: documentMessage } as const;
    payload = content.ephemeralMessage?.message ?? content.deviceSentMessage?.message ?? content.documentWithCaptionMessage?.message;
  }
  return null;
}

// Baileys resolves and validates the media host. Keep only the bytes and pointers its downloader uses.
export function mediaPacket(id: string, field: 'imageMessage' | 'videoMessage' | 'audioMessage' | 'documentMessage' | 'stickerMessage', raw: unknown): WAMessage | null {
  const parsed = mediaLocator.safeParse(raw);
  return parsed.success ? {
    key: { id },
    message: { [field]: { url: parsed.data.url ?? undefined, directPath: parsed.data.directPath ?? undefined, mediaKey: Uint8Array.from(parsed.data.mediaKey) } },
  } : null;
}

export function getAttachment(message: unknown, source: Source) {
  const envelope = attachmentEnvelope.safeParse(message);
  if (!envelope.success) return null;
  const found = findMedia(envelope.data.message);
  if (!found) return null;
  const { kind, field, raw } = found;
  const parsedFields = attachmentFields.safeParse(raw);
  if (!parsedFields.success || parsedFields.data.viewOnce) return null;
  const { caption, mimetype, fileLength } = parsedFields.data;
  const base = toRow(message, source, caption ?? '');
  if (!base) return null;
  const mime = mimetype?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const safeMime = ALLOWED[kind].has(mime) ? mime : 'application/octet-stream';
  const path = createHash('sha256').update(rowKey(base)).digest('hex');
  return {
    row: { ...base, media_kind: kind, media_mime: safeMime },
    path,
    declaredBytes: fileLength || null,
    message: mediaPacket(base.message_id, field, raw),
  };
}

export async function boundedMedia(job: MediaSource, download: DownloadMedia, sessionSignal?: AbortSignal, maxBytes = MAX_MEDIA_BYTES) {
  if ((job.declaredBytes ?? 0) > maxBytes) throw new MediaError('size_limit', 'Attachment exceeds size limit.');
  if (!job.message) throw new MediaError('invalid_metadata', 'Missing or invalid attachment metadata.');
  const deadline = AbortSignal.timeout(20_000);
  const signal = sessionSignal ? AbortSignal.any([deadline, sessionSignal]) : deadline;
  let stream: Readable | undefined;
  const stop = () => stream?.destroy();
  let bytes = 0;
  const chunks: Buffer[] = [];
  try {
    signal.throwIfAborted();
    stream = await download(job.message, signal);
    signal.addEventListener('abort', stop, { once: true });
    signal.throwIfAborted();
    for await (const piece of stream) {
      const parsed = streamChunk.safeParse(piece);
      if (!parsed.success) throw new MediaError('invalid_metadata', 'Unexpected attachment stream chunk.');
      const chunk = typeof parsed.data === 'string' ? Buffer.from(parsed.data) : Buffer.isBuffer(parsed.data) ? parsed.data : Buffer.from(parsed.data);
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new MediaError('size_limit', 'Attachment exceeds size limit.');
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
