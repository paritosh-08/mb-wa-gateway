import { z } from 'zod';

// Any URL is accepted as given. The operator chooses the MCP endpoint, and
// PromptQL deployments use many hostnames and paths.
export const relayMcpUrl = z.url();
