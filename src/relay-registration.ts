import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { botId, relayTarget } from './dm-relay.ts';
import { relayPhone } from './relay-address.ts';
import type { RelayRoute } from './dm-relay.ts';
import { RelayStoreError, secretRow, storageRow } from './relay-state.ts';
import type { RelayDatabase } from './relay-state.ts';

export const relayPat = z.string().regex(/^pql_ut_[A-Za-z0-9_-]{43}$/);
export const relayRegistration = z.strictObject({ account: relayPhone, peer: relayPhone,
  botId, serviceAccountId: botId, mcpToken: relayPat }).refine(({ account, peer }) => account !== peer);
export const relayRotation = z.strictObject({ account: relayPhone, peer: relayPhone, mcpToken: relayPat }).refine(({ account, peer }) => account !== peer);
export const relayEncryptionKey = z.string().regex(/^[a-fA-F0-9]{64}$/).transform(value => Buffer.from(value, 'hex'));
export const relayRegistrationView = z.object({ account: relayPhone, peer: relayPhone, botId, serviceAccountId: botId,
  tokenFingerprint: z.string().regex(/^[a-f0-9]{12}$/), enabledAt: z.number().int().nonnegative() });
const nonceBytes = 12;
const tagBytes = 16;
type Target = z.infer<typeof relayTarget>;
type Registration = z.infer<typeof relayRegistration>;
type Rotation = z.infer<typeof relayRotation>;
type Stored = z.infer<typeof storageRow>;
type View = z.infer<typeof relayRegistrationView>;
type Result = { kind: 'enabled'; registration: View } | { kind: 'credential_rejected' | 'conflict' | 'busy' | 'superseded' | 'not_found' | 'endpoint_mismatch' };
const keyOf = (target: Target) => JSON.stringify([target.account, target.peer]);
const aad = (r: Stored) => Buffer.from(JSON.stringify(['mb-wa-relay-credential-v1', r.mcpUrl, r.account, r.peer, r.botId, r.serviceAccountId, r.revision, r.enabledAt, r.digest]));
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const view = (r: Stored): View => relayRegistrationView.parse({ ...r, tokenFingerprint: r.digest.slice(0, 12) });
const route = (r: Stored): RelayRoute => Object.freeze({ account: r.account, peer: r.peer, botId: r.botId, revision: r.revision, enabledAt: r.enabledAt });

