import { Database } from 'bun:sqlite';
import { mkdirSync, lstatSync, openSync, closeSync, constants } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { botId, eventId, relayQuote } from './dm-relay.ts';
import type { RelayQuote } from './dm-relay.ts';
import { relayAddress } from './relay-address.ts';
const observedAddress = z.object({ address: relayAddress });

const floorValue = z.union([eventId, z.literal('0')]);
const savedFloor = z.object({ floor: floorValue });
const storedQuote = z.object({ value: z.string().max(64_000) });
export type RelayState = ReturnType<typeof openRelayState>;
export function openPrivateRelayDatabase(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new Error('Relay state directory must be private');
  const path = join(dir, 'relay.sqlite3');
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  closeSync(fd);
  const db = new Database(path, { create: false, strict: true });
  db.exec('PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
  return db;
}

export function openRelayState(dir: string) {
  const db = openPrivateRelayDatabase(dir);
  db.exec(`CREATE TABLE IF NOT EXISTS relay_floors (scope TEXT PRIMARY KEY, floor TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS relay_addresses (scope TEXT PRIMARY KEY, address TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS relay_quotes (scope TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(scope,id));`);
  const get = db.query('SELECT floor FROM relay_floors WHERE scope=?1');
  const put = db.query('INSERT INTO relay_floors(scope,floor) VALUES(?1,?2) ON CONFLICT(scope) DO UPDATE SET floor=excluded.floor');
  const getAddress = db.query('SELECT address FROM relay_addresses WHERE scope=?1');
  const putAddress = db.query('INSERT INTO relay_addresses(scope,address) VALUES(?1,?2) ON CONFLICT(scope) DO UPDATE SET address=excluded.address');
  const getQuote = db.query('SELECT value FROM relay_quotes WHERE scope=?1 AND id=?2 AND created>=?3');
  const addQuote = db.query('INSERT OR IGNORE INTO relay_quotes(scope,id,value,created) VALUES(?1,?2,?3,?4)');
  const cleanOld = db.query('DELETE FROM relay_quotes WHERE created<?1');
  const trim = db.query('DELETE FROM relay_quotes WHERE scope=?1 AND rowid NOT IN (SELECT rowid FROM relay_quotes WHERE scope=?1 ORDER BY created DESC,rowid DESC LIMIT 128)');
  const quoteAge = 24 * 60 * 60_000;
  const updateQuote = db.transaction((scope: string, id: string, quote: RelayQuote) => {
    const now = Date.now();
    addQuote.run(scope, botId.parse(id), JSON.stringify(relayQuote.parse(quote)), now);
    trim.run(scope);
  });
  return {
    floor: (scope: string) => savedFloor.safeParse(get.get(scope)).data?.floor,
    putFloor: (scope: string, floor: string) => { put.run(scope, floorValue.parse(floor)); },
    address: (scope: string) => observedAddress.safeParse(getAddress.get(scope)).data?.address,
    putAddress: (scope: string, address: string) => { putAddress.run(scope, relayAddress.parse(address)); },
    quote(scope: string, id: string) {
      const value = storedQuote.safeParse(getQuote.get(scope, botId.parse(id), Date.now() - quoteAge)).data?.value;
      return value === undefined ? undefined : relayQuote.safeParse(JSON.parse(value)).data;
    },
    putQuote: updateQuote,
    prune(scopes: string[]) {
      cleanOld.run(Date.now() - quoteAge);
      // Values are bound; no addresses or identifiers go into SQL strings.
      const active = JSON.stringify(scopes);
      db.query('DELETE FROM relay_quotes WHERE scope NOT IN (SELECT value FROM json_each(?1))').run(active);
      db.query('DELETE FROM relay_addresses WHERE scope NOT IN (SELECT value FROM json_each(?1))').run(active);
      db.query('DELETE FROM relay_floors WHERE scope NOT IN (SELECT value FROM json_each(?1))').run(active);
    },
    close: () => db.close(),
  };
}
