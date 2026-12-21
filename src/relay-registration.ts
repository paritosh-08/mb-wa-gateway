import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { botId, relayTarget } from './dm-relay.ts';
import { relayPhone } from './relay-address.ts';
import type { RelayRoute } from './dm-relay.ts';
import { openPrivateRelayDatabase } from './relay-state.ts';

export const relayPat = z.string().regex(/^pql_ut_[A-Za-z0-9_-]{43}$/);
export const relayRegistration = z.strictObject({ account: relayPhone, peer: relayPhone,
  botId, serviceAccountId: botId, mcpToken: relayPat }).refine(({ account, peer }) => account !== peer);
export const relayRotation = z.strictObject({ account: relayPhone, peer: relayPhone, mcpToken: relayPat }).refine(({ account, peer }) => account !== peer);
export const relayEncryptionKey = z.string().regex(/^[a-fA-F0-9]{64}$/).transform(value => Buffer.from(value, 'hex'));
export const relayRegistrationView = z.object({ account: relayPhone, peer: relayPhone, botId, serviceAccountId: botId,
  tokenFingerprint: z.string().regex(/^[a-f0-9]{12}$/), enabledAt: z.number().int().nonnegative() });
const stored = relayRegistrationView.omit({ tokenFingerprint: true }).extend({ revision: botId, digest: z.string().regex(/^[a-f0-9]{64}$/) });
const nonceBytes = 12;
const tagBytes = 16;
const credentialBytes = nonceBytes + tagBytes + 50;
const secret = stored.extend({ credential: z.instanceof(Uint8Array).refine(data => data.length === credentialBytes) });
type Target = z.infer<typeof relayTarget>;
type Registration = z.infer<typeof relayRegistration>;
type Rotation = z.infer<typeof relayRotation>;
type Stored = z.infer<typeof stored>;
type View = z.infer<typeof relayRegistrationView>;
type Result = { kind: 'enabled'; registration: View } | { kind: 'credential_rejected' | 'conflict' | 'busy' | 'superseded' | 'not_found' };
const maxRegistrations = 256;
const routeFields = 'account, peer, botId, serviceAccountId, revision, enabledAt, digest';
const keyOf = (target: Target) => JSON.stringify([target.account, target.peer]);
const aad = (r: Stored) => Buffer.from(JSON.stringify(['mb-wa-relay-credential-v1', r.account, r.peer, r.botId, r.serviceAccountId, r.revision, r.enabledAt, r.digest]));
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const view = (r: Stored): View => relayRegistrationView.parse({ ...r, tokenFingerprint: r.digest.slice(0, 12) });
const route = (r: Stored): RelayRoute => Object.freeze({ account: r.account, peer: r.peer, botId: r.botId, revision: r.revision, enabledAt: r.enabledAt });

