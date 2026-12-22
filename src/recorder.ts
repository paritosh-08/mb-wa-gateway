import { rowKey, rowsFrom } from './messages.ts';
import type { MessageRef, Source } from './messages.ts';
import type { CaptureRow, DownloadMedia, MediaFailureReason } from './media.ts';
import { messageBatch, connectionUpdate, entries } from './whatsapp-events.ts';
import type { MessageBatch, SocketEvent } from './whatsapp-events.ts';
import { linkConsent, linkInput, olderInput, ControlError } from './control.ts';
import type { DisconnectKind, DisconnectStatus, Link, connection } from './control.ts';
import type { z } from 'zod';
import type { Logger, LogFields } from './boundary.ts';
import { StoreError } from './store.ts';
import type { Store } from './store.ts';
import type { GroupSocket } from './groups.ts';
import type { MediaWork } from './media-queue.ts';
import { makeGroupSync } from './groups.ts';
import { dmMetadata, makeDmSync } from './dms.ts';
import { getAttachment } from './media.ts';
import { makeMediaQueue, saveMedia } from './media-queue.ts';

import { recoveryDelay, retryDelay, stableConnectionMs } from './recovery.ts';
import type { Recovery } from './recovery.ts';
import type { ConfiguredRelay } from './relay-runtime.ts';
import type { OutboundPost } from './relay-artifacts.ts';
import type { RelaySendPolicy } from './relay-send-policy.ts';
import type { RelayPresence } from './relay-progress.ts';

type Active = () => boolean;
export type Socket = GroupSocket & {
  on: (event: SocketEvent, handler: (event: unknown) => void) => void;
  connect: () => Promise<void>; registered: () => boolean; close: () => Promise<void>;
  logout: () => Promise<void>; requestCode: (phone: string) => Promise<string>; flushAuth: () => Promise<void>;
  fetchHistory: (count: number, key: { id: string; remoteJid: string; fromMe?: boolean }, timestamp: number) => Promise<unknown>;
  relayAccount?: () => string | undefined;
  relayPeerPhone?: (address: string) => Promise<string | undefined>;
  relayPresence?: RelayPresence;
  relayReact?: (address: string, messageId: string) => Promise<unknown>;
  relaySend?: (address: string, expectedPhone: string, content: OutboundPost, authorized: () => Promise<boolean>) => Promise<unknown>;
  downloadMedia: DownloadMedia; isOnDemand: (event: MessageBatch) => boolean; classifyDisconnect: (update: unknown) => DisconnectKind;
};
export type SocketFactory = (() => Promise<Socket>) & { clearAuth: () => Promise<void>; relaySendPause?: RelaySendPolicy['status'] };
type Session = {
  restarts: number; retries: number; socket?: Socket; mediaController?: AbortController;
  cancelled: AbortController; starting?: Promise<void>; sync?: SessionSync;
};
const newSession = (): Session => ({ restarts: 0, retries: 0, cancelled: new AbortController() });
type AttachMode = Link | { mode: 'restart' | 'retry' };
type SessionSync = { groups: ReturnType<typeof makeGroupSync>; dms: ReturnType<typeof makeDmSync> };
type Channel = { generation: number; controller: AbortController; active: Active };
type Relay = (input: { event: MessageBatch; stored: true; storedRows: CaptureRow[]; active: Active }) => Promise<unknown>;

const PAIRING_DISPLAY_MS = 60_000;
type Status = {
  connection: z.infer<typeof connection>; pairingCode: { value: string; issuedAt: number } | null; historyBatches: number;
  writeFailures: number; groupSyncFailures: number; dmSyncFailures: number; mediaFailures: number;
  mediaSkipped: number; mediaFailureReasons: Partial<Record<MediaFailureReason, number>>;
  disconnectReason: DisconnectStatus | null; lastError: string | null; relayFailures?: number;
};
const newStatus = (connection: Status['connection']): Status => ({
  connection, disconnectReason: null, pairingCode: null, historyBatches: 0, writeFailures: 0, groupSyncFailures: 0,
  dmSyncFailures: 0, mediaFailures: 0, mediaSkipped: 0, mediaFailureReasons: {}, lastError: null,
});

