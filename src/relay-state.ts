import { z } from 'zod';
import { botId, eventId } from './dm-relay.ts';
import { relayAddress } from './relay-address.ts';
import type { databaseConfig } from './config.ts';
import { relayPhone } from './relay-address.ts';
import { relayMcpUrl } from './relay-config.ts';

export const relayDigest = z.string().regex(/^[a-f0-9]{64}$/);
export const storageRow = z.object({ account: relayPhone, peer: relayPhone, botId, serviceAccountId: botId,
  revision: botId, enabledAt: z.number().int().nonnegative(), digest: relayDigest, mcpUrl: relayMcpUrl });
export const secretRow = storageRow.extend({ ciphertext: z.string().regex(/^[a-f0-9]{156}$/) });
const job = z.object({ eventId, address: relayAddress, expired: z.boolean() });
const revision = z.object({ p_revision: botId });
const phones = z.object({ p_account: relayPhone, p_peer: relayPhone });
const eventKey = revision.extend({ p_event_id: eventId });
export class RelayStoreError extends Error {
  constructor(readonly reason: 'unavailable' | 'response') { super('Relay storage is unavailable.'); }
}
export type RelayDatabaseOptions = Pick<ReturnType<typeof databaseConfig>, 'url' | 'key'>;
export type RelayFetch = (url: URL, request: RequestInit) => Promise<Response>;

export function makeRelayDatabase({ url, key }: RelayDatabaseOptions, fetchImpl: RelayFetch = fetch) {
  const origin = new URL(url);
  async function rpc<I, O>(name: string, input: I, request: z.ZodType<I>, response: z.ZodType<O>, signal?: AbortSignal): Promise<O> {
    const body = JSON.stringify(request.parse(input));
    const timeout = AbortSignal.timeout(5_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let reply: Response;
    try {
      // A timed-out write is ambiguous. Never repeat a claim or state mutation here.
      reply = await fetchImpl(new URL(`/rest/v1/rpc/wa_relay_v1_${name}`, origin), { method: 'POST', body, signal: deadline, redirect: 'error',
        headers: { apikey: key, 'Content-Type': 'application/json' } });
    } catch { throw new RelayStoreError('unavailable'); }
    if (!reply.ok) {
      await reply.body?.cancel().catch(() => {});
      throw new RelayStoreError('unavailable');
    }
    const result = response.safeParse(await reply.json().catch(() => undefined));
    if (!result.success) throw new RelayStoreError('response');
    return result.data;
  }
  return {
    async ready() {
      await rpc('version', {}, z.strictObject({}), z.literal(1));
    },
    list: () => rpc('list', {}, z.strictObject({}), z.array(storageRow).max(256)),
    async get(account: string, peer: string) {
      return (await rpc('get', { p_account: account, p_peer: peer }, phones, z.array(secretRow).max(1)))[0];
    },
    save(row: z.infer<typeof secretRow>, previousDigest: string | null) {
      return rpc('save', { p_account: row.account, p_peer: row.peer, p_bot: row.botId, p_service_account: row.serviceAccountId,
        p_revision: row.revision, p_enabled_at: row.enabledAt, p_digest: row.digest, p_ciphertext: row.ciphertext, p_previous_digest: previousDigest, p_mcp_url: row.mcpUrl },
      phones.extend({ p_bot: botId, p_service_account: botId, p_revision: botId, p_enabled_at: z.number().int().nonnegative(),
        p_digest: relayDigest, p_ciphertext: secretRow.shape.ciphertext, p_previous_digest: relayDigest.nullable(), p_mcp_url: relayMcpUrl }),
      z.enum(['saved', 'unchanged', 'conflict', 'superseded', 'not_found', 'endpoint_mismatch']));
    },
    confirm: (rev: string) => rpc('confirm', { p_revision: rev }, revision, z.boolean()),
    disable: (account: string, peer: string, rev: string | null = null) => rpc('disable', { p_account: account, p_peer: peer, p_revision: rev },
      phones.extend({ p_revision: botId.nullable() }), z.boolean()),
    claim: (rev: string, digest: string, key: string, signal?: AbortSignal) => rpc('claim', { p_revision: rev, p_digest: digest, p_key: key },
      revision.extend({ p_digest: relayDigest, p_key: relayDigest }), z.enum(['claimed', 'duplicate', 'inactive']), signal),
    async job(rev: string) {
      return (await rpc('job', { p_revision: rev }, revision, z.array(job).max(1)))[0];
    },
    enqueue: (rev: string, cursor: string, address: string) => rpc('enqueue', { p_revision: rev, p_event_id: cursor, p_address: address },
      eventKey.extend({ p_address: relayAddress }), z.boolean()),
    complete: (rev: string, cursor: string) => rpc('complete', { p_revision: rev, p_event_id: cursor }, eventKey, z.boolean()),
  };
}
export type RelayDatabase = ReturnType<typeof makeRelayDatabase>;
export type RelayState = Pick<RelayDatabase, 'job' | 'enqueue' | 'complete'>;
