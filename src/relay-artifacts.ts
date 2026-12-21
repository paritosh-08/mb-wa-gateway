import { z } from 'zod';
import type { makePromptqlMcpCall } from './promptql-relay-mcp.ts';

const list = z.object({ artifacts: z.array(z.unknown()).max(2048) });
const meta = z.object({ identifier: z.string().max(128), artifact_id: z.uuid(), version: z.number().int().nonnegative(), size_bytes: z.number().int().nonnegative(), created_at: z.iso.datetime({ offset: true }) });
const textBlock = z.object({ type: z.literal('text'), text: z.string() });
const dataBlock = z.object({ type: z.enum(['image', 'audio']), data: z.string(), mimeType: z.string() });
const resource = z.object({ type: z.literal('resource'), resource: z.object({ text: z.string().optional(), blob: z.string().optional(), mimeType: z.string().optional() }) });
const block = z.discriminatedUnion('type', [textBlock, dataBlock, resource]);
const extensions = new Map(Object.entries({ 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json', 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/octet-stream': 'bin', 'text/html': 'html', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg' }));
const maxBytes = 2 * 1024 * 1024;
export type OutboundPost = { text: string; files: readonly { bytes: Buffer; fileName: string; mimeType: string }[] };

function decode(raw: unknown, limit: number) {
  const one = block.safeParse(raw).data;
  if (!one) return undefined;
  const mime = (one.type === 'resource' ? one.resource.mimeType : one.type === 'text' ? 'text/plain' : one.mimeType)?.split(';')[0]?.toLowerCase().trim() ?? 'application/octet-stream';
  const ext = extensions.get(mime);
  if (!ext) return undefined;
  const text = one.type === 'text' ? one.text : one.type === 'resource' ? one.resource.text : undefined;
  if (text !== undefined) return Buffer.byteLength(text) <= limit && text.length ? { bytes: Buffer.from(text), mime, ext } : undefined;
  const b64 = one.type === 'resource' ? one.resource.blob : one.type === 'text' ? undefined : one.data;
  if (!b64 || b64.length > Math.ceil(limit / 3) * 4 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return undefined;
  const bytes = Buffer.from(b64, 'base64');
  return bytes.length && bytes.length <= limit && bytes.toString('base64') === b64 ? { bytes, mime, ext } : undefined;
}

// SEPT's outbound pattern: resolve exact inline identifiers, pin artifact ID/version,
// put message text on the first document, and fail missing attachments independently.
export function makeRelayArtifacts(call: ReturnType<typeof makePromptqlMcpCall>) {
  return async (botId: string, text: string, postedAt: number, signal: AbortSignal): Promise<OutboundPost> => {
    const ids = new Set<string>();
    // Ignore backtick code, which PromptQL also treats as literal rather than an artifact reference.
    const cleaned = text.replace(/(`+)[\s\S]*?\1|<artifact\b[^<>\r\n]*\/\s*>/g, (tag: string) => {
      if (tag.startsWith('`')) return tag;
      const attributes = [...tag.matchAll(/\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)];
      const identifiers = attributes.filter(([, name]) => name === 'identifier');
      const id = identifiers[0]?.[2] ?? identifiers[0]?.[3];
      if (identifiers.length !== 1 || !id || !/^[A-Za-z0-9_.-]{1,128}$/.test(id)) return tag;
      ids.add(id);
      return '';
    }).replace(/\n{3,}/g, '\n\n').trim();
    if (!ids.size) return { text: cleaned, files: [] };
    const result = await call('list_promptql_thread_artifact_metadata', { thread_id: botId }, signal);
    const artifacts = !result.result?.isError && list.safeParse(result.result?.structuredContent).data?.artifacts || [];
    const matches = artifacts.flatMap(raw => { const value = meta.safeParse(raw).data; return value ? [value] : []; });
    const files: OutboundPost['files'][number][] = [];
    let left = maxBytes;
    for (const id of [...ids].slice(0, 3)) {
      const candidates = matches.filter(item => item.identifier === id);
      const item = candidates[0];
      // Inline identifiers do not name a version. Don't attach a replacement created
      // after this post, or an ambiguous identifier.
      if (signal.aborted || candidates.length !== 1 || !item || Date.parse(item.created_at) > postedAt || item.size_bytes > left) continue;
      const got = await call('download_promptql_artifact', { artifact_id: item.artifact_id, version: item.version }, signal);
      const content = z.tuple([z.unknown()]).safeParse(got.result?.content);
      if (got.result?.isError || !content.success) continue;
      const payload = decode(content.data[0], left);
      if (!payload) continue;
      left -= payload.bytes.length;
      files.push({ bytes: payload.bytes, mimeType: payload.mime, fileName: `artifact-${id}.${payload.ext}` });
    }
    const missing = ids.size - files.length;
    const notice = missing ? `(${missing} ${missing === 1 ? 'attachment could' : 'attachments could'} not be sent.)` : '';
    return { text: [cleaned, notice].filter(Boolean).join('\n\n'), files };
  };
}
