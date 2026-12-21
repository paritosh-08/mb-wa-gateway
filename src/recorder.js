import { chatType, rowsFrom } from './messages.js';
import { makeGroupSync } from './groups.js';
import { dmMetadata, makeDmSync } from './dms.js';
import { boundedMedia, getAttachment } from './media.js';

export function makeRecorder({ makeSocket, store, log = console.error, hosted = false, relay }) {
  let current;
  let state = { connection: 'idle', qr: null, code: null, historyBatches: 0, writeFailures: 0, groupSyncFailures: 0, dmSyncFailures: 0, mediaFailures: 0, lastError: null };
  let writes = Promise.resolve();
  let transition = false;
  let mediaWrites = Promise.resolve();
  let queuedMedia = 0;
  let cleanup = Promise.resolve();
  let relayWork = Promise.resolve();
  let queuedRelayBatches = 0;
  let requestingHistory = false;
  const rowKey = row => JSON.stringify([row.chat_id, row.message_id]);

  function queueRelay(session, socket, event, rows, insertedRows, status) {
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

  function queueMedia(session, socket, jobs, written, status) {
    for (const job of jobs) {
      queuedMedia++;
      mediaWrites = mediaWrites.then(async () => {
        if (!await written || current !== session || session.socket !== socket) return;
        if (!['pending', 'failed', 'skipped'].includes(await store.mediaStatus(job.row))) return;
        if (current !== session || session.socket !== socket) return;
        const bytes = await boundedMedia(job, socket.downloadMedia);
        if (current !== session || session.socket !== socket) return;
        await store.uploadMedia(job.path, job.row.media_mime, bytes);
        await store.markMedia(job.row, { media_status: 'stored', media_path: job.path, media_size: bytes.length });
      }).catch(async () => {
        status.mediaFailures++;
        log('Could not save a WhatsApp attachment.');
        await store.markMedia(job.row, { media_status: 'failed' }).catch(() => {});
      }).finally(() => { queuedMedia--; });
    }
  }

  function capture(session, socket, event, source) {
    if (current !== session || session.socket !== socket) return;
    if (!event) return;
    if (source !== 'live') state.historyBatches++;
    const rows = rowsFrom(event.messages, source);
    const jobs = [];
    const seen = new Set(rows.map(row => JSON.stringify([row.chat_id, row.message_id])));
    for (const message of event.messages) {
      const job = getAttachment(message, source);
      if (!job) continue;
      const key = JSON.stringify([job.row.chat_id, job.row.message_id]);
      if (seen.has(key)) continue;
      seen.add(key);
      if (queuedMedia + jobs.length >= 16) {
        job.row.media_status = 'skipped';
        state.mediaFailures++;
      } else jobs.push(job);
      rows.push(job.row);
    }
    // PostgREST requires a uniform column list within a bulk insert.
    for (const row of rows) {
      row.media_kind ??= null;
      row.media_mime ??= null;
      row.media_status ??= null;
    }
    let written;
    if (rows.length) {
      const status = state;
      const identifyNew = Boolean(relay && !hosted && source === 'live' && status.connection === 'connected');
      const inserted = writes.then(async () => {
        const added = await store.writeRows(rows, { identifyNew });
        return { added };
      }).catch(error => {
        status.writeFailures++;
        log('Supabase batch failed:', error.message); // Never log message contents, identifiers, or credentials.
        return null;
      });
      written = inserted.then(Boolean);
      writes = written;
      if (identifyNew) queueRelay(session, socket, event, rows, inserted.then(result => result?.added), status);
    }
    if (jobs.length) queueMedia(session, socket, jobs, written, state);
    session.groups.observeMessages(rows, written);
    session.dms.observe(dmMetadata({
      chats: event.chats, contacts: event.contacts, mappings: event.lidPnMappings,
      messages: event.messages, rows, historical: source !== 'live',
    }), written);
  }

  async function attach(session, mode) {
    const socket = await makeSocket();
    if (current !== session) { await socket.close(); return; }
    session.socket = socket;
    if (mode === 'resume' && !socket.registered()) {
      await socket.close();
      throw new Error('No saved link. Choose QR or pairing code.');
    }
    if (mode !== 'resume' && mode !== 'restart' && socket.registered()) {
      await socket.close();
      throw new Error('A saved link exists. Reconnect it or unlink it first.');
    }
    socket.on('messages.upsert', event => capture(session, socket, event, event.type === 'notify' && !event.requestId ? 'live' : 'history'));
    socket.on('messaging-history.set', event => capture(session, socket, event, socket.isOnDemand(event) ? 'on_demand' : 'history'));
    const status = state;
    const active = () => current === session && session.socket === socket;
    const groups = makeGroupSync({ socket, store, active, recordedOnly: hosted, onFailure: () => {
      status.groupSyncFailures++;
      log('Could not sync WhatsApp group metadata.');
    } });
    const dms = makeDmSync({ store, active, onFailure: () => {
      status.dmSyncFailures++;
      log('Could not sync WhatsApp DM display names.');
    } });
    session.groups = groups;
    session.dms = dms;
    socket.on('groups.upsert', event => groups.added(event));
    socket.on('groups.update', event => groups.updated(event));
    for (const event of ['chats.upsert', 'chats.update']) socket.on(event, chats => dms.observe(dmMetadata({ chats })));
    for (const event of ['contacts.upsert', 'contacts.update']) socket.on(event, contacts => dms.observe(dmMetadata({ contacts })));
    socket.on('lid-mapping.update', mapping => dms.observe(dmMetadata({ mappings: [mapping] })));
    socket.on('connection.update', update => {
      if (session.socket !== socket || current !== session) return;
      if (update.connection === 'open') {
        state.connection = 'connected';
        state.qr = state.code = null;
        state.lastError = null;
        session.groups?.initial();
      } else if (update.connection === 'close') {
        state.qr = state.code = null;
        if (socket.isRestart(update) && session.restarts++ === 0) {
          state.connection = 'connecting';
          session.starting = closeSocket(socket).then(() => {
            if (current === session) return attach(session, 'restart');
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
      if (update.connection === 'close' || update.connection === 'open' || !update.qr) return;
      if (mode === 'qr') {
        state.connection = 'pairing';
        state.qr = update.qr;
      } else if (mode === 'code' && !session.codeRequested) {
        session.codeRequested = true;
        state.connection = 'pairing';
        socket.requestCode(session.phone).then(code => {
          if (current === session && state.connection === 'pairing') state.code = code;
        }).catch(() => {
          if (current === session) state.lastError = 'No pairing code returned. Unlink or stop this attempt, then try QR.';
        });
      }
    });
    // Do not connect until listeners are attached, and never on server startup.
    // Baileys resolves connect() only after login. Return immediately so the browser can show the QR.
    Promise.resolve().then(() => { if (current === session) return socket.connect(); }).catch(() => {
      // A connection.update close handles the normal failure and pairing restart.
      if (current !== session || session.socket !== socket || session.restarts > 0 && mode !== 'restart') return;
      current = undefined;
      cleanup = closeSocket(socket).catch(() => log('Could not close WhatsApp session cleanly.'));
      state.connection = 'error';
      state.qr = state.code = null;
      state.lastError = 'Could not connect. Reconnect the saved link or stop and pair again.';
    });
  }

  async function closeSocket(socket) {
    if (!socket) return;
    try { await socket.close(); }
    finally { await socket.flushAuth(); }
  }

  return {
    status: () => ({ ...state, hosted }),
    async link({ mode, phone, testOnly, cloudCapture }) {
      const confirmed = hosted ? cloudCapture === true : testOnly === true;
      if (!confirmed || !['qr', 'code', 'resume'].includes(mode)) throw new Error(hosted ? 'Confirm this capture of new and available past DMs and group messages to your Supabase project is authorized and choose a method.' : 'Confirm this is a spare test number and choose a linking method.');
      if (mode === 'code' && !/^[1-9]\d{7,14}$/.test(phone ?? '')) throw new Error('Enter an international phone number with country code and digits only.');
      if (current || transition) throw new Error('A link or link attempt is already active.');
      const session = { phone: mode === 'code' ? phone : undefined, restarts: 0 };
      current = session;
      state = { connection: 'connecting', qr: null, code: null, historyBatches: 0, writeFailures: 0, groupSyncFailures: 0, dmSyncFailures: 0, mediaFailures: 0, lastError: null };
      transition = true;
      try {
        await cleanup;
        await attach(session, mode);
      } catch (error) {
        current = undefined;
        state.connection = 'error';
        await closeSocket(session.socket).catch(() => {});
        throw error;
      } finally {
        transition = false;
      }
    },
    async unlink() {
      if (transition) throw new Error('Wait for the current link operation.');
      transition = true;
      const previous = current;
      current = undefined;
      state.connection = 'idle';
      state.qr = state.code = null;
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
    async older({ chatId }) {
      if (!chatType(chatId)) throw new Error('Enter one DM or group chat ID from your test rows.');
      const session = current;
      if (!session || state.connection !== 'connected') throw new Error('Link a test device first.');
      if (requestingHistory) throw new Error('An older-history request is already in progress.');
      requestingHistory = true;
      try {
        const anchor = await store.oldest(chatId);
        if (!anchor) throw new Error('No text anchor for that chat. Wait for initial sync or send a test message.');
        if (session !== current || state.connection !== 'connected') throw new Error('The link changed; try again.');
        await session.socket.fetchHistory(50, { id: anchor.message_id, remoteJid: chatId, fromMe: anchor.from_me }, Date.parse(anchor.sent_at));
      } finally {
        requestingHistory = false;
      }
    },
    async close() {
      const previous = current;
      current = undefined;
      await cleanup;
      await previous?.starting;
      await closeSocket(previous?.socket);
      await Promise.all([writes, mediaWrites, relayWork, previous?.groups?.drain(), previous?.dms?.drain()]);
    },
    drain: async () => { await Promise.all([writes, mediaWrites, relayWork, current?.groups?.drain(), current?.dms?.drain()]); },
  };
}
