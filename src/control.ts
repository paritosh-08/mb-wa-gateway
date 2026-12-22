import { z } from 'zod';
import { chatIdSchema } from './messages.ts';

const phoneInput = z.string().regex(/^[1-9]\d{7,14}$/).meta({ description: 'International number with country code, digits only.' });
const consent = {
  testOnly: z.boolean().optional().meta({ description: 'Must be true with the local storage fixture. Confirms a spare test number.' }),
  cloudCapture: z.boolean().optional().meta({ description: 'Must be true with hosted Supabase. Confirms authorization to store past and new messages there.' }),
};
export const linkConsent = z.object(consent);
export const linkInput = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('code'), phone: phoneInput, ...consent }),
  z.strictObject({ mode: z.literal('resume'), ...consent }),
]);
export const olderInput = z.strictObject({ chatId: chatIdSchema.meta({
  description: 'Exact chat_id of a recorded DM or group, not a bare phone number. Ends in @g.us, @s.whatsapp.net, @lid, @hosted, @hosted.lid, or @c.us.',
}) });
export type Link = z.infer<typeof linkInput>;
export type ControlFailure = 'link_confirmation' | 'phone' | 'link_active' | 'no_saved_link' | 'saved_link' | 'revoked_link' |
  'transition' | 'chat_id' | 'not_connected' | 'history_pending' | 'no_anchor' | 'link_changed';
export class ControlError extends Error {
  constructor(readonly reason: ControlFailure, message: string) { super(message); }
}

export const disconnectKind = z.enum(['restart_required', 'transient', 'revoked', 'replaced', 'terminal', 'unknown']);
export type DisconnectKind = z.infer<typeof disconnectKind>;
export const recoveryFailure = z.enum(['retry_exhausted', 'resume_failed', 'saved_link_unreadable', 'recovery_blocked']);
export const disconnectStatus = z.union([disconnectKind, recoveryFailure]);
export type DisconnectStatus = z.infer<typeof disconnectStatus>;

export const connection = z.enum(['idle', 'connecting', 'connected', 'pairing', 'disconnected', 'error']);
export const providerRelayPause = z.enum(['provider_rate_limited', 'provider_restriction']);
export const relaySendPause = z.union([providerRelayPause, z.literal('pause_state_unavailable')]);
export const gatewayStatus = z.object({
  connection, disconnectReason: disconnectStatus.nullable().optional(), hosted: z.boolean(), lastError: z.string().nullable(),
  historyBatches: z.number(), writeFailures: z.number(), groupSyncFailures: z.number(), dmSyncFailures: z.number(),
  mediaFailures: z.number(), mediaSkipped: z.number(), relaySendPause: relaySendPause.nullable().default(null),
});

export const pairingView = z.object({ code: z.string().nullable() });
