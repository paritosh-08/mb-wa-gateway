export function chatType(jid) {
  if (typeof jid !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(jid)) return null;
  if (jid.endsWith('@g.us')) return 'group';
  if (/@(?:s\.whatsapp\.net|lid|hosted|hosted\.lid|c\.us)$/.test(jid)) return 'dm';
  return null;
}

function textOf(message) {
  for (let hops = 0; message && hops < 8; hops++) {
    const text = message.conversation ?? message.extendedTextMessage?.text;
    if (typeof text === 'string') return text.trim() ? text : null;
    // Do not open view-once, protocol, media, or quoted payloads.
    message = message.ephemeralMessage?.message ?? message.deviceSentMessage?.message;
  }
  return null;
}

export function toRow(message, source, explicitText) {
  const key = message?.key;
  const chat_type = chatType(key?.remoteJid);
  const text = explicitText ?? textOf(message?.message);
  const seconds = Number(message?.messageTimestamp?.toString());
  const sentAt = new Date(seconds * 1_000);
  if (!chat_type || typeof key?.id !== 'string' || !key.id || text === null || seconds <= 0 || !Number.isFinite(sentAt.getTime())) return null;
  const author = key.participant ?? message.participant ?? (!key.fromMe && chat_type === 'dm' ? key.remoteJid : null);
  return {
    chat_id: key.remoteJid,
    message_id: key.id,
    chat_type,
    sender_id: typeof author === 'string' ? author : null,
    sender_name: typeof message.pushName === 'string' ? message.pushName : null,
    from_me: key.fromMe === true,
    sent_at: sentAt.toISOString(),
    text,
    source,
  };
}

export function rowsFrom(messages, source) {
  const seen = new Map();
  for (const message of messages ?? []) {
    const row = toRow(message, source);
    if (!row) continue;
    const key = JSON.stringify([row.chat_id, row.message_id]);
    if (!seen.has(key)) seen.set(key, row);
  }
  return [...seen.values()];
}
