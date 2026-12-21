import { rowKey, rowsFrom } from './messages.ts';
import type { MessageRef, Source } from './messages.ts';
import type { CaptureRow, DownloadMedia, MediaFailureReason } from './media.ts';
import { messageBatch, connectionUpdate, entries } from './whatsapp-events.ts';
import type { MessageBatch, SocketEvent } from './whatsapp-events.ts';
import { linkConsent, linkInput, olderInput, ControlError } from './control.ts';
import type { Link, connection } from './control.ts';
import type { z } from 'zod';
import type { Logger } from './boundary.ts';
import { StoreError } from './store.ts';
import type { Store } from './store.ts';
import type { GroupSocket } from './groups.ts';
import type { MediaWork } from './media-queue.ts';
import { makeGroupSync } from './groups.ts';
import { dmMetadata, makeDmSync } from './dms.ts';
import { getAttachment } from './media.ts';
import { makeMediaQueue, saveMedia } from './media-queue.ts';

type Active = () => boolean;
export type Socket = GroupSocket & {
  on: (event: SocketEvent, handler: (event: unknown) => void) => void;
  connect: () => Promise<void>; registered: () => boolean; close: () => Promise<void>;
  logout: () => Promise<void>; requestCode: (phone: string) => Promise<string>; flushAuth: () => Promise<void>;
  fetchHistory: (count: number, key: { id: string; remoteJid: string; fromMe?: boolean }, timestamp: number) => Promise<unknown>;
  downloadMedia: DownloadMedia; isOnDemand: (event: MessageBatch) => boolean; isRestart: (update: unknown) => boolean;
};
export type SocketFactory = (() => Promise<Socket>) & { clearAuth: () => Promise<void> };
type Session = { restarts: number; socket?: Socket; mediaController?: AbortController; starting?: Promise<void>; sync?: SessionSync };
type SessionSync = { groups: ReturnType<typeof makeGroupSync>; dms: ReturnType<typeof makeDmSync> };
type Channel = { generation: number; controller: AbortController; active: Active };
type Relay = (input: { event: MessageBatch; stored: true; storedRows: CaptureRow[]; active: Active }) => Promise<unknown>;

const PAIRING_DISPLAY_MS = 60_000;
type Status = {
  connection: z.infer<typeof connection>; pairingCode: { value: string; issuedAt: number } | null; historyBatches: number;
  writeFailures: number; groupSyncFailures: number; dmSyncFailures: number; mediaFailures: number;
  mediaSkipped: number; mediaFailureReasons: Partial<Record<MediaFailureReason, number>>;
  lastError: string | null; relayFailures?: number;
};
const newStatus = (connection: Status['connection']): Status => ({
  connection, pairingCode: null, historyBatches: 0, writeFailures: 0, groupSyncFailures: 0,
  dmSyncFailures: 0, mediaFailures: 0, mediaSkipped: 0, mediaFailureReasons: {}, lastError: null,
});

