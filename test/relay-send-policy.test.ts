import { expect, test } from 'bun:test';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WAMessageStatus } from 'baileys';
import type { AnyMessageContent } from 'baileys';
import { relayTypingDelay } from '../src/relay-typing.ts';
import { makeRelaySendPolicy, relayPauseFile, relayPauseMarker } from '../src/relay-send-policy.ts';
import { whatsappRelaySender } from '../src/whatsapp-relay-send.ts';
import { whatsappFactory } from '../src/whatsapp.ts';

const alice = '+15550100201', bob = '+15550100202';
const aliceJid = '15550100201@s.whatsapp.net', bobJid = '15550100202@s.whatsapp.net';
const allowed = async () => true;
const text = { text: 'reply', files: [] };
const file = { bytes: Buffer.from('fixture'), mimeType: 'text/plain', fileName: 'report.txt' };
const receipt = { key: { id: 'message-id' } };
const ack = (code: string, fromMe = true) => ({ key: { id: 'opaque', fromMe }, update: {
  status: WAMessageStatus.ERROR, messageStubParameters: [code, 'do not log raw diagnostics'],
} });

function fixture() {
  let clock = 0;
  const messages: { at: number; peer: string; content: AnyMessageContent }[] = [];
  const persisted: string[] = [], logs: string[] = [];
  const wait = async (ms: number) => { clock += ms; };
  const policy = makeRelaySendPolicy({ read: () => null, write: reason => persisted.push(reason) }, line => logs.push(line),
    () => clock, wait);
  const mapping = async (peer: string) => peer === aliceJid ? alice : bob;
  const sender = (send = async () => receipt, typing?: (peer: string) => Promise<void>, typingWait = wait) => whatsappRelaySender(policy, mapping, async (peer, content) => {
    messages.push({ at: clock, peer, content });
    return send();
  }, typing, typingWait);
  return { messages, persisted, logs, policy, sender, advance: (ms: number) => { clock += ms; } };
}

test('one shared reply across DMs and sockets; every part is spaced and counts against the rolling limit', async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const pending = f.sender(async () => { entered.resolve(); await release.promise; return receipt; })(aliceJid, alice, text, allowed);
  await entered.promise;
  const afterReconnect = f.sender();
  expect(await afterReconnect(bobJid, bob, text, allowed)).toEqual({ kind: 'suppressed', reason: 'busy' });
  release.resolve();
  expect(await pending).toEqual({ kind: 'sent' });
  for (let i = 0; i < 7; i++) expect(await afterReconnect(bobJid, bob, text, allowed)).toEqual({ kind: 'sent' });
  expect(await afterReconnect(aliceJid, alice, { text: 'x'.repeat(1_025), files: [file, file] }, allowed)).toEqual({ kind: 'suppressed', reason: 'account_limit' });
  expect(f.messages.map(message => message.at)).toEqual([0, 2000, 4000, 6000, 8000, 10000, 12000, 14000, 16000, 18000]);
  expect(f.messages[8]?.content).toHaveProperty('linkPreview', null);
  expect(f.messages[9]?.content).toHaveProperty('document');
  f.advance(41_999);
  expect(await afterReconnect(bobJid, bob, text, allowed)).toEqual({ kind: 'suppressed', reason: 'account_limit' });
  f.advance(1);
  expect(await afterReconnect(bobJid, bob, text, allowed)).toEqual({ kind: 'sent' });
  expect(f.messages[10]?.at).toBe(60_000);
});

test('a late structured provider failure stops all later sends, even on another socket', async () => {
  const f = fixture();
  expect(await f.sender()(aliceJid, alice, text, allowed)).toEqual({ kind: 'sent' });
  f.policy.observeMessageUpdates([ack('429', false), { key: { id: 'untrusted', fromMe: true }, update: { status: '429' } }]);
  expect(f.policy.status()).toBeNull();
  f.policy.observeMessageUpdates([null, ack('429')]);
  f.policy.observeConnection({ reachoutTimeLock: { isActive: false } });
  expect(await f.sender()(bobJid, bob, text, allowed)).toEqual({ kind: 'suppressed', reason: 'paused' });
  expect(f.messages).toHaveLength(1);
  expect(f.persisted).toEqual(['provider_rate_limited']);
  expect(f.logs).toEqual(['DM relay sends paused: provider_rate_limited.']);
});

