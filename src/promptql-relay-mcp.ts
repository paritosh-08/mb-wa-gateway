import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { botId, eventId, relayText } from './dm-relay.ts';
import type { AskOutcome } from './dm-relay.ts';

const endpoint = z.url({ protocol: /^https$/ }).transform(value => new URL(value)).refine(url => {
  const params = [...url.searchParams];
  const project = params[0];
  return !url.username && !url.password && !url.hash && (!params.length ||
    (params.length === 1 && project?.[0] === 'project-name' && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(project[1])));
});
const token = z.string().regex(/^[\x21-\x7e]{1,4096}$/);
const inputs = z.object({ botId, text: relayText }).strict();
const posted = z.object({ status: z.literal('success'), thread_id: botId, thread_event_id: eventId });
const timeLimitMs = 10_000;

// Continue an existing bot through MCP. Reading each visible post and its quote
// target is handled independently of the ask receipt.
export function makePromptqlMcpAsk(config: unknown, fetchFn: FetchLike = globalThis.fetch) {
  const call = makePromptqlMcpCall(config, fetchFn);

  return async (input: unknown, signal: AbortSignal, authorized: () => boolean | Promise<boolean> = () => true): Promise<AskOutcome> => {
    const target = inputs.safeParse(input);
    if (!target.success || signal.aborted) return { kind: 'rejected' };
    const result = await call('ask_promptql', {
      // Preserve external text as text, not PromptQL mention/reference markup.
      // The MCP input also has a three-character minimum.
      thread_id: target.data.botId,
      query: target.data.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').padEnd(3),
      agent_response: 'force_respond',
    }, signal, authorized);
    if (!result.called) return { kind: 'rejected' };
    if (!result.result || result.result.isError) return { kind: 'delivery-unknown' };
    const receipt = posted.safeParse(result.result.structuredContent);
    if (!receipt.success || receipt.data.thread_id !== target.data.botId) return { kind: 'delivery-unknown' };
    return { kind: 'accepted', handle: { botId: receipt.data.thread_id, eventId: receipt.data.thread_event_id } };
  };
}

export function makePromptqlMcpCall(config: unknown, fetchFn: FetchLike = globalThis.fetch) {
  const parsed = z.object({ endpoint, token }).strict().safeParse(config);
  if (!parsed.success) throw new Error('Invalid PromptQL MCP relay configuration');
  const url = parsed.data.endpoint;
  const authorization = `pat ${parsed.data.token}`;
  return async (name: string, args: Record<string, unknown>, signal: AbortSignal, authorized: () => boolean | Promise<boolean> = () => true) => {
    if (signal.aborted) return { called: false };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeLimitMs)]);
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization }, redirect: 'error' },
      // Never follow a redirect with the dedicated PAT (even on SDK background SSE GETs).
      fetch: (target, init) => fetchFn(target, { ...init, redirect: 'error', signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline }),
    });
    const client = new Client({ name: 'mb-wa-gateway', version: '0.1.0' });
    let submitted = false;
    try {
      await client.connect(transport, { signal: deadline, timeout: timeLimitMs });
      if (deadline.aborted || !await authorized() || deadline.aborted) return { called: false };
      submitted = true;
      const result = await client.callTool({ name, arguments: args }, undefined, { signal: deadline, timeout: timeLimitMs });
      return { called: true, result };
    } catch {
      // SDK errors may include upstream bodies. Do not surface text, URLs, or credentials.
      // No authentication fallback and no retry after an ambiguous write.
      return { called: submitted };
    } finally {
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  };
}
