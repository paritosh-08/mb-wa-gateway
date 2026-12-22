import { expect, test } from 'bun:test';
import { proto } from 'baileys';
import { makeDmRelay } from '../src/dm-relay.ts';

const now = 1_800_000_000_000;
const account = '+15550100100', peer = '+15550100101', botId = '4ee0b20f-9862-4ddb-b344-f723bffb878a';
async function relay(message: proto.IMessage) {
  const seen: string[] = [];
  const run = makeDmRelay({ now: () => now, claim: async () => true,
    readBindings: () => [{ account, peer, botId, revision: 'r1', enabledAt: now - 30_000 }],
    ask: async (_, text) => { seen.push(text); return { kind: 'accepted', handle: { botId, eventId: '1' } }; } });
  const decoded = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish());
  await run({ account, signal: new AbortController().signal, current: () => true, peerPhone: async () => peer,
    submit: async (_, __, ask) => Boolean(await ask()),
    event: { type: 'notify', messages: [{ key: { remoteJid: '1111@lid', remoteJidAlt: '15550100101@s.whatsapp.net', fromMe: false, id: 'WIRE1' }, messageTimestamp: now / 1000, message: decoded }] } });
  return seen;
}

test('relays text decoded from the WhatsApp wire format', async () => {
  const messageContextInfo = { deviceListMetadataVersion: 2, messageSecret: new Uint8Array(32).fill(1) };
  expect(await relay({ conversation: 'hi' })).toEqual(['hi']);
  expect(await relay({ conversation: 'hi', messageContextInfo })).toEqual(['hi']);
  expect(await relay({ extendedTextMessage: { text: 'hi', contextInfo: { stanzaId: 'old' } }, messageContextInfo })).toEqual(['hi']);
});

test('still drops decoded messages that must not be relayed', async () => {
  for (const message of [
    { imageMessage: { caption: 'no' } },
    { viewOnceMessageV2: { message: { conversation: 'no' } } },
    { ephemeralMessage: { message: { conversation: 'no' } } },
    { extendedTextMessage: { text: 'no', viewOnce: true } },
    { extendedTextMessage: { text: 'no', contextInfo: { expiration: 86400 } } },
    { conversation: 'no', imageMessage: { caption: 'no' } },
  ]) expect(await relay(message)).toEqual([]);
});