test('only recognized provider rejections pause; any uncertain part stops the remainder', async () => {
  for (const failure of [new Error('private text mentioning 429'), { output: { statusCode: 463 } }]) {
    const f = fixture();
    expect(await f.sender(async () => { throw failure; })(aliceJid, alice, { text: 'caption', files: [file, file] }, allowed)).toEqual({ kind: 'delivery-unknown' });
    expect(f.messages).toHaveLength(1);
    expect(f.messages[0]?.content).toHaveProperty('caption', 'caption');
    expect(f.policy.status()).toBe(failure instanceof Error ? null : 'provider_restriction');
  }
  const f = fixture();
  f.policy.observeMessageUpdates([ack('463')]);
  expect(f.policy.status()).toBe('provider_restriction');
  const g = fixture();
  g.policy.observeConnection({ connection: 'close', lastDisconnect: { error: { data: 429 } } });
  expect(g.policy.status()).toBe('provider_rate_limited');
});

test('pace wait is followed by current authorization and peer checks; an active account lock blocks the next part', async () => {
  for (const change of ['registration', 'mapping', 'provider'] as const) {
    let clock = 0, current = true, peer = alice, sends = 0;
    const policy = makeRelaySendPolicy({ read: () => null, write: () => {} }, () => {}, () => clock, async ms => {
      clock += ms;
      if (change === 'registration') current = false;
      if (change === 'mapping') peer = bob;
      if (change === 'provider') policy.observeConnection({ reachoutTimeLock: { isActive: true } });
    });
    const send = whatsappRelaySender(policy, async () => peer, async () => { sends++; return receipt; });
    expect(await send(aliceJid, alice, { text: 'caption', files: [file, file] }, async () => current)).toEqual({
      kind: 'suppressed', reason: change === 'provider' ? 'paused' : 'authorization_changed',
    });
    expect(sends).toBe(1);
  }
});

