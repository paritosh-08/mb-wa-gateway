import { z } from 'zod';
import { chatIdSchema } from './messages.ts';

const phoneInput = z.string().regex(/^[1-9]\d{7,14}$/);
const consent = { testOnly: z.boolean().optional(), cloudCapture: z.boolean().optional() };
export const linkConsent = z.object(consent);
export const linkInput = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('code'), phone: phoneInput, ...consent }),
  z.strictObject({ mode: z.literal('resume'), ...consent }),
]);
export const olderInput = z.strictObject({ chatId: chatIdSchema });
export type Link = z.infer<typeof linkInput>;
export type ControlFailure = 'link_confirmation' | 'phone' | 'link_active' | 'no_saved_link' | 'saved_link' |
  'transition' | 'chat_id' | 'not_connected' | 'history_pending' | 'no_anchor' | 'link_changed';
export class ControlError extends Error {
  constructor(readonly reason: ControlFailure, message: string) { super(message); }
}

export const connection = z.enum(['idle', 'connecting', 'connected', 'pairing', 'disconnected', 'error']);
export const gatewayStatus = z.object({
  connection, hosted: z.boolean(), lastError: z.string().nullable(),
  historyBatches: z.number(), writeFailures: z.number(), groupSyncFailures: z.number(), dmSyncFailures: z.number(),
  mediaFailures: z.number(), mediaSkipped: z.number(),
});

export const pairingView = z.object({ code: z.string().nullable() });