export function makeRelayRegistration(dir: string, encryptionKey: Buffer, {
  validate, now = Date.now,
}: { validate: (r: Registration, signal: AbortSignal) => Promise<boolean>; now?: () => number }) {
  const db = openPrivateRelayDatabase(dir);
  db.exec(`CREATE TABLE IF NOT EXISTS relay_dm_phones (
    account TEXT NOT NULL, peer TEXT NOT NULL, botId TEXT NOT NULL UNIQUE, serviceAccountId TEXT NOT NULL UNIQUE,
    revision TEXT NOT NULL, enabledAt INTEGER NOT NULL, digest TEXT NOT NULL UNIQUE, credential BLOB NOT NULL,
    PRIMARY KEY (account, peer));`);
  const list = db.query(`SELECT ${routeFields} FROM relay_dm_phones ORDER BY account, peer`);
  const rows = z.array(stored).max(maxRegistrations);
  const registered = () => rows.parse(list.all());
  const get = db.query(`SELECT ${routeFields} FROM relay_dm_phones WHERE account=?1 AND peer=?2`);
  const other = db.query(`SELECT account,peer FROM relay_dm_phones WHERE botId=?1 OR serviceAccountId=?2 OR digest=?3`);
  const readSecret = db.query(`SELECT ${routeFields}, credential FROM relay_dm_phones WHERE account=?1 AND peer=?2 AND revision=?3`);
  const write = db.query(`INSERT INTO relay_dm_phones (${routeFields}, credential) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
    ON CONFLICT(account,peer) DO UPDATE SET botId=excluded.botId,serviceAccountId=excluded.serviceAccountId,
    revision=excluded.revision,enabledAt=excluded.enabledAt,digest=excluded.digest,credential=excluded.credential`);
  const erase = db.query('DELETE FROM relay_dm_phones WHERE account=?1 AND peer=?2');
  const pending = new Map<string, AbortController>();
  const leases = new Map<string, { digest: string; controller: AbortController }>();
  function invalidate(key: string) {
    leases.get(key)?.controller.abort();
    leases.delete(key);
  }
  function encrypt(record: Stored, token: string) {
    const iv = randomBytes(nonceBytes);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    cipher.setAAD(aad(record));
    const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  }
  const upsert = db.transaction((r: Registration, digest: string, rotating: boolean): Result => {
    const existing = stored.safeParse(get.get(r.account, r.peer)).data;
    if (existing?.digest === digest && existing.botId === r.botId && existing.serviceAccountId === r.serviceAccountId) return { kind: 'enabled', registration: view(existing) };
    if (rotating && !existing) return { kind: 'not_found' };
    if ((!rotating && existing) || (!existing && registered().length >= maxRegistrations) || other.all(r.botId, r.serviceAccountId, digest).some(item => {
      const parsed = relayTarget.safeParse(item);
      return !parsed.success || keyOf(parsed.data) !== keyOf(r);
    })) return { kind: 'conflict' };
    const record = stored.parse(existing && rotating ? { ...existing, digest } : { ...r, enabledAt: now(), revision: randomUUID(), digest });
    write.run(record.account, record.peer, record.botId, record.serviceAccountId, record.revision, record.enabledAt, record.digest, encrypt(record, r.mcpToken));
    return { kind: 'enabled', registration: view(record) };
  });
  async function register(r: Registration, rotating: boolean, current: () => boolean): Promise<Result> {
    const key = keyOf(r);
    if (pending.has(key) || pending.size >= 4) return { kind: 'busy' };
    const controller = new AbortController();
    pending.set(key, controller);
    try {
      const approved = await validate(r, controller.signal).catch(() => false);
      if (controller.signal.aborted || !current()) return { kind: 'superseded' };
      if (!approved) return { kind: 'credential_rejected' };
      const digest = hash(r.mcpToken);
      const result = upsert(r, digest, rotating);
      if (result.kind === 'enabled' && leases.get(key)?.digest !== digest) invalidate(key);
      return result;
    } finally { if (pending.get(key) === controller) pending.delete(key); }
  }
  return {
    list: () => registered().map(view),
    routes: () => registered().map(route),
    enable: (r: Registration, current: () => boolean) => register(r, false, current),
    async rotate(r: Rotation): Promise<Result> {
      const existing = stored.safeParse(get.get(r.account, r.peer)).data;
      if (!existing) return { kind: 'not_found' };
      return register({ ...r, botId: existing.botId, serviceAccountId: existing.serviceAccountId }, true, () => true);
    },
    disable(target: Target) {
      const key = keyOf(target);
      pending.get(key)?.abort();
      pending.delete(key);
      const disabled = erase.run(target.account, target.peer).changes > 0;
      invalidate(key);
      return disabled;
    },
    credential(r: RelayRoute) {
      try {
        const found = secret.safeParse(readSecret.get(r.account, r.peer, r.revision)).data;
        if (!found || found.botId !== r.botId || found.enabledAt !== r.enabledAt) return undefined;
        const data = found.credential;
        const encryptedStart = nonceBytes + tagBytes;
        const decipher = createDecipheriv('aes-256-gcm', encryptionKey, data.subarray(0, nonceBytes));
        decipher.setAAD(aad(found));
        decipher.setAuthTag(data.subarray(nonceBytes, encryptedStart));
        const token = relayPat.safeParse(Buffer.concat([decipher.update(data.subarray(encryptedStart)), decipher.final()]).toString()).data;
        if (!token) return undefined;
        const key = keyOf(r);
        let lease = leases.get(key);
        if (lease?.digest !== found.digest) {
          invalidate(key);
          lease = { digest: found.digest, controller: new AbortController() };
          leases.set(key, lease);
        }
        return { token, signal: lease.controller.signal };
      } catch { return undefined; }
    },
    close() {
      for (const one of pending.values()) one.abort();
      for (const key of leases.keys()) invalidate(key);
      db.close();
    },
  };
}
export type RelayRegistrationControl = Pick<ReturnType<typeof makeRelayRegistration>, 'list' | 'enable' | 'rotate' | 'disable'>;
