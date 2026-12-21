# Opt-in WhatsApp DM relay

The gateway records messages as before. Only an explicitly enabled relay mirrors new messages between a consented WhatsApp direct message (DM) and its assigned private PromptQL bot. The same gateway entrypoint supports both modes. No new management endpoint, database migration, or MCP server change is required.

## Configure the relay

1. Confirm both sides consent to the exchange and that everyone who can read the assigned bot is authorized to see that DM. Choose one existing **private, roomless PromptQL bot per DM**. Do not share a relay bot across DMs or use a bot with broader data access than is appropriate for its DM.
2. Create a dedicated PromptQL service account with an `mcp`-scoped PAT. Add it to the assigned private bots only; do not grant it access to archive or other unrelated data. Store the PAT as a secret. It is not the gateway `API_ACCESS_TOKEN` or the Supabase key.
3. Prepare the bindings file below and give the normal gateway process these settings. With containers, supply them through the deployment environment or a Compose override; the stock Compose modes remain recorder-only. Mount the **directory** containing the read-only bindings file so atomic replacements on the host are visible inside the container. Mount a separate writable persistent directory for claims. Run one gateway process per linked account.

| Setting | Value |
| --- | --- |
| `RELAY_ENABLED` | `1` to enable; unset or `0` leaves the gateway recorder-only. |
| `RELAY_BINDINGS_FILE` | Absolute path to the operator-managed JSON file. It must be a regular file owned by root or the gateway user and not writable by group/others. Keep it private; it contains chat addresses. |
| `RELAY_CLAIMS_DIR` | Absolute path to a durable, `0700` directory owned by the gateway user, separate from `WA_AUTH_DIR`. The container runs as UID/GID `1000:1000`. Do not put this directory inside the WhatsApp auth mount. |
| `RELAY_MCP_URL` | Full trusted HTTPS endpoint for the project, including `?project-name=<project>` when required. |
| `RELAY_GRAPHQL_URL` | The same project's trusted HTTPS playground GraphQL endpoint. This is the data-plane read endpoint, not the app UI or MCP URL. |
| `RELAY_PROJECT_ID` | UUID of the project containing the assigned bots. |
| `RELAY_MCP_PAT` | Dedicated scoped service-account PAT. Both transports use this same identity, with no credential fallback. |

Example bindings with synthetic IDs. `enabledAt` is the actual consent start as Unix milliseconds, not a message timestamp or a configured future date. `account` is the gateway's linked WhatsApp account address; `peer` is the exact inbound chat address, not a display name or a guessed phone/LID alias. Addresses end in `@s.whatsapp.net` or `@lid`.

```json
[
  {
    "account": "15550101001@s.whatsapp.net",
    "peer": "10002@lid",
    "botId": "f451c313-300d-4998-967e-2e7476e36cfb",
    "revision": "consent-1",
    "enabledAt": 1800000000000
  }
]
```

Assign each bot ID and account/peer pair at most once. The gateway fails closed if the bindings file is missing, untrusted, or invalid, or if the bot is not verified private and roomless. Update by writing a protected temporary file in the same directory and renaming it over the original. Remove a DM entry to revoke; use a new `revision` and `enabledAt` for any regrant or reassignment. Do not reuse a revoked revision.

## What crosses the relay

- Fresh inbound text from an enabled DM goes to its existing bot through `ask_promptql`, with no mention or keyword required. Replies and link previews contribute only the new text; embedded quotes, preview details, and files are not sent to PromptQL. Groups, history sync, own echoes, unverified aliases, inbound media, and disappearing or view-once content are excluded.
- New visible **bot** chat posts mirror individually, including progress and final answers, on Hydra and v1. Internal actions, other users' posts, and old history are not mirrored. MCP reply tools aggregate or omit message details, so the gateway reads individual posts and native quote metadata through the existing caller-scoped GraphQL API. A Hydra quote is reproduced only when it references an inbound message relayed from that same DM under its current consent. v1 posts and other quote targets are sent unquoted.
- Inline PromptQL artifact references are resolved against that bot only. The gateway pins a concrete artifact ID and version. If it cannot safely resolve a reference, it sends a notice instead of a file. Up to three supported attachments and 2 MiB total are sent as documents; the first document carries the text caption when it fits.
- A new assignment starts when the gateway first records the bot's current cursor. It does not backfill older posts. On an ordinary reconnect or restart, the **same** assignment resumes from its saved cursor; newly visible posts can be delivered after the reconnect. The state directory also retains up to 128 quote anchors per binding for 24 hours. An anchor stores the WhatsApp key and new text to render the native quote. Treat the directory as sensitive and do not share or log it.
- The gateway rechecks consent and the current link before relaying. It durably claims a message before attempting to post or deliver it and does not retry an uncertain write. Temporary outages, overload, partial attachment sends or an interrupted write can cause omissions; a send already in flight cannot be recalled. Log lines report categories without message content or credentials. Relay never reads or grants permissions to the separately managed archive.

## Validate or roll back

Run `bun run typecheck` and `bun run test` after `bun install --frozen-lockfile`. The synthetic tests need no live credentials. Before first use in an environment, verify both trusted endpoints and the dedicated PAT's access with a separately approved spare-DM smoke test. Check progress and final posts, a Hydra quote, a cited artifact, revocation, and then two interleaved DMs. Do not widen PAT permissions if the deployment does not expose the read endpoint.

To stop one DM, remove its binding. To stop all relaying, remove the bindings immediately, restart with `RELAY_ENABLED=0`, and revoke the dedicated PAT if no longer needed. The archive and saved WhatsApp link do not have to change. Already relayed messages remain on the destination side; disabling the relay does not delete them. Retain the private claims directory for ordinary restart continuity. To retire it, remove it only after the relay is stopped and its grants have been withdrawn; use new revisions on any future opt-in.
