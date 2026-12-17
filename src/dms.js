import { chatType } from './messages.js';

const rank = { push_name: 1, profile: 2, conversation: 3 };
const clean = value => typeof value === 'string' ? value.trim().slice(0, 256) || null : null;

function identity(jid) {
  if (chatType(jid) !== 'dm') return null;
  return jid.replace(/:\d+(?=@)/, '').replace(/@c\.us$/, '@s.whatsapp.net');
}

export function dmMetadata({ chats, contacts, messages, mappings, rows, historical = false }) {
  const recorded = new Set();
  const links = [];
  const candidates = [];
  const link = (a, b) => {
    a = identity(a); b = identity(b);
    if (a && b && a !== b) links.push([a, b]);
  };
  const offer = (id, value, source) => {
    const key = identity(id);
    const name = clean(value);
    if (key && name) candidates.push({ key, name, source });
  };
  for (const row of rows ?? []) {
    if (row.chat_type === 'dm') recorded.add(row.chat_id);
  }
  for (const message of messages ?? []) {
    const { remoteJid, remoteJidAlt, fromMe } = message?.key ?? {};
    if (!recorded.has(remoteJid)) continue;
    link(remoteJid, remoteJidAlt);
    if (fromMe === false) offer(remoteJid, message.pushName, 'push_name');
  }
  for (const chat of chats ?? []) {
    link(chat?.id, chat?.lidJid ?? chat?.accountLid);
    link(chat?.id, chat?.pnJid);
    offer(chat?.id, clean(chat?.displayName) ?? clean(chat?.name), 'conversation');
  }
  for (const contact of contacts ?? []) {
    const id = identity(contact?.id) ?? identity(contact?.lid) ?? identity(contact?.phoneNumber);
    link(id, contact?.lid);
    link(id, contact?.phoneNumber);
    const name = clean(contact?.name);
    if (name) offer(id, name, 'conversation');
    else offer(id, clean(contact?.verifiedName) ?? clean(contact?.notify), 'profile');
  }
  for (const mapping of mappings ?? []) link(mapping?.lid, mapping?.pn);
  return { recorded, links, candidates, historical };
}

export function makeDmSync({ store, active, onFailure }) {
  const known = new Map(); // Normalized JID -> existing wa_messages.chat_id values.
  const saved = new Map();
  let loaded = false;
  let pending = Promise.resolve();

  function register(chatId) {
    const key = identity(chatId);
    if (!key) return;
    if (!known.has(key)) known.set(key, new Set());
    known.get(key).add(chatId);
  }

  async function load() {
    if (loaded) return;
    let after;
    while (active()) {
      const page = await store.listRecordedDms(after);
      if (!page.length) { loaded = true; break; }
      for (const row of page) {
        register(row.chat_id);
        if (rank[row.name_source] && clean(row.display_name)) {
          saved.set(row.chat_id, { name: row.display_name, source: row.name_source });
        }
      }
      after = page.at(-1).chat_id;
    }
  }

  function learnAliases(links) {
    // Follow only explicit WhatsApp identity mappings, rooted in already-recorded chats.
    const graph = new Map();
    for (const [a, b] of links) {
      if (!graph.has(a)) graph.set(a, new Set());
      if (!graph.has(b)) graph.set(b, new Set());
      graph.get(a).add(b);
      graph.get(b).add(a);
    }
    const visited = new Set();
    for (const key of graph.keys()) {
      if (visited.has(key)) continue;
      const linked = [key];
      const ids = new Set();
      visited.add(key);
      for (const jid of linked) {
        for (const id of known.get(jid) ?? []) ids.add(id);
        for (const neighbor of graph.get(jid)) {
          if (!visited.has(neighbor)) { visited.add(neighbor); linked.push(neighbor); }
        }
      }
      if (ids.size) for (const jid of linked) known.set(jid, ids);
    }
  }

  return {
    observe(event, written) {
      if (!event.recorded.size && !event.candidates.length && !event.links.length) return;
      pending = pending.then(async () => {
        if (!active()) return;
        // Confirm text storage before admitting newly seen DM IDs. Metadata failures never block text.
        const recorded = written && await written;
        if (!active()) return;
        try { await load(); }
        catch { onFailure(); } // Newly written DMs still qualify if the existing-ID lookup is unavailable.
        if (!active()) return;
        if (recorded) for (const id of event.recorded) register(id);
        learnAliases(event.links);
        const changes = new Map();
        for (const { key, name, source } of event.candidates) {
          for (const chatId of known.get(key) ?? []) {
            const previous = changes.get(chatId) ?? saved.get(chatId);
            if (previous && (rank[previous.source] > rank[source] ||
                rank[previous.source] === rank[source] && (event.historical || previous.name === name))) continue;
            changes.set(chatId, { name, source });
          }
        }
        if (!changes.size || !active()) return;
        const updatedAt = new Date().toISOString();
        await store.writeDmNames([...changes].map(([chat_id, { name, source }]) => ({
          chat_id, display_name: name, name_source: source, updated_at: updatedAt,
        })));
        for (const [id, value] of changes) saved.set(id, value);
      }).catch(onFailure);
    },
    drain: () => pending,
  };
}
