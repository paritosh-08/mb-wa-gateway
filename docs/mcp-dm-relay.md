# PromptQL MCP DM relay foundation

**Offline only.** The executable does not call the MCP adapter or attach the multi-DM relay to a WhatsApp socket. There is no opt-in endpoint, reply adapter, configuration flag, or live test in this change. The recorder and Supabase settings are unchanged.

## Routing and delivery

- Each opted-in direct chat is identified by the linked WhatsApp account and the exact incoming chat address. An operator assigns one existing private PromptQL bot to that chat. A binding revision and enable time identify that specific consent. Reusing one bot across two active chats is rejected. No chat text can select a destination or credential.
- An eligible new inbound plain-text message needs no keyword or mention. The relay does not accept groups, own-message echoes, inferred address aliases, history, attachments, view-once/disappearing messages, or text with unrecognized context. A bounded queue keeps ordering within each DM and allows separate DMs to progress independently.
- The coordinator requires the same binding and current link before asking and before replying. It claims a hash of the linked account, chat and WhatsApp message ID before asking. It never retries an ambiguous post or send; a timeout, disconnect, or crash can miss a reply. A production claim store must persist across restarts. Opt-in to relay is not permission to read or share the archive.
- The MCP write adapter uses the Streamable HTTP SDK and a dedicated PAT, separate from the gateway management token. It calls `ask_promptql` with the existing `thread_id` and `agent_response: force_respond`. It requires a successful receipt for that bot and a nonempty string event cursor. It does not create a bot, pick a room, follow a redirect, or fall back to another credential.

## Required before enabling

PromptQL’s `get_latest_promptql_thread_response` supports Hydra and v1. On Hydra the event cursor is a lower bound: the tool can combine progress and final posts or include text from a newer turn. `get_promptql_thread_detail` separates individual Hydra posts but marks each as completed and does not identify the final one or the event that prompted it. The gateway needs a final-only result with reliable attribution to the exact bot and submitted event. The coordinator tests that contract with a fixture. The MCP adapter intentionally only implements the write side; do not wire it alone to live ingress. This change requires no MCP server changes.

Before opening the live path, verify an exact-result approach against Hydra and v1, verify the private bot assignments and dedicated credential’s actual grants, decide how operators record and revoke consent, and bind eligibility and sending to the original connected socket. Unlink, rebind, and standalone consent revocation need to stop later replies. Confirm credential and data isolation from the archive. Run an approved spare-DM smoke test before testing two opted-in DMs interleaved.

Run the offline checks with `bun test test/dm-relay.test.ts test/promptql-relay-mcp.test.ts` after installing dependencies. No credentials or external service are needed.
