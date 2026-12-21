import { z } from 'zod';

const BATCH_SIZE = 100;
const insertedRows = z.array(z.object({ chat_id: z.string(), message_id: z.string() })).max(BATCH_SIZE);

export function makeStore({ url, key, fetchImpl = fetch, delay = (ms) => new Promise(r => setTimeout(r, ms)) }) {
  const origin = new URL(url);
  const headers = { apikey: key };

  async function request(table, query, options = {}) {
    return requestPath(`/rest/v1/${table}`, query, options);
  }

  async function requestPath(path, query, options = {}) {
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
        if (attempt === 3) throw new Error('Supabase request did not complete');
        await delay(attempt * 250);
        continue;
      }
      if (response.ok) return response;
      await response.body?.cancel().catch(() => {});
      if ((response.status !== 429 && response.status < 500) || attempt === 3) {
        throw new Error(`Supabase HTTP ${response.status}`);
      }
      await delay(attempt * 250);
    }
  }

  return {
    async writeRows(rows, { identifyNew = false } = {}) {
      const inserted = [];
      for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
        const response = await request('wa_messages', {
          on_conflict: 'chat_id,message_id', ...(identifyNew ? { select: 'chat_id,message_id' } : {}),
        }, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Prefer: `resolution=ignore-duplicates,return=${identifyNew ? 'representation' : 'minimal'}` },
          body: JSON.stringify(rows.slice(offset, offset + BATCH_SIZE)),
        });
        if (identifyNew) {
          const result = insertedRows.safeParse(await response.json());
          if (!result.success) throw new Error('Unexpected Supabase insert confirmation');
          inserted.push(...result.data);
        }
      }
      return inserted;
    },
    async uploadMedia(path, mime, bytes) {
      if (!/^[0-9a-f]{64}$/.test(path)) throw new Error('Invalid media key');
      const response = await requestPath(`/storage/v1/object/wa-media/${path}`, {}, {
        method: 'POST', headers: { 'Content-Type': mime, 'x-upsert': 'true' }, body: bytes,
      });
      await response.body?.cancel().catch(() => {});
    },
    async mediaStatus(row) {
      const response = await request('wa_messages', {
        chat_id: `eq.${row.chat_id}`, message_id: `eq.${row.message_id}`, select: 'media_kind,media_status', limit: '1',
      });
      const rows = await response.json();
      return rows[0]?.media_kind === row.media_kind ? rows[0].media_status : null;
    },
    async markMedia(row, patch) {
      const response = await request('wa_messages', {
        chat_id: `eq.${row.chat_id}`, message_id: `eq.${row.message_id}`, media_status: 'neq.stored',
      }, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' }, body: JSON.stringify(patch) });
      await response.body?.cancel().catch(() => {});
    },
    async writeGroups(groups) {
      for (let offset = 0; offset < groups.length; offset += BATCH_SIZE) {
        await request('wa_groups', { on_conflict: 'chat_id' }, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(groups.slice(offset, offset + BATCH_SIZE)),
        });
      }
    },
    async listRecordedDms(after) {
      const filter = { select: 'chat_id,display_name,name_source', order: 'chat_id.asc', limit: '500' };
      if (after !== undefined) filter.chat_id = `gt.${after}`;
      const response = await request('wa_recorded_dm_ids', filter);
      return response.json();
    },
    async writeDmNames(names) {
      for (let offset = 0; offset < names.length; offset += BATCH_SIZE) {
        await request('wa_dm_names', { on_conflict: 'chat_id' }, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
          body: JSON.stringify(names.slice(offset, offset + BATCH_SIZE)),
        });
      }
    },
    async oldest(chatId) {
      const response = await request('wa_messages', { select: 'message_id,from_me,sent_at,sender_id', chat_id: `eq.${chatId}`, order: 'sent_at.asc,message_id.asc', limit: '1' });
      const rows = await response.json();
      return rows[0] ?? null;
    },
  };
}
