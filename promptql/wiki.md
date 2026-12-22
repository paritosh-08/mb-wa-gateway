# Suggest wiki pages

Run this from the [install bot](bot.md) near the end of the install, using facts from this deployment. The pages help later bots work with the gateway without repeating the setup. They are suggestions: the owner reviews and applies them.

## Use a private scope

Pages in the `general` scope can be read by all regular project members. Do not put gateway pages there.

1. Suggest a scope such as `whatsapp-gateway` and the people who should have access. Default to the owner and the approved gateway operators. Ask the owner to confirm before creating it or adding anyone.
2. Check whether the scope exists. If not, create it with `create_scope`. Keep its name and description neutral, with no phone numbers or customer names.
3. Set access with `set_scope_user_mappings`. This call replaces the whole list, so read the current list first and include everyone who should stay. Read it back afterwards.
4. Connecting the gateway integration also creates a wiki page, usually named after the integration. Check its scope. If it is wider than the private scope, ask the owner to change it on that page. A wiki proposal cannot move a page between scopes.

If the owner does not want a private scope, skip the wiki pages. Do not fall back to `general`.

## Pages to suggest

Keep each page short and link them to each other. Search first, and update a matching page in the same scope instead of adding a second one.

| Page | Include |
| --- | --- |
| **WhatsApp Gateway** | What it records, whether this is test or production, who owns it, the private room or bot to use, the integration to use, a link to the app, and what it does not do. |
| **WhatsApp Gateway Operations** | How to check status, reconnect, link again, upgrade and roll back. The certificate check, the firewall's dependence on outbound IPs, where secrets are kept by name, backups, and links to this playbook. |
| **WhatsApp Data Access** | Who may read messages and who can approve more people. Bots that use the gateway or its data stay private. Messages are not copied to public rooms, general wiki pages or shared artifacts. Agreed retention, if there is one. |

If the gateway has its own private room, suggest linking the first page as the room's page so every bot there starts with it. Do this only if everyone in the room has access to the scope.

Add a relay page only after the relay has been set up and verified separately.

## What to leave out

The private scope is still not a secret store. Leave out tokens, keys, pairing codes, phone numbers, contact and group names, chat IDs and message text. Leave out details that change often, such as counters, the image digest or the certificate's current expiry; point to where to check them. Record only confirmed facts and decisions. Do not add plans or untested steps as if they work.

## Propose them

Put the pages in one wiki update artifact for the private scope, following PromptQL's **Wiki Update Artifact** product wiki page. A proposal can contain pages for only one scope. Before showing it, confirm that the scope is not `general`, that each page's facts match the current install, and that nothing from the list above slipped in.

Show the proposal in the private bot and tell the owner who will be able to read it. After they apply it, open a page as an approved user to confirm that the scope is right.
