-- Apply only after the gateway baseline in a Supabase project with private Storage enabled.
insert into storage.buckets (id, name, public, file_size_limit)
values ('wa-media', 'wa-media', false, 10485760);
-- Fail closed for this bucket even if an ordinary client role gets a permissive Storage policy elsewhere.
create policy wa_media_server_only on storage.objects as restrictive for all to anon, authenticated
  using (bucket_id <> 'wa-media') with check (bucket_id <> 'wa-media');
-- Supabase's service role bypasses RLS. Keep that key server-side.

alter table public.wa_messages
  add column media_kind text check (media_kind in ('image', 'voice_note', 'document')),
  add column media_mime text,
  add column media_size integer check (media_size between 1 and 10485760),
  add column media_path text check (media_path ~ '^[0-9a-f]{64}$'),
  add column media_status text check (media_status in ('pending', 'stored', 'failed', 'skipped')),
  add constraint wa_message_media_consistency check (
    (media_kind is null and media_mime is null and media_status is null and media_path is null and media_size is null) or
    (media_kind is not null and media_mime is not null and media_status is not null and
      ((media_status = 'stored' and media_path is not null and media_size is not null) or
       (media_status <> 'stored' and media_path is null and media_size is null)))
  );
grant update (media_status, media_path, media_size) on public.wa_messages to service_role;
