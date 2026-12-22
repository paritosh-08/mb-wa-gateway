# WhatsApp DM relay

The gateway records messages as before. It relays only DMs explicitly enabled through the authenticated management API. Each enabled DM maps to one existing private PromptQL bot and one dedicated PromptQL service account. The bot can be in a private room, usually the same one as the install. Everyone in that room can read the relayed messages. There is no chat command, consent file, shared relay PAT, or archive grant in this flow.

## Set up the gateway once

The gateway is recorder-only unless the install bot supplies both `RELAY_MCP_URL` and `RELAY_DATA_ENCRYPTION_KEY` at deploy time. Stock Compose remains recorder-only. A fresh database starts with no DMs enabled.

The install bot applies the checked-in [relay migration](../supabase/migrations/20261221000100_wa_relay.sql) to the same Supabase project as the recorder, before starting the gateway with relay enabled. For an existing gateway database apply only this additive migration, in one transaction. For new installs apply the migrations in order. The gateway checks the relay schema at startup; it never runs SQL migrations and does not need a Postgres URI or Supabase management credential. For a local fixture with an existing volume, apply the relay SQL once using local `psql` instead of deleting the volume.

Relay tables are separate from the archive. They are not exposed through PostgREST; only versioned relay operations are callable by the backend `service_role`. An ordinary Supabase client or PromptQL service account cannot read the relay state through the archive.

| Setting | Value |
| --- | --- |
| `SUPABASE_URL` and `SUPABASE_SECRET_KEY` | Use the recorder's existing Supabase backend config. Keep the backend key server-side. No extra relay disk or database is required. |
| `RELAY_DATA_ENCRYPTION_KEY` | Separate 32-byte encryption key encoded as 64 hex characters, for example generated with `openssl rand -hex 32`. Generate it in the install bot's VM and keep it there with the [other secrets](../promptql/bot.md#secrets), separate from `API_ACCESS_TOKEN` and the Supabase key. Keep and back it up outside the database; restored credentials need the same key. |
| `RELAY_MCP_URL` | The MCP endpoint shown on the project's MCP setup page, at `<project URL>/mcp`. The install bot gives the user a link to that page, and the user copies the endpoint exactly, including any query parameters. The gateway accepts any URL and sends the service account PATs to it, so make sure it is the right one. Set this in the deployment environment; there is no URL management API. |

Each stored PAT is bound to the MCP URL on which it was verified. The gateway refuses to start relay with a different URL while registrations exist. To change projects, first use the original URL to disable all relay registrations, revoke their old PATs, then redeploy with the new URL and register each DM again.

## Enable or manage one DM

