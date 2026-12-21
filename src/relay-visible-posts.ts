import { z } from 'zod';
import { botId, eventId } from './dm-relay.ts';

const cursor = z.union([eventId, z.number().int().positive().transform(String)]);
const event = z.object({ thread_id: botId, thread_event_id: cursor, event_data: z.record(z.string(), z.unknown()), created_at: z.iso.datetime({ offset: true }) });
const chat = z.object({ thread_id: botId, message_id: botId, content: z.string().max(32_000).nullable(), reply_to_message_id: botId.nullable() });
const metadata = z.object({ thread_id: botId, room_id: z.null(), visibility: z.literal('PRIVATE'), agent_version: z.enum(['hydra', 'v1']).nullable(), deleted_at: z.null() });
const pointer = z.object({ message_id: botId });
const v1Post = z.object({ update: z.object({ content: z.object({ interaction_update: z.object({ main_agent: z.object({ action_completed: z.object({ result: z.object({
  agent_loop_action_result_type: z.enum(['message_sent', 'final_response_sent']), message: z.string().max(32_000),
}) }) }) }) }) }) });
const rows = z.object({ thread_events: z.array(event).max(64) });
const latest = z.object({ thread_events: z.array(event.pick({ thread_id: true, thread_event_id: true })).max(1) });
const messages = z.object({ chat_messages: z.array(chat).max(64) });
const pageSize = 32;
const version = z.object({ threads_v2_by_pk: metadata });
const jsonResponse = z.object({ data: z.unknown(), errors: z.undefined() });
const endpoint = z.url({ protocol: /^https$/ }).transform(url => new URL(url)).refine(url => !url.username && !url.password && !url.search && !url.hash);
const configuration = z.object({ endpoint, token: z.string().regex(/^[\x21-\x7e]{1,4096}$/), projectId: botId }).strict();
const serviceIdentity = 'query RelayIdentity($prefix: String!) { user_tokens(where: {token_prefix: {_eq: $prefix}}, limit: 2) { user_id scope user { is_bot is_active } } }';
const serviceToken = z.object({ user_id: botId, scope: z.tuple([z.object({ type: z.literal('mcp') })]),
  user: z.object({ is_bot: z.literal(true), is_active: z.literal(true) }) });
// user_tokens is isolated to the requesting principal under the user role.
// A prefix lookup narrows the already-authenticated token's metadata; no PAT is returned.
const serviceTokens = z.object({ user_tokens: z.tuple([serviceToken]) });
const eventFields = 'thread_id thread_event_id event_data created_at';
const boundary = 'query RelayBoundary($id: uuid!) { threads_v2_by_pk(thread_id: $id) { thread_id room_id visibility agent_version deleted_at } }';
const newest = 'query RelayNewest($id: uuid!) { thread_events(where: {thread_id: {_eq: $id}}, order_by: {thread_event_id: desc}, limit: 1) { thread_id thread_event_id } }';
const pageQuery = `query RelayPage($id: uuid!, $floor: bigint!, $limit: Int!, $kind: String!) { thread_events(where: {thread_id: {_eq: $id}, thread_event_id: {_gt: $floor}, event_data: {_has_key: $kind}, is_chat_visible: {_eq: true}}, order_by: {thread_event_id: asc}, limit: $limit) { ${eventFields} } }`;
const bodyQuery = 'query RelayBodies($id: uuid!, $ids: [uuid!]!) { chat_messages(where: {thread_id: {_eq: $id}, message_id: {_in: $ids}, superseded_at: {_is_null: true}}, limit: 64) { thread_id message_id content reply_to_message_id } }';
const rootQuery = `query RelaySource($id: uuid!, $event: bigint!) { thread_events(where: {thread_id: {_eq: $id}, thread_event_id: {_eq: $event}}, limit: 1) { ${eventFields} } }`;
export type VisiblePost = Readonly<{ eventId: string; text: string; postedAt: number; quoteId?: string }>;
export type PostPage = { posts: readonly VisiblePost[]; floor: string; more: boolean };
export type VisiblePostReader = ReturnType<typeof makeVisiblePostReader>;

