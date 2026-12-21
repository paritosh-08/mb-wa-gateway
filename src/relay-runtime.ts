import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { makeDmRelay } from './dm-relay.ts';
import { fileClaims } from './relay.ts';
import { makeRelayFeed } from './relay-feed.ts';
import { makeVisiblePostReader } from './relay-visible-posts.ts';
import { makePromptqlMcpAsk, makePromptqlMcpCall } from './promptql-relay-mcp.ts';
import { makeRelayArtifacts } from './relay-artifacts.ts';
import { openRelayState } from './relay-state.ts';
import { makeRelayRegistration, relayEncryptionKey } from './relay-registration.ts';
import type { Logger } from './boundary.ts';

const config = z.object({
  RELAY_CLAIMS_DIR: z.string().min(1).refine(isAbsolute), RELAY_DATA_ENCRYPTION_KEY: relayEncryptionKey,
  RELAY_MCP_URL: z.string().min(1), RELAY_GRAPHQL_URL: z.string().min(1), RELAY_PROJECT_ID: z.uuid(),
});

export function configuredRelay(env: NodeJS.ProcessEnv, log: Logger, network: {
  graphFetch?: Parameters<typeof makeVisiblePostReader>[1]; mcpFetch?: Parameters<typeof makePromptqlMcpCall>[1];
} = {}) {
  if (!Object.keys(config.shape).some(key => Boolean(env[key]))) return undefined;
  const parsed = config.safeParse(env);
  if (!parsed.success) throw new Error('Incomplete or invalid relay configuration');
  const settings = parsed.data;
  if (env.RELAY_DATA_ENCRYPTION_KEY === env.API_ACCESS_TOKEN || env.RELAY_DATA_ENCRYPTION_KEY === env.SUPABASE_SECRET_KEY) {
    throw new Error('Relay encryption requires its own key');
  }
  const authDir = resolve(env.WA_AUTH_DIR ?? '.wa-auth');
  const claimsDir = resolve(settings.RELAY_CLAIMS_DIR);
  const within = (base: string, path: string) => {
    const rel = relative(base, path);
    return rel === '' || (!rel.startsWith('../') && rel !== '..' && !isAbsolute(rel));
  };
  if (within(authDir, claimsDir) || within(claimsDir, authDir)) throw new Error('Relay state requires a separate private directory');
  const endpoint = settings.RELAY_MCP_URL;
  const makeReader = (token: string) => makeVisiblePostReader({ endpoint: settings.RELAY_GRAPHQL_URL, projectId: settings.RELAY_PROJECT_ID, token }, network.graphFetch);
  // Validate both trusted endpoints at startup, even before the first registration.
  makeReader('configuration-check');
  makePromptqlMcpAsk({ endpoint, token: 'configuration-check' });
  const registry = makeRelayRegistration(claimsDir, settings.RELAY_DATA_ENCRYPTION_KEY, {
    async validate(registration, signal) {
      if (registration.mcpToken === env.API_ACCESS_TOKEN || registration.mcpToken === env.SUPABASE_SECRET_KEY) return false;
      const reader = makeReader(registration.mcpToken);
      return await reader.verifiesServiceAccount(registration.serviceAccountId, signal) && await reader.isPrivate(registration.botId, signal);
    },
  });
  const claim = fileClaims(claimsDir);
  const state = openRelayState(claimsDir);
  const feed = makeRelayFeed({ bindings: registry.routes, claim, log, state,
    transports(route) {
      const credential = registry.credential(route);
      if (!credential) return undefined;
      const { token, signal } = credential;
      return { signal, reader: makeReader(token), render: makeRelayArtifacts(makePromptqlMcpCall({ endpoint, token }, network.mcpFetch)) };
    },
  });
  const ingress = makeDmRelay({ readBindings: registry.routes, claim,
    async ask(route, text, signal, authorized) {
      const credential = registry.credential(route);
      if (!credential) return { kind: 'rejected' };
      const deadline = AbortSignal.any([signal, credential.signal]);
      return makePromptqlMcpAsk({ endpoint, token: credential.token }, network.mcpFetch)({ botId: route.botId, text }, deadline,
        async () => !deadline.aborted && await authorized() && !deadline.aborted);
    },
  });
  return { feed, ingress, registrations: registry, close() { registry.close(); state.close(); } };
}
export type ConfiguredRelay = NonNullable<ReturnType<typeof configuredRelay>>;
