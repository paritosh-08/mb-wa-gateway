# One-DM relay — offline prototype

Run `node --test test/relay-prototype.test.js` from the workspace root. The tests use fabricated WhatsApp events, a mock private bot, a mock reply service and a temporary directory. There are no network adapters, tokens, real identifiers, or recorder/Compose changes. The existing recorder image does not include `prototype/`.

The prototype accepts a successfully stored, recent incoming text message in one exact configured DM. It ignores groups, other DMs, aliases, our own messages, history replay, attachments, and unrecognized payloads. It checks that the opt-in covers the exact peer, bot and service identity before posting and again before replying. The response must match the bot, service and request; the reply destination is always the original fixed peer. The prototype never acts on instructions inside message text.

The duplicate guard claims a hash of the peer/message ID before posting, using an empty file in a private temporary directory. A replay after a process restart does not send twice. This chooses at-most-once attempts: if delivery is uncertain or a run stops after claiming, the prototype does not retry and may miss a reply. It is not an outbox or a promise of exactly-once delivery. No WhatsApp IDs, text, or replies are written to the claim files.

Before a live test, agree on one approved test peer, the intended existing bot in a private PromptQL room, Enba's authorization and the exact AIswini service-account opt-in. Verify destination membership and scoped credentials, prove real reply correlation and delivery against those test endpoints, and decide what to do with ambiguous delivery. Never enable group relay. Supabase claim-based access, attachments in the relay, and enrichment are separate work.