export function makeRecorder({ makeSocket, store, log = () => {}, hosted = false, relay, now = Date.now }: { makeSocket: SocketFactory; store: Store; log?: Logger; hosted?: boolean; relay?: Relay; now?: () => number }) {
  let current: Session | undefined;
  let state = newStatus('idle');
  let writes = Promise.resolve(false);
  let transition = false;
  let socketGeneration = 0;
  const media = makeMediaQueue<MediaWork>(item => saveMedia({ ...item, store, log }));
  let cleanup = Promise.resolve();
  let relayWork = Promise.resolve();
  let queuedRelayBatches = 0;
  let requestingHistory = false;

  function queueRelay(relay: Relay, session: Session, socket: Socket, event: MessageBatch, rows: CaptureRow[], insertedRows: Promise<MessageRef[] | undefined>, status: Status) {
    if (queuedRelayBatches >= 16) {
      status.relayFailures = (status.relayFailures ?? 0) + 1;
      log('Local reply relay queue is full.');
      return;
    }
    queuedRelayBatches++;
    const active = () => current === session && session.socket === socket && state.connection === 'connected';
    relayWork = relayWork.then(async () => {
      const added = await insertedRows;
      if (!added?.length || !active()) return;
      const ids = new Set(added.map(rowKey));
      const storedRows = rows.filter(row => ids.has(rowKey(row)));
      if (storedRows.length) await relay({ event, stored: true, storedRows, active });
    }).catch(() => {
      status.relayFailures = (status.relayFailures ?? 0) + 1;
      log('Local reply relay could not complete.');
    }).finally(() => { queuedRelayBatches--; });
  }

  function capture(session: Session, socket: Socket, channel: Channel, event: MessageBatch, source: Source, groups: ReturnType<typeof makeGroupSync>, dms: ReturnType<typeof makeDmSync>) {
    if (!channel.active()) return;
    if (source !== 'live') state.historyBatches++;
    const messages = event.messages ?? [];
    const rows: CaptureRow[] = rowsFrom(messages, source).map(row => ({ ...row, media_kind: null, media_mime: null, media_status: null }));
    const seen = new Set(rows.map(rowKey));
    const status = state;
    let batch: PromiseWithResolvers<boolean> | undefined;
    for (const message of messages) {
      const attachment = getAttachment(message, source);
      if (!attachment) continue;
      const { row: fullRow, ...job } = attachment;
      const key = rowKey(fullRow);
      if (seen.has(key)) continue;
      seen.add(key);
      batch ??= Promise.withResolvers<boolean>();
      const { chat_id, message_id, media_kind, media_mime } = fullRow;
      const result = media.add(`${channel.generation}:${key}`, {
        job: { ...job, row: { chat_id, message_id, media_kind, media_mime } }, written: batch.promise,
        active: channel.active, signal: channel.controller.signal, download: socket.downloadMedia, status,
      }, source === 'live');
      if (result === 'full') {
        status.mediaSkipped++;
      }
      rows.push({ ...fullRow, media_status: result === 'full' ? 'skipped' : 'pending' });
    }
    let written: Promise<boolean> | undefined;
    if (rows.length) {
      const identifyNew = Boolean(relay && !hosted && source === 'live' && status.connection === 'connected');
      const inserted = writes.then(async () => {
        const added = await store.writeRows(rows, { identifyNew });
        return { added };
      }).catch(error => {
        status.writeFailures++;
        log(error instanceof StoreError ? `Supabase batch failed: ${error.message}` : 'Supabase batch failed: unexpected error');
        return null;
      });
      written = inserted.then(Boolean);
      writes = written;
      if (identifyNew && relay) queueRelay(relay, session, socket, event, rows, inserted.then(result => result?.added), status);
    }
    batch?.resolve(written ?? false);
    groups.observeMessages(rows, written);
    dms.observe(dmMetadata({
      chats: event.chats, contacts: event.contacts, mappings: event.lidPnMappings,
      messages: event.messages, rows, historical: source !== 'live',
    }), written);
  }

  async function attach(session: Session, link: Link | { mode: 'restart' }): Promise<void> {
    const { mode } = link;
    const socket = await makeSocket();
    if (current !== session) { await socket.close(); return; }
    session.socket = socket;
    if (mode === 'resume' && !socket.registered()) {
      await socket.close();
      throw new ControlError('no_saved_link', 'No saved link. Start pairing with a phone number.');
    }
    if (mode !== 'resume' && mode !== 'restart' && socket.registered()) {
      await socket.close();
      throw new ControlError('saved_link', 'A saved link exists. Reconnect it or unlink it first.');
    }
    const status = state;
    const controller = new AbortController();
    session.mediaController = controller;
    const active = () => current === session && session.socket === socket && !controller.signal.aborted;
    const channel = { generation: ++socketGeneration, controller, active };
    const groups = makeGroupSync({ socket, store, active, recordedOnly: hosted, now, onFailure: () => {
      status.groupSyncFailures++;
      log('Could not sync WhatsApp group metadata.');
    } });
    const dms = makeDmSync({ store, active, now, onFailure: () => {
      status.dmSyncFailures++;
      log('Could not sync WhatsApp DM display names.');
    } });
    session.sync = { groups, dms };
    const invalidEvent = () => log('Ignoring malformed WhatsApp event.');
    function listen<T>(name: SocketEvent, schema: z.ZodType<T>, use: (value: T) => void) {
      socket.on(name, raw => {
        if (!active()) return;
        const parsed = schema.safeParse(raw);
        if (parsed.success) use(parsed.data); else invalidEvent();
      });
    }
    listen('messages.upsert', messageBatch, event => capture(session, socket, channel, event, event.type === 'notify' && !event.requestId ? 'live' : 'history', groups, dms));
    listen('messaging-history.set', messageBatch, event => capture(session, socket, channel, event, socket.isOnDemand(event) ? 'on_demand' : 'history', groups, dms));
    listen('groups.upsert', entries, groups.added);
    listen('groups.update', entries, groups.updated);
    for (const event of ['chats.upsert', 'chats.update'] as const) listen(event, entries, chats => dms.observe(dmMetadata({ chats })));
    for (const event of ['contacts.upsert', 'contacts.update'] as const) listen(event, entries, contacts => dms.observe(dmMetadata({ contacts })));
    socket.on('lid-mapping.update', mapping => { if (active()) dms.observe(dmMetadata({ mappings: [mapping] })); });
    let codeRequested = false;
    socket.on('connection.update', raw => {
      if (session.socket !== socket || current !== session) return;
      const parsed = connectionUpdate.safeParse(raw);
      if (!parsed.success) return invalidEvent();
      const update = parsed.data;
      if (update.connection === 'open') {
        state.connection = 'connected';
        state.pairingCode = null;
        state.lastError = null;
        groups.initial();
      } else if (update.connection === 'close') {
        controller.abort();
        state.pairingCode = null;
        if (socket.isRestart(raw) && session.restarts++ === 0) {
          state.connection = 'connecting';
          session.starting = closeSocket(socket).then(() => {
            if (current === session) return attach(session, { mode: 'restart' });
            return undefined;
          }).catch(() => {
            if (current === session) {
              current = undefined;
              state.connection = 'error';
              state.lastError = 'Could not resume after pairing. Try Reconnect saved link.';
            }
          });
        } else {
          current = undefined;
          cleanup = closeSocket(socket).catch(() => log('Could not close WhatsApp session cleanly.'));
          state.connection = 'disconnected';
          state.lastError = 'Connection closed. Reconnect the saved link, or pair again if it was removed.';
        }
      }
      // Baileys signals a fresh pairing challenge in this field. Only use it
      // to time the code request; never store or expose the QR payload.
      if (update.connection === 'close' || update.connection === 'open' || !update.qr || link.mode !== 'code' || codeRequested) return;
      codeRequested = true;
      state.connection = 'pairing';
      socket.requestCode(link.phone).then(code => {
        if (active() && state.connection === 'pairing') state.pairingCode = { value: code, issuedAt: now() };
      }).catch(() => {
        if (active()) state.lastError = 'No pairing code returned. Stop this attempt and try pairing again.';
      });
    });
    // Do not connect until listeners are attached, and never on server startup.
    // Baileys resolves connect() only after login. Return immediately so callers can poll for the code.
    Promise.resolve().then(() => current === session ? socket.connect() : undefined).catch(() => {
      // A connection.update close handles the normal failure and pairing restart.
      if (current !== session || session.socket !== socket || session.restarts > 0 && mode !== 'restart') return;
      controller.abort();
      current = undefined;
      cleanup = closeSocket(socket).catch(() => log('Could not close WhatsApp session cleanly.'));
      state.connection = 'error';
      state.pairingCode = null;
      state.lastError = 'Could not connect. Reconnect the saved link or stop and pair again.';
    });
  }

  async function closeSocket(socket?: Socket) {
    if (!socket) return;
    try { await socket.close(); }
    finally { await socket.flushAuth(); }
  }

  return {
    status() {
      const { pairingCode, ...status } = state;
      const code = pairingCode && now() - pairingCode.issuedAt < PAIRING_DISPLAY_MS ? pairingCode.value : null;
      return { ...status, code, mediaFailureReasons: { ...state.mediaFailureReasons }, hosted };
    },
    async link(input: unknown) {
      const fields = linkConsent.safeParse(input);
      const confirmed = fields.success && (hosted ? fields.data.cloudCapture === true : fields.data.testOnly === true);
      if (!confirmed) throw new ControlError('link_confirmation', hosted ? 'Confirm this capture of new and available past DMs and group messages to your Supabase project is authorized and choose a method.' : 'Confirm this is a spare test number and choose a linking method.');
      const link = linkInput.safeParse(input);
      if (!link.success) throw new ControlError('phone', 'Enter an international phone number with country code and digits only.');
      if (current || transition) throw new ControlError('link_active', 'A link or link attempt is already active.');
      const session: Session = { restarts: 0 };
      current = session;
      state = newStatus('connecting');
      transition = true;
      try {
        await cleanup;
        await attach(session, link.data);
      } catch (error) {
        current = undefined;
        session.mediaController?.abort();
        state.connection = 'error';
        await closeSocket(session.socket).catch(() => log('Could not close WhatsApp session cleanly.'));
        throw error;
      } finally {
        transition = false;
      }
    },
    async unlink() {
      if (transition) throw new ControlError('transition', 'Wait for the current link operation.');
      transition = true;
      const previous = current;
      current = undefined;
      previous?.mediaController?.abort();
      state.connection = 'idle';
      state.pairingCode = null;
      state.lastError = null;
      try {
        await cleanup;
        await previous?.starting;
        if (previous?.socket?.registered()) {
          try { await previous.socket.logout(); }
          catch { state.lastError = 'Remove this device in the phone’s Linked Devices to revoke it there.'; }
        } else {
          state.lastError = 'If the device still appears on the phone, remove it in Linked Devices.';
        }
        try { await closeSocket(previous?.socket); }
        finally { await makeSocket.clearAuth(); }
      } finally {
        transition = false;
      }
    },
    async older(input: unknown) {
      const parsed = olderInput.safeParse(input);
      if (!parsed.success) throw new ControlError('chat_id', 'Enter one DM or group chat ID from your test rows.');
      const { chatId } = parsed.data;
      const session = current;
      if (!session?.socket || state.connection !== 'connected') throw new ControlError('not_connected', 'Link a test device first.');
      if (requestingHistory) throw new ControlError('history_pending', 'An older-history request is already in progress.');
      requestingHistory = true;
      try {
        const anchor = await store.oldest(chatId);
        if (!anchor) throw new ControlError('no_anchor', 'No text anchor for that chat. Wait for initial sync or send a test message.');
        if (session !== current || state.connection !== 'connected') throw new ControlError('link_changed', 'The link changed; try again.');
        await session.socket.fetchHistory(50, { id: anchor.message_id, remoteJid: chatId, fromMe: anchor.from_me }, Date.parse(anchor.sent_at));
      } finally {
        requestingHistory = false;
      }
    },
    async close() {
      const previous = current;
      current = undefined;
      previous?.mediaController?.abort();
      await cleanup;
      await previous?.starting;
      await closeSocket(previous?.socket);
      await Promise.all([writes, media.drain(), relayWork, previous?.sync?.groups.drain(), previous?.sync?.dms.drain()]);
    },
    drain: async () => { await Promise.all([writes, media.drain(), relayWork, current?.sync?.groups.drain(), current?.sync?.dms.drain()]); },
  };
}

export type Recorder = ReturnType<typeof makeRecorder>;
