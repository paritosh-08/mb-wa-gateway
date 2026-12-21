import { z } from 'zod';
import { chatType } from './messages.ts';
import type { MessageRow } from './messages.ts';
import type { GroupRow, Store } from './store.ts';

export type GroupSocket = { listGroups: () => Promise<Record<string, unknown>>; groupMetadata: (id: string) => Promise<unknown> };
const groupFields = z.object({ id: z.string(), subject: z.unknown().optional(), desc: z.unknown().optional(), participants: z.unknown().optional() });
type GroupFields = z.infer<typeof groupFields>;

const RETRY_MS = 60_000;

function toGroupRow(group: GroupFields, titleOnly: boolean): GroupRow | null {
  if (chatType(group.id) !== 'group' || typeof group.subject !== 'string' || !group.subject.length) return null;
  return {
    chat_id: group.id,
    name: group.subject,
    description: !titleOnly && typeof group.desc === 'string' && group.desc.length ? group.desc : null,
  };
}

export function makeGroupSync({ socket, store, active, onFailure, recordedOnly = false, now = Date.now }: { socket: GroupSocket; store: Pick<Store, 'writeGroups'>; active: () => boolean; onFailure: () => void; recordedOnly?: boolean; now?: () => number }) {
  const saved = new Map<string, GroupRow>();
  const recorded = new Set<string>();
  const lastAttempt = new Map<string, number>();
  const eligible = (id: string) => !recordedOnly || recorded.has(id);
  let pending = Promise.resolve();

  async function write(groups: readonly unknown[]) {
    if (!active()) return;
    const rows = new Map<string, GroupRow>();
    for (const raw of groups) {
      const group = groupFields.safeParse(raw).data;
      if (!group || !eligible(group.id)) continue;
      const row = toGroupRow(group, recordedOnly);
      if (row) rows.set(row.chat_id, row);
    }
    const changed = [...rows.values()].filter(row => {
      const previous = saved.get(row.chat_id);
      return !previous || row.name !== previous.name || row.description !== previous.description;
    });
    if (!changed.length) return;
    const updated_at = new Date(now()).toISOString();
    await store.writeGroups(changed.map(row => ({ ...row, updated_at })));
    for (const row of changed) saved.set(row.chat_id, row);
  }

  function queue(work: () => Promise<void>) {
    pending = pending.then(() => active() ? work() : undefined).catch(onFailure);
  }

  return {
    initial() {
      if (!recordedOnly) queue(async () => write(Object.values(await socket.listGroups())));
    },
    observeMessages(rows: readonly MessageRow[], written?: Promise<boolean>) {
      if (!recordedOnly || !written) return;
      const groups = new Set(rows.filter(row => row.chat_type === 'group').map(row => row.chat_id));
      if (!groups.size) return;
      queue(async () => {
        if (!await written || !active()) return;
        for (const id of groups) recorded.add(id);
        for (const id of groups) {
          if (!active()) return;
          const attempt = now();
          if (saved.has(id) || attempt - (lastAttempt.get(id) ?? -Infinity) < RETRY_MS) continue;
          lastAttempt.set(id, attempt);
          try {
            const group = await socket.groupMetadata(id);
            if (groupFields.safeParse(group).data?.id === id) await write([group]);
          } catch { onFailure(); }
        }
      });
    },
    added(groups: readonly unknown[]) {
      queue(() => write(groups));
    },
    updated(groups: readonly unknown[]) {
      queue(async () => {
        const snapshots: unknown[] = [];
        for (const raw of groups) {
          if (!active()) return;
          const group = groupFields.safeParse(raw).data;
          if (!group || chatType(group.id) !== 'group' || !eligible(group.id)) continue;
          if (recordedOnly) {
            // The event already carries a title; retain no description or participants.
            if (typeof group.subject === 'string') snapshots.push(group);
          } else if (Array.isArray(group.participants) && typeof group.subject === 'string') {
            // Baileys also emits complete snapshots through groups.update.
            snapshots.push(group);
          } else if (Object.hasOwn(group, 'subject') || Object.hasOwn(group, 'desc')) {
            // Refresh partial events to preserve the unchanged field and distinguish a removed description.
            try { snapshots.push(await socket.groupMetadata(group.id)); }
            catch { onFailure(); }
          }
        }
        await write(snapshots);
      });
    },
    drain: () => pending,
  };
}
