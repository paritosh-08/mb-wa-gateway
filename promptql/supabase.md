# Prepare Supabase

Part of the [gateway install](bot.md). The gateway stores messages in Postgres and attachments in a private bucket. It needs its [own Supabase project and an access token](bot.md#required-a-dedicated-supabase-project).

## Connect Supabase

Use one personal custom integration, both for the install and for reading recorded data later. Its name must be exactly **Supabase Project Integration**, so that every bot can find it.

1. Check whether an integration with that exact name exists and is personal. If there is none, create it for the Supabase Management API at `https://api.supabase.com`, sending the token as `Authorization: Bearer <token>`. Make it personal, not shared, so that each person connects with their own token.
2. If the user has not connected it, ask them to do so with their project access token. They enter it in the secure connection form, never in chat. If they have no project or token yet, give them the [requirements](bot.md#required-a-dedicated-supabase-project) and wait.
3. Find the projects the token can reach:
   - **One project:** Tell the user its name and confirm that it is dedicated to the gateway.
   - **Several projects:** Ask which one to use. Never guess from the name. Recommend a token limited to that project.
   - **No projects:** Ask the user to create a project and a token for it, then reconnect.
   - **Listing refused:** A project token may not be allowed to list projects. Ask for the project's ID, then check that the token can open it.

Check that the token can also run SQL and manage API keys. If access is refused later, the token may have expired or lack permission; ask the user to reconnect with a new one. Do not switch to another Supabase connection.

## Apply the schema

Inspect the database catalog first, without reading message rows. Continue only if the schema is empty or matches a known release. Stop on a partial or unexpected schema, or if the project holds other data.

- **Fresh project:** Apply all of the release's [migrations](../supabase/migrations) in filename order, in one transaction. Include the lock and safety checks from the [migration runner](../docker/migrate.sh), and also check that no relay objects exist. Reload the PostgREST schema afterwards.
- **Existing installation:** Back it up and apply only the missing migration. Never replay the baseline. See the [relay guide](../docs/mcp-dm-relay.md#set-up-the-gateway-once) for adding the relay schema to an older installation.

If the available SQL access cannot run everything as one transaction, stop instead of applying the files separately. After an error or unclear response, inspect the catalog before retrying.

Verify the expected tables, view and storage policy, and that the `wa-media` bucket is private. Keep row-level security on.

## Prepare credentials

- **Gateway:** Create a dedicated backend secret key beginning with `sb_secret_`. Publishable keys and legacy JWT keys do not work.
- **App attachments:** The integration can read messages but cannot download stored files. Create a separate backend secret key for the [app](app.md) to fetch attachments. It has more access than the app needs, so the app must keep it on its server and only read files with it.
- **Gateway API:** Generate a unique `API_ACCESS_TOKEN` that meets the [API requirements](../docs/gateway-api.md#running-the-api). Keep it in a secret store, such as Supabase Vault, where the owner can get it for the connection form.

The gateway receives only `SUPABASE_URL`, its own `SUPABASE_SECRET_KEY` and `API_ACCESS_TOKEN`. Never give it account management credentials or a database connection URI.

## Read recorded data

Bots that query messages use the same **Supabase Project Integration** integration, with read-only SQL. The token itself can change or delete the project, so do not share the connection, and get the owner's approval before any write.

Do not connect this database to PromptQL as a general data source. That can expose messages and unrelated tables to more people than intended.
