#!/bin/sh
set -eu
umask 077

uri=${SUPABASE_DB_URL:-}
case "$uri" in
  postgres://*|postgresql://*) ;;
  *) echo 'Set SUPABASE_DB_URL in .env to the PostgreSQL URI from Supabase Connect → Session pooler.' >&2; exit 1 ;;
esac
case "$uri" in
  *\?*)
    case ${uri#*\?} in
      sslmode=require|sslmode=verify-ca|sslmode=verify-full) ;;
      *) echo 'Use the PostgreSQL URI without query parameters, or with sslmode=require, verify-ca or verify-full only.' >&2; exit 1 ;;
    esac ;;
esac

export PGSSLMODE=require PGCONNECT_TIMEOUT=10
err=$(mktemp)
trap 'rm -f "$err"' EXIT
# Keep the connection string and server diagnostics out of command output.
# A single transaction rolls back all migrations on any error.
if psql -X -w -q -d "$uri" --single-transaction -v ON_ERROR_STOP=1 -v VERBOSITY=sqlstate -f - > /dev/null 2>"$err" <<'SQL'
select pg_advisory_xact_lock(1845147967, 734281);
do $preflight$
begin
  if to_regclass('public.wa_messages') is not null or to_regclass('public.wa_groups') is not null or
     to_regclass('public.wa_dm_names') is not null or to_regclass('public.wa_recorded_dm_ids') is not null then
    raise exception using errcode = 'P4210', message = 'Gateway schema already present';
  end if;
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null or
     not exists (select 1 from pg_roles where rolname = 'service_role') then
    raise exception using errcode = 'P4211', message = 'Database is missing the Supabase catalog';
  end if;
  if exists (select 1 from storage.buckets where id = 'wa-media') then
    raise exception using errcode = 'P4210', message = 'Gateway bucket already present';
  end if;
end
$preflight$;
\i /migrations/20261216000400_wa_gateway_baseline.sql
\i /migrations/20261216000500_wa_private_media.sql
\i /migrations/20261221000100_wa_relay.sql
\i /migrations/20261222000100_wa_message_annotations.sql
notify pgrst, 'reload schema';
SQL
then
  echo 'Applied the gateway migrations.'
else
  code=$?
  if [ "$code" -eq 2 ]; then
    echo 'Could not connect to Postgres. Check the Session pooler URI, database password, and network/TLS settings.' >&2
  elif grep -Eq '(ERROR|FATAL):[[:space:]]+P4210([[:space:]]|$)' "$err"; then
    echo 'Gateway objects already exist. No changes were made; this command is for a fresh gateway schema.' >&2
  elif grep -Eq '(ERROR|FATAL):[[:space:]]+P4211([[:space:]]|$)' "$err"; then
    echo 'Target does not have the Supabase Storage schema/roles. No changes were made.' >&2
  else
    state=$(sed -nE 's/.*(ERROR|FATAL):[[:space:]]+([A-Z0-9]{5})([[:space:]]|$).*/\2/p' "$err" | head -n 1)
    printf 'Migration did not confirm success%s. Check privileges and the target schema before retrying.\n' "${state:+ (SQLSTATE $state)}" >&2
  fi
  exit "$code"
fi
