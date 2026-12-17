-- Baseline for a new, empty MediBuddy WhatsApp gateway test database.
-- Do not re-run over a database that already has the gateway schema.

-- Recorded WhatsApp text messages and write permissions.
create table public.wa_messages (
  chat_id text not null,
  message_id text not null,
  chat_type text not null check (chat_type in ('dm', 'group')),
  sender_id text,
  sender_name text,
  from_me boolean not null,
  sent_at timestamptz not null,
  text text not null,
  source text not null check (source in ('live', 'history', 'on_demand')),
  recorded_at timestamptz not null default now(),
  primary key (chat_id, message_id)
);

create index wa_messages_chat_sent_idx on public.wa_messages (chat_id, sent_at, message_id);

alter table public.wa_messages enable row level security;
revoke all on table public.wa_messages from public, anon, authenticated, service_role;
grant select, insert on table public.wa_messages to service_role;
-- No public/authenticated read policies. Enba's claim is not implemented in slice 1.

-- One current metadata row per WhatsApp group, independent of text message history.
create table public.wa_groups (
  chat_id text primary key check (chat_id ~ '^[^@[:space:]]+@g[.]us$'),
  name text not null check (length(name) > 0),
  description text,
  updated_at timestamptz not null default now()
);

alter table public.wa_groups enable row level security;
revoke all on table public.wa_groups from public, anon, authenticated, service_role;
grant select, insert, update on table public.wa_groups to service_role;
-- No public/authenticated policies. The service role alone maintains current metadata.

-- One optional peer display name per recorded direct chat; no contact directory.
create table public.wa_dm_names (
  chat_id text primary key check (chat_id ~ '^[^@[:space:]]+@(s[.]whatsapp[.]net|lid|hosted|hosted[.]lid|c[.]us)$'),
  display_name text not null check (char_length(display_name) between 1 and 256),
  name_source text not null check (name_source in ('push_name', 'profile', 'conversation')),
  updated_at timestamptz not null default now()
);

alter table public.wa_dm_names enable row level security;
revoke all on table public.wa_dm_names from public, anon, authenticated, service_role;
grant select, insert, update on table public.wa_dm_names to service_role;

-- Keep reconnect lookups bounded to IDs already captured by the recorder.
create index wa_messages_dm_chat_idx on public.wa_messages (chat_id) where chat_type = 'dm';
create view public.wa_recorded_dm_ids with (security_invoker = true) as
select d.chat_id, n.display_name, n.name_source
from (select distinct chat_id from public.wa_messages where chat_type = 'dm') d
left join public.wa_dm_names n using (chat_id);
revoke all on table public.wa_recorded_dm_ids from public, anon, authenticated, service_role;
grant select on table public.wa_recorded_dm_ids to service_role;