type RegistrationStore = Pick<RelayDatabase, 'list' | 'get' | 'save' | 'confirm' | 'disable' | 'claim'>;
export function makeRelayRegistration(db: RegistrationStore, encryptionKey: Buffer, {
  endpoint, validate, now = Date.now,
}: { endpoint: string; validate: (r: Registration, signal: AbortSignal) => Promise<boolean>; now?: () => number }) {
  const pending = new Map<string, AbortController>();
  const uncommitted = new Set<string>();
  const disabling = new Set<string>();
  const leases = new Map<string, { digest: string; controller: AbortController }>();
  let closed = false;
  function invalidate(key: string) {
    leases.get(key)?.controller.abort();
    leases.delete(key);
  }
  function encrypt(record: Stored, token: string) {
    const iv = randomBytes(nonceBytes);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    cipher.setAAD(aad(record));
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('hex');
  }
  async function register(r: Registration, previous: Stored | undefined, current: () => boolean): Promise<Result> {
    const key = keyOf(r);
    if (closed || disabling.has(key) || pending.has(key) || pending.size >= 4) return { kind: 'busy' };
    const controller = new AbortController();
    pending.set(key, controller);
    const active = () => !controller.signal.aborted && !closed && current();
    try {
      if ((await db.list()).some(row => row.mcpUrl !== endpoint)) return { kind: 'endpoint_mismatch' };
      if (!active()) return { kind: 'superseded' };
      const approved = await validate(r, controller.signal).catch(() => false);
      if (!active()) return { kind: 'superseded' };
      if (!approved) return { kind: 'credential_rejected' };
      const digest = hash(r.mcpToken);
      const record = storageRow.parse(previous ? { ...previous, digest } : { ...r, enabledAt: now(), revision: randomUUID(), digest, mcpUrl: endpoint });
      // Hide a new registration while its database write and link check are pending.
      // The exact revision predicate prevents undoing another registration on a race.
      if (!previous) uncommitted.add(key);
      let result: Awaited<ReturnType<typeof db.save>>;
      try {
        result = await db.save({ ...record, ciphertext: encrypt(record, r.mcpToken) }, previous?.digest ?? null);
      } catch (error) {
        if (!previous) await db.disable(r.account, r.peer, record.revision).catch(() => {});
        throw error;
      }
      if (!active()) {
        if (result === 'saved' && !previous) await db.disable(r.account, r.peer, record.revision);
        return { kind: 'superseded' };
      }
      if (result !== 'saved' && result !== 'unchanged') return { kind: result };
      if (result === 'saved' && !previous) {
        if (!await db.confirm(record.revision)) return { kind: 'superseded' };
        if (!active()) {
          await db.disable(r.account, r.peer, record.revision);
          return { kind: 'superseded' };
        }
      }
      if (leases.get(key)?.digest !== digest) invalidate(key);
      if (result === 'saved') return { kind: 'enabled', registration: view(record) };
      const existing = await db.get(r.account, r.peer);
      if (!active() || !existing || existing.digest !== digest || existing.botId !== r.botId || existing.serviceAccountId !== r.serviceAccountId) return { kind: 'superseded' };
      return { kind: 'enabled', registration: view(existing) };
    } finally {
      uncommitted.delete(key);
      if (pending.get(key) === controller) pending.delete(key);
    }
  }
  async function available() {
    const rows = await db.list();
    return rows.filter(row => !uncommitted.has(keyOf(row)) && !disabling.has(keyOf(row)));
  }
  async function lookup(r: RelayRoute) {
    if (closed || (uncommitted.has(keyOf(r)) || disabling.has(keyOf(r)))) return undefined;
    const found = await db.get(r.account, r.peer);
    if (!found || closed || (uncommitted.has(keyOf(r)) || disabling.has(keyOf(r))) || found.mcpUrl !== endpoint || found.revision !== r.revision || found.botId !== r.botId || found.enabledAt !== r.enabledAt) return undefined;
    return secretRow.parse(found);
  }
  return {
    async list() { return (await available()).map(view); },
    async routes() { return (await available()).filter(row => row.mcpUrl === endpoint).map(route); },
    enable: (r: Registration, current: () => boolean) => register(r, undefined, current),
    async rotate(r: Rotation): Promise<Result> {
      const existing = await db.get(r.account, r.peer);
      if (!existing) return { kind: 'not_found' };
      if (existing.mcpUrl !== endpoint) return { kind: 'endpoint_mismatch' };
      return register({ ...r, botId: existing.botId, serviceAccountId: existing.serviceAccountId }, existing, () => true);
    },
    async disable(target: Target) {
      const key = keyOf(target);
      pending.get(key)?.abort();
      invalidate(key);
      if (disabling.has(key)) throw new RelayStoreError('unavailable');
      disabling.add(key);
      try { return await db.disable(target.account, target.peer); }
      finally { disabling.delete(key); }
    },
    async credential(r: RelayRoute) {
      const found = await lookup(r);
      if (!found) return undefined;
      const data = Buffer.from(found.ciphertext, 'hex');
      const encryptedStart = nonceBytes + tagBytes;
      let token: string;
      try {
        const decipher = createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0, nonceBytes));
        decipher.setAAD(aad(found));
        decipher.setAuthTag(data.subarray(nonceBytes, encryptedStart));
        token = relayPat.parse(Buffer.concat([decipher.update(data.subarray(encryptedStart)), decipher.final()]).toString());
      } catch { throw new RelayStoreError('response'); }
      const key = keyOf(r);
      let lease = leases.get(key);
      if (lease?.digest !== found.digest) {
        invalidate(key);
        lease = { digest: found.digest, controller: new AbortController() };
        leases.set(key, lease);
      }
      const signal = lease.controller.signal;
      return { token, signal,
        async current() { return !signal.aborted && (await lookup(r))?.digest === found.digest && !signal.aborted; },
        async claim(claimKey: string) {
          if (signal.aborted) return undefined;
          const outcome = await db.claim(r.revision, found.digest, claimKey, signal);
          return outcome === 'claimed' ? true : outcome === 'duplicate' ? false : undefined;
        },
      };
    },
    close() {
      closed = true;
      for (const one of pending.values()) one.abort();
      for (const key of leases.keys()) invalidate(key);
    },
  };
}
export type RelayRegistrationControl = Pick<ReturnType<typeof makeRelayRegistration>, 'list' | 'enable' | 'rotate' | 'disable'>;
