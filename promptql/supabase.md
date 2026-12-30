# Prepare Supabase

Part of the [gateway install](bot.md). The gateway stores messages in Postgres and attachments in a private bucket. It needs its [own Supabase project and an access token](bot.md#required-a-dedicated-supabase-project).

## Connect Supabase

Use one personal custom integration, both for the install and for reading recorded data later. Its name must be exactly **Supabase Project**, so that every bot can find it.

1. Check whether an integration with that exact name exists and is personal. If there is none, create it for the Supabase Management API at `https://api.supabase.com`, sending the token as `Authorization: Bearer <token>`. Make it personal, not shared, so that each person connects with their own token.
2. If the user has not connected it, ask them to do so with their project access token. They enter it in the secure connection form, never in chat. If they have no project or token yet, give them the [requirements](bot.md#required-a-dedicated-supabase-project) and wait.
3. Use the project ref if the owner has already identified the dedicated project. Otherwise, use the project list if the token can read it. If it returns one project, check that it is dedicated to the gateway. If it returns several, ask the owner to choose; never guess from a name. If the list is empty or denied, ask only for the project ref. The owner can find it in Supabase or copy it from `https://<project-ref>.supabase.co`. A project-scoped token may not be able to list projects; that alone does not mean it is invalid or needs to be replaced.
4. Check each operation the install actually needs against that ref, using the same integration. Start SQL with a read-only query (`SELECT 1` or the catalog). Check API-key access separately: a key list does not prove key creation. Project metadata has its own permission; a refusal there does not block SQL or key checks. Read metadata only if needed, for example to find a region not already known. Check schema writes and creation of each backend key when those steps are needed, not with a disposable write. Do not print key values from any response.
5. If a required operation is refused, check the project ref and diagnose that operation. Ask for a new project-scoped connection only if the required access is missing or the credential is invalid or expired. If the owner has no dedicated project, give them the [project and token requirements](bot.md#required-a-dedicated-supabase-project). Do not switch integrations, broaden the token to account-wide access, or try to use a runtime key for management.

## Apply the schema

Inspect the database catalog first, without reading message rows. Continue if the schema is empty or matches a known release. If it is partial or unexpected, or the project holds other data, leave it as it is, tell the user what you found, and ask for an empty project.

- **Fresh project:** Apply all of the release's [migrations](../supabase/migrations) in filename order, in one transaction. Include the lock and safety checks from the [migration runner](../docker/migrate.sh), and also check that no relay objects exist. Reload the PostgREST schema afterwards.
- **Existing installation:** Back it up and apply only the missing migrations. Never replay the baseline. See the [relay guide](../docs/mcp-dm-relay.md#set-up-the-gateway-once) for adding the relay schema to an older installation.

Do not apply the files separately. If one request cannot run everything as one transaction, find another way to do so. After an error or unclear response, inspect the catalog before retrying.

Verify the expected tables, view and storage policy, and that the `wa-media` bucket is private. Keep row-level security on.

## Prepare credentials

Save each of these in the bot's VM and never print them. See [Secrets](bot.md#secrets).

- **Gateway:** Create a dedicated backend secret key beginning with `sb_secret_`. Publishable keys and legacy JWT keys do not work.
- **App attachments:** The integration can read messages but cannot download stored files. Create a separate backend secret key for the [app](app.md) to fetch attachments. It has more access than the app needs, so the app must keep it on its server and only read files with it.
- **Gateway API:** Generate a unique `API_ACCESS_TOKEN` that meets the [API requirements](../docs/gateway-api.md#running-the-api). The owner needs it for the [connection form](gateway.md#connect-the-management-api), so show it to them through the secrets app.

Of these credentials, the gateway receives only `SUPABASE_URL`, its own `SUPABASE_SECRET_KEY` and `API_ACCESS_TOKEN`. The app keeps its separate attachment key. The Supabase Management API token stays in the personal integration. Never give the gateway that token or a database connection URI.

## Read recorded data

Bots that query messages use the same **Supabase Project** integration, with read-only SQL. The token itself can change or delete the project, so do not share the connection, and write only for an install, upgrade or change the owner asked for.

The one exception is the `annotations` column on `wa_messages`. Bots may write to it as part of normal work, without asking the owner each time. Update only that column on existing messages, and keep keys that other bots wrote. The database does not enforce this limit, so follow it carefully.

Do not connect this database to PromptQL as a general data source. That can expose messages and unrelated tables to more people than intended.
