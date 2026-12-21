# WhatsApp DM relay

The gateway records messages as before. It relays only DMs explicitly enabled through the authenticated management API. Each enabled DM maps to one existing private, roomless PromptQL bot and one dedicated PromptQL service account. There is no chat command, consent file, shared relay PAT, or archive grant in this flow.

## Set up the gateway once

Supply these settings to the normal gateway process. With containers, use the deployment environment or a Compose override; stock Compose remains recorder-only. If no relay settings are supplied, the relay endpoints are unavailable. Supplying only some settings fails startup. Supplying all settings starts the relay with no DMs enabled on a fresh state directory.

| Setting | Value |
| --- | --- |
| `RELAY_CLAIMS_DIR` | Absolute path to a durable, `0700` directory owned by the gateway user, separate from `WA_AUTH_DIR`. The container runs as UID/GID `1000:1000`. Store relay registrations, encrypted credentials, and delivery state here. Run one gateway process per linked account. |
| `RELAY_DATA_ENCRYPTION_KEY` | Separate 32-byte encryption key encoded as 64 hex characters, for example generated with `openssl rand -hex 32`. Store it as a deployment secret, separate from `API_ACCESS_TOKEN` and the state volume. Keep the same key across restarts. |
| `RELAY_MCP_URL` | Full trusted HTTPS endpoint for the project, including `?project-name=<project>` when required. |
| `RELAY_GRAPHQL_URL` | The same project's trusted HTTPS playground GraphQL endpoint, not the app UI or MCP URL. |
| `RELAY_PROJECT_ID` | UUID of the project containing the assigned private bots. |

## Enable or manage one DM

1. In PromptQL, create a service account for this DM and mint a PAT with only the `mcp` scope. Add that service account to the intended existing private, roomless bot. Do not grant it access to unrelated data or other relay bots.
2. Use the management API over trusted HTTPS with `Authorization: Bearer <API_ACCESS_TOKEN>` and `Content-Type: application/json` for POST requests. Supply the service account ID and its PAT from your secret store. Do not paste a PAT into chat, store it in the repository, use it as the management bearer, or put it in a URL.
3. `POST /api/v1/relay/dms/enable` takes `account`, `peer`, `botId`, `serviceAccountId`, and `mcpToken`. `account` is the phone number of the actively linked WhatsApp account; `peer` is the other person's phone number. Supply both as international digits including the country code, with an optional leading `+` and no separators. The gateway normalizes them to a leading `+`. It rejects enable if the supplied account number is not the current link or the link changes before registration finishes. Do not supply a WhatsApp address or opaque ID. The gateway verifies the PAT belongs to the named active service account with MCP-only scope and that this identity can access the specified private bot. The same bot, service account, or PAT cannot be shared by active DMs.

Example body shape. Replace these synthetic IDs and supply the actual PAT from your secret store:

```json
{
  "account": "+15550101001",
  "peer": "+15550101002",
  "botId": "f451c313-300d-4998-967e-2e7476e36cfb",
  "serviceAccountId": "64e44b1d-3c48-428a-a8ef-c1c9aa57f776",
  "mcpToken": "<service-account MCP PAT>"
}
```

- `GET /api/v1/relay/dms` lists active registrations using phone numbers, not internal WhatsApp addresses. Responses never contain a PAT, only registration metadata including a non-secret token fingerprint.
- `POST /api/v1/relay/dms/credential/rotate` takes `account`, `peer`, and the replacement `mcpToken` for the **same** service account. It cannot enable a disabled DM. A successful replacement stops further use of the old token and keeps the same delivery cursor and quote anchors. If an outbound call was already accepted or returned an unknown result, the gateway does not replay it. After success, revoke the old PAT in PromptQL.
- `POST /api/v1/relay/dms/disable` takes `account` and `peer`; it stops the route and removes its stored PAT. It does not revoke the PAT in PromptQL or delete messages already relayed. To reassign a DM, disable it first and then enable with the new private bot and service account. A changed registration does not replay history.

## What crosses the relay

- The relay does not initiate a DM. WhatsApp must first deliver an eligible fresh inbound message whose sender matches the configured peer number. Opaque WhatsApp IDs are usable only with a phone-number match verified by the active WhatsApp session. If the match is missing or inconsistent, nothing is relayed to or from that address.
- Fresh inbound text from an enabled DM goes to its private bot through `ask_promptql`, with no mention or keyword. Replies and link previews contribute only the new text. Groups, history sync, own echoes, unverified aliases, inbound media, and disappearing or view-once content are excluded.
- New visible bot posts mirror individually, including progress and final answers, on Hydra and v1. Internal actions and other users' posts are not mirrored. The gateway uses the same DM's scoped PAT for caller-scoped GraphQL reads because the MCP reply tools do not provide the individual posts and native quote metadata together. A Hydra quote is reproduced only when it references a WhatsApp input previously relayed from that same DM under the current registration and the original WhatsApp address still matches. Other quote targets and v1 posts are sent unquoted.
- Inline artifact references are resolved against that bot only. The gateway pins the artifact ID and version and sends up to three supported files and 2 MiB total. An unavailable file is replaced with a notice. The first document carries the text caption if it fits.
- A new registration starts at the bot's current cursor when first observed. On ordinary reconnect or restart the same registration resumes from its saved cursor. The relay state retains up to 128 quote anchors per registration for up to 24 hours; they contain the WhatsApp key and the new text for the quote. Treat the directory as sensitive. The archive is not a relay dependency.
- The gateway checks registration and the current link before relaying. It durably claims each message before sending and does not retry an uncertain write. Outages, overload and interrupted sends can cause omissions; a send already in flight cannot be recalled. Logs use failure categories without message content or credentials.

## Verify and roll back

Run `bun run typecheck` and `bun run test` after `bun install --frozen-lockfile`. The tests are offline. Before enabling in a deployment, run a separately approved spare-DM smoke test to confirm the deployed endpoints and the scoped credential. Verify progress, an answer, a Hydra quote, a cited artifact and disable. Then test two interleaved DMs.

To stop one DM, disable it through the management API. To stop all relay while keeping the recorder and linked account, remove the relay settings and restart. Disabled registrations need a fresh enable request. If removing deployment settings temporarily, registrations remain on disk and resume when the same settings and key return; disable them first if they should not resume. To retire the relay permanently, disable registrations, revoke their PATs in PromptQL, stop relay, and retire its separate state and key. Existing capture and archive permissions are unchanged.