export function makeRecorder({ makeSocket, store, log = () => {}, hosted = false, relay, dmRelay, recovery, now = Date.now }: { makeSocket: SocketFactory; store: Store; log?: Logger; hosted?: boolean; relay?: Relay; dmRelay?: ConfiguredRelay; recovery?: Recovery; now?: () => number }) {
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
  let closed = false;
  let revocationBlocked = false;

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
    let skipped = 0;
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
        skipped++;
      }
      rows.push({ ...fullRow, media_status: result === 'full' ? 'skipped' : 'pending' });
    }
    if (skipped) log('Skipped WhatsApp attachments: the queue is full.', { source, skipped });
    let written: Promise<boolean> | undefined;
    if (rows.length) {
      const identifyNew = Boolean(relay && !hosted && source === 'live' && status.connection === 'connected');
      const inserted = writes.then(async () => {
        const added = await store.writeRows(rows, { identifyNew });
        // Includes replayed rows that the database ignored as duplicates.
        log('Wrote a WhatsApp message batch.', { level: source === 'live' ? 'debug' : 'info', source, rows: rows.length });
        return { added };
      }).catch(error => {
        status.writeFailures++;
        log(error instanceof StoreError ? `Supabase batch failed: ${error.message}` : 'Supabase batch failed: unexpected error', { level: 'error', source, rows: rows.length });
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

  function setFailure(status: Status, reason: DisconnectStatus, message: string, connection: Status['connection'] = 'disconnected', fields?: LogFields) {
    status.connection = connection;
    status.disconnectReason = reason;
    status.lastError = message;
    // A scheduled retry is a warning; anything else has stopped recording.
    log(`WhatsApp connection: ${reason}.`, { ...fields, level: connection === 'connecting' ? 'warn' : 'error' });
  }

  function endSocket(session: Session, socket: Socket) {
    session.socket = undefined; // Fence duplicate closes and stale callbacks immediately.
    session.mediaController?.abort();
    return closeSocket(socket).catch(() => log('Could not close WhatsApp session cleanly.'));
  }

  function disconnect(session: Session, socket: Socket, status: Status, kind: DisconnectKind, mode: AttachMode['mode'], openedAt: number | undefined) {
    if (current !== session || session.socket !== socket) return;
    status.pairingCode = null;
    const registered = socket.registered();
    const finished = endSocket(session, socket);
    if (kind === 'revoked' && registered && recovery) {
      current = undefined;
      revocationBlocked = true;
      setFailure(status, 'revoked', 'WhatsApp unlinked this device. Clear the saved link before pairing again.');
      const persist = recovery.blockRevoked().catch(() => log('Could not persist the WhatsApp revocation marker. Inspect the session volume before restarting.', { level: 'error' }));
      cleanup = Promise.all([finished, persist]).then(() => {});
      return;
    }
    if (kind === 'restart_required' && mode === 'code' && session.restarts++ === 0) {
      state.connection = 'connecting';
      session.starting = recoverSocket(session, status, finished, { mode: 'restart' });
      return;
    }
    if (recovery && registered && (openedAt !== undefined || mode !== 'code') && (kind === 'transient' || kind === 'restart_required')) {
      if (openedAt !== undefined && now() - openedAt >= stableConnectionMs) session.retries = 0;
      const ms = retryDelay(session.retries++);
      if (ms !== undefined) {
        setFailure(status, kind, 'Recovering the saved WhatsApp connection.', 'connecting', { attempt: session.retries, delayMs: ms });
        session.starting = recoverSocket(session, status, finished, { mode: 'retry' }, ms);
        return;
      }
      current = undefined;
      cleanup = finished;
      setFailure(status, 'retry_exhausted', 'Automatic reconnection stopped. Check the saved link and reconnect manually.');
      return;
    }
    current = undefined;
    cleanup = finished;
    const message = kind === 'replaced' ? 'This WhatsApp link is in use elsewhere. Stop the other recorder before reconnecting.'
      : kind === 'revoked' ? 'WhatsApp rejected this link. Check Linked Devices before pairing again.'
      : 'Connection closed. Check the saved link before reconnecting.';
    setFailure(status, kind, message);
  }

  async function recoverSocket(session: Session, status: Status, finished: Promise<void>, link: AttachMode, ms?: number) {
    try {
      await finished;
      if (current !== session) return;
      if (ms !== undefined) await (recovery?.delay ?? recoveryDelay)(ms, session.cancelled.signal);
      if (current === session) await attach(session, link);
    } catch {
      if (current !== session) return;
      current = undefined;
      session.mediaController?.abort();
      const socket = session.socket;
      if (socket) cleanup = endSocket(session, socket);
      setFailure(status, 'resume_failed', 'Could not resume the saved link. Check the session volume and reconnect manually.', 'error');
    }
  }

  async function attach(session: Session, link: AttachMode): Promise<void> {
    const { mode } = link;
    const socket = await makeSocket();
    if (current !== session) { await socket.close(); return; }
    session.socket = socket;
    if ((mode === 'resume' || mode === 'retry') && !socket.registered()) {
      throw new ControlError('no_saved_link', 'No saved link. Start pairing with a phone number.');
    }
    if (mode === 'code' && socket.registered()) {
      throw new ControlError('saved_link', 'A saved link exists. Reconnect it or unlink it first.');
    }
    log('WhatsApp connection: connecting.', { level: 'info', mode });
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
    let feed: ReturnType<ConfiguredRelay['feed']> | undefined;
    const connected = () => active() && state.connection === 'connected';
    listen('messages.upsert', messageBatch, event => {
      capture(session, socket, channel, event, event.type === 'notify' && !event.requestId ? 'live' : 'history', groups, dms);
      if (!feed || !dmRelay || !connected() || makeSocket.relaySendPause?.()) return;
      void dmRelay.ingress({ event, account: socket.relayAccount?.(), signal: controller.signal,
        current: id => connected() && !makeSocket.relaySendPause?.() && socket.relayAccount?.() === id, submit: feed.submit, peerPhone: socket.relayPeerPhone, download: socket.downloadMedia, react: socket.relayReact,
      }).then(results => {
        for (const result of results) if (result === 'posted') log('DM relay ingress: posted.', { level: 'info' });
        else if (result !== 'duplicate' && result !== 'not-authorized') log(`DM relay ingress: ${result}.`);
      }).catch(() => log('DM relay could not process an inbound event.'));
    });
    listen('messaging-history.set', messageBatch, event => capture(session, socket, channel, event, socket.isOnDemand(event) ? 'on_demand' : 'history', groups, dms));
    listen('groups.upsert', entries, groups.added);
    listen('groups.update', entries, groups.updated);
    for (const event of ['chats.upsert', 'chats.update'] as const) listen(event, entries, chats => dms.observe(dmMetadata({ chats })));
    for (const event of ['contacts.upsert', 'contacts.update'] as const) listen(event, entries, contacts => dms.observe(dmMetadata({ contacts })));
    socket.on('lid-mapping.update', mapping => { if (active()) dms.observe(dmMetadata({ mappings: [mapping] })); });
    let codeRequested = false;
    let openedAt: number | undefined;
    socket.on('connection.update', raw => {
      if (session.socket !== socket || current !== session) return;
      const parsed = connectionUpdate.safeParse(raw);
      if (!parsed.success) return invalidEvent();
      const update = parsed.data;
      if (update.connection === 'open') {
        if (state.connection !== 'connected') log('WhatsApp connection: connected.', { level: 'info', mode });
        openedAt ??= now();
        state.connection = 'connected';
        state.disconnectReason = null;
        state.pairingCode = null;
        state.lastError = null;
        groups.initial();
        const account = socket.relayAccount?.(), send = socket.relaySend, peerPhone = socket.relayPeerPhone;
        if (!feed && dmRelay && account && send && peerPhone) {
          feed = dmRelay.feed({ account, signal: controller.signal, current: () => connected() && socket.relayAccount?.() === account,
            send, peerPhone, presence: socket.relayPresence });
          const tick = () => { void feed?.tick().catch(() => log('DM relay polling failed.')); };
          const timer = setInterval(tick, 3_000);
          timer.unref();
          controller.signal.addEventListener('abort', () => clearInterval(timer), { once: true });
          tick();
        }
      } else if (update.connection === 'close') {
        disconnect(session, socket, status, socket.classifyDisconnect(raw), mode, openedAt);
      }
      // Baileys signals a fresh pairing challenge in this field. Only use it
      // to time the code request; never store or expose the QR payload.
      if (update.connection === 'close' || update.connection === 'open' || !update.qr || link.mode !== 'code' || codeRequested) return;
      codeRequested = true;
      state.connection = 'pairing';
      socket.requestCode(link.phone).then(code => {
        if (!active() || state.connection !== 'pairing') return;
        state.pairingCode = { value: code, issuedAt: now() };
        log('WhatsApp pairing code issued.', { level: 'info' }); // Never the code itself.
      }).catch(() => {
        if (active()) state.lastError = 'No pairing code returned. Stop this attempt and try pairing again.';
      });
    });
    // Baileys resolves connect() after login. Don't block the pairing API.
    Promise.resolve().then(() => current === session && session.socket === socket ? socket.connect() : undefined).catch(error => {
      // A close event normally already detached this socket.
      disconnect(session, socket, status, socket.classifyDisconnect({ lastDisconnect: { error } }), mode, openedAt);
    });
  }

  async function closeSocket(socket?: Socket) {
    if (!socket) return;
    try { await socket.close(); }
    finally { await socket.flushAuth(); }
  }

  return {
    relayLink(account: string) {
      const session = current, socket = session?.socket;
      const linked = () => current === session && session?.socket === socket && state.connection === 'connected' && socket?.relayAccount?.() === account;
      return linked() ? linked : undefined;
    },
    status() {
      const { pairingCode, ...status } = state;
      const code = pairingCode && now() - pairingCode.issuedAt < PAIRING_DISPLAY_MS ? pairingCode.value : null;
      const relaySendPause = dmRelay ? makeSocket.relaySendPause?.() : undefined;
      return { ...status, code, mediaFailureReasons: { ...state.mediaFailureReasons }, hosted,
        ...(relaySendPause !== undefined ? { relaySendPause } : {}) };
    },
    async resumeOnStartup() {
      if (!recovery || current || transition || closed) return;
      const session = newSession();
      current = session;
      transition = true;
      const start = async () => {
        try {
          const saved = await recovery.savedLink();
          if (current !== session) return;
          if (saved !== 'saved') {
            current = undefined;
            if (saved === 'blocked') {
              revocationBlocked = true;
              setFailure(state, 'recovery_blocked', 'The saved link was revoked. Clear it before pairing again.');
            }
            return;
          }
          state = newStatus('connecting');
          await recoverSocket(session, state, Promise.resolve(), { mode: 'retry' });
        } catch {
          if (current !== session) return;
          current = undefined;
          setFailure(state, 'saved_link_unreadable', 'The saved link could not be read. Check the session volume.', 'error');
        } finally {
          transition = false;
        }
      };
      session.starting = start();
      await session.starting;
    },
    async link(input: unknown) {
      const fields = linkConsent.safeParse(input);
      const confirmed = fields.success && (hosted ? fields.data.cloudCapture === true : fields.data.testOnly === true);
      if (!confirmed) throw new ControlError('link_confirmation', hosted ? 'Confirm this capture of new and available past DMs and group messages to your Supabase project is authorized and choose a method.' : 'Confirm this is a spare test number and choose a linking method.');
      const link = linkInput.safeParse(input);
      if (!link.success) throw new ControlError('phone', 'Enter an international phone number with country code and digits only.');
      if (current || transition || closed) throw new ControlError('link_active', 'A link or link attempt is already active.');
      if (revocationBlocked) throw new ControlError('revoked_link', 'The saved link was revoked. Unlink it before pairing again.');
      const session = newSession();
      current = session;
      state = newStatus('connecting');
      transition = true;
      const start = async () => {
        try {
          await cleanup;
          if (current !== session) return;
          const revoked = await recovery?.revoked();
          if (current !== session) return;
          if (revoked) {
            revocationBlocked = true;
            setFailure(state, 'recovery_blocked', 'The saved link was revoked. Clear it before pairing again.');
            throw new ControlError('revoked_link', 'The saved link was revoked. Unlink it before pairing again.');
          }
          await attach(session, link.data);
        } catch (error) {
          if (current === session) {
            current = undefined;
            if (!revocationBlocked) state.connection = 'error';
          }
          const socket = session.socket;
          if (socket) await endSocket(session, socket);
          throw error;
        } finally {
          transition = false;
        }
      };
      session.starting = start();
      await session.starting;
    },
    async unlink() {
      if (transition) throw new ControlError('transition', 'Wait for the current link operation.');
      transition = true;
      const previous = current;
      current = undefined;
      previous?.mediaController?.abort();
      previous?.cancelled.abort();
      state.connection = 'idle';
      state.pairingCode = null;
      state.lastError = null;
      state.disconnectReason = null;
      try {
        await cleanup;
        await previous?.starting;
        if (previous?.socket?.registered()) {
          try { await previous.socket.logout(); }
          catch {
            log('WhatsApp did not confirm the unlink. Remove the device on the phone.');
            state.lastError = 'Remove this device in the phone’s Linked Devices to revoke it there.';
          }
        } else {
          state.lastError = 'If the device still appears on the phone, remove it in Linked Devices.';
        }
        try { await closeSocket(previous?.socket); }
        finally {
          await makeSocket.clearAuth();
          revocationBlocked = false;
          log('WhatsApp saved link cleared.', { level: 'info' });
        }
      } finally {
        transition = false;
      }
    },
    async older(input: unknown) {
      const parsed = olderInput.safeParse(input);
      if (!parsed.success) throw new ControlError('chat_id', 'Enter one DM or group chat ID from your test rows.');
      const { chatId } = parsed.data;
      const session = current;
      const socket = session?.socket;
      if (!socket || state.connection !== 'connected') throw new ControlError('not_connected', 'Link a test device first.');
      if (requestingHistory) throw new ControlError('history_pending', 'An older-history request is already in progress.');
      requestingHistory = true;
      try {
        const anchor = await store.oldest(chatId);
        if (!anchor) throw new ControlError('no_anchor', 'No text anchor for that chat. Wait for initial sync or send a test message.');
        if (session !== current || socket !== session?.socket || state.connection !== 'connected') throw new ControlError('link_changed', 'The link changed; try again.');
        await socket.fetchHistory(50, { id: anchor.message_id, remoteJid: chatId, fromMe: anchor.from_me }, Date.parse(anchor.sent_at));
      } finally {
        requestingHistory = false;
      }
    },
    async close() {
      closed = true;
      const previous = current;
      current = undefined;
      previous?.mediaController?.abort();
      previous?.cancelled.abort();
      await cleanup;
      await previous?.starting?.catch(() => {});
      await closeSocket(previous?.socket);
      await Promise.all([writes, media.drain(), relayWork, previous?.sync?.groups.drain(), previous?.sync?.dms.drain()]);
    },
    drain: async () => { await Promise.all([writes, media.drain(), relayWork, current?.sync?.groups.drain(), current?.sync?.dms.drain()]); },
  };
}

export type Recorder = ReturnType<typeof makeRecorder>;
