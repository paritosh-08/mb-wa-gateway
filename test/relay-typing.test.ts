import { expect, test } from 'bun:test';
import { WAMessageStatus } from 'baileys';
import { makeRelaySendPolicy } from '../src/relay-send-policy.ts';
import { makeRelayTyping, relayTypingDelay } from '../src/relay-typing.ts';

const peer = '15550100201@s.whatsapp.net';
const live = () => new AbortController().signal;

test('typing wait scales with reply text and caps at ten seconds', () => {
  expect(relayTypingDelay('')).toBe(500);
  expect(relayTypingDelay('a'.repeat(100))).toBe(2500);
  expect(relayTypingDelay('a'.repeat(475))).toBe(10_000);
  expect(relayTypingDelay('a'.repeat(10_000))).toBe(10_000);
});

test('a hung or failed presence call does not change the wait', async () => {
  for (const show of [() => new Promise<void>(() => {}), async () => { throw new Error('private failure'); }]) {
    const waits: number[] = [];
    await makeRelayTyping({ blocked: () => undefined, show, wait: async ms => { waits.push(ms); } })(peer, 'Reply', live());
    expect(waits).toEqual([600]);
  }
});

test('no typing or wait when a pause or the send limit already blocks the reply', async () => {
  const events: string[] = [];
  const type = (blocked: () => string | undefined) => makeRelayTyping({ blocked,
    show: async () => { events.push('typing'); }, wait: async () => { events.push('wait'); } })(peer, 'Reply', live());
  const paused = makeRelaySendPolicy({ read: () => null, write: () => {} }, () => {});
  paused.observeMessageUpdates([{ key: { id: 'opaque', fromMe: true }, update: { status: WAMessageStatus.ERROR, messageStubParameters: ['463'] } }]);
  await type(paused.blocked);
  expect(events).toEqual([]);
  let clock = 0;
  const limited = makeRelaySendPolicy({ read: () => null, write: () => {} }, () => {}, () => clock, async ms => { clock += ms; });
  await type(limited.blocked);
  expect(events).toEqual(['typing', 'wait']);
  for (let i = 0; i < 10; i++) await limited.sendReply(attempt => attempt(async () => true, async () => true));
  await type(limited.blocked);
  expect(events).toEqual(['typing', 'wait']);
});

test('losing the link ends the wait early', async () => {
  const link = new AbortController();
  const started = performance.now();
  const typing = makeRelayTyping({ blocked: () => undefined, show: async () => {} })(peer, 'a'.repeat(500), link.signal);
  link.abort();
  await typing;
  expect(performance.now() - started).toBeLessThan(1_000);
});
