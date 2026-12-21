import { z } from 'zod';

// The relay only sends PATs to standard PromptQL endpoints. These are the
// PromptQL shared and dedicated data-plane MCP endpoint forms.
export const relayMcpUrl = z.url({ protocol: /^https$/ }).max(512).transform(value => new URL(value)).refine(url => {
  const params = [...url.searchParams];
  const shared = url.hostname === 'data.prompt.ql.app' && url.pathname === '/promptql/mcp-server/mcp';
  const dedicated = /^promptql\.[a-z0-9-]+\.pro\.hasura\.io$/.test(url.hostname) && url.pathname === '/mcp-server/mcp';
  return (shared || dedicated) && !url.username && !url.password && !url.port && !url.hash && params.length === 1 &&
    params[0]?.[0] === 'project-name' && /^[a-z0-9][a-z0-9_-]{0,127}$/.test(params[0][1]);
}).transform(url => url.href);
