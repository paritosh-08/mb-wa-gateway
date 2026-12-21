import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { z } from 'zod';
import { makeDmRelay, relayBindings } from './dm-relay.ts';
import { fileClaims } from './relay.ts';
import { makeRelayFeed } from './relay-feed.ts';
import { makeVisiblePostReader } from './relay-visible-posts.ts';
import { makePromptqlMcpAsk, makePromptqlMcpCall } from './promptql-relay-mcp.ts';
import { makeRelayArtifacts } from './relay-artifacts.ts';
import { openRelayState } from './relay-state.ts';
import type { Logger } from './boundary.ts';

const absolute = z.string().min(1).refine(isAbsolute);
const config = z.object({
  RELAY_BINDINGS_FILE: absolute, RELAY_CLAIMS_DIR: absolute,
  RELAY_MCP_URL: z.string().min(1), RELAY_GRAPHQL_URL: z.string().min(1),
  RELAY_PROJECT_ID: z.uuid(), RELAY_MCP_PAT: z.string().min(1),
});
const limit = 64 * 1024;
export function readRelayBindings(path: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > limit || (st.mode & 0o022) || (process.getuid && ![0, process.getuid()].includes(st.uid))) return [];
    const bytes = Buffer.alloc(st.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (!n) break;
      used += n;
    }
    if (used !== st.size) return [];
    const result = relayBindings.safeParse(JSON.parse(bytes.subarray(0, used).toString('utf8')));
    return result.success ? result.data : [];
  } catch { return []; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function configuredRelay(env: NodeJS.ProcessEnv, log: Logger) {
  const flag = z.enum(['0', '1']).default('0').safeParse(env.RELAY_ENABLED);
  if (!flag.success) throw new Error('RELAY_ENABLED must be 0 or 1');
  if (flag.data === '0') return undefined;
  const parsed = config.safeParse(env);
  if (!parsed.success || parsed.data.RELAY_MCP_PAT === env.API_ACCESS_TOKEN || parsed.data.RELAY_MCP_PAT === env.SUPABASE_SECRET_KEY) {
    throw new Error('Invalid relay configuration or reused relay PAT');
  }
  const settings = parsed.data;
  const authDir = resolve(env.WA_AUTH_DIR ?? '.wa-auth');
  const claimsDir = resolve(settings.RELAY_CLAIMS_DIR);
  const within = (base: string, path: string) => {
    const rel = relative(base, path);
    return rel === '' || (!rel.startsWith('../') && rel !== '..' && !isAbsolute(rel));
  };
  if (within(authDir, claimsDir) || within(claimsDir, authDir)) throw new Error('Relay claims require a separate private directory');
  const endpoint = settings.RELAY_MCP_URL;
  const token = settings.RELAY_MCP_PAT;
  const bindings = () => readRelayBindings(settings.RELAY_BINDINGS_FILE);
  const claim = fileClaims(settings.RELAY_CLAIMS_DIR);
  const ask = makePromptqlMcpAsk({ endpoint, token });
  const feed = makeRelayFeed({ bindings, claim, log, state: openRelayState(settings.RELAY_CLAIMS_DIR),
    reader: makeVisiblePostReader({ endpoint: settings.RELAY_GRAPHQL_URL, projectId: settings.RELAY_PROJECT_ID, token }),
    render: makeRelayArtifacts(makePromptqlMcpCall({ endpoint, token })),
  });
  return { feed, ingress: makeDmRelay({ readBindings: bindings, claim, ask: (route, text, signal, authorized) => ask({ botId: route.botId, text }, signal, authorized) }) };
}
export type ConfiguredRelay = NonNullable<ReturnType<typeof configuredRelay>>;
