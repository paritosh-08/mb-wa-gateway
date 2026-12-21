import { z } from 'zod';
import { secretRow } from '../src/relay-state.ts';
import type { RelayFetch } from '../src/relay-state.ts';
import type { RelayState } from '../src/relay-state.ts';

export const fixtureMcpUrl = 'https://data.prompt.ql.app/promptql/mcp-server/mcp?project-name=fixture';
export const fixtureDb = { SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_fixture_only' };
export function memoryRelayState(): RelayState {
  const jobs = new Map<string, { eventId: string; address: string; expired: boolean }>();
  return {
    async job(rev) { return jobs.get(rev); },
    async enqueue(rev, eventId, address) {
      if (jobs.has(rev)) return false;
      jobs.set(rev, { eventId, address, expired: false });
      return true;
    },
    async complete(rev, cursor) { return jobs.get(rev)?.eventId === cursor && jobs.delete(rev); },
  };
}

export function fakeRelayDb() {
  const rows = new Map<string, z.infer<typeof secretRow>>();
  const confirmed = new Set<string>();
  const claims = new Set<string>();
  const state = memoryRelayState();
  const outage = new Set<string>();
  const request = z.record(z.string(), z.unknown());
  const lookup = z.object({ p_account: z.string(), p_peer: z.string() });
  const oneString = z.string();
  const secretRows = () => [...rows.values()];
  const databaseFetch: RelayFetch = async (url, req) => {
    if (req.method !== 'POST' || new Headers(req.headers).get('apikey') !== fixtureDb.SUPABASE_SECRET_KEY || req.redirect !== 'error') throw new Error('Bad fixture boundary');
    const input = request.parse(JSON.parse(String(req.body)));
    const key = () => { const row = lookup.parse(input); return `${row.p_account}/${row.p_peer}`; };
    const call = url.pathname.split('/').at(-1)?.replace(/^wa_relay_v1_/, '') ?? '';
    if (outage.has(call)) return new Response(null, { status: 503 });
    switch (call) {
      case 'version': return Response.json(1);
      case 'list': return Response.json(secretRows().filter(row => confirmed.has(row.revision)).map(({ ciphertext: _ignored, ...row }) => row).sort((a, b) => a.peer.localeCompare(b.peer)));
      case 'get': { const row = rows.get(key()); return Response.json(row && confirmed.has(row.revision) ? [row] : []); }
      case 'save': {
        if (secretRows().some(row => row.mcpUrl !== input.p_mcp_url)) return Response.json('endpoint_mismatch');
        const row = secretRow.parse({ account: input.p_account, peer: input.p_peer, botId: input.p_bot, serviceAccountId: input.p_service_account,
          revision: input.p_revision, enabledAt: input.p_enabled_at, mcpUrl: input.p_mcp_url, digest: input.p_digest, ciphertext: input.p_ciphertext });
        const existing = rows.get(key());
        const old = existing && confirmed.has(existing.revision) ? existing : undefined;
        const prev = z.string().nullable().parse(input.p_previous_digest);
        if (old?.digest === row.digest && old.botId === row.botId && old.serviceAccountId === row.serviceAccountId) return Response.json('unchanged');
        if (old && (!prev || old.botId !== row.botId || old.serviceAccountId !== row.serviceAccountId)) return Response.json('conflict');
        if (prev && !old) return Response.json('not_found');
        if (old && (old.digest !== prev || old.revision !== row.revision)) return Response.json('superseded');
        if (secretRows().some(r => r !== old && (r.botId === row.botId || r.serviceAccountId === row.serviceAccountId || r.digest === row.digest))) return Response.json('conflict');
        rows.set(key(), row);
        return Response.json('saved');
      }
      case 'confirm': {
        const rev = oneString.parse(input.p_revision);
        if (!secretRows().some(row => row.revision === rev)) return Response.json(false);
        confirmed.add(rev);
        return Response.json(true);
      }
      case 'disable': {
        const old = rows.get(key());
        return Response.json(Boolean(old && (!input.p_revision || input.p_revision === old.revision) && rows.delete(key())));
      }
      case 'claim': {
        if (!secretRows().some(r => r.revision === input.p_revision && confirmed.has(r.revision) && r.digest === input.p_digest)) return Response.json('inactive');
        const k = oneString.parse(input.p_key);
        if (claims.has(k)) return Response.json('duplicate');
        claims.add(k);
        return Response.json('claimed');
      }
      case 'job': {
        const one = await state.job(oneString.parse(input.p_revision));
        return Response.json(one ? [one] : []);
      }
      case 'enqueue': return Response.json(await state.enqueue(oneString.parse(input.p_revision), oneString.parse(input.p_event_id), oneString.parse(input.p_address)));
      case 'complete': return Response.json(await state.complete(oneString.parse(input.p_revision), oneString.parse(input.p_event_id)));
      default: throw new Error(`Unexpected fixture RPC: ${call}`);
    }
  };
  return { databaseFetch, secretRows, outage };
}
