# WhatsApp gateway install bot

This guide is for a PromptQL bot that installs and manages the gateway in the user's own project. It says what must be true at each stage and leaves the method to the bot. Use the current PromptQL documentation for how the product works.

The finished install has:

- a running gateway that records to the user's own Supabase project
- a private app where the owner links their number, browses chats and manages the gateway
- a few suggested wiki pages, visible only to the people who need them

If the user asks only for a plan or review, do not change anything. The [DM relay](../docs/mcp-dm-relay.md) is separate; leave it off unless the user asks for it.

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

- [ ] Bot is private, and the Supabase and DigitalOcean tokens work
- [ ] Gateway version chosen, and the user approved the region, size and cost
- [ ] Supabase schema and private bucket ready
- [ ] Gateway running behind trusted HTTPS
- [ ] Gateway connected to PromptQL
- [ ] App ready, and only the owner can open it
- [ ] Number linked, and recording works before and after a restart
- [ ] Wiki pages suggested
- [ ] Handover given to the owner

If the user asks for the [DM relay](../docs/mcp-dm-relay.md):

- [ ] Relay migration applied and relay settings deployed
- [ ] For each DM: private bot, service account and its wiki page ready, and the DM enabled
- [ ] Replies, a cited artifact and disabling tested with a spare DM

## Keep it private

The gateway handles personal conversations. Any bot that installs it, manages it or reads its data must be private. A bot in a private room is enough. If this bot is visible to the wider project, help the user continue in a private room before asking for tokens or a phone number.

Everyone in the room may be able to reach what the bot can reach, so it should include only people the owner trusts with the messages.

## Required: a dedicated Supabase project

The user needs both of these before the install starts:

- **A Supabase project used only for this gateway.** This keeps WhatsApp chats apart from other data. Do not install into a project that holds anything else.
- **An access token limited to that project.** The user creates it under [Supabase access tokens](https://supabase.com/dashboard/account/tokens), with **Resource access** set to **Project**, only this project selected, and **Preset** set to **Full Access**.

Then [connect Supabase](supabase.md#connect-supabase).

## Required: a DigitalOcean token

The user creates a token with **Full Access** under [DigitalOcean API tokens](https://cloud.digitalocean.com/account/api/tokens). If the project has no DigitalOcean connection, set up a personal one for `https://api.digitalocean.com` and have the user enter the token in its secure connection form.

The account may hold other servers. Never change anything this install did not create.

## Before creating the server

1. [Find the latest gateway version](do_deploy.md#run-the-gateway). Use the migrations from that Git tag and the matching image, pinned by digest.
2. Choose a region close to the Supabase project and the [recommended server size](do_deploy.md#what-to-provision).
3. Tell the user the region, size and monthly cost, with one CTA to start. This is the only approval the install needs.

Run commands, keep secrets and host the app in your own VM.

## Install

| Stage | Done when |
| --- | --- |
| 1. [Prepare Supabase](supabase.md) | The schema and private bucket are verified, and the credentials are saved in the bot's VM. |
| 2. [Deploy the gateway](do_deploy.md) | One pinned container runs with persistent link storage, behind trusted HTTPS. |
| 3. [Connect it to PromptQL](gateway.md) | An authenticated status call works from this project. |
| 4. [Provide the app](app.md) | The owner can use it and everyone else is refused. |
| 5. [Link and verify](gateway.md#pair-and-verify-recording) | The owner has linked the number, and recording works before and after a restart. |
| 6. [Suggest wiki pages](#suggest-wiki-pages) | The owner has a private proposal to review. |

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

Offer a small set of pages that will help future bots, in a private scope limited to people the owner approves. Never fall back to a scope the whole project can read. Useful topics are:

- **The gateway:** what it records, who owns it, and which bot, app and integration to use
- **Operations:** how to check, reconnect, upgrade and recover it, and where secrets are kept by name
- **Data access:** who may read messages, and the rule that related bots stay private

Include confirmed, lasting facts only. Leave out secrets, phone numbers, contact names and message content. Check that any page created automatically for the integration is not visible more widely than intended. The owner decides what to publish.

## Hand over

Give the owner the app, the connection and recording state, who has access, the running cost, and anything that was not checked. Explain what keeps running and where to ask for changes.
