import { z } from 'zod';
import { logLevel } from './boundary.ts';

const supabaseUrl = z.url().transform(value => new URL(value));
const supabaseKey = z.string().regex(/^sb_secret_[A-Za-z0-9_-]+$/);
export function databaseConfig(env: NodeJS.ProcessEnv) {
  const result = supabaseUrl.safeParse(env.SUPABASE_URL);
  if (!result.success) throw new Error('Set SUPABASE_URL in .env.');
  const url = result.data;
  const local = url.origin === 'http://supabase:54321';
  const project = url.protocol === 'https:' && /^[a-z0-9]+\.supabase\.co$/.test(url.hostname) && !url.port;
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || (!local && !project)) {
    throw new Error('SUPABASE_URL must be http://supabase:54321 for Docker dev or an HTTPS Supabase project origin.');
  }
  const key = supabaseKey.safeParse(env.SUPABASE_SECRET_KEY);
  if (!key.success) throw new Error('Set SUPABASE_SECRET_KEY to the backend secret key (sb_secret_…) in .env.');
  return { url: url.href, key: key.data, hosted: !local };
}

const tcpPort = z.coerce.number().int().min(1).max(65_535);
const logSetting = z.union([logLevel, z.literal('silent')]);
const runtimeEnv = z.object({
  BIND_HOST: z.string().default('127.0.0.1'),
  WA_AUTH_DIR: z.string().default('.wa-auth'),
  SERVE_ADMIN_UI: z.enum(['0', '1']).default('0').transform(value => value === '1'),
});
export function runtimeConfig(env: NodeJS.ProcessEnv) {
  const port = tcpPort.safeParse(env.PORT ?? 3000);
  if (!port.success) throw new Error('Set PORT to a TCP port between 1 and 65535.');
  const advertisedPort = tcpPort.safeParse(env.ADMIN_HTTP_PORT ?? port.data);
  if (!advertisedPort.success) throw new Error('Invalid admin port.');
  const level = logSetting.safeParse(env.LOG_LEVEL || 'info');
  if (!level.success) throw new Error('Set LOG_LEVEL to debug, info, warn, error or silent.');
  const { BIND_HOST: host, WA_AUTH_DIR: authDir, SERVE_ADMIN_UI: serveAdminUi } = runtimeEnv.parse(env);
  return { port: port.data, advertisedPort: advertisedPort.data, host, authDir, serveAdminUi, logLevel: level.data };
}
