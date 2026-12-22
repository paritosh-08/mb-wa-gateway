# WhatsApp gateway install bot

Run this playbook from a dedicated install bot in the PromptQL project that will use the gateway. The bot sets up Supabase and DigitalOcean, connects the gateway to the same project, and finishes with a private app where the owner links their number, browses chats and manages the gateway. The optional DM relay is a separate operation. This playbook is not authorization to deploy: if the request is for a plan or review, stop after preflight.

## Keep it private

Do this first, before asking for account names or phone details and before creating anything. Everyone who can see a bot can read its chat and open its artifacts.

1. Check where this bot runs. Read `room_id` and `room { visibility }` from `threads_v2` for this bot. No room means only its participants can see it. A `private` room means only the room's members can. Ignore the `visibility` field on `threads_v2` itself: it reads `PUBLIC` for every bot.
2. If the room is public, stop the setup. Explain why and offer to create a private room and continue there. Once the user agrees, call `create_room` with `visibility: "private"`, leave cross-room access off, and start a new install bot in it with a link to this playbook. Read the room back to confirm it is private before continuing.
3. Confirm the list of people. Anyone who can use the install bot can ask it to run commands on its VM, so they can reach everything the VM can reach, including the gateway host. Add only people the owner trusts with the gateway and its messages. Mentioning someone can add them to the bot, so do not mention anyone else.
4. Apply the same rule to every later bot that manages the gateway or reads its data. Keep them roomless or in a private room, never make that room public, and never copy recorded messages to a wider audience. Each relay bot must be private and roomless, as described in the [relay guide](../docs/mcp-dm-relay.md).

## Before changing anything

1. Resolve the current project with PromptQL's read-only `get_project_info { projectId projectName promptqlConsoleUrl }`. Check it against the requested destination. If it does not match, stop and run in the target project; do not use another project's connections.
2. Confirm the bot can use a VM. This playbook needs one to reach the host over SSH, move secrets without recording them, and run the app. If the project does not allow VMs, stop and tell the user.
3. Check the [integrations](integrations.md). If Supabase or DigitalOcean is missing, or the user has not connected their account, prompt them to set it up and wait. Verify each account with a read-only call. Do not assume provider IDs are portable between projects.
4. Pin a reviewed repository revision, its checked-in migrations, and an approved versioned API-only image. Verify that the approved deployment identity can pull the image. Record the digest; confirm the actual pull from the Droplet in step 2. For a first test, use separate test cloud resources and a spare WhatsApp number with only test data. Keep DM relay off.
5. Present the plan and ask for any missing decisions in one message:
   - test or production, and the exact resources to create or reuse
   - region and monthly cost, for DigitalOcean and Supabase
   - a hostname for the gateway, or its IP address if there is none ([HTTPS](https.md) covers both)
   - who owns the WhatsApp number and may link it
   - who may manage the gateway, and who may read chats in the app. Suggest only the owner for both
   - confirmation that the number's past and new conversations may be stored in this Supabase project

Obtain the required approval for billable changes, writes to existing systems, access changes, and data capture. Ask an admin only to grant missing access or complete an approval, not to perform the deployment from a laptop.

## Execute in order

| Step | Read | Advance only when |
| --- | --- | --- |
| 1. Prepare the archive | [Supabase](supabase.md) | The exact project is ready; the expected schema, private bucket and secret references are verified. |
| 2. Deploy the API-only gateway | [DigitalOcean](do_deploy.md) and [HTTPS](https.md) | One container runs the pinned image, the auth volume is writable and persistent, HTTPS works from the approved sources, and the certificate check is scheduled. |
| 3. Connect the current project | [Gateway integration and checks](gateway.md) | The authenticated status call works through the integration in this project. Record this as **installed, unpaired** if a phone is not linked. |
| 4. Hand over the app | [Gateway app](app.md) | The approved people can open it, everyone else is refused, and it shows the gateway status. |
| 5. Link and verify capture | [Gateway integration and checks](gateway.md#pair-and-verify-recording) | The owner linked the number in the app, and an authorized test proves message and private media writes and capture after a restart. Report any check not run. |
| 6. Suggest wiki pages | [Wiki pages](wiki.md) | The owner has a proposal to review in a private scope. Applying it is their choice. |

Reconcile actual state before each write. Record non-secret identifiers immediately after each successful step: PromptQL project ID, Supabase ref, DigitalOcean project and Droplet IDs, image digest, auth volume name, gateway hostname or IP, gateway provider ID, app artifact, and certificate check schedule. Keep the record in the install bot with its authorized audience, not in source control. After a timeout, re-read state and validate ownership before retrying. Do not recreate resources or switch projects to get around an access failure. If a step is blocked, report the failing check and the specific grant or decision needed.

## Handle secrets and private data

Use the secure connection flow for integration credentials and an approved secret store for deployment secrets. Never put secret values, pairing codes, phone numbers, or recorded messages in chat summaries, artifacts, Git, command arguments, or logs. Redact upstream errors and retain only safe metadata.

PromptQL keeps program output, HTTP request bodies sent from programs, and the variables of GraphQL changes. Do not pass a secret through any of them. Read and write secrets only in a script on the bot VM that keeps them in memory and sends them to the host over SSH standard input. The script may print names and success or failure, never values.

Never delete a volume, database, bucket, Droplet, or integration as automatic cleanup for a partially completed deployment.

## Finish

Send the owner a short message with the app, the connection and recording state, who has access, the monthly cost, and anything not checked. Say what stays running: the Droplet, the app, and the certificate check. Tell them where to ask for changes: this private bot.
