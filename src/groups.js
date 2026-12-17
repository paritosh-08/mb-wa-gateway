import { chatType } from './messages.js';

const RETRY_MS = 60_000;

function toGroupRow(group, titleOnly) {
  if (chatType(group?.id) !== 'group' || typeof group.subject !== 'string' || !group.subject.length) return null;
  return {
    chat_id: group.id,
    name: group.subject,
    description: !titleOnly && typeof group.desc === 'string' && group.desc.length ? group.desc : null,
  };
}

export function makeGroupSync({ socket, store, active, onFailure, recordedOnly = false }) {
  const saved = new Map();
  const recorded = new Set();
  const lastAttempt = new Map();
  const eligible = id => !recordedOnly || recorded.has(id);
  let pending = Promise.resolve();

  async function write(groups) {
    if (!active()) return;
    const rows = new Map();
    for (const group of groups) {
      if (!eligible(group?.id)) continue;
      const row = toGroupRow(group, recordedOnly);
      if (row) rows.set(row.chat_id, row);
    }
    const changed = [...rows.values()].filter(row => {
      const previous = saved.get(row.chat_id);
      return !previous || row.name !== previous.name || row.description !== previous.description;
    });
    if (!changed.length) return;
    const updated_at = new Date().toISOString();
    await store.writeGroups(changed.map(row => ({ ...row, updated_at })));
    for (const row of changed) saved.set(row.chat_id, row);
  }

  function queue(work) {
    pending = pending.then(() => { if (active()) return work(); }).catch(onFailure);
  }

  return {
    initial() {
      if (!recordedOnly) queue(async () => write(Object.values(await socket.listGroups())));
    },
    observeMessages(rows, written) {
      if (!recordedOnly || !written) return;
      const groups = new Set(rows.filter(row => row.chat_type === 'group').map(row => row.chat_id));
      if (!groups.size) return;
      queue(async () => {
        if (!await written || !active()) return;
        for (const id of groups) recorded.add(id);
        for (const id of groups) {
          if (!active()) return;
          const now = Date.now();
          if (saved.has(id) || now - (lastAttempt.get(id) ?? -Infinity) < RETRY_MS) continue;
          lastAttempt.set(id, now);
          try {
            const group = await socket.groupMetadata(id);
            if (group?.id === id) await write([group]);
          } catch { onFailure(); }
        }
      });
    },
    added(groups) {
      queue(() => write(groups));
    },
    updated(groups) {
      queue(async () => {
        const snapshots = [];
        for (const group of groups) {
          if (!active()) return;
          if (chatType(group?.id) !== 'group' || !eligible(group.id)) continue;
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
