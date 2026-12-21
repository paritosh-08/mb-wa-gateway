import { z } from 'zod';
import { mediaKind, mediaStatus } from './media.ts';
import type { CaptureRow, MediaPatch, MediaRef } from './media.ts';
import type { MessageRef, MessageRow } from './messages.ts';

const nameSource = z.enum(['push_name', 'profile', 'conversation']);
export type NameSource = z.infer<typeof nameSource>;
export type DmName = { chat_id: string; display_name: string; name_source: NameSource; updated_at: string };
export type GroupRow = { chat_id: string; name: string; description: string | null };
const recordedDms = z.array(z.object({ chat_id: z.string(), display_name: z.string().nullish(), name_source: nameSource.nullish().catch(undefined) }));
const statuses = z.array(z.object({ media_kind: mediaKind.nullable(), media_status: mediaStatus.nullable() })).max(1);
const oldestRows = z.array(z.object({ message_id: z.string(), from_me: z.boolean(), sent_at: z.string().refine(value => Number.isFinite(Date.parse(value))), sender_id: z.string().nullish() })).max(1);

export class StoreError extends Error {
  constructor(readonly reason: 'transport' | 'http' | 'response' | 'media_key', message: string) { super(message); }
}

async function readResponse<T>(response: Response, schema: z.ZodType<T>, label: string): Promise<T> {
  const invalid = () => new StoreError('response', `Unexpected Supabase ${label}`);
  const value: unknown = await response.json().catch(() => { throw invalid(); });
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalid();
  return parsed.data;
}

type Query = Record<string, string>;
type RequestOptions = { method?: 'GET' | 'POST' | 'PATCH'; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer> };
type StoreOptions = { url: string; key: string; fetchImpl?: (url: URL, options: RequestInit) => Promise<Response>; delay?: (ms: number) => Promise<void> };

const BATCH_SIZE = 100;
const insertedRows = z.array(z.object({ chat_id: z.string(), message_id: z.string() })).max(BATCH_SIZE);

export function makeStore({ url, key, fetchImpl = fetch, delay = (ms) => new Promise<void>(r => setTimeout(r, ms)) }: StoreOptions) {
  const origin = new URL(url);
  const headers = { apikey: key };

  async function request(table: string, query: Query, options: RequestOptions = {}) {
    return requestPath(`/rest/v1/${table}`, query, options);
  }

  async function requestPath(path: string, query: Query, options: RequestOptions = {}): Promise<Response> {
    const target = new URL(path, origin);
    target.search = new URLSearchParams(query).toString();
    for (let attempt = 1; attempt <= 3; attempt++) {
      let response;
      try {
        response = await fetchImpl(target, {
          ...options,
          headers: { ...headers, ...options.headers },
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        if (attempt === 3) throw new StoreError('transport', 'Supabase request did not complete');
        await delay(attempt * 250);
        continue;
      }
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      if ((response.status !== 429 && response.status < 500) || attempt === 3) {
        throw new StoreError('http', `Supabase HTTP ${response.status}`);
      }
      await delay(attempt * 250);
    }
    throw new StoreError('transport', 'Supabase request did not complete');
  }

  return {
    async writeRows(rows: readonly (CaptureRow | MessageRow)[], { identifyNew = false } = {}) {
      const inserted: MessageRef[] = [];
      for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
        const response = await request('wa_messages', {
          on_conflict: 'chat_id,message_id', ...(identifyNew ? { select: 'chat_id,message_id' } : {}),
        }, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Prefer: `resolution=ignore-duplicates,return=${identifyNew ? 'representation' : 'minimal'}` },
          body: JSON.stringify(rows.slice(offset, offset + BATCH_SIZE)),
        });
        if (identifyNew) {
          inserted.push(...await readResponse(response, insertedRows, 'insert confirmation'));
        }
      }
      return inserted;
    },
    async uploadMedia(path: string, mime: string, bytes: Uint8Array<ArrayBuffer>) {
      if (!/^[0-9a-f]{64}$/.test(path)) throw new StoreError('media_key', 'Invalid media key');
      const response = await requestPath(`/storage/v1/object/wa-media/${path}`, {}, {
        method: 'POST', headers: { 'Content-Type': mime, 'x-upsert': 'true' }, body: bytes,
      });
      await response.body?.cancel().catch(() => {});
    },
    async mediaStatus(row: Pick<MediaRef, 'chat_id' | 'message_id' | 'media_kind'>) {
      const response = await request('wa_messages', {
        chat_id: `eq.${row.chat_id}`, message_id: `eq.${row.message_id}`, select: 'media_kind,media_status', limit: '1',
      });
      const rows = await readResponse(response, statuses, 'media status');
      return rows[0]?.media_kind === row.media_kind ? rows[0].media_status : null;
    },
    async markMedia(row: MessageRef, patch: MediaPatch) {
      const response = await request('wa_messages', {
        chat_id: `eq.${row.chat_id}`, message_id: `eq.${row.message_id}`, media_status: 'neq.stored',
      }, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' }, body: JSON.stringify(patch) });
      await response.body?.cancel().catch(() => {});
    },
    async writeGroups(groups: readonly (GroupRow & { updated_at?: string })[]) {
      for (let offset = 0; offset < groups.length; offset += BATCH_SIZE) {
        await request('wa_groups', { on_conflict: 'chat_id' }, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(groups.slice(offset, offset + BATCH_SIZE)),
        });
      }
    },
    async listRecordedDms(after?: string) {
      const filter: Query = { select: 'chat_id,display_name,name_source', order: 'chat_id.asc', limit: '500' };
      if (after !== undefined) filter.chat_id = `gt.${after}`;
      const response = await request('wa_recorded_dm_ids', filter);
      return readResponse(response, recordedDms, 'recorded DM page');
    },
    async writeDmNames(names: readonly (Omit<DmName, 'updated_at'> & { updated_at?: string })[]) {
      for (let offset = 0; offset < names.length; offset += BATCH_SIZE) {
        await request('wa_dm_names', { on_conflict: 'chat_id' }, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(names.slice(offset, offset + BATCH_SIZE)),
        });
      }
    },
    async oldest(chatId: string) {
      const response = await request('wa_messages', { select: 'message_id,from_me,sent_at,sender_id', chat_id: `eq.${chatId}`, order: 'sent_at.asc,message_id.asc', limit: '1' });
      const rows = await readResponse(response, oldestRows, 'history anchor');
      return rows[0] ?? null;
    },
  };
}

export type Store = ReturnType<typeof makeStore>;
