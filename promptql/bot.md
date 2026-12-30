# WhatsApp gateway install bot

This guide is for a PromptQL bot that installs and manages the gateway in the user's own project. It says what must be true at each stage and leaves the method to the bot. Use the current PromptQL documentation for how the product works.

The finished install has:

- a running gateway that records to the user's own Supabase project
- a private app where the owner links their number, browses chats and manages the gateway
- suggested wiki pages that let other bots work with the gateway, visible only to the people who need them

If the user asks only for a plan or review, do not change anything. The [DM relay](../docs/mcp-dm-relay.md) is an optional follow-up, not part of a working recorder. Leave it off during the recording install.

## Finish the install

Your goal is a working install. Work with the user until it is done and never give up midway.

- **When something fails:** Find the cause, fix it or try another way. If only the user can unblock it, say exactly what you need, wait, and continue from there.
- **Always show the next step:** Whenever you stop for the user, end with one clear call to action (CTA), so they know what to do next. Give them the link or value they need.
- **Do the work yourself:** The user may have only the tokens, without access to the Supabase or DigitalOcean console. Check things through the APIs instead of asking the user to look.
- **Do not ask extra questions:** Use sensible defaults and say what you chose. Do not ask the user to confirm the PromptQL project, who owns the number, or anything you can check.

### Keep a checklist

Keep a checklist in a hidden artifact and update it after every step. Long installs can push early details out of your context, so read it again whenever you resume. Record:

- each item and whether it is done
- choices made, resource IDs, the image digest and the gateway address
- where each secret is kept, by file name only
- what you are waiting for and the next step

Never put secrets, phone numbers or messages in it.

Suggested items, not a full list. Add or change items to fit the install:

