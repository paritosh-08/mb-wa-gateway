-- Additive migration. Run as an install-time transaction before enabling relay.
-- None of the relay tables are in a PostgREST-exposed schema.
create schema wa_relay_private;
revoke all on schema wa_relay_private from public, anon, authenticated, service_role;
grant usage on schema wa_relay_private to service_role;

create table wa_relay_private.dms (
  account text not null check (account ~ '^[+][1-9][0-9]{7,14}$'),
  peer text not null check (peer ~ '^[+][1-9][0-9]{7,14}$' and peer <> account),
  bot_id uuid not null unique,
  service_account_id uuid not null unique,
  revision uuid not null unique,
  enabled_at bigint not null check (enabled_at >= 0),
  confirmed boolean not null default false,
  mcp_url text not null check (char_length(mcp_url) between 1 and 512),
  digest text not null unique check (digest ~ '^[a-f0-9]{64}$'),
  ciphertext text not null check (ciphertext ~ '^[a-f0-9]{156}$'),
  primary key (account, peer)
);
create table wa_relay_private.claims (
  key text primary key check (key ~ '^[a-f0-9]{64}$')
);
create table wa_relay_private.jobs (
  revision uuid primary key references wa_relay_private.dms(revision) on delete cascade,
  event_id text not null check (event_id ~ '^[0-9]{1,40}$' and event_id ~ '[1-9]'),
  address text not null check (address ~ '^[0-9]{1,30}@(lid|s[.]whatsapp[.]net)$'),
  created_at timestamptz not null default statement_timestamp()
);

alter table wa_relay_private.dms enable row level security;
alter table wa_relay_private.claims enable row level security;
alter table wa_relay_private.jobs enable row level security;
revoke all on all tables in schema wa_relay_private from public, anon, authenticated, service_role;
grant select, insert, update, delete on wa_relay_private.dms to service_role;
grant select, insert, delete on wa_relay_private.jobs to service_role;
grant select, insert on wa_relay_private.claims to service_role;

-- SECURITY INVOKER: functions never confer their owner's rights.
create function public.wa_relay_v1_version() returns int
language sql stable set search_path = '' as $$ select 1 $$;

create function public.wa_relay_v1_list() returns table (
  account text, peer text, "botId" uuid, "serviceAccountId" uuid, revision uuid, "enabledAt" bigint, digest text, "mcpUrl" text
) language sql stable set search_path = '' as $$
  select d.account, d.peer, d.bot_id, d.service_account_id, d.revision, d.enabled_at, d.digest, d.mcp_url
    from wa_relay_private.dms d where d.confirmed order by d.account, d.peer limit 257
$$;

create function public.wa_relay_v1_get(p_account text, p_peer text) returns table (
  account text, peer text, "botId" uuid, "serviceAccountId" uuid, revision uuid, "enabledAt" bigint,
  digest text, "mcpUrl" text, ciphertext text
) language sql stable set search_path = '' as $$
  select d.account, d.peer, d.bot_id, d.service_account_id, d.revision, d.enabled_at, d.digest, d.mcp_url, d.ciphertext
    from wa_relay_private.dms d where d.account = p_account and d.peer = p_peer and d.confirmed
$$;

create function public.wa_relay_v1_save(p_account text, p_peer text, p_bot uuid, p_service_account uuid,
  p_revision uuid, p_enabled_at bigint, p_digest text, p_ciphertext text, p_previous_digest text, p_mcp_url text)
