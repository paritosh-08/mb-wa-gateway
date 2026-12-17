import makeWASocket, { Browsers, DisconnectReason, downloadMediaMessage, proto, useMultiFileAuthState } from 'baileys';
import pino from 'pino';
import { mkdir, chmod, rm } from 'node:fs/promises';

export function whatsappFactory(authDir) {
  async function makeSocket() {
    await mkdir(authDir, { recursive: true, mode: 0o700 });
    await chmod(authDir, 0o700);
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const socket = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      browser: Browsers.windows('Desktop'),
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      markOnlineOnConnect: false,
      autoConnect: false,
      connectTimeoutMs: 15_000,
      defaultQueryTimeoutMs: 15_000,
    });
    let pendingAuth = Promise.resolve();
    socket.ev.on('creds.update', () => {
      pendingAuth = pendingAuth.catch(() => {}).then(saveCreds);
      pendingAuth.catch(() => console.error('WhatsApp session state could not be saved.'));
    });
    return {
      on: (event, handler) => socket.ev.on(event, handler),
      connect: () => socket.connect(),
      registered: () => Boolean(state.creds.registered),
      close: () => socket.end(),
      logout: () => socket.logout(),
      requestCode: phone => socket.requestPairingCode(phone),
      flushAuth: () => pendingAuth,
      fetchHistory: (...args) => socket.fetchMessageHistory(...args),
      downloadMedia: (message, signal) => downloadMediaMessage(message, 'stream', { options: { signal } }),
      listGroups: () => socket.groupFetchAllParticipating(),
      groupMetadata: id => socket.groupMetadata(id),
      isOnDemand: event => Boolean(event.peerDataRequestSessionId) || event.syncType === proto.HistorySync.HistorySyncType.ON_DEMAND,
      isRestart: update => update.lastDisconnect?.error?.output?.statusCode === DisconnectReason.restartRequired,
    };
  }
  makeSocket.clearAuth = () => rm(authDir, { recursive: true, force: true });
  return makeSocket;
}
