import { z } from 'zod';
import type { Logger } from './boundary.ts';
import type { makePromptqlMcpCall } from './promptql-relay-mcp.ts';
import { whatsappText } from './relay-format.ts';

const reference = z.object({ artifact_id: z.uuid(), version: z.number().int().nonnegative() });
const meta = z.object({ identifier: z.string().max(128), artifact_reference: reference });
const botFiles = z.object({ artifacts: z.array(z.unknown()).max(2048) });
const botFile = reference.extend({ identifier: z.string().max(128) });
const textBlock = z.object({ type: z.literal('text'), text: z.string() });
const dataBlock = z.object({ type: z.enum(['image', 'audio']), data: z.string(), mimeType: z.string() });
const resource = z.object({ type: z.literal('resource'), resource: z.object({ text: z.string().optional(), blob: z.string().optional(), mimeType: z.string().optional() }) });
const block = z.discriminatedUnion('type', [textBlock, dataBlock, resource]);
// Any type is sent. This only picks the file name's ending, so the phone knows how to open it.
const extensions = new Map(Object.entries({ 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'text/html': 'html', 'text/x-python': 'py',
  'application/json': 'json', 'application/pdf': 'pdf', 'application/zip': 'zip', 'application/gzip': 'gz', 'application/msword': 'doc', 'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/heic': 'heic',
  'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a', 'audio/aac': 'aac',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/3gpp': '3gp' }));
// Each file is its own WhatsApp send, and the relay allows 10 sends a minute.
const maxFiles = 8;
const maxBytes = 10 * 1024 * 1024;
export type OutboundPost = { text: string; files: readonly { bytes: Buffer; fileName: string; mimeType: string }[] };

function decode(raw: unknown, limit: number) {
  const one = block.safeParse(raw).data;
  if (!one) return 'unreadable';
  const named = (one.type === 'resource' ? one.resource.mimeType : one.type === 'text' ? 'text/plain' : one.mimeType)?.split(';')[0]?.toLowerCase().trim() ?? '';
  const mime = /^[\w.+-]+\/[\w.+-]+$/.test(named) ? named : 'application/octet-stream';
  const text = one.type === 'text' ? one.text : one.type === 'resource' ? one.resource.text : undefined;
  if (text) return Buffer.byteLength(text) <= limit ? { bytes: Buffer.from(text), mime } : 'too_large';
  const b64 = one.type === 'resource' ? one.resource.blob : one.type === 'text' ? undefined : one.data;
  if (!b64) return 'unreadable';
  if (b64.length > Math.ceil(limit / 3) * 4) return 'too_large';
  const bytes = Buffer.from(b64, 'base64');
  if (!bytes.length || bytes.toString('base64') !== b64) return 'unreadable';
  return bytes.length <= limit ? { bytes, mime } : 'too_large';
}

function fileName(id: string, mime: string) {
  const ext = extensions.get(mime);
  // The identifier can already be a file name, such as clip.mp4.
  if (ext ? id.toLowerCase().endsWith(`.${ext}`) : /\.[A-Za-z0-9]{1,5}$/.test(id)) return id;
  return `artifact-${id}.${ext ?? 'bin'}`;
}

// Resolve exact inline identifiers to an artifact ID and version, put message text on the first
// document, and fail missing attachments independently.
export function makeRelayArtifacts(call: ReturnType<typeof makePromptqlMcpCall>, botId: string, log: Logger) {
  // For a v1 bot, the reply lists only files its programs saved in that run. Files uploaded from
  // the bot's VM, or cited again from an earlier reply, are found in the bot's own list.
  async function listed(signal: AbortSignal) {
    const got = await call('list_promptql_thread_artifact_metadata', { thread_id: botId }, signal);
    const all = got.result?.isError ? undefined : botFiles.safeParse(got.result?.structuredContent).data;
    return new Map((all?.artifacts ?? []).flatMap(raw => {
      const file = botFile.safeParse(raw).data;
      return file ? [[file.identifier, { artifact_id: file.artifact_id, version: file.version }] as const] : [];
    }));
  }
  return async (text: string, artifacts: unknown[], signal: AbortSignal): Promise<OutboundPost> => {
    const ids = new Set<string>();
    // Ignore backtick code, which PromptQL also treats as literal rather than an artifact reference.
    // A tag on its own line takes that line and the blank lines after it.
    const cleaned = text.replace(/(`+)[\s\S]*?\1|^[ \t]*<artifact\b[^<>\r\n]*\/\s*>[ \t]*(?:\n(?:[ \t]*\n)*|$)|<artifact\b[^<>\r\n]*\/\s*>/gm, (tag: string) => {
      if (tag.startsWith('`')) return tag;
      const attributes = [...tag.matchAll(/\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)];
      const identifiers = attributes.filter(([, name]) => name === 'identifier');
      const id = identifiers[0]?.[2] ?? identifiers[0]?.[3];
      if (identifiers.length !== 1 || !id || !/^[A-Za-z0-9_.-]{1,128}$/.test(id)) return tag;
      ids.add(id);
      return '';
    });
    if (!ids.size) return { text: whatsappText(text), files: [] };
    // A file saved more than once in a run is listed each time. The last one is the newest.
    const cited = new Map(artifacts.flatMap(raw => { const value = meta.safeParse(raw).data; return value ? [[value.identifier, value.artifact_reference] as const] : []; }));
    const wanted = [...ids].slice(0, maxFiles);
    const fallback = wanted.every(id => cited.has(id)) || signal.aborted ? undefined : await listed(signal);
    const skip = (reason: 'limit' | 'not_found' | 'download' | 'too_large' | 'unreadable') => log(`DM relay left out a reply attachment (${reason}).`);
    if (ids.size > wanted.length) skip('limit');
    const files: OutboundPost['files'][number][] = [];
    let left = maxBytes;
    for (const id of wanted) {
      if (signal.aborted) break;
      const item = cited.get(id) ?? fallback?.get(id);
      if (!item) { skip('not_found'); continue; }
      const got = await call('download_promptql_artifact', item, signal);
      const content = z.tuple([z.unknown()]).safeParse(got.result?.content);
      if (got.result?.isError || !content.success) { skip('download'); continue; }
      const payload = decode(content.data[0], left);
      if (typeof payload === 'string') { skip(payload); continue; }
      left -= payload.bytes.length;
      files.push({ bytes: payload.bytes, mimeType: payload.mime, fileName: fileName(id, payload.mime) });
    }
    const missing = ids.size - files.length;
    const notice = missing ? `(${missing} ${missing === 1 ? 'attachment could' : 'attachments could'} not be sent.)` : '';
    return { text: [whatsappText(cleaned).trimEnd(), notice].filter(Boolean).join('\n\n'), files };
  };
}
