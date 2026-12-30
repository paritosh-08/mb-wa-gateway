import makeWASocket, { Browsers, DisconnectReason, downloadMediaMessage, jidNormalizedUser, proto, useMultiFileAuthState } from 'baileys';
import pino from 'pino';
import { mkdir, chmod, lstat, readdir, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DisconnectKind } from './control.ts';
import type { SavedLink } from './recovery.ts';
import { z } from 'zod';
import type { Socket, SocketFactory } from './recorder.ts';
import { errorMetadata } from './boundary.ts';
import type { Logger } from './boundary.ts';
import { phoneFromWhatsApp, relayAddress } from './relay-address.ts';
import { makeRelaySendPolicy, relayPauseFile, relayPauseMarker } from './relay-send-policy.ts';
import { makeRelayTyping } from './relay-typing.ts';
import { whatsappRelaySender } from './whatsapp-relay-send.ts';

export const whatsappSocketProfile = {
  browser: Browsers.ubuntu('Chrome'),
  syncFullHistory: true,
};

// Reports a safe category, not the provider message or pairing data.
// Baileys uses numeric `data` for server replies and Boom status for transport errors.
const pairingRejection = z.object({ data: z.number().int() });
export function pairingFailure(error: unknown) {
  const rejected = pairingRejection.safeParse(error).data?.data;
  const status = errorMetadata.safeParse(error).data?.output?.statusCode;
  switch (rejected ?? status) {
    case 400: return 'bad_request';
    case 401:
    case 403: return 'not_authorized';
    case 408: return 'timed_out';
    case 428: return 'connection_closed';
    case 429: return 'rate_limited';
    case 503: return 'service_unavailable';
    default: return 'unknown';
  }
}

const disconnect = z.object({ lastDisconnect: z.object({ error: errorMetadata }).optional() });

export function classifyDisconnect(update: unknown): DisconnectKind {
  switch (disconnect.safeParse(update).data?.lastDisconnect?.error.output?.statusCode) {
    case DisconnectReason.restartRequired: return 'restart_required';
    case DisconnectReason.loggedOut: return 'revoked';
    case DisconnectReason.connectionReplaced: return 'replaced';
    case DisconnectReason.connectionLost:
    case DisconnectReason.connectionClosed:
    case DisconnectReason.unavailableService: return 'transient';
    case DisconnectReason.badSession:
    case DisconnectReason.forbidden:
    case DisconnectReason.multideviceMismatch: return 'terminal';
    default: return 'unknown';
  }
}

const savedCredentials = z.object({ registered: z.boolean() });
async function absentOnEnoent<T>(operation: () => Promise<T>): Promise<T | undefined> {
  try { return await operation(); }
  catch (error) {
    if (errorMetadata.safeParse(error).data?.code !== 'ENOENT') throw error;
    return undefined;
  }
}

export function savedWhatsAppLink(authDir: string) {
  const marker = join(authDir, '.recovery-revoked');
  const revoked = async () => Boolean(await absentOnEnoent(() => stat(marker)));
  return {
    revoked,
    async savedLink(): Promise<SavedLink> {
      if (await revoked()) return 'blocked';
      const contents = await absentOnEnoent(() => readFile(join(authDir, 'creds.json'), 'utf8'));
      if (contents === undefined) return 'absent';
      const input: unknown = JSON.parse(contents);
      return savedCredentials.parse(input).registered ? 'saved' : 'absent';
    },
    // Keep the existing Baileys files readable by old versions. This marker
    // prevents a rejected saved link from being resumed on the next boot.
    blockRevoked: () => writeFile(marker, '', { mode: 0o600 }),
  };
}