test('provider pause is private, survives restart and unlink, and only applies when relay is configured', async () => {
  const authDir = await mkdtemp(join(tmpdir(), 'relay-policy-'));
  const marker = join(authDir, relayPauseMarker);
  try {
    const factory = whatsappFactory(authDir, () => {}, true);
    const policy = makeRelaySendPolicy(relayPauseFile(authDir), () => {});
    expect(factory.relaySendPause?.()).toBeNull();
    policy.observeConnection({ reachoutTimeLock: { isActive: true } });
    expect((await stat(marker)).mode & 0o777).toBe(0o600);
    expect(whatsappFactory(authDir).relaySendPause).toBeUndefined();
    const restarted = whatsappFactory(authDir, () => {}, true);
    expect(restarted.relaySendPause?.()).toBe('provider_restriction');
    const creds = join(authDir, 'creds.json');
    await writeFile(creds, 'fixture');
    await whatsappFactory(authDir).clearAuth();
    await expect(stat(creds)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(whatsappFactory(authDir, () => {}, true).relaySendPause?.()).toBe('provider_restriction');
    await writeFile(marker, 'malformed');
    expect(whatsappFactory(authDir, () => {}, true).relaySendPause?.()).toBe('pause_state_unavailable');
    await rm(marker);
    expect(whatsappFactory(authDir, () => {}, true).relaySendPause?.()).toBeNull();
  } finally { await rm(authDir, { recursive: true, force: true }); }
});

test('pause remains in effect if its marker cannot be written', async () => {
  const logs: string[] = [];
  const policy = makeRelaySendPolicy({ read: () => null, write: () => { throw new Error('private path'); } }, line => logs.push(line));
  policy.observeConnection({ reachoutTimeLock: { isActive: true } });
  expect(policy.status()).toBe('provider_restriction');
  expect(await policy.sendReply(async () => { throw new Error('must not send'); })).toEqual({ kind: 'suppressed', reason: 'paused' });
  expect(logs.join(' ')).toContain('Keep relay disabled at restart');
  expect(logs.join(' ')).not.toContain('private path');
});


test('typing starts once before the first part and waits proportionally, even if presence hangs', async () => {
  const f = fixture();
  const presence = Promise.withResolvers<void>();
  const order: string[] = [];
  const send = f.sender(async () => { order.push('send'); return receipt; }, async peer => {
    order.push(peer);
    await presence.promise;
  });
  try {
    expect(await send(aliceJid, alice, { text: 'Reply', files: [file, file] }, allowed)).toEqual({ kind: 'sent' });
    expect(order).toEqual([aliceJid, 'send', 'send']);
    expect(f.messages.map(message => message.at)).toEqual([600, 2600]);
  } finally { presence.resolve(); }
});

test('typing wait scales with reply text and caps at ten seconds', () => {
  expect(relayTypingDelay('')).toBe(500);
  expect(relayTypingDelay('a'.repeat(100))).toBe(2500);
  expect(relayTypingDelay('a'.repeat(475))).toBe(10_000);
  expect(relayTypingDelay('a'.repeat(10_000))).toBe(10_000);
});

test('a failed typing call does not suppress the waiting reply', async () => {
  const f = fixture();
  const send = f.sender(async () => receipt, async () => { throw new Error('private failure'); });
  expect(await send(aliceJid, alice, text, allowed)).toEqual({ kind: 'sent' });
  expect(f.messages.map(message => message.at)).toEqual([600]);
});

test('no typing is shown when the send limit or pause already blocks the reply', async () => {
  const f = fixture();
  let typing = 0;
  const send = f.sender(async () => receipt, async () => { typing++; });
  for (let i = 0; i < 10; i++) expect(await send(aliceJid, alice, text, allowed)).toEqual({ kind: 'sent' });
  expect(await send(aliceJid, alice, text, allowed)).toEqual({ kind: 'suppressed', reason: 'account_limit' });
  expect(typing).toBe(10);
  const g = fixture();
  g.policy.observeMessageUpdates([ack('463')]);
  let pausedTyping = 0;
  const paused = g.sender(async () => receipt, async () => { pausedTyping++; });
  expect(await paused(aliceJid, alice, text, allowed)).toEqual({ kind: 'suppressed', reason: 'paused' });
  expect(pausedTyping).toBe(0);
});

test('a registration revocation or provider pause during typing prevents sending', async () => {
  for (const change of ['authorization', 'provider'] as const) {
    const f = fixture();
    let current = true, typing = 0;
    const send = f.sender(async () => receipt, async () => { typing++; }, async ms => {
      f.advance(ms);
      if (change === 'authorization') current = false;
      else f.policy.observeConnection({ reachoutTimeLock: { isActive: true } });
    });
    expect(await send(aliceJid, alice, text, async () => current)).toEqual({
      kind: 'suppressed', reason: change === 'provider' ? 'paused' : 'authorization_changed',
    });
    expect(typing).toBe(1);
    expect(f.messages).toEqual([]);
  }
});

test('authorization and provider pauses still prevent presence and sends', async () => {
  const f = fixture();
  let typing = 0;
  const send = f.sender(async () => receipt, async () => { typing++; });
  expect(await send(aliceJid, alice, text, async () => false)).toEqual({ kind: 'suppressed', reason: 'authorization_changed' });
  f.policy.observeMessageUpdates([ack('463')]);
  expect(await send(aliceJid, alice, text, allowed)).toEqual({ kind: 'suppressed', reason: 'paused' });
  expect(typing).toBe(0);
  expect(f.messages).toEqual([]);
});