returns text language plpgsql volatile set search_path = '' as $$
declare existing wa_relay_private.dms%rowtype;
begin
  -- Serializes capacity and uniqueness checks with other registrations. WA writes
  -- use a per-registration row lock and are not serialized across unrelated DMs.
  perform pg_catalog.pg_advisory_xact_lock(1845147967, 734282);
  delete from wa_relay_private.dms where not confirmed and enabled_at < extract(epoch from statement_timestamp() - interval '1 hour') * 1000;
  if exists (select 1 from wa_relay_private.dms where mcp_url <> p_mcp_url) then return 'endpoint_mismatch'; end if;
  select * into existing from wa_relay_private.dms where account = p_account and peer = p_peer for update;
  if found and not existing.confirmed then
    -- An interrupted prepare is never a live route. Replace it only after the next
    -- explicit enable has verified credentials again.
    if p_previous_digest is not null then return 'not_found'; end if;
    delete from wa_relay_private.dms where revision = existing.revision;
  elsif found then
    if existing.bot_id <> p_bot or existing.service_account_id <> p_service_account then return 'conflict'; end if;
    if p_previous_digest is not null and (existing.revision <> p_revision or existing.enabled_at <> p_enabled_at) then return 'superseded'; end if;
    if existing.digest = p_digest then return 'unchanged'; end if;
    if p_previous_digest is null then return 'conflict'; end if;
    if existing.digest <> p_previous_digest then return 'superseded'; end if;
    update wa_relay_private.dms set digest = p_digest, ciphertext = p_ciphertext where revision = p_revision;
    return 'saved';
  end if;
  if p_previous_digest is not null then return 'not_found'; end if;
  if (select count(*) from wa_relay_private.dms) >= 256 then return 'conflict'; end if;
  insert into wa_relay_private.dms (account, peer, bot_id, service_account_id, revision, enabled_at, digest, ciphertext, mcp_url)
  values (p_account, p_peer, p_bot, p_service_account, p_revision, p_enabled_at, p_digest, p_ciphertext, p_mcp_url);
  return 'saved';
exception when unique_violation then return 'conflict';
end
$$;

create function public.wa_relay_v1_confirm(p_revision uuid) returns boolean
language plpgsql volatile set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(1845147967, 734282);
  update wa_relay_private.dms set confirmed = true where revision = p_revision;
  return found;
end
$$;

create function public.wa_relay_v1_disable(p_account text, p_peer text, p_revision uuid) returns boolean
language plpgsql volatile set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(1845147967, 734282);
  delete from wa_relay_private.dms where account = p_account and peer = p_peer and (p_revision is null or revision = p_revision);
  return found;
end
$$;

create function public.wa_relay_v1_claim(p_revision uuid, p_digest text, p_key text) returns text
language plpgsql volatile set search_path = '' as $$
begin
  -- Checks the same lease used for the write; never claim for a revoked route.
  perform 1 from wa_relay_private.dms where revision = p_revision and digest = p_digest and confirmed for share;
  if not found then return 'inactive'; end if;
  insert into wa_relay_private.claims (key) values (p_key) on conflict do nothing;
  if found then return 'claimed'; end if;
  return 'duplicate';
end
$$;

create function public.wa_relay_v1_job(p_revision uuid) returns table ("eventId" text, address text, expired boolean)
language sql stable set search_path = '' as $$
  select j.event_id, j.address, j.created_at < statement_timestamp() - interval '10 minutes'
    from wa_relay_private.jobs j join wa_relay_private.dms d using (revision)
    where j.revision = p_revision and d.confirmed
$$;

create function public.wa_relay_v1_enqueue(p_revision uuid, p_event_id text, p_address text) returns boolean
language plpgsql volatile set search_path = '' as $$
begin
  perform 1 from wa_relay_private.dms where revision = p_revision and confirmed for share;
  if not found then return false; end if;
  insert into wa_relay_private.jobs (revision, event_id, address) values (p_revision, p_event_id, p_address) on conflict do nothing;
  return found;
end
$$;

create function public.wa_relay_v1_complete(p_revision uuid, p_event_id text) returns boolean
language plpgsql volatile set search_path = '' as $$
begin
  delete from wa_relay_private.jobs where revision = p_revision and event_id = p_event_id;
  return found;
end
$$;

-- Revoke default PUBLIC and Supabase role grants, within the migration transaction.
do $$
declare fn regprocedure;
begin
  for fn in select oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace and proname like 'wa\_relay\_v1\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', fn);
    execute format('grant execute on function %s to service_role', fn);
  end loop;
end
$$;
notify pgrst, 'reload schema';
