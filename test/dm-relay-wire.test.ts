import { expect, test } from 'bun:test';
import { Readable } from 'node:stream';
import { proto } from 'baileys';
import type { WAMessage } from 'baileys';
import { makeDmRelay } from '../src/dm-relay.ts';
import type { RelayQuestion } from '../src/dm-relay.ts';

const now = 1_800_000_000_000;
const account = '+15550100100', peer = '+15550100101', botId = '4ee0b20f-9862-4ddb-b344-f723bffb878a';
async function relay(message: proto.IMessage, { envelope = {}, download = async () => Readable.from(['bytes']) }: {
  envelope?: object; download?: (message: WAMessage) => Promise<Readable>;
} = {}) {
  const asked: RelayQuestion[] = [], logs: string[] = [];
  const run = makeDmRelay({ now: () => now, claim: async () => true, log: line => logs.push(line),
    readBindings: () => [{ account, peer, botId, revision: 'r1', enabledAt: now - 30_000 }],
    ask: async (_, question) => { asked.push(question); return { kind: 'accepted', handle: { botId, eventId: '1' } }; } });
  const decoded = proto.Message.decode(proto.Message.encode(proto.Message.fromObject(message)).finish());
  await run({ account, signal: new AbortController().signal, current: () => true, peerPhone: async () => peer, download,
    submit: async (_, __, ask) => Boolean(await ask(() => {})),
    event: { type: 'notify', messages: [{ key: { remoteJid: '1111@lid', remoteJidAlt: '15550100101@s.whatsapp.net', fromMe: false, id: 'WIRE1' }, messageTimestamp: now / 1000, message: decoded, ...envelope }] } });
  return { asked, logs };
}
const media = { url: 'https://fixture.invalid/media', mediaKey: new Uint8Array(32).fill(1) };
const messageContextInfo = { deviceListMetadataVersion: 2, messageSecret: new Uint8Array(32).fill(1) };

test('relays text decoded from the WhatsApp wire format, whatever else the message carries', async () => {
  const messages: proto.IMessage[] = [
    { conversation: 'hi' },
    { conversation: 'hi', messageContextInfo },
    { conversation: 'hi', messageContextInfo: { ...messageContextInfo, limitSharingV2: { sharingLimited: true } } },
    { conversation: 'hi', senderKeyDistributionMessage: { groupId: 'x' } },
    { extendedTextMessage: { text: 'hi', title: 'preview', contextInfo: { stanzaId: 'old', quotedMessage: { conversation: 'old' } } } },
    { extendedTextMessage: { text: 'hi', contextInfo: { expiration: 86400, ephemeralSettingTimestamp: 1, disappearingMode: { initiator: 0 } } } },
    { extendedTextMessage: { text: 'hi', viewOnce: true } },
    { ephemeralMessage: { message: { conversation: 'hi' } } },
    { ephemeralMessage: { message: { viewOnceMessageV2: { message: { conversation: 'hi' } } } } },
  ];
  for (const message of messages) expect((await relay(message)).asked).toEqual([{ text: 'hi', file: undefined }]);
  const envelope = { ephemeralDuration: 86400, ephemeralStartTimestamp: 1, keepInChat: {} };
  expect((await relay({ conversation: 'hi' }, { envelope })).asked).toEqual([{ text: 'hi', file: undefined }]);
});

test('attaches one file with its caption, or names the kind when there is no caption', async () => {
  const bytes = Buffer.from('bytes');
  const cases: [proto.IMessage, string, string, string][] = [
    [{ imageMessage: { ...media, caption: 'look', mimetype: 'image/jpeg' } }, 'look', 'whatsapp-image-WIRE1.jpg', 'image/jpeg'],
    [{ viewOnceMessageV2: { message: { imageMessage: { ...media, mimetype: 'image/png' } } } }, '(image)', 'whatsapp-image-WIRE1.png', 'image/png'],
    [{ audioMessage: { ...media, ptt: true, mimetype: 'audio/ogg; codecs=opus' } }, '(voice note)', 'whatsapp-audio-WIRE1.ogg', 'audio/ogg; codecs=opus'],
    [{ documentWithCaptionMessage: { message: { documentMessage: { ...media, caption: 'read', fileName: '../a/report.pdf', mimetype: 'application/pdf' } } } }, 'read', 'report.pdf', 'application/pdf'],
    [{ documentMessage: { ...media, fileName: 'report.pdf', mimetype: 'not a type' } }, '(document: report.pdf)', 'report.pdf', 'application/octet-stream'],
  ];
  for (const [message, text, fileName, mimeType] of cases) {
    expect((await relay(message)).asked).toEqual([{ text, file: { fileName, mimeType, bytes } }]);
  }
  for (const [message, text] of [[{ contactMessage: { displayName: 'A' } }, '(contact card)'], [{ locationMessage: { degreesLatitude: 1 } }, '(location)']] as const) {
    expect((await relay(message)).asked).toEqual([{ text, file: undefined }]);
  }
});

test('sends the text without a file that is too large or cannot be downloaded, and logs why', async () => {
  const image = { imageMessage: { ...media, caption: 'look', mimetype: 'image/jpeg' } };
  const large = { imageMessage: { ...image.imageMessage, fileLength: 7 * 1024 * 1024 + 1 } };
  const never = async () => { throw new Error('private detail'); };
  for (const [message, reason] of [[image, 'download'], [large, 'size_limit'], [{ imageMessage: { caption: 'look' } }, 'invalid_metadata']] as const) {
    const { asked, logs } = await relay(message, { download: never });
    expect(asked).toEqual([{ text: 'look', file: undefined }]);
    expect(logs).toEqual([`DM relay left out an attachment (${reason}).`]);
  }
});
