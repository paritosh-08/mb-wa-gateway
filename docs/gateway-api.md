# Gateway API reference

The gateway manages one linked WhatsApp device. The API controls the link, requests older history, and manages opt-in PromptQL DM relays. It does not serve archive rows or media and has no direct message-send endpoint. The optional browser page uses the same API and token.

## Running the API

The Docker target `gateway-api` runs without the browser page and listens on port `3000` by default. Set `SUPABASE_URL` and `SUPABASE_SECRET_KEY` to the authorized Supabase project. Keep the service behind trusted HTTPS ingress. Persist `/data/wa-auth` and run only one gateway against that link.

The image runs as UID/GID `1000:1000`. For a new Docker-managed volume, mount it at `/data`; the gateway can create its `wa-auth` directory there. If you mount a host directory directly at `/data/wa-auth`, make it writable only by UID/GID `1000:1000` (for example, ownership `1000:1000` and mode `0700`). Check this before pairing: `/health` returns `503` if the auth directory is not writable. For upgrades, preserve the existing volume and the path to the saved credentials; do not change the mount point without checking its contents.

Set a different private `API_ACCESS_TOKEN` on each local or deployed instance. The server accepts 32 to 256 ASCII letters, digits, underscores or hyphens. `openssl rand -hex 32` generates a suitable value. If upgrading from the old token settings, set `API_ACCESS_TOKEN` in place of `GATEWAY_ADMIN_TOKEN` on deployments or `ADMIN_PASSWORD` locally. The change to API authentication alone needs no migration or new WhatsApp link. The optional relay has its own [deployment settings and install-time migration](mcp-dm-relay.md#set-up-the-gateway-once).

To call the API from PromptQL, create a custom HTTP integration for the gateway's HTTPS origin. Enter the gateway token in the secure connection form and configure server-side injection of `Authorization: Bearer <token>`. Do not use a literal secret in a static header, URL, program argument, or bot message. The token grants access to every management route. Limit who can use the integration and require explicit approval for link, unlink, history, and pairing-code retrieval. Do not auto-approve writes via a wildcard that includes status.

## Logs

The gateway writes one JSON object per line to stdout, with `level`, `time` and `msg`. Read them with `docker logs`. `LOG_LEVEL` can be `debug`, `info` (the default), `warn`, `error` or `silent`.

| Level | What it covers |
| --- | --- |
| `error` | Recording has stopped, a message batch or session state was not saved, or a request returned `5xx`. |
| `warn` | Failures the gateway continues past, such as a reconnect attempt, a failed attachment or an unconfirmed relay send. |
| `info` | Startup and shutdown, link changes, history batches, relay activity, and API requests that change something or are rejected. |
| `debug` | Also successful `GET` requests (including health checks), live message batches and saved attachments. |

Each API request logs its `operation`, `status`, `durationMs` and, on failure, the `reason` from the [error reference](#error-reference). Unknown routes and the browser page are logged as `unmatched` without the path. A batch's `rows` count includes replayed messages that were already stored.

Log lines never contain phone numbers, chat IDs, names, message content, pairing codes or credentials. A startup error, such as a missing setting, is printed as plain text before the process exits.

## Request and response rules

- All `/api/v1/` requests require `Authorization: Bearer <API_ACCESS_TOKEN>`. `/health` and the optional browser page do not.
- Every supported `POST` requires `Content-Type: application/json` and a UTF-8 JSON object of at most 2,048 bytes. Unknown fields are rejected. Send `{}` for unlink.
- With the browser page enabled, `Host` must be `127.0.0.1` or `localhost` with the configured listening or advertised port. Every supported `POST` must also send the matching HTTP `Origin`, such as `http://127.0.0.1:3100`. The API-only deployment does not apply these local browser checks.
- API responses are JSON and include `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`. The local page is HTML. Unknown routes or unsupported methods return `404`; an unauthenticated `/api/v1/` request returns `401` first.
- `202 Accepted` means the operation started or was sent, not that WhatsApp has finished it. Error responses have the shape `{"reason":"saved_link","error":"A saved link exists. Reconnect it or unlink it first."}`. Use `reason` for client logic, not the human-readable `error` text.

## Routes

| Method and path | Success | Purpose |
| --- | --- | --- |
| [`GET /health`](#get-health) | `200` | Check that the gateway is running and can write to its link storage. |
| [`GET /`](#get--local-browser-page) | `200` | Open the optional local browser page. |
| [`GET /api/v1/openapi.json`](#get-apiv1openapijson) | `200` | Read the OpenAPI description of this deployment. |
| [`GET /api/v1/status`](#get-apiv1status) | `200` | Read recorder status and counters. |
| [`POST /api/v1/connection/link`](#post-apiv1connectionlink) | `202` | Start pairing or reconnect a saved link. |
| [`GET /api/v1/connection/pairing`](#get-apiv1connectionpairing) | `200` | Retrieve a current pairing code. |
| [`POST /api/v1/connection/unlink`](#post-apiv1connectionunlink) | `200` | Stop and clear the saved link. |
| [`POST /api/v1/history`](#post-apiv1history) | `202` | Request older history for one recorded chat. |
| [`GET /api/v1/relay/dms`](#get-apiv1relaydms) | `200` | List active DM registrations. |
| [`POST /api/v1/relay/dms/enable`](#post-apiv1relaydmsenable) | `200` | Enable one DM. |
| [`POST /api/v1/relay/dms/credential/rotate`](#post-apiv1relaydmscredentialrotate) | `200` | Replace the PAT for a registered DM. |
| [`POST /api/v1/relay/dms/disable`](#post-apiv1relaydmsdisable) | `200` | Remove one DM registration. |

## Liveness and recorder controls

### `GET /health`

No request body or authentication. Returns `200` with `{"status":"ok"}` when the process responds and can write to its auth directory. Each request creates that directory if needed, then writes and removes a small temporary file. If that fails, it returns `503` with reason `storage_not_writable`: check that the volume is mounted, owned by UID/GID `1000:1000` and not full. It does not check WhatsApp, Supabase, or relay readiness.

### `GET /` (local browser page)

Returns `200` with the static HTML page when the browser page is enabled, otherwise `404`. The page can open without a token, but contains no recorder state and cannot call the management API until you enter a token. Local host restrictions apply to both `/` and `/health` when the browser page is enabled.

### `GET /api/v1/openapi.json`

No request body. Returns `200` with an OpenAPI 3.1 document for the JSON routes this deployment serves. Like every `/api/v1/` route, it requires the bearer token. Relay routes appear only when relay is configured. With the browser page enabled, the document also lists the local host and origin errors. The HTML page itself is not included.

The gateway generates the document from the schemas it uses to validate requests. A few rules cannot be expressed there and appear only as descriptions, such as the supported `chatId` endings and that `account` and `peer` must differ.

### `GET /api/v1/status`

No request body. Returns `200` with:

| Field | Type | Meaning |
| --- | --- | --- |
| `connection` | string | `idle`, `connecting`, `pairing`, `connected`, `disconnected`, or `error`. |
| `disconnectReason` | string or `null` (optional) | WhatsApp can report `restart_required`, `transient`, `revoked`, `replaced`, `terminal`, or `unknown`. Recovery can report `retry_exhausted`, `resume_failed`, `saved_link_unreadable`, or `recovery_blocked`. |
| `hosted` | boolean | `true` for hosted Supabase, `false` for the local storage fixture. |
| `lastError` | string or `null` | Human-readable status detail, if any. |
| `historyBatches` | number | History batches received, including on-demand batches. |
| `writeFailures` | number | Failed batches of message rows, not the number of messages lost. |
| `groupSyncFailures` | number | Group metadata sync failures. |
| `dmSyncFailures` | number | DM display-name sync failures. |
| `mediaFailures` | number | Attachment processing failures. |
| `mediaSkipped` | number | Attachments skipped because the queue was full. |
| `relaySendPause` | string or `null` | Defaults to `null` when there is no pause to report, including when the relay is not configured. `null` does not mean the relay is enabled. `provider_rate_limited` or `provider_restriction` requires provider review before resuming. `pause_state_unavailable` means the pause marker could not be read. See [DM relay send limits and pause](mcp-dm-relay.md#send-limits-and-pause). |

Counters are for the recorder session, not durable monitoring history. Status does not return phone numbers, QR data, the pairing code, or relay registrations.

### `POST /api/v1/connection/link`

| Field | Type | Requirement |
| --- | --- | --- |
| `mode` | string | Required. `code` pairs a new device; `resume` reconnects a saved link. |
| `phone` | string | Required for `code`, not allowed for `resume`. Include the country code (for example, `91` for India). Use 8 to 15 digits, starting with 1 to 9, without `+` or separators. |
| `cloudCapture` | boolean | Must be `true` with hosted Supabase. This confirms authorization to store available past and new DM and group messages to that project. |
| `testOnly` | boolean | Must be `true` with the local storage fixture. This confirms a spare test number. |

For example, `{"mode":"code","phone":"15550123456","cloudCapture":true}` or `{"mode":"resume","cloudCapture":true}`. Use `testOnly: true` instead of `cloudCapture: true` with the local fixture. Returns `202` with `{"ok":true}`. For `code`, poll the pairing endpoint. For either mode, poll status for `connected`. A fresh attempt cannot replace an active or saved link. Resume never starts pairing. See [recorder errors](#recorder-errors) for blocked attempts.

### `GET /api/v1/connection/pairing`

No request body. Returns `200` with `{"code":null}` if there is no current pairing code, or `{"code":"<pairing code>"}`. The gateway returns a code for at most 60 seconds after receiving it, and clears it if the connection opens, closes, or is unlinked first. Enter it on the phone under **WhatsApp → Linked Devices → Link with phone number**. Check status for `connected`. Treat the code as a secret. Do not retain it in logs or post it in a shared bot. There is no QR-code endpoint.

### `POST /api/v1/connection/unlink`

Send `{}`. Returns `200` with `{"ok":true}` after stopping the recorder and clearing the local saved link. It leaves the archive and relay registrations in Supabase. To remove a relay registration and its stored PAT, use the [disable route](#post-apiv1relaydmsdisable) separately. The gateway attempts remote logout if it has a registered socket, but `200` alone does not prove phone-side revocation. If the device still appears on the phone, remove it under **Linked Devices**. A link transition in progress can return `409 transition`.

### `POST /api/v1/history`

Send `{"chatId":"15550123456@s.whatsapp.net"}` with the exact `chat_id` of a previously recorded DM or group, not a bare phone number. Supported IDs end in `@g.us`, `@s.whatsapp.net`, `@lid`, `@hosted`, `@hosted.lid`, or `@c.us`. The device must be connected. The gateway requests up to 50 older messages from the earliest stored message for that chat and allows one request at a time. Returns `202` with `{"ok":true}` after sending the request. It returns no messages and does not guarantee that WhatsApp will provide any. See [recorder errors](#recorder-errors) for retry conditions.

## DM relay controls

These routes return `404 not_found` when relay is not configured. Set `RELAY_MCP_URL` and `RELAY_DATA_ENCRYPTION_KEY` at deployment and apply the [relay migration](mcp-dm-relay.md#set-up-the-gateway-once) first. There is no setup endpoint or per-request MCP URL. See the [DM relay guide](mcp-dm-relay.md) for service-account preparation, private bot requirements, and what crosses the relay.

For relay requests, `account` and `peer` are distinct phone numbers, not WhatsApp chat IDs. Include the country code for each number (for example, `91` for India). Use 8 to 15 digits, starting with 1 to 9, with an optional leading `+` and no separators. The response always includes the leading `+`. A registration in a list or in a successful enable or rotation response has these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `account` | string | Phone number of the linked WhatsApp account, including its country code. |
| `peer` | string | The other person's phone number, including its country code. |
| `botId` | UUID string | The existing private PromptQL bot assigned to this DM. |
| `serviceAccountId` | UUID string | The PromptQL service account assigned to this DM. |
| `tokenFingerprint` | string | A 12-character lowercase hex fingerprint of the stored MCP-scoped service account PAT. It helps identify which token is stored after rotation and cannot be used to authenticate. |
| `enabledAt` | integer | Unix time in milliseconds when this registration was created. Rotation does not change it. |

Responses never include `mcpToken`, encrypted credentials, or internal WhatsApp addresses.

### `GET /api/v1/relay/dms`

No request body or query parameters. Returns `200` with `{"dms":[...]}` containing confirmed registrations in the gateway's relay store, or `{"dms":[]}` if there are none. The list is not a check that each account is connected, that each PAT is still valid, or that a reply was delivered.

### `POST /api/v1/relay/dms/enable`

| Field | Type | Requirement |
| --- | --- | --- |
| `account` | string | Required. Must match the currently connected WhatsApp account. |
| `peer` | string | Required. Phone number of the other person in the DM. |
| `botId` | UUID string | Required. Existing private PromptQL bot dedicated to this DM. |
| `serviceAccountId` | UUID string | Required. Dedicated PromptQL service account that can access the bot. |
| `mcpToken` | string | Required. That account's MCP-only personal access token (PAT). Never put it in chat. |

```json
{
  "account": "+15550101001",
  "peer": "+15550101002",
  "botId": "f451c313-300d-4998-967e-2e7476e36cfb",
  "serviceAccountId": "64e44b1d-3c48-428a-a8ef-c1c9aa57f776",
  "mcpToken": "<service-account MCP PAT>"
}
```

Returns `200` with `{"dm":{...}}` using the registration fields above. Registration does not send a message. The gateway checks that the PAT can read the bot over MCP. Verify the owner's identity, the token's MCP-only scope, and the bot's privacy separately in PromptQL. Also give the service account its [wiki page](mcp-dm-relay.md#tell-the-bot-it-is-a-whatsapp-dm) first. Repeating the same valid registration returns the existing record. To change just the PAT, rotate it. To change the assigned bot or service account, disable and enable again. A bot, service account or PAT cannot be shared across registrations.

### `POST /api/v1/relay/dms/credential/rotate`

Send `{"account":"+15550101001","peer":"+15550101002","mcpToken":"<replacement MCP PAT>"}` with a valid MCP-only PAT for the **same** service account. Returns `200` with `{"dm":{...}}`. The assigned bot, registration time, and saved reply receipt do not change. If the DM is not registered, returns `404 not_found`. Revoke the old PAT in PromptQL after confirming the replacement. The gateway does not replay previously accepted or uncertain sends.

### `POST /api/v1/relay/dms/disable`

Send `{"account":"+15550101001","peer":"+15550101002"}`. Returns `200` with `{"disabled":true}` when a registration was removed, or `{"disabled":false}` if there was nothing to remove. It clears the stored PAT and any pending reply receipt. It does not revoke the PAT in PromptQL, unlink WhatsApp, delete past messages, or recall a send already in flight. Revoke the PAT separately if no longer needed.

## Error reference

### Shared errors

| HTTP | `reason` | Meaning |
| --- | --- | --- |
| `400` | `invalid_json` | Missing body, invalid UTF-8, or malformed JSON. |
| `401` | `unauthorized` | Bearer token missing or incorrect. Includes `WWW-Authenticate: Bearer`. |
| `403` | `loopback_only` | With the browser page enabled, the request did not use an allowed loopback host and port. |
| `403` | `origin_mismatch` | With the browser page enabled, a supported `POST` did not supply the matching HTTP origin. |
| `404` | `not_found` | Unknown path, unsupported method, or a disabled optional surface. Rotation also uses this reason for a missing registration. |
| `413` | `body_too_large` | JSON body exceeds 2,048 bytes. A proxy or the HTTP server can reject oversized requests before the handler runs. |
| `415` | `json_required` | Missing or unsupported `Content-Type`. |
| `422` | `invalid_input` | JSON parses but fails the route's field validation. |
| `500` | `operation_failed` | Unexpected gateway or provider failure. Check the gateway's safe logs. |
| `503` | `storage_not_writable` | `/health` only: the gateway cannot write to its auth directory. Check the volume, its owner and free space. |

### Recorder errors

| HTTP | `reason` | Route and action |
| --- | --- | --- |
| `422` | `link_confirmation` | Link: provide the authorization flag for the configured storage mode. |
| `409` | `link_active` | Link: a link or link attempt is already active. |
| `409` | `no_saved_link` | Resume: there is no saved link. Pair explicitly if authorized. |
| `409` | `saved_link` | New pairing: reconnect the existing saved link or explicitly unlink first. |
| `409` | `revoked_link` | Link: clear the revoked saved link before pairing again. |
| `409` | `transition` | Unlink: wait for the current link operation. |
| `409` | `not_connected` | History: connect the device first. |
| `409` | `history_pending` | History: another request is still being sent. |
| `409` | `link_changed` | History: the connection changed while finding the anchor. Retry after reconnecting. |
| `404` | `no_anchor` | History: no stored message for that chat. Wait for initial sync or check the recorded chat ID. |

Malformed `phone` or `chatId` fields are rejected as `422 invalid_input` by HTTP validation before recorder controls run.

### Relay errors

| HTTP | `reason` | Meaning |
| --- | --- | --- |
| `409` | `relay_account_not_linked` | Enable: the supplied account is not the active WhatsApp link. |
| `409` | `conflict` | Enable or rotate: the registration conflicts with an existing assignment, reuses a bot, service account or PAT, or exceeds capacity. |
| `409` | `busy` | Enable or rotate: another operation is active or the registration concurrency limit was reached. |
| `409` | `endpoint_mismatch` | Enable or rotate: the deploy-time MCP URL does not match stored registrations. |
| `409` | `superseded` | Enable or rotate: another operation or a link change interrupted the request. List registrations before retrying. |
| `422` | `credential_rejected` | Enable or rotate: MCP could not confirm that the PAT can read the assigned bot. |
| `503` | `relay_storage_unavailable` | The gateway could not confirm the storage operation. Check Supabase, then list registrations before retrying. |

## Saved-link recovery

Both API-only and browser modes automatically resume a saved link on startup. With no saved link, the gateway stays idle. It never pairs a new device on its own. Keep the auth volume with the authorized database. If a saved link must not resume, unlink it before restarting or upgrading.

After a temporary disconnect, the gateway retries after 2, 4, and 8 seconds. A connection that stays open for at least a minute resets the retry limit. A replaced, invalid, or revoked link is not retried. After the limit, check status and reconnect manually once the cause is resolved. A revoked link is blocked across restarts; explicitly unlink to clear it before pairing again. Older images ignore the revocation marker, so do not manually resume a known revoked link after rolling back to one. `/health` does not report link readiness.
