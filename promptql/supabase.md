# Prepare Supabase

Run this phase from the [install bot](bot.md). Use the [Supabase Management API](https://supabase.com/docs/reference/api/introduction) through the [Supabase Management connection](integrations.md) in the current PromptQL project. If it is missing or not connected, prompt the user to set it up first. The built-in Supabase REST integration targets an existing project's data API; it cannot provision the project or apply SQL migrations.

1. **Select the exact project.** Read the authorized organization and project list using `GET /v1/organizations` and `GET /v1/projects` on `https://api.supabase.com`. Use `GET /v1/projects/{ref}` to verify the organization, ref, and readiness. For a new approved project, create it in the agreed organization and region, passing any required password through the approved secret path. Poll until the project is ready. Record its ref and HTTPS API origin. After a failed or ambiguous create, list and reconcile before retrying.
2. **Classify the schema before applying SQL.** Check the Supabase Storage catalog and `service_role`, the expected gateway tables and view, `wa-media`, and the relay schema and version if present. Use catalog queries and avoid reading message rows. Identify the state as fresh, an exact known installed version, or inconsistent. Stop on partial or unexpected state. Back up an existing installation before applying an approved migration.
3. **Migrate only what is missing.** For a fresh project, use the [release's migrations](../supabase/migrations) in filename order. Use the lock and fresh-schema checks in [the migration runner](../docker/migrate.sh) as the SQL preflight, rechecking inside the same transaction. Also reject preexisting relay objects before creating a fresh schema for a relay-capable release. Through the [Management API SQL endpoint](https://supabase.com/docs/reference/api/v1-run-a-query), submit one reviewed transaction: start the transaction, run the SQL preflight, append the actual SQL file contents, notify PostgREST to reload its schema, and commit. Send an object whose `query` field contains the SQL; do not send `psql` meta-commands (`\i`) or the shell script itself. This endpoint is beta: if it is unavailable or cannot run the transaction as a unit, stop for an approved transactional runner. Do not fall back to separate migration calls. For an existing recorder-only schema, follow the [additive relay migration procedure](../docs/mcp-dm-relay.md#set-up-the-gateway-once) only when the state matches that upgrade; never replay the baseline. After any error or unclear response, read the catalog before deciding whether to retry.
4. **Verify.** Check the expected tables, view, and storage policy. Confirm the `wa-media` bucket is private and the expected versioned relay functions exist for releases with the relay migration. Only the [gateway app](app.md) reads the archive for people, through its own server. Do not expose the bucket, relax row-level security, or grant project members the backend key.
5. **Create the keys and token.** Run this from a script on the bot VM, following the [secret rules](bot.md#handle-secrets-and-private-data). Look for each item by name first and reuse it if it belongs to this install.
   - Create two backend secret keys with the [API keys endpoint](https://supabase.com/docs/reference/api/v1-create-project-api-key): one for the gateway and one for the [app](app.md). Separate keys let you revoke one without stopping the other. Each must begin with `sb_secret_`. The gateway does not accept a publishable key or legacy JWT.
   - Generate the gateway's `API_ACCESS_TOKEN` inside Supabase Vault, so it is never part of a request:

     ```sql
     select vault.create_secret(
       encode(extensions.gen_random_bytes(32), 'hex'),
       'wa_gateway_api_access_token',
       'WhatsApp gateway API token'
     ) is not null as created
     where not exists (
       select 1 from vault.secrets where name = 'wa_gateway_api_access_token'
     );
     ```

     The owner can later copy it from the project's Vault page into the secure connection form. The bot never shows it.
6. **Hand off the runtime configuration.** The gateway gets `SUPABASE_URL=https://<approved-ref>.supabase.co`, its own `SUPABASE_SECRET_KEY`, and `API_ACCESS_TOKEN`. Once the host is ready, the VM script reads the values and sends them over SSH as described in [deployment](do_deploy.md#provision-and-deploy). Management credentials and any database connection URI stay with the install-time tooling and are never passed to the runtime. If you cannot retrieve or stage a key without printing it or sending it in an approval payload or chat, stop and request access to a secure secret path.

Output to the next phase: the verified project ref and API origin, the migration state, `wa-media` privacy confirmation, and the names of the two keys and the Vault secret. Do not output their values.
