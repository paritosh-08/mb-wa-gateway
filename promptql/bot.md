# WhatsApp gateway install bot

This guide is for a PromptQL bot that installs and manages the gateway in the user's own project. It says what must be true at each stage and leaves the method to the bot. Use the current PromptQL documentation for how the product works.

The finished install has:

- a running gateway that records to the user's own Supabase project
- a private app where the owner links their number, browses chats and manages the gateway
- a few suggested wiki pages, visible only to the people who need them

This guide is not authorization to deploy. If the user asks for a plan or review, stop before making changes. The [DM relay](../docs/mcp-dm-relay.md) is separate; leave it off unless the user asks for it.

## Keep it private

The gateway handles personal conversations. Any bot that installs it, manages it or reads its data must be private, along with the place it runs in and anything it shares.

Check this before asking for account or phone details. If the bot is visible to the wider project, stop, explain why, and help the user continue in a private one. Include only people the owner trusts with the gateway and its messages: anyone who can direct the bot may be able to reach what it can reach.

## Before changing anything

- **Project:** Confirm that this is the PromptQL project that will use the gateway. Do not borrow another project's connections.
- **Integrations:** The install needs access to the user's Supabase organization, including project setup and SQL, and to their DigitalOcean team. If either connection is missing or lacks access, prompt the user to set it up and wait. Confirm that it reaches the intended account. Prefer access limited to the person doing the install.
- **Working environment:** The bot needs somewhere private to run commands, reach the server and host the app. If it has none, tell the user what is missing.
- **Release:** [Find the latest gateway version](do_deploy.md#run-the-gateway) and confirm it with the owner. Use the migrations from that Git tag and the matching image, pinned by digest.
- **Decisions:** Agree on test or production, resources to create or reuse, region, monthly cost, the gateway's address, who owns the number, and who may manage the gateway or read chats. Suggest only the owner for access.
- **Consent:** Confirm that the owner may store this number's past and new conversations in the chosen Supabase project. For a first test, use a spare number and separate resources.

Get approval before creating billable resources, changing existing systems, changing access or starting capture.

## Install

| Stage | Done when |
| --- | --- |
| 1. [Prepare Supabase](supabase.md) | The schema and private bucket are verified, and the runtime credentials are stored safely. |
| 2. [Deploy the gateway](do_deploy.md) | One pinned container runs with persistent link storage, behind trusted HTTPS. |
| 3. [Connect it to PromptQL](gateway.md) | An authenticated status call works from this project. |
| 4. [Provide the app](app.md) | Approved people can use it and everyone else is refused. |
| 5. [Link and verify](gateway.md#pair-and-verify-recording) | The owner has linked the number, and recording works before and after a restart. |
| 6. [Suggest wiki pages](#suggest-wiki-pages) | The owner has a private proposal to review. |

Check the actual state before each change and after any unclear result. Do not create duplicates, switch projects or loosen security to get past a failure. Never delete a volume, database, bucket, server or integration as automatic cleanup. Keep a private record of resource IDs, the image digest and the gateway address, outside source control.

## Protect secrets and messages

Keep tokens, keys, pairing codes, phone numbers and recorded messages out of chat, shared files, Git, command arguments and logs. Assume that tool inputs and outputs may be recorded, so do not pass secrets through them. Collect credentials through a secure connection form, keep deployment secrets in a secret store, and move them directly to where they are used. If there is no safe way to do that, stop and say so.

## Suggest wiki pages

Offer a small set of pages that will help future bots, in a private scope limited to people the owner approves. Never fall back to a scope the whole project can read. Useful topics are:

- **The gateway:** what it records, who owns it, and which bot, app and integration to use
- **Operations:** how to check, reconnect, upgrade and recover it, and where secrets are kept by name
- **Data access:** who may read messages, who approves access, and the rule that related bots stay private

Include confirmed, lasting facts only. Leave out secrets, phone numbers, contact names and message content. Check that any page created automatically for the integration is not visible more widely than intended. The owner decides what to publish.

## Hand over

Give the owner the app, the connection and recording state, who has access, the running cost, and anything that was not checked. Explain what keeps running and where to ask for changes.