export function whatsappFactory(authDir: string, log: Logger = () => {}, relayEnabled = false): SocketFactory {
  // One guard for the linked number, shared by every DM and replacement socket.
  const relayPolicy = relayEnabled ? makeRelaySendPolicy(relayPauseFile(authDir), log) : undefined;
  async function makeSocket(): Promise<Socket> {
    await mkdir(authDir, { recursive: true, mode: 0o700 });
    await chmod(authDir, 0o700);
    const { state, saveCreds } = await useMultiFileAuthState(authDir);
    const socket = makeWASocket({
      auth: state,
      logger: pino({ level: 'silent' }),
      ...whatsappSocketProfile,
      shouldSyncHistoryMessage: () => true,
      markOnlineOnConnect: false,
      autoConnect: false,
      connectTimeoutMs: 15_000,
      defaultQueryTimeoutMs: 15_000,
    });
    if (relayPolicy) {
      socket.ev.on('connection.update', relayPolicy.observeConnection);
      socket.ev.on('messages.update', relayPolicy.observeMessageUpdates);
    }
    let pendingAuth = Promise.resolve();
    socket.ev.on('creds.update', () => {
      pendingAuth = pendingAuth.catch(() => {}).then(saveCreds);
      pendingAuth.catch(() => log('WhatsApp session state could not be saved.', { level: 'error' }));
    });
    async function relayPeerPhone(address: string) {
      const direct = phoneFromWhatsApp(address);
      if (direct) return direct;
      if (!relayAddress.safeParse(address).success || !address.endsWith('@lid')) return undefined;
      return phoneFromWhatsApp(await socket.signalRepository.lidMapping.getPNForLID(address));
    }
    return {
      on: (event, handler) => socket.ev.on(event, handler),
      connect: () => socket.connect(),
      registered: () => Boolean(state.creds.registered),
      close: () => socket.end(undefined),
      logout: () => socket.logout(),
      requestCode: async phone => {
        try { return await socket.requestPairingCode(phone); }
        catch (error) {
          log(`WhatsApp pairing code request failed: ${pairingFailure(error)}.`);
          throw error;
        }
      },
      flushAuth: () => pendingAuth,
      relayAccount: () => phoneFromWhatsApp(jidNormalizedUser(socket.user?.id)),
      relayPeerPhone,
      // Like presence, this stops while sends are paused but does not use up the reply limit.
      relayReact: relayPolicy && (async (peer, id) => {
        const target = relayAddress.safeParse(peer);
        if (!target.success || relayPolicy.status()) return;
        try { await socket.sendMessage(target.data, { react: { text: '👀', key: { remoteJid: target.data, id, fromMe: false } } }); }
        catch (error) { relayPolicy.observeError(error); throw error; }
      }),
      relayTyping: relayPolicy && makeRelayTyping({ blocked: relayPolicy.blocked, show: async peer => {
        const target = relayAddress.safeParse(peer);
        if (!target.success) return;
        try { await socket.sendPresenceUpdate('composing', target.data); }
        catch (error) {
          relayPolicy.observeError(error);
          log('DM relay typing indicator could not be shown.');
        }
      } }),
      relaySend: relayPolicy && whatsappRelaySender(relayPolicy, relayPeerPhone, (peer, content) => socket.sendMessage(peer, content)),
      fetchHistory: (...args) => socket.fetchMessageHistory(...args),
      downloadMedia: (message, signal) => downloadMediaMessage(message, 'stream', { options: { signal } }),
      listGroups: () => socket.groupFetchAllParticipating(),
      groupMetadata: id => socket.groupMetadata(id),
      isOnDemand: event => Boolean(event.peerDataRequestSessionId) || event.syncType === proto.HistorySync.HistorySyncType.ON_DEMAND,
      classifyDisconnect,
    };
  }
  makeSocket.relaySendPause = relayPolicy?.status;
  makeSocket.clearAuth = async () => {
    // Unlinking must not clear a provider restriction or affect a later restart.
    const directory = await absentOnEnoent(() => lstat(authDir));
    if (!directory) return;
    if (!directory.isDirectory()) throw new Error('WhatsApp auth path is not a directory.');
    for (const entry of await readdir(authDir)) {
      if (entry !== relayPauseMarker) await rm(join(authDir, entry), { recursive: true, force: true });
    }
  };
  return makeSocket;
}
