// Offline prototype only. The recorder and Dockerfile do not import this module.
import { createHash } from 'node:crypto';
import { lstat, mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';

const MAX_TEXT = 4_000;
const LIVE_WINDOW_MS = 60_000;
const CLOCK_SKEW_MS = 10_000;
const syntheticPeer = /^[0-9]+@(?:lid|s\.whatsapp\.net)$/;
const nonblank = value => typeof value === 'string' && value.length <= MAX_TEXT && Boolean(value.trim());

export function fileClaims(dir) {
  return async key => {
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid prototype claim key');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await lstat(dir);
    if (!st.isDirectory() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) throw new Error('Claim directory must be private');
    let file;
    try { file = await open(join(dir, key), 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    await file.close();
    // Sync the directory entry before sending. On an ambiguous send, never release the claim.
    const directory = await open(dir, 'r');
    try { await directory.sync(); }
    finally { await directory.close(); }
    return true;
  };
}

export function makeTestRelay({ peer, botId, serviceId, consent, claim, postAndWait, reply, now = Date.now }) {
  if (!syntheticPeer.test(peer) || !/^fixture-[a-z0-9-]+$/.test(botId) || !/^fixture-[a-z0-9-]+$/.test(serviceId) ||
      ![consent, claim, postAndWait, reply, now].every(fn => typeof fn === 'function')) throw new Error('Use a synthetic peer, fixture bot and fixture service account');

  function authorized(grant, sentAt) {
    return grant?.enabled === true && grant.peer === peer && grant.botId === botId && grant.serviceId === serviceId &&
      Number.isFinite(grant.enabledAt) && sentAt >= grant.enabledAt && grant.enabledAt <= now();
  }

  async function onText(text, sentAt, id) {
    let grant;
    try { grant = await consent(); }
    catch { return { state: 'not-authorized' }; }
    if (!authorized(grant, sentAt)) return { state: 'not-authorized' };
    const requestId = createHash('sha256').update(JSON.stringify([peer, id])).digest('hex');
    try { if (!await claim(requestId)) return { state: 'duplicate' }; }
    catch { return { state: 'claim-failed' }; }
    try { grant = await consent(); }
    catch { return { state: 'not-authorized' }; }
    if (!authorized(grant, sentAt)) return { state: 'not-authorized' };
    let response;
    try { response = await postAndWait({ botId, requestId, text }); }
    catch { return { state: 'delivery-unknown' }; }
    if (response?.botId !== botId || response.requestId !== requestId || response.serviceId !== serviceId || !nonblank(response.text)) {
      return { state: 'rejected-reply' };
    }
    try { grant = await consent(); }
    catch { return { state: 'not-authorized' }; }
    if (!authorized(grant, sentAt)) return { state: 'not-authorized' };
    try { await reply({ peer, botId, serviceId, requestId, text: response.text }); }
    catch { return { state: 'delivery-unknown' }; }
    return { state: 'replied' };
  }

  return async ({ event, stored } = {}) => {
    if (stored !== true || event?.type !== 'notify' || event.requestId || !Array.isArray(event.messages)) return [];
    const results = [];
    for (const packet of event.messages) {
      const { key, message, messageTimestamp } = packet ?? {};
      if (key?.remoteJid !== peer || key.fromMe !== false || !/^[A-Za-z0-9_-]{1,128}$/.test(key.id ?? '')) continue;
      // Bare text only. No embedded attachment, expired/view-once wrapper, or quoted payload is forwarded.
      const keys = Object.keys(message ?? {});
      if (keys.length !== 1 || !['conversation', 'extendedTextMessage'].includes(keys[0])) continue;
      const text = message?.conversation ?? message?.extendedTextMessage?.text;
      if (!nonblank(text)) continue;
      const sentAt = Number(messageTimestamp?.toString()) * 1000;
      const age = now() - sentAt;
      if (!Number.isFinite(sentAt) || age < -CLOCK_SKEW_MS || age > LIVE_WINDOW_MS) continue;
      results.push(await onText(text, sentAt, key.id));
    }
    return results;
  };
}
