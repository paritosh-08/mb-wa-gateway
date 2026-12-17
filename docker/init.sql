-- Only the local Docker fixture runs this. Hosted Supabase provides these roles/catalogs.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create role authenticator login noinherit password 'local-dev-only';
grant anon, authenticated, service_role to authenticator;
create schema storage;
create table storage.buckets (id text primary key, name text not null, public boolean not null, file_size_limit bigint);
create table storage.objects (bucket_id text references storage.buckets(id), name text not null);
alter table storage.objects enable row level security;
