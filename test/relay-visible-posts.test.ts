import { expect, test } from 'bun:test';
import { z } from 'zod';
import { makeVisiblePostReader } from '../src/relay-visible-posts.ts';

const id = '4ee0b20f-9862-4ddb-b344-f723bffb878a';
const other = 'cede543d-158c-4c01-baab-de4080f790f7';
const quoted = 'd3878539-a23a-43af-a33e-74ced974f1b2';
const instant = '2026-12-21T13:12:01Z';
const event = (n: string, event_data: object, thread_id = id) => ({ thread_id, thread_event_id: n, event_data, created_at: instant });
const v1 = (type: string, text: string) => ({ AgentMessage: { update: { content: { interaction_update: { main_agent: { action_completed: { result: { agent_loop_action_result_type: type, message: text } } } } } } } });
const env = { endpoint: 'https://fixture.invalid/v1/graphql', projectId: other, token: 'test-token' };
function setup(runtime: 'hydra' | 'v1' | null, data: { events?: unknown[], bodies?: unknown[], visibility?: string } = {}) {
  const calls: string[] = [];
  const adapter = makeVisiblePostReader(env, async (url, init) => {
    expect(url.href).toBe(env.endpoint);
    expect(init.redirect).toBe('error');
    expect(new Headers(init.headers).get('authorization')).toBe('pat test-token');
    expect(new Headers(init.headers).get('x-ddn-project-id')).toBe(other);
    const { query, variables } = z.object({ query: z.string(), variables: z.object({ id: z.string(), kind: z.string().optional() }) }).parse(JSON.parse(String(init.body)));
    expect(variables.id).toBe(id);
    const name = query.split(' ')[1]?.split('(')[0] ?? '';
    calls.push(name);
    switch (name) {
      case 'RelayBoundary': return Response.json({ data: { threads_v2_by_pk: { thread_id: id, agent_version: runtime, room_id: null, visibility: data.visibility ?? 'PRIVATE', deleted_at: null } } });
      case 'RelayPage': {
        expect(variables.kind).toBe(runtime === 'hydra' ? 'AgentChatMessage' : 'AgentMessage');
        expect(query).toContain('event_data: {_has_key: $kind}, is_chat_visible: {_eq: true}');
        return Response.json({ data: { thread_events: data.events ?? [] } });
      }
      case 'RelaySource': return Response.json({ data: { thread_events: [event('6', { UserChatMessage: { message_id: quoted } })] } });
      case 'RelayNewest': return Response.json({ data: { thread_events: [event('4', {})] } });
      case 'RelayBodies': return Response.json({ data: { chat_messages: data.bodies ?? [] } });
      default: throw new Error('unexpected operation');
    }
  });
  return { adapter, calls, signal: new AbortController().signal };
}

test('Hydra mirror uses real native quote IDs and returns posts individually in event order', async () => {
  const later = '3b5c2b3c-65a1-4586-bbdd-5dc66d622849';
  const f = setup('hydra', { events: [event('6', { UserChatMessage: { message_id: quoted } }), event('7', { AgentChatMessage: { message_id: other } }), event('8', { AgentChatMessage: { message_id: later } })], bodies: [
    { thread_id: id, message_id: later, content: 'final', reply_to_message_id: null },
    { thread_id: id, message_id: other, content: 'progress', reply_to_message_id: quoted },
  ] });
  expect(await f.adapter.watermark(id, f.signal)).toBe('4');
  expect(await f.adapter.inputMessageId(id, '6', f.signal)).toBe(quoted);
  expect((await f.adapter.page(id, '4', f.signal))?.posts).toEqual([
    { eventId: '7', text: 'progress', postedAt: Date.parse(instant), quoteId: quoted },
    { eventId: '8', text: 'final', postedAt: Date.parse(instant) },
  ]);
});

test('v1 returns completed visible progress and answer posts, not planned actions and intermediate text', async () => {
  const f = setup(null, { events: [event('6', v1('message_sent', 'visible progress')), event('7', v1('code_executed', 'internal')),
    event('8', { AgentMessage: { update: { content: { interaction_update: { main_agent: { action_started: { action: { responding_to_user: { message: 'not sent' } } } } } } } } }),
    event('9', v1('final_response_sent', 'answer'))] });
  expect((await f.adapter.page(id, '4', f.signal))?.posts.map(post => post.text)).toEqual(['visible progress', 'answer']);
  expect(f.calls).not.toContain('RelayBodies');
});

test('not-private target, wrong bot ID and nonmonotonic rows fail closed', async () => {
  const pub = setup('hydra', { visibility: 'PUBLIC' });
  expect(await pub.adapter.watermark(id, pub.signal)).toBeUndefined();
  expect(pub.calls).toEqual(['RelayBoundary']);
  for (const events of [[event('6', {}, other)], [event('6', {}), event('5', {})]]) {
    const f = setup('v1', { events });
    expect(await f.adapter.page(id, '4', f.signal)).toBeUndefined();
  }
});
