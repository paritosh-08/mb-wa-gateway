export function databaseConfig(env) {
  let url;
  try { url = new URL(env.SUPABASE_URL); }
  catch { throw new Error('Set SUPABASE_URL in .env.'); }
  const local = url.origin === 'http://supabase:54321';
  const project = url.protocol === 'https:' && /^[a-z0-9]+\.supabase\.co$/.test(url.hostname) && !url.port;
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' || (!local && !project)) {
    throw new Error('SUPABASE_URL must be http://supabase:54321 for Docker dev or an HTTPS Supabase project origin.');
  }
  const key = env.SUPABASE_SECRET_KEY;
  if (!/^sb_secret_[A-Za-z0-9_-]+$/.test(key ?? '')) throw new Error('Set SUPABASE_SECRET_KEY to the backend secret key (sb_secret_…) in .env.');
  return { url: url.href, key, hosted: !local };
}
