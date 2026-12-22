import { z } from 'zod';
import { failureStatus, operationIds, operations } from './gateway-operations.ts';
import type { FailureReason, Operation } from './gateway-operations.ts';

type Deployment = { relay: boolean; browserPage: boolean };

function schemaFor(schema: z.ZodType, io: 'input' | 'output') {
  const { $schema: _, ...body } = z.toJSONSchema(schema, { io, override({ jsonSchema }) {
    // Requests reject unknown fields. Responses may gain fields, so clients must not.
    if (io === 'output') delete jsonSchema.additionalProperties;
  } });
  return body;
}

function failuresFor(operation: Operation, { browserPage }: Deployment): FailureReason[] {
  return [
    ...(operation.group === 'public' ? [] : ['unauthorized', 'operation_failed'] as const),
    ...(operation.body ? ['invalid_json', 'body_too_large', 'json_required', 'invalid_input'] as const : []),
    ...(browserPage ? ['loopback_only'] as const : []),
    ...(browserPage && operation.method === 'POST' ? ['origin_mismatch'] as const : []),
    ...operation.failures,
  ];
}

function responsesFor(operation: Operation, deployment: Deployment) {
  const byStatus = Map.groupBy(failuresFor(operation, deployment), reason => failureStatus[reason]);
  const failures = [...byStatus].map(([status, reasons]) => [status, {
    description: `Failed with reason ${reasons.map(reason => `\`${reason}\``).join(' or ')}.`,
    content: { 'application/json': { schema: schemaFor(z.object({ reason: z.enum(reasons), error: z.string() }), 'output') } },
  }]);
  const { status, description, schema } = operation.success;
  return Object.fromEntries([
    [status, { description, content: { 'application/json': { schema: schemaFor(schema, 'output') } } }],
    ...failures,
  ]);
}

export function openApiDocument(deployment: Deployment) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const id of operationIds) {
    const operation: Operation = operations[id];
    if (operation.group === 'relay' && !deployment.relay) continue;
    (paths[operation.path] ??= {})[operation.method.toLowerCase()] = {
      operationId: id, summary: operation.summary, description: operation.description,
      ...(operation.group === 'public' ? { security: [] } : {}),
      ...(operation.body ? { requestBody: { required: true, content: { 'application/json': { schema: schemaFor(operation.body, 'input') } } } } : {}),
      responses: responsesFor(operation, deployment),
    };
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'MB WhatsApp gateway API', version: 'v1',
      description: 'Manages one linked WhatsApp device. JSON request bodies are limited to 2,048 bytes. Use `reason` for client logic, not the human-readable `error` text.' +
        (deployment.browserPage ? ' The local browser page is enabled: requests must use an allowed loopback host, and each POST must send the matching Origin header.' : ''),
    },
    servers: [{ url: '/' }],
    security: [{ bearerAuth: [] }],
    paths,
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', description: 'The deployment\'s API_ACCESS_TOKEN.' } } },
  };
}
