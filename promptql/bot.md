# WhatsApp gateway install bot

Run this playbook from a dedicated install bot in the PromptQL project that will use the gateway. The install bot sets up Supabase, provisions and configures DigitalOcean, and connects the gateway back to that same project. The optional DM relay is a separate operation and does not manage infrastructure. This playbook is not authorization to deploy: if the request is for a plan or review, stop after preflight.

## Before changing anything

1. Resolve the current project with PromptQL's read-only `get_project_info { projectId projectName promptqlConsoleUrl }`. Check it against the requested destination. If it does not match, stop and run in the target project; do not use another project's connections.
2. Pin a reviewed repository revision, its checked-in migrations, and an approved versioned API-only image. Verify that the approved deployment identity has pull access to the image. Record the digest; confirm the actual pull from the Droplet in step 2. For a first test, use separate test cloud resources and a spare WhatsApp number with only test data. Keep DM relay off.
3. Find the integrations already connected in this project for the approved Supabase organization and DigitalOcean team. Use `run_http(integration=<connected provider ID>)` or the VM integration proxy; verify identity and access against exact provider resources. Do not assume provider IDs are portable between projects. Confirm that the bot has the approved host access, secret-delivery path, and HTTPS route described in [DigitalOcean deployment](do_deploy.md) before provisioning. Provider API access does not grant shell access or supply a safe way to transfer secrets.
4. Present the plan and any missing decisions together: test or production, exact resources to create or reuse, region and cost, who can operate the gateway integration, and who is authorized to link the phone. Obtain the required approval for billable changes, writes to existing systems, access changes, and data capture. Ask an admin only to grant missing access or complete an approval, not to perform the deployment from a laptop.

## Execute in order

| Step | Read | Advance only when |
| --- | --- | --- |
| 1. Prepare the archive | [Supabase](supabase.md) | The exact project is ready; the expected schema, private bucket and secret reference are verified. |
| 2. Deploy the API-only gateway | [DigitalOcean](do_deploy.md) | One container runs the pinned image, the auth volume is writable and persistent, and the approved HTTPS route is ready. |
| 3. Connect the current project | [Gateway integration and checks](gateway.md) | The authenticated status call works through the integration in this project. Record this as **installed, unpaired** if a phone is not linked. |
| 4. Verify capture and recovery | [Gateway integration and checks](gateway.md#pair-and-verify-recording) | An authorized test proves message and private media writes and capture after a restart. Report any check not run. |

Reconcile actual state before each write. Record non-secret identifiers immediately after each successful step: PromptQL project ID, Supabase ref, DigitalOcean project and Droplet IDs, image digest, auth volume name, gateway hostname, and gateway provider ID. Keep the record in the install bot with its authorized audience, not in source control. After a timeout, re-read state and validate ownership before retrying. Do not recreate resources or switch projects to get around an access failure. If a step is blocked, report the failing check and the specific grant or decision needed.

Use the secure connection flow for integration credentials and an approved secret store for deployment secrets. Never put secret values, pairing codes, phone numbers, or recorded messages in chat summaries, artifacts, Git, command arguments, or logs. Redact upstream errors and retain only safe metadata. Never delete a volume, database, bucket, Droplet, or integration as automatic cleanup for a partially completed deployment.
