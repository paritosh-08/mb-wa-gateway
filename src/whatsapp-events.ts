import { z } from 'zod';

export const entries = z.array(z.unknown());
export const messageBatch = z.object({
  messages: entries.optional(), chats: entries.optional(), contacts: entries.optional(), lidPnMappings: entries.optional(),
  type: z.string().optional(), requestId: z.string().nullish(),
  peerDataRequestSessionId: z.string().nullish(), syncType: z.number().nullish(),
});
export type MessageBatch = z.infer<typeof messageBatch>;
export const connectionUpdate = z.object({
  connection: z.enum(['open', 'close', 'connecting']).optional(),
  qr: z.string().optional(), lastDisconnect: z.unknown(),
});
export type SocketEvent = 'messages.upsert' | 'messaging-history.set' | 'connection.update' |
  'groups.upsert' | 'groups.update' | 'chats.upsert' | 'chats.update' | 'contacts.upsert' | 'contacts.update' | 'lid-mapping.update';