1. In PromptQL, create a service account for this DM and mint a PAT with only the `mcp` scope. Add that service account to the private bot for this DM. Do not grant it access to unrelated data or other relay bots.
2. Give the service account its [wiki page](#tell-the-bot-it-is-a-whatsapp-dm), so the bot knows how to reply.
3. Use the management API over trusted HTTPS with `Authorization: Bearer <API_ACCESS_TOKEN>` and `Content-Type: application/json` for POST requests. Supply the service account ID and its PAT. The user enters the PAT in the install bot's [secrets app](../promptql/bot.md#secrets), and the bot keeps it in its VM. Do not paste a PAT into chat, store it in the repository, use it as the management bearer, or put it in a URL.
4. Use [the gateway API reference](gateway-api.md#dm-relay-controls) to enable the DM by phone number. The gateway checks whether the PAT can read the bot through MCP, but cannot see the PAT owner, exact scope, or bot visibility. The bot checks those in PromptQL before enabling. Reserve the bot for this DM: do not post into it from other surfaces, schedule runs in it, or move it to a public room while relay is enabled.

Use the same reference to list registrations, rotate a PAT for the same service account, or disable a DM. After rotating or disabling, revoke the old PAT in PromptQL. To reassign a DM, disable it first, then enable it with the new bot and service account. Reassignment does not replay history.

### Tell the bot it is a WhatsApp DM

PromptQL has its own WhatsApp feature, with an action for replying to WhatsApp. This relay does not use it. Without guidance, the bot may see that a message is about WhatsApp and try that action, which cannot reach this DM.

To prevent this, the install bot links a wiki page to the service account. PromptQL gives the bot that page with every message the account sends. Do this before enabling the DM:

1. Create a private wiki scope for the relay, or reuse the one from an earlier DM. Never use a scope the whole project can read.
2. Create the page below in that scope. One page can serve every relayed DM, because it names no person or number.
3. Give the service account read access to the scope. Keep the access others already have. If the bot's room limits which scopes it can use, add this scope to the room.
4. Link the page to the service account in the user directory. This may need a project admin.
5. Check that the page is linked, that its scope is the private one, and that the service account can read it.

Suggested page, titled **WhatsApp DM relay**:

```md
Messages from this service account come from a WhatsApp DM. The mb-wa-gateway relay sends them to this bot over MCP and sends the bot's reply back to the same DM.

- Reply with a normal chat message. The relay delivers it to WhatsApp.
- Do not use PromptQL's built-in WhatsApp features, including the `post_whatsapp_thread_reply` action. They are not connected to this DM.
- Everything in the reply can reach the other person. Leave out internal notes and progress updates.
- Keep it short and in plain text. Markdown headings, tables and links do not render in WhatsApp.
- To send a file, include it in the reply as an artifact.
```

Do not add phone numbers, names, messages or secrets to the page. For a DM that is already enabled, add the page the same way. The gateway does not need a restart. When you retire a service account, remove its access to the scope.

## What crosses the relay

- The relay does not initiate a DM. WhatsApp must first deliver an eligible fresh inbound message whose sender matches the configured peer number. Opaque WhatsApp IDs are usable only with a phone-number match verified by the active WhatsApp session. If the match is missing or inconsistent, nothing is relayed to or from that address.
- Fresh inbound text from an enabled DM goes to its private bot through `ask_promptql`, with no mention or keyword. Replies and link previews contribute only the new text. Groups, history sync, own echoes and unverified aliases are excluded.
- Captions count as text. Media without a caption is described by its kind, such as `(image)` or `(document: report.pdf)`. Contact cards and locations send only `(contact card)` or `(location)`, not their details.
- An image, video, audio, document or sticker is attached to the question, one file per message and up to 7 MiB. The gateway holds the bytes in memory for that one request. If the file is too large, cannot be downloaded, or PromptQL reports that it could not store it, the text goes without it and the gateway logs the reason. A deployment with a lower MCP request limit can reject the whole question.
- Disappearing and view-once messages are relayed like any other, including their files. PromptQL keeps the text in the bot's history and the file as an artifact after WhatsApp removes the message. WhatsApp's limited-sharing setting does not stop the relay.
- Each message is asked as soon as it arrives, even while a reply is pending, and the bot decides how to handle a follow-up. The gateway waits on MCP using the event ID of the first unanswered ask, so messages that overlap get one reply. It forwards only the completed response MCP returns, which can combine several posts. For a `v1` bot, MCP returns only the newest run: if a follow-up arrives just after the bot finishes and before the gateway reads that reply, the earlier reply is not sent to WhatsApp. It stays in PromptQL. It does not replay bot history, mirror separate progress posts or reproduce native quotes. MCP uses that event ID as a lower bound, so the bot must not have other writers or automated runs.
- If a request waits for approval, review it in PromptQL. The gateway neither grants nor rejects approvals and does not relay the approval payload. A pending receipt expires after 10 minutes. A restart can resume reading it from Supabase without sending the ask again. No message text is stored in relay tables. The recorder still stores messages as before.
- For a fresh accepted ask, the gateway can show WhatsApp’s typing indicator briefly in the same DM while PromptQL reports that it is preparing the reply. It does not show it for an already-ready reply, approval, or a job resumed after reconnect. It does not refresh the indicator or delay the reply to simulate typing. This is a progress cue, not a safeguard against provider restrictions.
- When PromptQL accepts a relayed message, the gateway reacts to it with 👀 in WhatsApp. Messages that are not relayed get no reaction. The reaction stays after the reply. A failed reaction is logged and not retried, and does not affect the relay.
- Inline artifact references are resolved only against the completed MCP response's attached metadata. The gateway downloads the exact artifact ID and version and sends up to three supported files and 2 MiB total. Missing files get a notice. The first document carries the text caption if it fits.
- The gateway checks registration and the current link before relaying. It durably claims each message before sending and does not retry an uncertain write. If Supabase cannot confirm relay state or a delivery claim, the relay does not send. Outages, overload and interrupted sends can cause omissions; a send already in flight cannot be recalled. Logs use failure categories without message content or credentials.

## Send limits and pause

The relay handles one outbound reply at a time across the linked number, with at least two seconds between send attempts and at most 10 attempts in a rolling minute per running gateway. Each text or document send uses the same limit. 👀 reactions do not count towards it, but they stop while the relay is paused. If another reply is in flight, or the limit is reached, the relay skips the reply or its unsent remainder rather than queueing it for later. A completed call to the WhatsApp client is not proof of delivery. No relay attempt is replayed. The limits apply to MB relay sends, not messages sent manually from other devices. They are local safeguards, not WhatsApp-approved thresholds or a guarantee against restrictions.

The relay pauses when WhatsApp reports an active account restriction, a rate limit (429), or a rejection that may indicate a restriction (463). Signals may arrive after the send call returns. The relay stops sending and accepting new asks, but the recorder keeps capturing while the link is available. Check `relaySendPause` in the authenticated status endpoint. The pause is stored as `.relay-send-paused` in `WA_AUTH_DIR`, the existing persistent auth volume, and is not cleared by a reconnect, restart, or unlink. Capture-only mode does not read or act on the marker.

To restore replies, first review the provider signal and confirm WhatsApp has cleared the restriction or rate limit. If that cannot be confirmed, keep the relay disabled. Once cleared, stop the gateway, remove only `.relay-send-paused` from the auth directory, and start the gateway again. Do not relink or rotate numbers to get around a restriction. If the gateway reports the pause could not be saved, keep the relay disabled at restart until the auth volume and provider status are checked. Older versions ignore the marker; roll back with the relay disabled if a pause is active or its state is uncertain.

## Verify and roll back

Run `bun run typecheck` and `bun run test` after `bun install --frozen-lockfile`. Run `sh docker/check-relay-db.sh` to verify the relay migration and database operations against disposable Postgres and PostgREST containers. Neither check contacts hosted Supabase, PromptQL, or WhatsApp. Before enabling in a deployment, run a smoke test with a spare DM to confirm the deployed endpoints and the scoped credential. Verify an answer, a cited artifact and disable. Also check that the bot replied normally and did not call the built-in WhatsApp action. Then test two interleaved DMs.

To stop one DM, disable it through the management API. To stop all relay while keeping the recorder and linked account, remove both relay environment variables and restart. Disabled registrations need a fresh enable request. If removing deployment settings temporarily, registrations remain in Supabase and resume when the same key returns; disable them first if they should not resume. To retire the relay permanently, disable registrations, revoke their PATs in PromptQL, stop relay, and retire its separate state and key. Existing capture and archive permissions are unchanged.