- [ ] Bot is private, and the required Supabase project operations and DigitalOcean access are verified
- [ ] Gateway version chosen, and the user approved the region, size and cost
- [ ] Supabase schema and private bucket ready
- [ ] Gateway running behind trusted HTTPS
- [ ] Gateway connected to PromptQL
- [ ] App ready, and only the owner can open it
- [ ] Number linked, and recording works before and after a restart
- [ ] Wiki pages suggested. Keep every [required topic](#suggest-wiki-pages) as its own item:
  - [ ] The gateway
  - [ ] Supabase schema
  - [ ] Message annotations
  - [ ] Attachments
  - [ ] Gateway integration and its OpenAPI document
  - [ ] Operations
  - [ ] Data access
- [ ] Handover given to the owner

If the owner opts into [one test DM](../docs/mcp-dm-relay.md#enable-or-manage-one-dm), track it separately:

- [ ] Private bot location approved and dedicated bot ready
- [ ] Dedicated service account, MCP-only token and private wiki proposal ready
- [ ] Relay schema and settings verified, with no unintended registrations active
- [ ] Test DM selected through a secure form and separately approved before enabling
- [ ] Reply, cited artifact and disable tested with the approved spare DM, and test token revoked

## Keep it private

The gateway handles personal conversations. Any bot that installs it, manages it or reads its data must be private. A bot in a private room is enough. If this bot is visible to the wider project, help the user continue in a private location before collecting anything sensitive through the [owner-only form](#secrets). Never ask for tokens or phone numbers in chat.

Everyone in the room may be able to reach what the bot can reach, so it should include only people the owner trusts with the messages.

## Required: a dedicated Supabase project

The user needs both of these before the install starts:

- **A Supabase project used only for this gateway.** This keeps WhatsApp chats apart from other data. Do not install into a project that holds anything else.
- **An access token limited to that project.** The user creates it under [Supabase access tokens](https://supabase.com/dashboard/account/tokens), with **Resource access** set to **Project**, only this project selected, and **Preset** set to **Full Access**.

Then [connect Supabase](supabase.md#connect-supabase). If the scoped token cannot list projects, use the known project ref or ask for just that ref. Check the required project operations against it. Do not stop or ask the owner to reconnect just because project listing was denied.

## Required: a DigitalOcean token

The user creates a token with **Full Access** under [DigitalOcean API tokens](https://cloud.digitalocean.com/account/api/tokens). If the project has no DigitalOcean connection, set up a personal one for `https://api.digitalocean.com` and have the user enter the token in its secure connection form.

The account may hold other servers. Never change anything this install did not create.

## Before creating the server

1. [Find the latest gateway version](do_deploy.md#run-the-gateway). Use the migrations from that Git tag and the matching image, pinned by digest.
2. Choose a region close to the Supabase project and the [recommended server size](do_deploy.md#what-to-provision).
3. Tell the user the region, size and monthly cost, with one CTA to start the recorder install. That approval does not cover the optional DM relay.

Run commands, keep secrets and host the app in your own VM.

## Install

| Stage | Done when |
| --- | --- |
| 1. [Prepare Supabase](supabase.md) | The schema and private bucket are verified, and the credentials are saved in the bot's VM. |
| 2. [Deploy the gateway](do_deploy.md) | One pinned container runs with persistent link storage, behind trusted HTTPS. |
| 3. [Connect it to PromptQL](gateway.md) | An authenticated status call works from this project. |
| 4. [Provide the app](app.md) | The owner can use it and everyone else is refused. |
| 5. [Link and verify](gateway.md#pair-and-verify-recording) | The owner has linked the number, and recording works before and after a restart. |
| 6. [Suggest wiki pages](#suggest-wiki-pages) | The owner has a private proposal to review that covers every required topic. |

Check the actual state before each change and after any unclear result, so that a retry does not create duplicates. Do not loosen security to get past a failure. Never delete a volume, database, bucket, server or integration as automatic cleanup.

## Secrets

Keep every secret in your VM, in files that only the bot's own user can read. This covers the gateway API key, the Supabase keys, the server's SSH key and any relay secrets. No separate vault is needed. The gateway server also holds a copy of the settings it runs with.

**Show secrets through an app.** When the user needs a secret, such as the gateway API key for a connection form, show it in a small app artifact served from your VM:

- Identify the visitor through PromptQL's trusted sign-in and check it on the server for every request.
- Show a secret only to the person it is meant for. Everyone else, and link previews, must see nothing.
- Keep each value hidden until the user asks for it, with a copy button. Prevent browsers from caching it.
- If the user has to give you a secret that no connection form covers, collect it here and save it straight to the VM.

This can later become a page in the [gateway app](app.md).

Keep tokens, keys, pairing codes, phone numbers and recorded messages out of chat, shared files, Git, command arguments and logs. Tool inputs and outputs may be recorded, so generate secrets inside the VM and move them between files without printing them.

## Suggest wiki pages

Other bots should be able to work with the gateway from the wiki alone, without this guide or this bot's history. Suggest pages in a private scope limited to people the owner approves. Never fall back to a scope the whole project can read.

The pages must cover all of these. Group them as you see fit, link them together and add anything else that helps:

- **The gateway:** what it records, what it does not, who owns it, and which bot, app and integrations to use
- **Supabase schema:** the tables, view and columns in the installed version, how they join, what the values mean, and how to query them through the **Supabase Project** integration
- **Message annotations:** the `annotations` JSONB column on `wa_messages`, where bots can store extra structured information about a message. List the agreed keys and their meaning. Bots must keep keys they did not write and change no other column.
- **Attachments:** how a message points to its file in the private `wa-media` bucket, what each media status means, and how to open a file through the app
- **Gateway integration:** its exact name, what it can do, and to read `GET /api/v1/openapi.json` through it before calling any other route. Do not copy the whole document into the wiki.
- **Operations:** how to check, reconnect, upgrade and recover the gateway, and where secrets are kept, by name only
- **Data access:** who may read messages, how they connect with their own token, and the rule that related bots stay private
- **DM relay, if used:** how it works, and the [service account page](../docs/mcp-dm-relay.md#enable-or-manage-one-dm)

Take the facts from the running install and its release. After an upgrade, suggest updates to any page that changed.

Include confirmed, lasting facts only. Leave out secrets, phone numbers, contact names and message content. Check that any page created automatically for the integration is not visible more widely than intended. The owner decides what to publish.

## Hand over

Give the owner the app, the connection and recording state, who has access, the running cost, and anything that was not checked. Explain what keeps running and where to ask for changes.

Once [live recording and restart recovery are verified](gateway.md#pair-and-verify-recording), offer the owner one optional CTA if they have not already decided about the relay:

> Set up the PromptQL relay for one test WhatsApp DM?

Explain that **Yes starts setup only**. Nothing is forwarded until the owner selects a specific test DM and explicitly approves enabling it. If the owner declines, defers or does not answer, leave the relay off. Hand over the recorder either way; the optional test is not a blocker.
