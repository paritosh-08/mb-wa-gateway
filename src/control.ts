import { z } from 'zod';
import { chatIdSchema } from './messages.ts';

const common = { testOnly: z.unknown(), cloudCapture: z.unknown() };
export const linkInput = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('qr'), ...common }),
  z.object({ mode: z.literal('code'), phone: z.string().regex(/^[1-9]\d{7,14}$/), ...common }),
  z.object({ mode: z.literal('resume'), ...common }),
]);
export const linkFields = z.object({ mode: z.enum(['qr', 'code', 'resume']), ...common }).loose();
export const olderInput = z.object({ chatId: chatIdSchema });
export type Link = z.infer<typeof linkInput>;
export type ControlFailure = 'link_confirmation' | 'phone' | 'link_active' | 'no_saved_link' | 'saved_link' |
  'transition' | 'chat_id' | 'not_connected' | 'history_pending' | 'no_anchor' | 'link_changed';
export class ControlError extends Error {
  constructor(readonly reason: ControlFailure, message: string) { super(message); }
}

export const connection = z.enum(['idle', 'connecting', 'connected', 'pairing', 'disconnected', 'error']);
export const adminStatus = z.object({
  connection, hosted: z.boolean(), qrReady: z.boolean(), code: z.string().nullable(), lastError: z.string().nullable(),
  historyBatches: z.number(), writeFailures: z.number(), groupSyncFailures: z.number(), dmSyncFailures: z.number(),
  mediaFailures: z.number(), mediaSkipped: z.number(),
});
