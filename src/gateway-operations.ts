import { z } from 'zod';
import { gatewayStatus, linkInput, olderInput, pairingView } from './control.ts';
import type { ControlFailure } from './control.ts';
import { relayTarget } from './dm-relay.ts';
import { relayRegistration, relayRegistrationView, relayRotation } from './relay-registration.ts';

// The gateway's HTTP contract. The handler routes from this table and the
// OpenAPI document is generated from it, so neither can list a route alone.
export const apiPrefix = '/api/v1';

type RequestFailure = 'invalid_json' | 'unauthorized' | 'loopback_only' | 'origin_mismatch' | 'not_found' |
  'body_too_large' | 'json_required' | 'invalid_input' | 'operation_failed';
type RelayFailure = 'relay_account_not_linked' | 'credential_rejected' | 'conflict' | 'busy' | 'endpoint_mismatch' |
  'superseded' | 'relay_storage_unavailable';
export type FailureReason = RequestFailure | 'storage_not_writable' | ControlFailure | RelayFailure;

export const failureStatus: Record<FailureReason, number> = {
  invalid_json: 400, unauthorized: 401, loopback_only: 403, origin_mismatch: 403, not_found: 404,
  body_too_large: 413, json_required: 415, invalid_input: 422, operation_failed: 500,
  link_confirmation: 422, phone: 422, chat_id: 422,
  link_active: 409, no_saved_link: 409, saved_link: 409, revoked_link: 409, transition: 409,
  not_connected: 409, history_pending: 409, no_anchor: 404, link_changed: 409,
  relay_account_not_linked: 409, credential_rejected: 422, conflict: 409, busy: 409, endpoint_mismatch: 409,
  superseded: 409, relay_storage_unavailable: 503, storage_not_writable: 503,
};

export type Operation = {
  method: 'GET' | 'POST';
  path: string;
  // 'relay' operations exist only when the DM relay is configured.
  group: 'public' | 'gateway' | 'relay';
  summary: string;
  description?: string;
  body?: z.ZodType;
  success: { status: 200 | 202; description: string; schema: z.ZodType };
  // Only failures specific to this operation. Shared ones follow from group, method and body.
  failures: readonly FailureReason[];
};

const accepted = z.object({ ok: z.literal(true) });
const registered = z.object({ dm: relayRegistrationView });

export const operations = {
  getHealth: {
    method: 'GET', path: '/health', group: 'public', summary: 'Check the process and its storage',
    description: 'Confirms that the process responds and can write to its link storage. It does not check WhatsApp, Supabase, or relay readiness.',
    success: { status: 200, description: 'The process is running and its storage is writable.', schema: z.object({ status: z.literal('ok') }) },
    failures: ['storage_not_writable'],
  },
  getOpenApi: {
    method: 'GET', path: `${apiPrefix}/openapi.json`, group: 'gateway', summary: 'Read this OpenAPI document',
    description: 'Describes the routes this deployment serves. Relay routes appear only when the DM relay is configured.',
    success: { status: 200, description: 'An OpenAPI 3.1 document.', schema: z.looseObject({}) },
    failures: [],
  },
  getStatus: {
    method: 'GET', path: `${apiPrefix}/status`, group: 'gateway', summary: 'Read recorder status and counters',
    description: 'Counters cover the recorder session. Status never returns phone numbers, the pairing code, or relay registrations.',
    success: { status: 200, description: 'Recorder status.', schema: gatewayStatus },
    failures: [],
  },
  linkConnection: {
    method: 'POST', path: `${apiPrefix}/connection/link`, group: 'gateway', summary: 'Pair a device or reconnect a saved link',
    description: 'For `code`, poll the pairing route for the code. For either mode, poll status until `connected`.',
    body: linkInput,
    success: { status: 202, description: 'The attempt started. It does not mean WhatsApp is connected.', schema: accepted },
    failures: ['link_confirmation', 'link_active', 'no_saved_link', 'saved_link', 'revoked_link'],
  },
  getPairingCode: {
    method: 'GET', path: `${apiPrefix}/connection/pairing`, group: 'gateway', summary: 'Retrieve the current pairing code',
    description: 'The code is a secret. Do not log it or post it in a shared chat.',
    success: { status: 200, description: 'The pairing code, or null when there is none.', schema: pairingView },
    failures: [],
  },
  unlinkConnection: {
    method: 'POST', path: `${apiPrefix}/connection/unlink`, group: 'gateway', summary: 'Stop and clear the saved link',
    description: 'Keeps the archive and relay registrations. Success alone does not prove the phone removed the device.',
    body: z.strictObject({}),
    success: { status: 200, description: 'The recorder stopped and the local saved link was cleared.', schema: accepted },
    failures: ['transition'],
  },
  requestHistory: {
    method: 'POST', path: `${apiPrefix}/history`, group: 'gateway', summary: 'Request older history for one recorded chat',
    description: 'Requests up to 50 messages older than the earliest stored message. WhatsApp may not provide any.',
    body: olderInput,
    success: { status: 202, description: 'The request was sent. No messages are returned.', schema: accepted },
    failures: ['not_connected', 'history_pending', 'no_anchor', 'link_changed'],
  },
  listRelayDms: {
    method: 'GET', path: `${apiPrefix}/relay/dms`, group: 'relay', summary: 'List active DM registrations',
    success: { status: 200, description: 'Confirmed registrations.', schema: z.object({ dms: z.array(relayRegistrationView) }) },
    failures: ['relay_storage_unavailable'],
  },
  enableRelayDm: {
    method: 'POST', path: `${apiPrefix}/relay/dms/enable`, group: 'relay', summary: 'Enable the relay for one DM',
    description: '`account` and `peer` must differ, and `account` must match the active WhatsApp link.',
    body: relayRegistration,
    success: { status: 200, description: 'The registration, without its credential.', schema: registered },
    failures: ['relay_account_not_linked', 'credential_rejected', 'conflict', 'busy', 'endpoint_mismatch', 'superseded', 'relay_storage_unavailable'],
  },
  rotateRelayCredential: {
    method: 'POST', path: `${apiPrefix}/relay/dms/credential/rotate`, group: 'relay', summary: 'Replace the PAT for a registered DM',
    description: 'The new PAT must belong to the same service account. `account` and `peer` must differ.',
    body: relayRotation,
    success: { status: 200, description: 'The registration, without its credential.', schema: registered },
    failures: ['not_found', 'credential_rejected', 'conflict', 'busy', 'endpoint_mismatch', 'superseded', 'relay_storage_unavailable'],
  },
  disableRelayDm: {
    method: 'POST', path: `${apiPrefix}/relay/dms/disable`, group: 'relay', summary: 'Remove one DM registration',
    description: 'Clears the stored PAT but does not revoke it in PromptQL. `account` and `peer` must differ.',
    body: relayTarget,
    success: { status: 200, description: 'Whether a registration was removed.', schema: z.object({ disabled: z.boolean() }) },
    failures: ['relay_storage_unavailable'],
  },
} as const satisfies Record<string, Operation>;

export type OperationId = keyof typeof operations;
const isOperationId = (id: string): id is OperationId => Object.hasOwn(operations, id);
export const operationIds = Object.keys(operations).filter(isOperationId);

export function findOperation(method: string, path: string): OperationId | undefined {
  return operationIds.find(id => operations[id].method === method && operations[id].path === path);
}
