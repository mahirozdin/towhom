// SPDX-License-Identifier: AGPL-3.0-only
// Developer settings sources (P14.06, UX-15; docs/product/ux.md, docs/api/rest.md, docs/api/mcp.md, docs/api/webhooks.md).
// Everything goes through ToWhom's own REST façade (I-03, I-11), first-party only (`grants:manage`,
// `webhooks:manage`):
//   - agent grants: `GET`/`POST /v1/agent-grants`, `DELETE /v1/agent-grants/{id}` — explicit scopes, one audience
//     (REST or MCP), 1-50 accounts, optional expiry; the token is answered once and only its hash is stored;
//   - webhooks: `GET`/`POST /v1/webhooks`, `DELETE /v1/webhooks/{id}`, `POST …/rotate-secret` (the previous secret
//     keeps signing for 24 h), `GET …/deliveries` (no payload, URL or answer body) and `POST …/replay`.
// Tokens and secrets live only in component state while they are shown; nothing here is stored on the device.
import type {
  AgentAudience, AgentGrant, AgentGrantIssued, ApiClient, Webhook, WebhookDelivery, WebhookDeliveryStatus, WebhookWithSecret,
} from '../../generated/api';
import type { ServerIdentity } from '../../session/handshake';

export type DeveloperApi = Pick<ApiClient,
  | 'listAgentGrants' | 'createAgentGrant' | 'revokeAgentGrant'
  | 'listWebhooks' | 'createWebhook' | 'deleteWebhook' | 'rotateWebhookSecret' | 'listWebhookDeliveries' | 'replayWebhookDelivery'>;

/** A new agent grant as the member fills it in. */
export interface GrantInput {
  name: string;
  audience: AgentAudience;
  scopes: readonly string[];
  accountIds: readonly string[];
  /** RFC 3339 expiry in the future; absent = no expiry. */
  expiresAt?: string;
}

/** A new webhook endpoint as the member fills it in. */
export interface WebhookInput {
  url: string;
  eventTypes: readonly string[];
  /** Absent or empty = every account the member can read. */
  accountIds?: readonly string[];
}

export interface DeveloperSource {
  listGrants(signal?: AbortSignal): Promise<AgentGrant[]>;
  /** Issues a grant; the answer carries the token once. */
  issueGrant(input: GrantInput): Promise<AgentGrantIssued>;
  revokeGrant(grantId: string): Promise<AgentGrant>;
  listWebhooks(signal?: AbortSignal): Promise<Webhook[]>;
  /** Registers an endpoint after its validation challenge; the answer carries the signing secret once. */
  createWebhook(input: WebhookInput): Promise<WebhookWithSecret>;
  /** New signing secret, answered once; the previous one keeps signing until `previous_secret_expires_at`. */
  rotateSecret(webhookId: string): Promise<WebhookWithSecret>;
  deleteWebhook(webhookId: string): Promise<Webhook>;
  deliveries(webhookId: string, signal?: AbortSignal): Promise<WebhookDelivery[]>;
  replay(webhookId: string, deliveryId: string): Promise<WebhookDelivery>;
}

export interface DeveloperSourceOptions {
  /** Organization the requests act in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  /** Idempotency-Key source (default: a random UUID per call). */
  newKey?: () => string;
}

export function createDeveloperSource(api: DeveloperApi, o: DeveloperSourceOptions = {}): DeveloperSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  const org = o.organizationId === undefined ? {} : { organizationId: o.organizationId };
  const sig = (signal?: AbortSignal) => (signal ? { signal } : {});
  const array = <T>(v: unknown, what: string): T[] => {
    if (!Array.isArray(v)) throw new Error(`malformed ${what}`);
    return v as T[];
  };
  return {
    listGrants: async (signal) => array<AgentGrant>((await api.listAgentGrants({ ...org, ...sig(signal) }))?.grants, 'grant list'),
    issueGrant: (i) => api.createAgentGrant({
      ...org,
      idempotencyKey: newKey(),
      body: {
        principal_id: i.name.trim(),
        audience: i.audience,
        scopes: [...new Set(i.scopes)],
        account_ids: [...new Set(i.accountIds)],
        ...(i.expiresAt === undefined ? {} : { expires_at: i.expiresAt }),
      },
    }),
    revokeGrant: (grantId) => api.revokeAgentGrant({ ...org, grantId, idempotencyKey: newKey() }),
    listWebhooks: async (signal) => array<Webhook>((await api.listWebhooks({ ...org, ...sig(signal) }))?.webhooks, 'webhook list'),
    createWebhook: (i) => api.createWebhook({
      ...org,
      idempotencyKey: newKey(),
      body: {
        url: i.url.trim(),
        event_types: [...new Set(i.eventTypes)],
        ...(i.accountIds && i.accountIds.length > 0 ? { account_ids: [...new Set(i.accountIds)] } : {}),
      },
    }),
    rotateSecret: (webhookId) => api.rotateWebhookSecret({ ...org, webhookId, idempotencyKey: newKey() }),
    deleteWebhook: (webhookId) => api.deleteWebhook({ ...org, webhookId, idempotencyKey: newKey() }),
    deliveries: async (webhookId, signal) =>
      array<WebhookDelivery>((await api.listWebhookDeliveries({ ...org, webhookId, ...sig(signal) }))?.deliveries, 'delivery log'),
    replay: (webhookId, deliveryId) => api.replayWebhookDelivery({ ...org, webhookId, deliveryId, idempotencyKey: newKey() }),
  };
}

