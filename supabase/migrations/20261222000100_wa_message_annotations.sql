-- Additive migration. Adds a JSONB annotations column on public.wa_messages
-- for AI agents to store additional structured information per message.
alter table public.wa_messages
  add column annotations jsonb not null default '{}'::jsonb
  check (jsonb_typeof(annotations) = 'object');
