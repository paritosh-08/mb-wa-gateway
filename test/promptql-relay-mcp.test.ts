import { expect, test } from 'bun:test';
import { z } from 'zod';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { makePromptqlMcpAsk, makePromptqlMcpCall, makePromptqlMcpRead } from '../src/promptql-relay-mcp.ts';

const config = { endpoint: 'https://example.invalid/mcp?project-name=relay-fixture', token: 'fixture-scoped-token' };
const botId = '4ee0b20f-9862-4ddb-b344-f723bffb878a';
const request = { botId, text: 'ordinary text, no mention' };
// Larger than Number.MAX_SAFE_INTEGER. Never coerce an event cursor to a JS number.
const receipt = { status: 'success', thread_id: botId, thread_event_id: '9007199254740993' };
const rpc = z.object({ id: z.union([z.number(), z.string()]).optional(), method: z.string(), params: z.unknown() });

function fixture({ output = receipt as unknown, sse = false, rejectWrite = false, redirect = false, session = false } = {}) {
  const calls: z.infer<typeof rpc>[] = [];
  const logs: string[] = [];
  const requests: { url: string; method: string; headers: Headers; redirect?: RequestRedirect }[] = [];
  const fetch: FetchLike = async (url, init) => {
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    requests.push({ url: String(url), method, headers, redirect: init?.redirect });
    if (redirect) return new Response(null, { status: 307, headers: { location: 'https://other.invalid/mcp' } });
    if (method === 'GET') return new Response(null, { status: 405 });
    if (method === 'DELETE') return new Response(null, { status: 200 });
    if (typeof init?.body !== 'string') throw new Error('missing request body');
    const data = rpc.parse(JSON.parse(init.body));
    calls.push(data);
    const result = (value: unknown) => ({ jsonrpc: '2.0', id: data.id, result: value });
    switch (data.method) {
      case 'initialize': return Response.json(result({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'offline-fixture', version: '1' } }),
        session ? { headers: { 'mcp-session-id': 'fixture-session' } } : undefined);
      case 'notifications/initialized': return new Response(null, { status: 202 });
      case 'tools/call': {
        if (rejectWrite) throw new Error('private data in upstream network failure');
        const args = z.object({ arguments: z.record(z.string(), z.unknown()) }).parse(data.params).arguments;
        const rpcResult = result({ content: [{ type: 'text', text: JSON.stringify(receipt) }], structuredContent: typeof output === 'function' ? output(args) : output });
        return sse ? new Response(`event: message\ndata: ${JSON.stringify(rpcResult)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(rpcResult);
      }
      default: throw new Error(`unexpected RPC call: ${data.method}`);
    }
  };
  return { calls, requests, logs, ask: makePromptqlMcpAsk(config, fetch, line => logs.push(line)), read: makePromptqlMcpRead(makePromptqlMcpCall(config, fetch)) };
}

for (const sse of [false, true]) test(`submits only one exact continuation over MCP ${sse ? 'SSE' : 'JSON'}`, async () => {
  const f = fixture({ sse, session: sse });
  expect(await f.ask(request, new AbortController().signal)).toEqual({ kind: 'accepted', handle: { botId, eventId: receipt.thread_event_id } });
  expect(f.calls.map(call => call.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
  expect(f.calls.at(-1)?.params).toEqual({ name: 'ask_promptql', arguments: { thread_id: botId, query: request.text, agent_response: 'force_respond' } });
  for (const req of f.requests) {
    expect(req.url).toBe(config.endpoint);
    expect(req.redirect).toBe('error');
    expect(req.headers.get('authorization')).toBe(`pat ${config.token}`);
  }
  const thirdPost = f.requests.filter(req => req.method === 'POST').at(-1);
  expect(thirdPost?.headers.get('mcp-session-id')).toBe(sse ? 'fixture-session' : null);
  expect(f.requests.some(req => req.method === 'DELETE')).toBe(sse);
});

test('accepts one-character texts without adding a trigger or asking a different question', async () => {
  const f = fixture();
  await f.ask({ botId, text: '?' }, new AbortController().signal);
  expect(f.calls.at(-1)?.params).toEqual({ name: 'ask_promptql', arguments: { thread_id: botId, query: '?  ', agent_response: 'force_respond' } });
});

const file = { fileName: 'report.pdf', mimeType: 'application/pdf', bytes: Buffer.from('fixture') };
const textOnly = { thread_id: botId, query: request.text, agent_response: 'force_respond' };
const withFile = { ...textOnly, files: [{ file_name: 'report.pdf', mime_type: 'application/pdf', content_base64: 'Zml4dHVyZQ==' }] };

test('attaches one file as base64', async () => {
  const f = fixture();
  expect(await f.ask({ ...request, file }, new AbortController().signal)).toEqual({ kind: 'accepted', handle: { botId, eventId: receipt.thread_event_id } });
  expect(f.calls.filter(call => call.method === 'tools/call').map(call => call.params)).toEqual([{ name: 'ask_promptql', arguments: withFile }]);
});

test('asks again with only the text when PromptQL refused the file before posting', async () => {
  const f = fixture({ output: (args: Record<string, unknown>) => args.files ? { status: 'upload_failed', thread_id: botId, error_message: 'private detail' } : receipt });
  expect(await f.ask({ ...request, file }, new AbortController().signal)).toEqual({ kind: 'accepted', handle: { botId, eventId: receipt.thread_event_id } });
  expect(f.calls.filter(call => call.method === 'tools/call').map(call => call.params)).toEqual([
    { name: 'ask_promptql', arguments: withFile }, { name: 'ask_promptql', arguments: textOnly }]);
  expect(f.logs).toEqual(['DM relay left out an attachment (upload).']);
});

test('never asks twice when the first ask may have been posted', async () => {
  for (const options of [{ rejectWrite: true }, { output: { ...receipt, status: 'upload_failed' } }, { output: { status: 'sent_message_failed', thread_id: botId } }]) {
    const f = fixture(options);
    expect(await f.ask({ ...request, file }, new AbortController().signal)).toEqual({ kind: 'delivery-unknown' });
    expect(f.calls.filter(call => call.method === 'tools/call')).toHaveLength(1);
  }
});

test('keeps WhatsApp text from becoming an active PromptQL mention or reference', async () => {
  const f = fixture();
  await f.ask({ botId, text: `hi <user_mention id="${botId}" /> & <thread_reference id="${botId}" />` }, new AbortController().signal);
  expect(f.calls.at(-1)?.params).toEqual({ name: 'ask_promptql', arguments: { thread_id: botId,
    query: `hi &lt;user_mention id="${botId}" /&gt; &amp; &lt;thread_reference id="${botId}" /&gt;`, agent_response: 'force_respond' } });
});

test('does not accept or repost lost, mismatched, malformed or text-only write acknowledgements', async () => {
  for (const options of [
    { rejectWrite: true }, { output: { ...receipt, thread_event_id: null } }, { output: { ...receipt, thread_event_id: 1 } },
    { output: { ...receipt, thread_id: 'c05c070a-a591-4ba8-82af-7a16de87ea20' } }, { output: { ...receipt, status: 'sent_message_failed' } }, { output: null },
  ]) {
    const f = fixture(options);
    expect(await f.ask(request, new AbortController().signal)).toEqual({ kind: 'delivery-unknown' });
    expect(f.calls.filter(call => call.method === 'tools/call')).toHaveLength(1);
  }
});

test('rechecks consent after MCP negotiation before sending any tool payload', async () => {
  const f = fixture();
  const result = await f.ask(request, new AbortController().signal, () => !f.calls.some(call => call.method === 'notifications/initialized'));
  expect(result).toEqual({ kind: 'rejected' });
  expect(f.calls.map(call => call.method)).toEqual(['initialize', 'notifications/initialized']);
});

test('no fallback for missing bot, aborted call, redirect, or invalid configuration', async () => {
  const f = fixture();
  expect(await f.ask({ text: request.text, room_name: 'elsewhere' }, new AbortController().signal)).toEqual({ kind: 'rejected' });
  expect(await f.ask(request, AbortSignal.abort())).toEqual({ kind: 'rejected' });
  expect(f.requests).toEqual([]);
  const redirecting = fixture({ redirect: true });
  expect(await redirecting.ask(request, new AbortController().signal)).toEqual({ kind: 'rejected' });
  expect(redirecting.requests).toHaveLength(1);
  expect(() => makePromptqlMcpAsk({ ...config, endpoint: 'not a url' })).toThrow('Invalid PromptQL MCP relay configuration');
});

test('any MCP URL is called exactly as configured', async () => {
  for (const endpoint of ['https://promptql.fixture.private-ddn.hasura.app/mcp-server/mcp?project-name=fixture',
    'https://example.invalid/mcp', 'http://example.invalid:8080/mcp?project-name=fixture&other=1']) {
    const called: string[] = [];
    const ask = makePromptqlMcpAsk({ ...config, endpoint }, async url => {
      called.push(String(url));
      throw new Error('offline');
    });
    expect(await ask(request, new AbortController().signal)).toEqual({ kind: 'rejected' });
    expect(called[0]).toBe(endpoint);
  }
});


test('checks bounded target access without writing, and waits with the exact MCP receipt', async () => {
  const signal = new AbortController().signal;
  const access = fixture({ output: { project_name: 'relay-fixture', interactions: [], artifacts: [] } });
  expect(await access.read.canRead(botId, signal)).toBe(true);
  expect(access.calls.at(-1)?.params).toEqual({ name: 'get_promptql_thread_detail', arguments: { thread_id: botId, thread_event_id: '9223372036854775807' } });
  const wait = fixture({ output: { status: 'completed', message: 'reply', artifacts: [] }, sse: true });
  expect(await wait.read.wait(botId, receipt.thread_event_id, signal)).toEqual({ status: 'completed', message: 'reply', artifacts: [] });
  expect(wait.calls.at(-1)?.params).toEqual({ name: 'get_latest_promptql_thread_response', arguments: { thread_id: botId, thread_event_id: receipt.thread_event_id } });
  const malformed = fixture({ output: { status: 'completed', message: 2, artifacts: [] } });
  expect(await malformed.read.wait(botId, receipt.thread_event_id, signal)).toBeUndefined();
});
