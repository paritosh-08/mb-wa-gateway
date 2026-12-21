# Gateway API

The gateway manages one linked WhatsApp device. A PromptQL bot can call the gateway through a custom HTTP integration. Every gateway runs the same management API. The optional local browser page prompts for the API access token and uses it to call that API. There is no separate role or login.

## Running the API

The Docker target `gateway-api` starts the API without the browser page. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` to the authorized Supabase project. Keep the service behind trusted HTTPS ingress and restrict who can reach it. The container listens on port `3000` by default. Mount a protected, durable volume at `/data/wa-auth`, with only one running gateway using it.

Set `API_ACCESS_TOKEN` on every gateway, local or deployed. Use a different private random token for each instance. Generate it with `openssl rand -hex 32`. The server accepts 32 to 256 ASCII letters, digits, underscores or hyphens. Keep credentials out of images and logs.

- **Upgrading a deployment:** Set `API_ACCESS_TOKEN` to the existing `GATEWAY_ADMIN_TOKEN` value to avoid changing clients. The new server does not read the old setting. Keep it available in your deployment secret manager if you need to roll back.
- **Upgrading a local recorder:** Replace `ADMIN_PASSWORD` in `.env` with `API_ACCESS_TOKEN` and enter the token in the browser. For a rollback, the old version will still require `ADMIN_PASSWORD`.

No database migration or saved-link change is needed for the upgrade. Both setups use phone pairing codes only and share the same Chrome companion profile (`Chrome (Ubuntu)`). The gateway requests full history when it links, but WhatsApp decides what history to send.

For PromptQL, use a custom HTTP integration with the gateway HTTPS origin and API-key authentication. Enter the bearer credential through the secure connection form and configure server-side injection of `Authorization: Bearer <gateway token>`. Never put the secret in a literal static provider header. Do not put the token in bot messages, program arguments, or query strings. Anyone who can use that credential can call the management routes, including pairing and unlink. Share it only with people authorized to manage the linked device and archive capture. Require explicit PromptQL approval for link, unlink, history, and pairing-code retrieval. Do not auto-approve them via a wildcard that also covers status. The integration is not configured by this repository. The API does not grant access to archive rows or media and cannot send WhatsApp replies.

## Saved-link recovery

Both API-only and browser modes automatically resume a saved link on startup. No opt-in is needed. Keep the same auth volume and authorized database together, and run only one recorder against that link, including during upgrades. If a saved link must not resume, call the authenticated unlink endpoint before upgrading. A missing link leaves the gateway idle. The gateway never pairs a new device on its own.

After a temporary disconnect, the gateway tries three times, waiting 2, 4, and 8 seconds between attempts. A connection that stays open for at least a minute resets the retry limit. A replaced, invalid, or revoked link is not retried. After the limit, check `/api/v1/status` and reconnect manually once the cause is resolved. A revoked link is blocked across restarts: explicitly unlink to clear the saved state, then pair again if authorized. Failures have a safe `disconnectReason` in status and a category in service logs. `/health` does not report link readiness.

To stop a saved link from resuming, call `POST /api/v1/connection/unlink`. The admin UI’s Unlink button uses the same authenticated route. This clears the saved link and leaves the archive in place. Older images ignore the revocation marker, so do not manually resume a known revoked link after rolling back to one.

## Routes

All responses have `Cache-Control: no-store`. Every `/api/v1` request requires `Authorization: Bearer <API_ACCESS_TOKEN>`. With the local browser page enabled, requests must use the configured loopback host, and `POST` requests must include the matching HTTP `Origin` (for example, `http://127.0.0.1:3100`). `POST` requests also require `Content-Type: application/json` and at most 2 KiB of JSON. The local page itself is static and opens without a token; it cannot read or change the recorder until you enter the token.

- **`GET /health`**: returns `{"status":"ok"}` without authentication. It only confirms the process responds. It does not check the WhatsApp link or Supabase.
- **`GET /api/v1/status`**: returns the connection state (`idle`, `connecting`, `pairing`, `connected`, `disconnected`, or `error`) and recording counters, including failed writes and skipped media. It does not return a phone, pairing code, or QR payload. Counters are for the current recorder session, not a durable monitoring history.
- **`POST /api/v1/connection/link`**: use `{"mode":"code","phone":"15550123456","cloudCapture":true}` to start a new link for hosted Supabase, or `{"mode":"resume","cloudCapture":true}` to reconnect a saved link. Use `testOnly: true` instead of `cloudCapture: true` with the local fixture. `cloudCapture: true` confirms you are authorized to store available past and new DM and group messages to the configured Supabase project. The phone is international digits, including country code without `+`. Returns `202` when the attempt starts, not when the device is linked. A fresh attempt cannot replace an active or saved link. Resume never starts new pairing.
- **`GET /api/v1/connection/pairing`**: returns `{"code":null}` until a code is available. The gateway displays a code for at most 60 seconds after it receives it, or until the connection opens, closes, or is unlinked, whichever comes first. Enter it on the phone in WhatsApp under **Linked Devices → Link with phone number**. Poll status to confirm `connected`. Do not record pairing responses in logs or post them in a shared bot. If needed, the authorized person linking the phone can retrieve the code directly with an HTTP client.
- **`POST /api/v1/connection/unlink`**: send `{}` to stop and clear the saved local link. The gateway attempts remote logout if it has an active registered socket. If the device still appears on the phone, remove it under **Linked Devices**. A successful API response alone does not guarantee phone-side revocation.
- **`POST /api/v1/history`**: use `{"chatId":"15550123456@s.whatsapp.net"}` to request older history for one previously recorded chat while connected. The response is `202` when the request has been sent. It does not return messages or guarantee that WhatsApp will provide older history.

`202` and successful unlink return `{"ok":true}`. Errors include a stable `reason` and a short `error` message. For example, `409 saved_link` means resume or explicitly unlink before pairing, and `404 no_anchor` means the recorder has no previously stored message from which to request history.
