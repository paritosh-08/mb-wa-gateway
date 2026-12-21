# MediBuddy WhatsApp gateway

The gateway records WhatsApp messages and supported attachments to PostgreSQL and private storage. It does not send chat replies.

Choose how to run it:

- [Local recorder with local storage](#run-the-recorder-with-local-storage): `just up` starts the browser UI, PostgreSQL, and a private media fixture on your machine. No hosted Supabase credentials are needed.
- [Local recorder with hosted Supabase](#run-the-recorder-with-hosted-supabase): `just up-hosted` starts the browser UI on your machine and writes to your Supabase project. It does not deploy the gateway.
- [API-only deployment](#deploy-the-api-only-gateway): the `gateway-api` image runs without a browser UI and uses hosted Supabase. Release tags publish the image; deployment is a separate step.

Both the browser recorder and the API-only gateway reconnect a saved WhatsApp link on startup. Without a saved link, they stay idle until you pair a number.

## Run the recorder with local storage

Install [just](https://just.systems) and Docker with Compose. Run `just` to see the available commands. Docker supplies Bun for the services.

1. In this directory, copy `.env.example` to `.env` **only if `.env` does not already exist**. Set `ADMIN_PASSWORD` (16+ characters; don't paste it in chat). No Supabase credentials are needed. Local mode ignores any `SUPABASE_URL` and `SUPABASE_SECRET_KEY` in `.env` so it cannot write to your hosted project.
2. Run `just up` and open `http://127.0.0.1:3100` (or the port you set with `PORT`). Sign in as `admin` with `ADMIN_PASSWORD`. Use a spare test number. The initial link still requires a pairing code.
3. Run `just down` to stop the stack and keep its link and data. To stop the link from resuming on the next start, use Unlink in the admin UI, which calls the authenticated gateway API.

To start over, run `just down-purge` and type `purge` at the prompt. This stops the local Compose stack and permanently deletes its database (messages and labels), private media, and saved WhatsApp link. It does not touch `.env`, host `.wa-auth/` directories, the separate hosted recorder, or hosted Supabase. The next `just up` starts empty and needs a new link. Purging does not revoke the device on your phone. To revoke it, unlink in the admin UI before purging or remove the device from WhatsApp's Linked Devices list afterward.

The local API, PostgREST and database have no published ports. The fixture is not a full Supabase stack and its fixed credentials must never be used in deployment. It applies both repo SQL migrations to new volumes and supports only the database routes and private `wa-media` object operations needed here. To inspect local rows: `docker compose exec db psql -U postgres -d wa_dev`. Don't run two recorders against the same WhatsApp link.

## Run the recorder with hosted Supabase

In **`.env` in this directory**, set `SUPABASE_URL` to `https://<project-ref>.supabase.co` and `SUPABASE_SECRET_KEY` to the backend `sb_secret_…` key from **Settings → API Keys**. Keep that key server-side; a publishable key, legacy JWT, or database password won't work as the app key.

After you [apply the schema](#apply-the-gateway-schema-once), run the recorder on your machine:

```sh
just up-hosted
```

This starts no local database, PostgREST, or storage fixture. Stop the local stack first if both modes use the same port. The separate Compose project keeps the linked-device session separate from local test mode. Open the same loopback admin URL (default `http://127.0.0.1:3100`) and sign in with the same `ADMIN_PASSWORD`. `--wait` confirms that admin is reachable, not that Supabase credentials or schema work. Stop with `just down-hosted` to retain the session.

### Apply the gateway schema once

1. Open **Connect → Session pooler** in the **same** Supabase project. Set `SUPABASE_DB_URL` in the root `.env` to that PostgreSQL connection URI with its database password. Use `sslmode=require` (the runner's default); URL-encode reserved characters in the password. You can single-quote the full value in `.env` so Compose treats `$` literally. Never share the URI in chat. The app's HTTPS URL and API secret cannot run these SQL migrations.
2. From the workspace, run:

   ```sh
   just migrate-hosted
   ```

   This applies [the baseline](supabase/migrations/20261216000400_wa_gateway_baseline.sql) and [the private media migration](supabase/migrations/20261216000500_wa_private_media.sql) together to a fresh gateway schema. If any gateway table, view, or the `wa-media` bucket already exists, it stops without modifying it. If a migration fails, neither is applied. Only the one-off migration container receives the Postgres URI. Normal `docker compose up` does not run it, and the local Docker database is initialized separately. Prefer not to keep the Postgres URI in `.env` after the one-off command; the recorder only needs the two API values.

Before you link for hosted storage, confirm you're authorized to store the number's conversations in that project, including work or customer messages. Both local and hosted capture automatically import the DM and group history WhatsApp sends when you link or reconnect, along with new messages. WhatsApp decides how far back to go and may not resend an initial history snapshot on a saved link. You can request more history for a chat that already has a stored message; a complete archive is not guaranteed. Replayed messages are deduplicated by chat and message ID. Hosted capture does not import the group or contact directory, and no rows are copied from the old local database. The app uses the same REST and private Storage requests as it does in Docker. Photos, voice notes and documents up to 10 MiB are supported; view-once media, videos, and stickers are excluded. Objects are private, with no public links. Four workers process a bounded in-memory attachment queue, with space reserved for live events during history imports. Admin status distinguishes failed attempts from queue-full skips. Local service logs report only safe failure categories. Already stored attachments are not downloaded again. Skipped or failed attachments can be tried again only if WhatsApp sends their metadata again and the files are still available; there is no durable retry queue or automatic backfill.

### Hosted chat labels

`wa_groups.name` stores the title of a group after the recorder successfully stores a message for it (including history returned by WhatsApp). It checks metadata only for that group and accepts later title events for groups seen in the same session. It does not fetch the full group list or store group descriptions, participants, or invite links in hosted mode. Existing groups can get a title when another message is recorded or replayed; there is no bulk backfill.

`wa_dm_names.display_name` holds one optional name for a DM with stored messages. It uses names already supplied by WhatsApp, preferring chat or saved names, then a profile name, then an incoming message's push name. It does not fetch a contact directory, infer a name from outgoing messages, or rewrite message rows. If WhatsApp does not supply a label, no label is stored. Both tables already exist in the gateway schema; no new migration is required.

## Deploy the API-only gateway

Use the Docker target `gateway-api`, or pull a versioned image after it has been published. Neither `just up` nor `just up-hosted` starts this target. The [gateway API guide](docs/gateway-api.md) covers authenticated management, hosted Supabase settings, and the persistent `/data/wa-auth` mount. Keep the management API behind trusted HTTPS and run only one gateway against a saved link.

The browser recorder uses the same management API. Both modes link with a phone pairing code and have the same [saved-link recovery](docs/gateway-api.md#saved-link-recovery) behavior.

## CI and image releases

GitHub Actions runs the typecheck, synthetic tests, and a Docker build of `gateway-api` on pull requests and pushes to `main`. These checks do not publish or need WhatsApp or Supabase credentials.

For a release, push a SemVer Git tag such as `v0.1.0` or `v0.1.0-rc.1` on a reviewed commit from `main`. After checks pass, GitHub Actions publishes the API-only image to `ghcr.io/paritosh-08/mb-wa-gateway` for Linux AMD64 and ARM64. Pull a specific version such as `ghcr.io/paritosh-08/mb-wa-gateway:0.1.0` for a deployment you can reproduce. Stable releases also update `latest`; prereleases publish the version tag only. Publishing does not deploy the gateway. Leave the package private and grant package access to the accounts that need to pull it. The local fixture and browser recorder images are built locally, not published by this workflow.

## Development checks

Install Bun 1.5.0 (the version pinned in `package.json` and Docker), then run `just setup` and `just check`. The latter runs the strict TypeScript check and synthetic tests without Supabase credentials or a WhatsApp link. Use `just typecheck` or `just test` to run either check separately. The test command also builds the typed browser script into the HTML asset.

- The one-DM relay is exercised through the recorder with test transports. Normal startup is recorder-only: no environment variable enables replies and there is no live PromptQL or WhatsApp reply adapter. See [the relay notes](prototype/README.md).
- The archive policy is tested with synthetic identities and storage adapters. It restricts rows and files to the owner unless the owner grants access to one service account. That grant is separate from consent to relay a DM. There is no archive HTTP endpoint, live PromptQL claim mapping, or migration that grants SaaS users access; the Supabase recorder key stays server-side.
