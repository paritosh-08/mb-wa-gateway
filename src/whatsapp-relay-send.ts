import type { AnyMessageContent } from 'baileys';
import { z } from 'zod';
import type { OutboundPost } from './relay-artifacts.ts';
import { relayTypingDelay } from './relay-typing.ts';
import type { RelaySendPolicy } from './relay-send-policy.ts';

const waSendReceipt = z.object({ key: z.object({ id: z.string().min(1) }) });

export function whatsappRelaySender(policy: RelaySendPolicy, peerPhone: (address: string) => Promise<string | undefined>,
  sendMessage: (peer: string, content: AnyMessageContent) => Promise<unknown>,
  showTyping?: (peer: string) => Promise<void>,
  wait: (ms: number) => Promise<void> = Bun.sleep) {
  return (peer: string, expectedPhone: string, { text, files }: OutboundPost, authorized: () => Promise<boolean>) => policy.sendReply(async attempt => {
    const allowed = async () =>
      await authorized() && await peerPhone(peer) === expectedPhone && await authorized() && await peerPhone(peer) === expectedPhone;
    let firstPart = true;
    const send = (content: AnyMessageContent) => attempt(allowed,
      async () => waSendReceipt.safeParse(await sendMessage(peer, content)).success,
      firstPart && showTyping !== undefined ? async () => {
        firstPart = false;
        // Presence is best effort; the bounded pause is the delay the user expects.
        void showTyping(peer).catch(() => {});
        await wait(relayTypingDelay(text));
        return undefined;
      } : undefined);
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
