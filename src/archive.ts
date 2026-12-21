import { z } from 'zod';

// The identity must come from the trusted server-side auth adapter, not request data.
// The relay consent and Supabase recorder key are intentionally not inputs here.
const identityId = z.string().min(1).max(256);
const principal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('person'), id: identityId }).strict(),
  z.object({ kind: z.literal('service-account'), id: identityId }).strict(),
]);
const access = z.object({
  ownerId: identityId,
  // A null grant is the default; a revocation removes this grant at the authority.
  serviceGrant: z.object({ serviceId: identityId, grantedBy: identityId }).strict().nullable(),
}).strict().refine(p => p.serviceGrant === null || p.serviceGrant.grantedBy === p.ownerId);
const messageRef = z.object({ chatId: z.string().min(1).max(256), messageId: z.string().min(1).max(128) }).strict();

export function canReadArchive(identity: unknown, policy: unknown) {
  const user = principal.safeParse(identity);
  const rules = access.safeParse(policy);
  if (!user.success || !rules.success) return false;
  const { kind, id } = user.data;
  return kind === 'person' ? id === rules.data.ownerId : id === rules.data.serviceGrant?.serviceId;
}

// Use the same gate for message and attachment reads. The attachment adapter
// must resolve the private object from the message reference, not a caller URL.
// No connector, endpoint, token parser, or attachment URL signing is installed.
type Adapter<T> = (ref: z.infer<typeof messageRef>) => Promise<T | null | undefined>;
type Result<T> = { state: 'ok'; data: T } | { state: 'denied' | 'not-found' | 'unavailable' };
export function makePrivateArchive<Message, Attachment>({ loadAccess, readMessage, readAttachment }: {
  loadAccess: () => Promise<unknown>; readMessage: Adapter<Message>; readAttachment: Adapter<Attachment>;
}) {
  async function read<T>(adapter: Adapter<T>, identity: unknown, ref: unknown): Promise<Result<T>> {
    const parsed = messageRef.safeParse(ref);
    if (!parsed.success || !principal.safeParse(identity).success) return { state: 'denied' };
    try {
      if (!canReadArchive(identity, await loadAccess())) return { state: 'denied' };
      const data = await adapter(parsed.data);
      // Fail closed if the grant is revoked while a fetch is in flight.
      if (!canReadArchive(identity, await loadAccess())) return { state: 'denied' };
      return data == null ? { state: 'not-found' } : { state: 'ok', data };
    } catch {
      return { state: 'unavailable' };
    }
  }
  return {
    message: (identity: unknown, ref: unknown) => read(readMessage, identity, ref),
    attachment: (identity: unknown, ref: unknown) => read(readAttachment, identity, ref),
  };
}
