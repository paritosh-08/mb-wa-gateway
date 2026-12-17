import { chatType } from './messages.js';

function toGroupRow(group) {
  if (chatType(group?.id) !== 'group' || typeof group.subject !== 'string' || !group.subject.length) return null;
  return {
    chat_id: group.id,
    name: group.subject,
    description: typeof group.desc === 'string' && group.desc.length ? group.desc : null,
  };
}

export function makeGroupSync({ socket, store, active, onFailure }) {
  const saved = new Map();
  let pending = Promise.resolve();

  async function write(groups) {
    if (!active()) return;
    const rows = new Map();
    for (const group of groups) {
      const row = toGroupRow(group);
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
      queue(async () => write(Object.values(await socket.listGroups())));
    },
    added(groups) {
      queue(() => write(groups));
    },
    updated(groups) {
      queue(async () => {
        const snapshots = [];
        for (const group of groups) {
          if (!active()) return;
          if (chatType(group?.id) !== 'group') continue;
          if (Array.isArray(group.participants) && typeof group.subject === 'string') {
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
