import { z } from 'zod';
import { makeDmRelay } from './dm-relay.ts';
import { makeRelayFeed } from './relay-feed.ts';
import { makePromptqlMcpAsk, makePromptqlMcpCall, makePromptqlMcpRead } from './promptql-relay-mcp.ts';
import { makeRelayArtifacts } from './relay-artifacts.ts';
import { makeRelayDatabase } from './relay-state.ts';
import type { RelayFetch } from './relay-state.ts';
import { databaseConfig } from './config.ts';
import { makeRelayRegistration, relayEncryptionKey } from './relay-registration.ts';
import { relayMcpUrl } from './relay-config.ts';
import type { Logger } from './boundary.ts';

const config = z.object({
  RELAY_DATA_ENCRYPTION_KEY: relayEncryptionKey,
  RELAY_MCP_URL: relayMcpUrl,
});

export function configuredRelay(env: NodeJS.ProcessEnv, log: Logger, network: {
  databaseFetch?: RelayFetch; mcpFetch?: Parameters<typeof makePromptqlMcpCall>[1];
} = {}) {
  if (!Object.keys(config.shape).some(key => Boolean(env[key]))) return undefined;
  const parsed = config.safeParse(env);
  if (!parsed.success) throw new Error('Incomplete or invalid relay configuration');
  const settings = parsed.data;
  if (env.RELAY_DATA_ENCRYPTION_KEY === env.API_ACCESS_TOKEN || env.RELAY_DATA_ENCRYPTION_KEY === env.SUPABASE_SECRET_KEY) {
    throw new Error('Relay encryption requires its own key');
  }
  const db = makeRelayDatabase(databaseConfig(env), network.databaseFetch);
  const endpoint = settings.RELAY_MCP_URL;
  const callAs = (token: string) => makePromptqlMcpCall({ endpoint, token }, network.mcpFetch);
  const registry = makeRelayRegistration(db, settings.RELAY_DATA_ENCRYPTION_KEY, {
    endpoint,
    async validate(registration, signal) {
      if (registration.mcpToken === env.API_ACCESS_TOKEN || registration.mcpToken === env.SUPABASE_SECRET_KEY) return false;
      return makePromptqlMcpRead(callAs(registration.mcpToken)).canRead(registration.botId, signal);
    },
  });
  const feed = makeRelayFeed({ bindings: registry.routes, log, state: db,
    async transports(route) {
      const credential = await registry.credential(route);
      if (!credential) return undefined;
      const { token, signal, current, claim } = credential;
      const call = callAs(token);
      return { signal, current, claim, wait: makePromptqlMcpRead(call).wait, render: makeRelayArtifacts(call, route.botId, log) };
    },
  });
  const ingress = makeDmRelay({ readBindings: registry.routes, log,
    async claim(key, route) { return (await registry.credential(route))?.claim(key); },
    async ask(route, question, signal, authorized) {
      const credential = await registry.credential(route);
      if (!credential) return { kind: 'rejected' };
      const deadline = AbortSignal.any([signal, credential.signal]);
      return makePromptqlMcpAsk({ endpoint, token: credential.token }, network.mcpFetch, log)({ botId: route.botId, ...question }, deadline,
        async () => !deadline.aborted && await authorized() && await credential.current() && !deadline.aborted);
    },
  });
  return { feed, ingress, registrations: registry, async ready() {
    let rows: Awaited<ReturnType<typeof db.list>>;
    try { await db.ready(); rows = await db.list(); }
    catch { throw new Error('Relay storage could not be verified. Apply the relay migration at install time and check Supabase access.'); }
    if (rows.some(row => row.mcpUrl !== endpoint)) throw new Error('RELAY_MCP_URL does not match existing DM registrations. Restore the original URL before startup.');
  }, close: registry.close };
}
export type ConfiguredRelay = NonNullable<ReturnType<typeof configuredRelay>>;
