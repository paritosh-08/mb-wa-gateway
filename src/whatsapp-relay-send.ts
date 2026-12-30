import type { AnyMessageContent } from 'baileys';
import { z } from 'zod';
import type { OutboundPost } from './relay-artifacts.ts';
import type { RelaySendPolicy } from './relay-send-policy.ts';

const waSendReceipt = z.object({ key: z.object({ id: z.string().min(1) }) });

export function whatsappRelaySender(policy: RelaySendPolicy, peerPhone: (address: string) => Promise<string | undefined>,
  sendMessage: (peer: string, content: AnyMessageContent) => Promise<unknown>) {
  return (peer: string, expectedPhone: string, { text, files }: OutboundPost, authorized: () => Promise<boolean>) => policy.sendReply(async attempt => {
    const send = (content: AnyMessageContent) => attempt(async () =>
      await authorized() && await peerPhone(peer) === expectedPhone && await authorized() && await peerPhone(peer) === expectedPhone,
      async () => waSendReceipt.safeParse(await sendMessage(peer, content)).success);
    const [first, ...rest] = files;
    // Preserve longer posts rather than truncate them to the caption limit.
    const useCaption = first && text.length <= 1_024;
    if (!useCaption && text) {
      // Do not fetch a bot-supplied URL to build an outbound preview.
      const result = await send({ text, linkPreview: null });
      if (result.kind !== 'sent') return result;
    }
    if (first) {
      const result = await send({ document: first.bytes, mimetype: first.mimeType, fileName: first.fileName,
        caption: useCaption ? text || undefined : undefined });
      if (result.kind !== 'sent') return result;
    }
    for (const file of rest) {
      const result = await send({ document: file.bytes, mimetype: file.mimeType, fileName: file.fileName });
      if (result.kind !== 'sent') return result;
    }
    return { kind: 'sent' };
  });
}