/**
 * Grantable scopes (backend `tenancy::scopes::AGENT_SCOPES`; `webhooks:manage` since P14.05); nothing is preselected.
 */
export const AGENT_SCOPES = [
  'profile:read', 'accounts:read', 'sync:read', 'mail:metadata', 'mail:body', 'mail:raw', 'mail:attachments',
  'mail:search', 'mail:context', 'mail:draft', 'mail:modify', 'boxes:read', 'boxes:write', 'operation:read',
  'ai:read', 'ai:invoke', 'events:read', 'approvals:read', 'webhooks:manage',
] as const;

/** High-risk scopes: granted only by name, and every operation under one still needs a per-action approval (I-08). */
export const HIGH_RISK_SCOPES = [
  'mail:send', 'mail:delete', 'mail:attachments:forward', 'mail:recipients:new', 'mail:send:bulk',
] as const;

/** Webhook event types (contracts/openapi.yaml `WebhookCreate.event_types`, 1-15). */
export const WEBHOOK_EVENTS = [
  'message.received', 'message.classified', 'message.updated', 'message.deleted', 'message.sent',
  'message.submission_failed', 'thread.updated', 'thread.reply_received', 'account.sync_state_changed',
  'grant.revoked', 'approval.requested', 'approval.decided', 'automation.completed', 'automation.blocked', 'box.updated',
] as const;

export const MAX_GRANT_ACCOUNTS = 50;

/** Expiry choices for a new grant, in days; `null` = no expiry. */
export const GRANT_EXPIRY_DAYS = [7, 30, 90, null] as const;
export type GrantExpiry = (typeof GRANT_EXPIRY_DAYS)[number];

/** The RFC 3339 expiry `days` after `now`, or undefined for no expiry. */
export function expiryFrom(now: Date, days: GrantExpiry): string | undefined {
  return days === null ? undefined : new Date(now.getTime() + days * 86_400_000).toISOString();
}

/** Why a grant form is not sendable yet (checked before any request). */
export type GrantInvalid = 'name' | 'scopes' | 'accounts';

export function grantInvalid(i: GrantInput): GrantInvalid | null {
  if (i.name.trim() === '') return 'name';
  if (i.scopes.length === 0) return 'scopes';
  if (i.accountIds.length === 0 || i.accountIds.length > MAX_GRANT_ACCOUNTS) return 'accounts';
  return null;
}

export type WebhookInvalid = 'url' | 'events';

/** An absolute http(s) URL and at least one event; https is required unless the self-hosted operator allows http (the backend decides). */
export function webhookInvalid(i: WebhookInput): WebhookInvalid | null {
  let url: URL;
  try {
    url = new URL(i.url.trim());
  } catch {
    return 'url';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'url';
  if (i.eventTypes.length === 0) return 'events';
  return null;
}

/** A grant is live until it is revoked or its expiry passed. */
export function grantState(g: AgentGrant, nowMs: number): 'live' | 'revoked' | 'expired' {
  if (g.revoked_at !== undefined) return 'revoked';
  if (g.expires_at !== undefined && Date.parse(g.expires_at) <= nowMs) return 'expired';
  return 'live';
}

/** Only a finished delivery can be replayed (pending / in flight / scheduled retry is conflict at the backend). */
export function canReplay(status: WebhookDeliveryStatus): boolean {
  return status === 'delivered' || status === 'dead' || status === 'skipped';
}

/** Why a developer request failed, as the screen explains it. */
export type DeveloperProblem =
  /** bad_request: refused input — for a webhook also a refused address or a failed validation challenge. */
  | 'invalid'
  /** not_found: the grant, endpoint or an account is gone or not visible to the member. */
  | 'gone'
  /** conflict: already done or still in flight (repeat, delivery not finished). */
  | 'conflict'
  /** scope_required: the member may not manage agent access here. */
  | 'forbidden'
  /** provider_unavailable: this server does not deliver webhooks. */
  | 'unavailable'
  /** anything else (offline, server error): try again. */
  | 'failed';

export function developerProblem(e: unknown): DeveloperProblem {
  switch ((e as { code?: unknown } | null)?.code) {
    case 'bad_request': return 'invalid';
    case 'not_found': return 'gone';
    case 'conflict': return 'conflict';
    case 'scope_required': return 'forbidden';
    case 'provider_unavailable': return 'unavailable';
    default: return 'failed';
  }
}

/**
 * The remote MCP endpoints of this server: `towhom-api` serves them next to the REST base (`…/v1` → `…/mcp` and
 * `…/mcp/read-only`) when the operator set `TOWHOM_MCP_PUBLIC_ORIGIN` (docs/self-hosting/deployment.md).
 */
export function mcpEndpoints(server: Pick<ServerIdentity, 'endpoint'>): { full: string; readOnly: string } {
  const base = server.endpoint.httpBase.replace(/\/+$/, '').replace(/\/v1$/, '');
  return { full: `${base}/mcp`, readOnly: `${base}/mcp/read-only` };
}
