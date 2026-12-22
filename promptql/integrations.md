# Check and connect integrations

Run this from the [install bot](bot.md) once it is private. A fresh project may have none of these connections. The bot checks each one and prompts the user for what is missing. It does not ask for a token in chat.

| Connection | API origin | Used for | When |
| --- | --- | --- | --- |
| Supabase Management | `https://api.supabase.com` | Create or find the project, run migrations, create keys | Preflight |
| DigitalOcean | `https://api.digitalocean.com` | Create the Droplet, firewall and SSH key | Preflight |
| WhatsApp gateway | The gateway's own HTTPS origin | Status, link, unlink and history | [After deployment](gateway.md) |

PromptQL's built-in Supabase integration reaches one existing project's data API. It cannot create projects or run migrations, so it does not replace the Supabase Management connection.

## Check, then prompt

For each connection:

1. **Look it up.** Query `saas_integrations_providers` by service name and by base URL, including built-in and custom providers. Read `project_integrations { enabled user_credentials { status } }` as the user who asked for the install. A shared connection needs to be enabled. A personal one also needs that user's credential to be active.
2. **If it is ready,** make a read-only call and compare the account with the one the user named: `GET /v1/organizations` for Supabase, `GET /v2/account` for DigitalOcean. Ask if there is more than one match. Do not pick an account silently.
3. **If it exists but is not connected,** say which account to connect and what the bot will do with it, then show `<connect_integration provider_id="..." />` in the same message.
4. **If it does not exist,** tell the user it is missing and offer to add it. Follow the **Custom Integrations** page in PromptQL's product wiki. Ask whose access it should use and wait for the answer. Recommend a personal connection, because these tokens can create billable resources and change data. Create the provider, then show the connect card.
5. **Wait, then check again.** Continue only after the read-only call works. If the user cannot connect a shared integration, a project admin needs to do it; retrying does not help.

If the user declines or lacks access, stop before creating anything and say which connection is missing and who can add it.

## Settings for new connections

Both are API-key providers with `credential_scope: "user"` when the user picks a personal connection, and this credential rule: `[{"header":"Authorization","prefix":"Bearer "}]`. The credential goes only in the connect form. Never place it in the provider definition.

- **Supabase Management:** base URL `https://api.supabase.com`. The user creates an access token under [Account, Access Tokens](https://supabase.com/dashboard/account/tokens). It acts with that account's access, so use an account that belongs to the intended organization and suggest an expiry date.
- **DigitalOcean:** base URL `https://api.digitalocean.com`. The user creates a token under [API, Tokens](https://cloud.digitalocean.com/account/api/tokens) in the intended team. Choose custom scopes for Droplets, firewalls, SSH keys and tags, plus projects if the Droplet will be assigned to one. Leave out delete access.

Put the token page and these steps in `user_instructions` so they appear in the connect form. If a call later fails with a permission error, report the missing scope and ask the user to update the token.

## Keep the connections narrow

- Leave approval on for writes. Do not add an approval rule that covers a whole provider.
- PromptQL creates a wiki page for each new custom connection. Other project members may be able to read it even when the connection is personal. Keep `description` and `wiki_notes` free of account names, resource IDs, phone numbers and secrets. [Wiki pages](wiki.md) covers moving the gateway's page to a private scope.
- After the install, ask whether to keep the Supabase and DigitalOcean connections. The running gateway does not need them; upgrades and repairs do.
- Do not add the Supabase database as a PromptQL data source. It is not needed, and it can expose recorded messages and unrelated tables to more people than intended. The [app](app.md) reads the archive on its own server.
