# Prepare Supabase

Part of the [gateway install](bot.md). The gateway stores messages in Postgres and attachments in a private bucket. This stage needs Supabase account access that can manage projects and run SQL; access to one project's data API is not enough.

## Choose the project

Use the exact organization and project the owner approved, or create a new one in the agreed region. Wait until it is ready. If a create request fails or times out, check whether the project exists before trying again.

## Apply the schema

Inspect the database catalog first, without reading message rows. Continue only if the schema is empty or matches a known release. Stop on a partial or unexpected schema.

- **Fresh project:** Apply all of the release's [migrations](../supabase/migrations) in filename order, in one transaction. Include the lock and safety checks from the [migration runner](../docker/migrate.sh), and also check that no relay objects exist. Reload the PostgREST schema afterwards.
- **Existing installation:** Back it up and apply only the missing migration. Never replay the baseline. See the [relay guide](../docs/mcp-dm-relay.md#set-up-the-gateway-once) for adding the relay schema to an older installation.

If the available SQL access cannot run everything as one transaction, stop instead of applying the files separately. After an error or unclear response, inspect the catalog before retrying.

Verify the expected tables, view and storage policy, and that the `wa-media` bucket is private. Keep row-level security on.

## Prepare credentials

- **Gateway:** Create a dedicated backend secret key beginning with `sb_secret_`. Publishable keys and legacy JWT keys do not work.
- **App:** Create a separate backend secret key, so either one can be revoked without affecting the other. It has more access than the app needs, so the [app](app.md) must keep it on its server and allow only reads.
- **Gateway API:** Generate a unique `API_ACCESS_TOKEN` that meets the [API requirements](../docs/gateway-api.md#running-the-api). Keep it in a secret store, such as Supabase Vault, where the owner can get it for the connection form.

The gateway receives only `SUPABASE_URL`, its own `SUPABASE_SECRET_KEY` and `API_ACCESS_TOKEN`. Never give it account management credentials or a database connection URI.

Do not connect this database to PromptQL as a general data source. That can expose messages and unrelated tables to more people than intended.
