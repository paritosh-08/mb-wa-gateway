import { z } from 'zod';
import { chatType, optionalText } from './messages.ts';
import type { MessageRow } from './messages.ts';
import type { NameSource, Store } from './store.ts';

const dmPacket = z.object({ key: z.object({ remoteJid: z.string(), remoteJidAlt: optionalText, fromMe: z.boolean().nullish().catch(undefined) }), pushName: optionalText });
const chatFields = z.object({ id: optionalText, lidJid: optionalText, accountLid: optionalText, pnJid: optionalText, displayName: optionalText, name: optionalText });
const contactFields = z.object({ id: optionalText, lid: optionalText, phoneNumber: optionalText, name: optionalText, verifiedName: optionalText, notify: optionalText });
const mappingFields = z.object({ lid: optionalText, pn: optionalText });
type MetadataInput = { chats?: readonly unknown[]; contacts?: readonly unknown[]; messages?: readonly unknown[]; mappings?: readonly unknown[]; rows?: readonly Pick<MessageRow, 'chat_id' | 'chat_type'>[]; historical?: boolean };
type Candidate = { key: string; name: string; source: NameSource };

const rank = { push_name: 1, profile: 2, conversation: 3 };
const clean = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 256) || null : null;

function identity(jid: unknown) {
  if (typeof jid !== 'string' || chatType(jid) !== 'dm') return null;
  return jid.replace(/:\d+(?=@)/, '').replace(/@c\.us$/, '@s.whatsapp.net');
}

export function dmMetadata({ chats, contacts, messages, mappings, rows, historical = false }: MetadataInput) {
  const recorded = new Set<string>();
  const links: [string, string][] = [];
  const candidates: Candidate[] = [];
  const link = (left: unknown, right: unknown) => {
    const a = identity(left), b = identity(right);
    if (a && b && a !== b) links.push([a, b]);
  };
  const offer = (id: unknown, value: unknown, source: NameSource) => {
    const key = identity(id);
    const name = clean(value);
    if (key && name) candidates.push({ key, name, source });
  };
  for (const row of rows ?? []) {
    if (row.chat_type === 'dm') recorded.add(row.chat_id);
  }
  for (const raw of messages ?? []) {
    const parsed = dmPacket.safeParse(raw);
    if (!parsed.success) continue;
    const message = parsed.data;
    const { remoteJid, remoteJidAlt, fromMe } = message.key;
    if (!recorded.has(remoteJid)) continue;
    link(remoteJid, remoteJidAlt);
    if (fromMe === false) offer(remoteJid, message.pushName, 'push_name');
  }
  for (const raw of chats ?? []) {
    const chat = chatFields.safeParse(raw).data;
    if (!chat) continue;
    link(chat?.id, chat?.lidJid ?? chat?.accountLid);
    link(chat?.id, chat?.pnJid);
    offer(chat?.id, clean(chat?.displayName) ?? clean(chat?.name), 'conversation');
  }
  for (const raw of contacts ?? []) {
    const contact = contactFields.safeParse(raw).data;
    if (!contact) continue;
    const id = identity(contact?.id) ?? identity(contact?.lid) ?? identity(contact?.phoneNumber);
    link(id, contact?.lid);
    link(id, contact?.phoneNumber);
    const name = clean(contact?.name);
    if (name) offer(id, name, 'conversation');
    else offer(id, clean(contact?.verifiedName) ?? clean(contact?.notify), 'profile');
  }
  for (const raw of mappings ?? []) {
    const mapping = mappingFields.safeParse(raw).data;
    if (mapping) link(mapping.lid, mapping.pn);
  }
  return { recorded, links, candidates, historical };
}

export function makeDmSync({ store, active, onFailure, now = Date.now }: { store: Pick<Store, 'listRecordedDms' | 'writeDmNames'>; active: () => boolean; onFailure: () => void; now?: () => number }) {
  const known = new Map<string, Set<string>>(); // Normalized JID -> existing wa_messages.chat_id values.
  const saved = new Map<string, Omit<Candidate, 'key'>>();
  let loaded = false;
  let pending = Promise.resolve();

  function register(chatId: string) {
    const key = identity(chatId);
    if (!key) return;
    const ids = known.get(key) ?? new Set<string>();
    ids.add(chatId);
    known.set(key, ids);
  }

  async function load() {
    if (loaded) return;
    let after: string | undefined;
    while (active()) {
      const page = await store.listRecordedDms(after);
      if (!page.length) { loaded = true; break; }
      for (const row of page) {
        register(row.chat_id);
        if (row.name_source && row.display_name && clean(row.display_name)) {
          saved.set(row.chat_id, { name: row.display_name, source: row.name_source });
        }
      }
      after = page.at(-1)?.chat_id;
    }
  }

  function learnAliases(links: [string, string][]) {
    // Follow only explicit WhatsApp identity mappings, rooted in already-recorded chats.
    const graph = new Map<string, Set<string>>();
    for (const [a, b] of links) {
      const left = graph.get(a) ?? new Set<string>();
      const right = graph.get(b) ?? new Set<string>();
      left.add(b); right.add(a);
      graph.set(a, left); graph.set(b, right);
    }
    const visited = new Set<string>();
    for (const key of graph.keys()) {
      if (visited.has(key)) continue;
      const linked = [key];
      const ids = new Set<string>();
      visited.add(key);
      for (const jid of linked) {
        for (const id of known.get(jid) ?? []) ids.add(id);
        for (const neighbor of graph.get(jid) ?? []) {
          if (!visited.has(neighbor)) { visited.add(neighbor); linked.push(neighbor); }
        }
      }
      if (ids.size) for (const jid of linked) known.set(jid, ids);
    }
  }

  return {
    observe(event: ReturnType<typeof dmMetadata>, written?: Promise<boolean>) {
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
        const changes = new Map<string, Omit<Candidate, 'key'>>();
        for (const { key, name, source } of event.candidates) {
          for (const chatId of known.get(key) ?? []) {
            const previous = changes.get(chatId) ?? saved.get(chatId);
            if (previous && (rank[previous.source] > rank[source] ||
                rank[previous.source] === rank[source] && (event.historical || previous.name === name))) continue;
            changes.set(chatId, { name, source });
          }
        }
        if (!changes.size || !active()) return;
        const updatedAt = new Date(now()).toISOString();
        await store.writeDmNames([...changes].map(([chat_id, { name, source }]) => ({
          chat_id, display_name: name, name_source: source, updated_at: updatedAt,
        })));
        for (const [id, value] of changes) saved.set(id, value);
      }).catch(onFailure);
    },
    drain: () => pending,
  };
}
