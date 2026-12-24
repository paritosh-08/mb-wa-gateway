import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { botId, eventId, relayText } from './dm-relay.ts';
import type { AskOutcome } from './dm-relay.ts';
import { relayMcpUrl } from './relay-config.ts';
import type { Logger } from './boundary.ts';

const endpoint = relayMcpUrl.transform(value => new URL(value));
const token = z.string().regex(/^[\x21-\x7e]{1,4096}$/);
const inputs = z.object({ botId, text: relayText,
  file: z.object({ fileName: z.string().min(1).max(255), mimeType: z.string().min(1).max(255), bytes: z.instanceof(Buffer) }).strict().optional() }).strict();
const posted = z.object({ status: z.literal('success'), thread_id: botId, thread_event_id: eventId });
// PromptQL uploads before it posts, so without an event ID nothing reached the bot.
const notPosted = z.object({ status: z.literal('upload_failed'), thread_event_id: z.null().optional() });
const timeLimitMs = 10_000;
const fileLimitMs = 30_000;

// Continue an existing bot; the ask receipt is required before waiting for a response.
export function makePromptqlMcpAsk(config: unknown, fetchFn: FetchLike = globalThis.fetch, log: Logger = () => {}) {
  const call = makePromptqlMcpCall(config, fetchFn);

  return async (input: unknown, signal: AbortSignal, authorized: () => boolean | Promise<boolean> = () => true): Promise<AskOutcome> => {
    const target = inputs.safeParse(input);
    if (!target.success || signal.aborted) return { kind: 'rejected' };
    const { file } = target.data;
    const send = (attached: typeof file) => call('ask_promptql', {
      // Preserve external text as text, not PromptQL mention/reference markup.
      // The MCP input also has a three-character minimum.
      thread_id: target.data.botId,
      query: target.data.text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').padEnd(3),
      agent_response: 'force_respond',
      ...(attached ? { files: [{ file_name: attached.fileName, mime_type: attached.mimeType, content_base64: attached.bytes.toString('base64') }] } : {}),
    }, signal, authorized);
    let result = await send(file);
    if (file && !result.result?.isError && notPosted.safeParse(result.result?.structuredContent).success) {
      log('DM relay left out an attachment (upload).');
      result = await send(undefined);
    }
    if (!result.called) return { kind: 'rejected' };
    if (!result.result || result.result.isError) return { kind: 'delivery-unknown' };
    const receipt = posted.safeParse(result.result.structuredContent);
    if (!receipt.success || receipt.data.thread_id !== target.data.botId) return { kind: 'delivery-unknown' };
    return { kind: 'accepted', handle: { botId: receipt.data.thread_id, eventId: receipt.data.thread_event_id } };
  };
}

const threadAccess = z.object({ project_name: z.string().min(1), interactions: z.array(z.unknown()).max(10_000), artifacts: z.array(z.unknown()).max(2048) });
const reply = z.object({ status: z.enum(['completed', 'errored', 'agent_declined', 'user_cancelled', 'server_cancelled', 'analyzing', 'waiting_approval', 'unknown']),
  message: z.string().max(32_000).nullish(), artifacts: z.array(z.unknown()).max(2048) });
export type McpReply = z.infer<typeof reply>;
export function makePromptqlMcpRead(call: ReturnType<typeof makePromptqlMcpCall>) {
  return {
    async canRead(id: string, signal: AbortSignal) {
      // Bounded tail suppresses history. The tool does not expose ownership,
      // token scope, or visibility; the operator must verify those in PromptQL.
      const got = await call('get_promptql_thread_detail', { thread_id: botId.parse(id), thread_event_id: '9223372036854775807' }, signal);
      return !signal.aborted && !got.result?.isError && threadAccess.safeParse(got.result?.structuredContent).success;
    },
    async wait(id: string, cursor: string, signal: AbortSignal) {
      const got = await call('get_latest_promptql_thread_response', { thread_id: botId.parse(id), thread_event_id: eventId.parse(cursor) }, signal);
      return signal.aborted || got.result?.isError ? undefined : reply.safeParse(got.result?.structuredContent).data;
    },
  };
}

export function makePromptqlMcpCall(config: unknown, fetchFn: FetchLike = globalThis.fetch) {
  const parsed = z.object({ endpoint, token }).strict().safeParse(config);
  if (!parsed.success) throw new Error('Invalid PromptQL MCP relay configuration');
  const url = parsed.data.endpoint;
  const authorization = `pat ${parsed.data.token}`;
  return async (name: string, args: Record<string, unknown>, signal: AbortSignal, authorized: () => boolean | Promise<boolean> = () => true) => {
    if (signal.aborted) return { called: false };
    const budget = name === 'get_latest_promptql_thread_response' ? 125_000 : args.files || name === 'download_promptql_artifact' ? fileLimitMs : timeLimitMs;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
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
      const result = await client.callTool({ name, arguments: args }, undefined, { signal: deadline, timeout: budget });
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