// Companion read-only API under the same scoped identity. Do not try a fallback token.
export function makeVisiblePostReader(config: unknown, fetchFn: (url: URL, init: RequestInit) => Promise<Response> = fetch) {
  const parsed = configuration.safeParse(config);
  if (!parsed.success) throw new Error('Invalid PromptQL relay read configuration');
  const { endpoint: url, token, projectId } = parsed.data;
  async function read(query: string, variables: Record<string, unknown>, signal: AbortSignal) {
    if (signal.aborted) return undefined;
    try {
      const response = await fetchFn(url, { method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: { authorization: `pat ${token}`, 'x-ddn-project-id': projectId, 'x-hasura-role': 'user', 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
      if (!response.ok) return undefined;
      return jsonResponse.safeParse(await response.json()).data?.data;
    } catch { return undefined; }
  }
  async function bot(id: string, signal: AbortSignal) {
    if (!botId.safeParse(id).success) return undefined;
    const row = version.safeParse(await read(boundary, { id }, signal)).data?.threads_v2_by_pk;
    return row?.thread_id === id ? row : undefined;
  }
  function sameBot(input: unknown, id: string) {
    const events = rows.safeParse(input).data?.thread_events;
    return events?.every(row => row.thread_id === id) ? events : undefined;
  }
  return {
    async verifiesServiceAccount(id: string, signal: AbortSignal) {
      const data = serviceTokens.safeParse(await read(serviceIdentity, { prefix: token.slice(0, 11) }, signal)).data;
      return data?.user_tokens[0].user_id === id;
    },
    isPrivate: async (id: string, signal: AbortSignal) => Boolean(await bot(id, signal)),
    async watermark(id: string, signal: AbortSignal) {
      if (!await bot(id, signal)) return undefined;
      const events = latest.safeParse(await read(newest, { id }, signal)).data?.thread_events;
      return events?.every(row => row.thread_id === id) ? events[0]?.thread_event_id ?? '0' : undefined;
    },
    async inputMessageId(id: string, sourceEvent: string, signal: AbortSignal) {
      if (!botId.safeParse(id).success || !eventId.safeParse(sourceEvent).success) return undefined;
      const rows = sameBot(await read(rootQuery, { id, event: sourceEvent }, signal), id);
      if (rows?.length !== 1 || rows[0]?.thread_event_id !== sourceEvent) return undefined;
      return pointer.safeParse(rows[0].event_data.UserChatMessage).data?.message_id;
    },
    async page(id: string, floor: string, signal: AbortSignal): Promise<PostPage | undefined> {
      if (floor !== '0' && !eventId.safeParse(floor).success) return undefined;
      const thread = await bot(id, signal);
      if (!thread) return undefined;
      const kind = thread.agent_version === 'hydra' ? 'AgentChatMessage' : 'AgentMessage';
      const events = sameBot(await read(pageQuery, { id, floor, limit: pageSize, kind }, signal), id);
      if (!events || events.length > pageSize) return undefined;
      let next = floor;
      for (const row of events) {
        if (BigInt(row.thread_event_id) <= BigInt(next)) return undefined;
        next = row.thread_event_id;
      }
      const posts: VisiblePost[] = [];
      if (thread.agent_version !== 'hydra') {
        for (const row of events) {
          const text = v1Post.safeParse(row.event_data.AgentMessage).data?.update.content.interaction_update.main_agent.action_completed.result.message;
          if (text?.trim()) posts.push({ eventId: row.thread_event_id, text, postedAt: Date.parse(row.created_at) });
        }
      } else {
        const pointers = events.flatMap(row => {
          const p = pointer.safeParse(row.event_data.AgentChatMessage).data;
          return p ? [{ eventId: row.thread_event_id, messageId: p.message_id, postedAt: Date.parse(row.created_at) }] : [];
        });
        if (pointers.length) {
          const ids = pointers.map(p => p.messageId);
          const bodies = messages.safeParse(await read(bodyQuery, { id, ids }, signal)).data?.chat_messages;
          if (!bodies || !bodies.every(body => body.thread_id === id && ids.includes(body.message_id))) return undefined;
          const indexed = new Map(bodies.map(body => [body.message_id, body]));
          if (indexed.size !== bodies.length) return undefined;
          for (const p of pointers) {
            const body = indexed.get(p.messageId);
            // A missing or withheld/deleted body is not a post to expose.
            if (body?.content?.trim()) posts.push({ eventId: p.eventId, text: body.content, postedAt: p.postedAt, quoteId: body.reply_to_message_id ?? undefined });
          }
        }
      }
      return { posts, floor: next, more: events.length === pageSize };
    },
  };
}
