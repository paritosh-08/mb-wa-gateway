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

// Existing PromptQL MCP write contract. This is not an ExactExchange: current
// PromptQL MCP cannot supply a final-only result tied to this specific event.
// Do not wire this to the recorder or submit WhatsApp text before that read exists.
export function makePromptqlMcpAsk(config: unknown, fetchFn: FetchLike = globalThis.fetch) {
  const parsed = z.object({ endpoint, token }).strict().safeParse(config);
  if (!parsed.success) throw new Error('Invalid PromptQL MCP relay configuration');
  const url = parsed.data.endpoint;
  const authorization = `pat ${parsed.data.token}`;

  return async (input: unknown, signal: AbortSignal): Promise<AskOutcome> => {
    const target = inputs.safeParse(input);
    if (!target.success || signal.aborted) return { kind: 'rejected' };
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
      if (deadline.aborted) return { kind: 'rejected' };
      submitted = true;
      const result = await client.callTool({ name: 'ask_promptql', arguments: {
        // The MCP input has a three-character minimum. Keep short messages, e.g. "?".
        thread_id: target.data.botId, query: target.data.text.padEnd(3), agent_response: 'force_respond',
      } }, undefined, { signal: deadline, timeout: timeLimitMs });
      if (result.isError) return { kind: 'delivery-unknown' };
      const receipt = posted.safeParse(result.structuredContent);
      if (!receipt.success || receipt.data.thread_id !== target.data.botId) return { kind: 'delivery-unknown' };
      return { kind: 'accepted', handle: { botId: receipt.data.thread_id, eventId: receipt.data.thread_event_id } };
    } catch {
      // SDK errors may include upstream bodies. Do not surface text, URLs, or credentials.
      // No authentication fallback and no retry after an ambiguous write.
      return { kind: submitted ? 'delivery-unknown' : 'rejected' };
    } finally {
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    }
  };
}
