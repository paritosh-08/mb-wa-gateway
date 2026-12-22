# Connect and verify the gateway

Part of the [gateway install](bot.md), after [deployment](do_deploy.md). The [gateway API reference](../docs/gateway-api.md) covers routes, payloads and errors.

## Connect the management API

Look for an existing integration with this gateway's exact HTTPS address. If there is none, prompt the user to set one up:

- It sends `Authorization: Bearer <API_ACCESS_TOKEN>` to the gateway's HTTPS address.
- The user enters the token through the secure connection form. Tell them where to find it; never ask for it in chat.
- Access is limited to the approved operators. This token can link and unlink the phone, request history and manage the relay, so do not share it with the whole project.
- Linking, unlinking, history requests, relay changes and pairing-code access need explicit approval. Do not approve them in bulk along with status checks. If the connection cannot keep that separation, stop and tell the owner.

Verify from this PromptQL project, not only from the server:

- `GET /health` returns `200`.
- `GET /api/v1/status` returns `401` without the token.
- The same call through the integration returns `200`, `hosted: true` and the expected connection state. A fresh install is `idle`.

Fix HTTPS, network or access failures before continuing. Do not turn off certificate checks or point the integration at another deployment. If the gateway's address changes, update the integration and check again.

This integration manages the gateway. It does not give access to recorded messages.

## Pair and verify recording

Provide the [app](app.md) first. After explicit approval, the owner enters their number there, reads the code and enters it on their phone. The bot must not fetch or relay the code. WhatsApp may send existing chats as soon as the number is linked.

Then check:

1. **Connection:** Status reaches `connected`.
2. **Recording:** A new message and a supported attachment from a spare contact are stored, and the attachment is private. Report only the result, never the content. Check status for write failures, media failures and skipped files.
3. **Recovery:** After restarting or replacing the container with the same volume, the gateway reconnects without a new code, records another message and creates no duplicates.

Only WhatsApp decides how much history it sends, so do not promise a complete archive.

Report **installed, unpaired** until a number is linked. Report **linked and recording verified** only after the recording check passes. State separately whether recovery was tested.

To retire a test, unlink it and confirm that the device is gone from the phone. Unlinking does not delete stored messages or files. Remove only the test resources the owner approves, and never reuse a test link or database for production.

If the user wants the [DM relay](../docs/mcp-dm-relay.md), finish these checks first and follow its separate approval steps.
