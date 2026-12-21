import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeStore, StoreError } from '../src/store.ts';
import { rowsFrom } from '../src/messages.ts';
import { DEFAULT_CONNECTION_CONFIG, generateRegistrationNode, getPairingCodePlatform, initAuthCreds, proto } from 'baileys';
import { pairingFailure, whatsappFactory, whatsappSocketProfile } from '../src/whatsapp.ts';

const fixture = 'not-a-real-secret';
const ref = { chat_id: '1000@lid', message_id: 'fixture', media_kind: 'image' } as const;
const storeWith = (response: () => Response) => makeStore({ url: 'https://example.invalid', key: fixture, fetchImpl: async () => response() });

function invalidResponse(label: string) {
  return (error: unknown) => error instanceof StoreError && error.reason === 'response' && error.message === `Unexpected Supabase ${label}`;
}

test('rejects unknown media status without exposing the provider response', async () => {
  const store = storeWith(() => Response.json([{ media_kind: 'image', media_status: fixture }]));
  await assert.rejects(() => store.mediaStatus(ref), invalidResponse('media status'));
});

test('rejects a history anchor missing its direction instead of returning a partly typed row', async () => {
  const store = storeWith(() => Response.json([{ message_id: 'fixture', sent_at: '2026-12-16T00:00:00Z' }]));
  await assert.rejects(() => store.oldest(ref.chat_id), invalidResponse('history anchor'));
});

test('does not expose invalid JSON from the recorded DM endpoint', async () => {
  const store = storeWith(() => new Response(fixture));
  await assert.rejects(() => store.listRecordedDms(), invalidResponse('recorded DM page'));
});

test('ignores a malformed timestamp without losing the remaining messages', () => {
  const message = { key: { id: 'fixture', remoteJid: ref.chat_id, fromMe: false }, message: { conversation: 'synthetic' } };
  const rows = rowsFrom([
    { ...message, messageTimestamp: { toString: () => { throw new Error(fixture); } } },
    { ...message, messageTimestamp: { toString: () => '1800000000' } },
  ], 'live');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.message_id, 'fixture');
});

test('the shared WhatsApp profile requests full history while pairing as Chrome', () => {
  assert.deepEqual(getPairingCodePlatform(whatsappSocketProfile.browser), { id: '1', display: 'Chrome (Ubuntu)' });
  const config = { ...DEFAULT_CONNECTION_CONFIG, ...whatsappSocketProfile };
  const { webInfo, devicePairingData } = generateRegistrationNode(initAuthCreds(), config);
  assert.equal(webInfo?.webSubPlatform, proto.ClientPayload.WebInfo.WebSubPlatform.WEB_BROWSER);
  assert.ok(devicePairingData?.deviceProps);
  const props = proto.DeviceProps.decode(devicePairingData.deviceProps);
  assert.equal(props.platformType, proto.DeviceProps.PlatformType.CHROME);
  assert.equal(props.requireFullSync, true);
});

test('classifies pairing failures without copying provider payloads', () => {
  const refusal = Object.assign(new Error(fixture), { data: 400, output: { statusCode: 500, payload: fixture } });
  assert.equal(pairingFailure(refusal), 'bad_request');
  assert.equal(pairingFailure({ data: 429 }), 'rate_limited');
  assert.equal(pairingFailure({ data: { msgId: fixture }, output: { statusCode: 408 } }), 'timed_out');
  assert.equal(pairingFailure({ data: '400', message: fixture }), 'unknown');
});

test('can construct and close the Bun WhatsApp adapter without connecting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-offline-'));
  try {
    const socket = await whatsappFactory(dir)();
    assert.equal(socket.registered(), false);
    await socket.close();
    await socket.flushAuth();
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
