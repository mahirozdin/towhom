// SPDX-License-Identifier: AGPL-3.0-only
// MCP consent screen logic (P14.19; docs/api/mcp.md, blueprint §13.3). An MCP client's `GET /oauth/authorize` sends
// the browser to the operator's `TOWHOM_MCP_CONSENT_URL` — the web client's MCP_CONSENT_PATH — with `request=<id>`.
// The request ID is kept in this tab's session storage until a decision is made, so it survives the product sign-in
// (which leaves the page and returns at the auth callback path). Everything goes through ToWhom's own REST, first-party
// only (`grants:manage`, I-03, I-11):
//   - `GET /v1/mcp-authorizations/{id}`: the client's own (unverified) name, its redirect URI, the scopes it asked
//     for, the scopes the member may approve and when the request expires;
//   - `POST /v1/mcp-authorizations/{id}/decide`: approve (scopes, 1-50 mailboxes, optional expiry → an `mcp` agent
//     grant) or deny; the answer is the client redirect the browser goes to.
//   - P14.28: the grant belongs to one organization (ADR-0010), so `GET /v1/organizations` lists the member's
//     organizations and the mailboxes (`GET /v1/accounts`) and the decision are asked for the chosen one
//     (`X-Organization-Id`); a member whose only mailbox is a company one can authorize it.
//   - P21.12: `GET /v1/accounts/{id}/sender-addresses` for the own address, by which the screen names a mailbox.
// High-risk scopes are approvable only when the client asked for them by name; they are never preselected and every
// action under one still waits for a per-action approval (I-08).
import type { AccountSummary, ApiClient, McpAuthorization, OrganizationMembership } from '../../generated/api';
import type { KeyValueStorage } from '../../session/serverAddress';
import { HIGH_RISK_SCOPES, MAX_GRANT_ACCOUNTS } from '../developer/developerSettings';

/** Path of the consent screen in the web client; `TOWHOM_MCP_CONSENT_URL` is `https://<web client>` + this path. */
export const MCP_CONSENT_PATH = '/mcp/consent';

/** Session-storage key of the pending consent request ID (this tab only, kept across the sign-in). */
export const MCP_CONSENT_STORAGE_KEY = 'towhom.mcpConsent.request';

const REQUEST_ID = /^[A-Za-z0-9_-]{1,256}$/;

/** The request ID of a consent-screen URL (MCP_CONSENT_PATH, one trailing slash tolerated), or null. */
export function consentRequestFromUrl(href: string | undefined): string | null {
  if (!href) return null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.pathname !== MCP_CONSENT_PATH && url.pathname !== `${MCP_CONSENT_PATH}/`) return null;
  const id = url.searchParams.get('request');
  return id !== null && REQUEST_ID.test(id) ? id : null;
}

/**
 * The pending consent request of this tab: a consent-screen URL replaces the remembered one (and is remembered);
 * any other page keeps what was remembered before the sign-in.
 */
export function captureConsentRequest(storage: KeyValueStorage | undefined, href: string | undefined): string | null {
  const fromUrl = consentRequestFromUrl(href);
  try {
    if (fromUrl !== null) {
      storage?.setItem(MCP_CONSENT_STORAGE_KEY, fromUrl);
      return fromUrl;
    }
    const kept = storage?.getItem(MCP_CONSENT_STORAGE_KEY) ?? null;
    return kept !== null && REQUEST_ID.test(kept) ? kept : null;
  } catch {
    return fromUrl;
  }
}

/** Forgets the pending consent request (decided, gone, or left by the member). */
export function forgetConsentRequest(storage: KeyValueStorage | undefined): void {
  try {
    storage?.removeItem(MCP_CONSENT_STORAGE_KEY);
  } catch {
    // storage unavailable: nothing was kept
  }
}

export type McpConsentApi = Pick<ApiClient, 'getMcpAuthorization' | 'decideMcpAuthorization' | 'listAccounts' | 'listOrganizations' | 'listSenderAddresses'>;

export interface ApproveInput {
  /** The organization the grant is issued in (`X-Organization-Id`); absent = the personal organization. */
  organizationId?: string;
  scopes: readonly string[];
  accountIds: readonly string[];
  /** RFC 3339 grant expiry in the future; absent = no expiry. */
  expiresAt?: string;
}

export interface McpConsentSource {
  /** The pending authorization. */
  load(signal?: AbortSignal): Promise<McpAuthorization>;
  /** The organizations the member is an active member of, personal first (at least one). */
  organizations(signal?: AbortSignal): Promise<OrganizationMembership[]>;
  /** The member's mailboxes in an organization (absent = personal) a grant can be limited to (disabled ones left out). */
  accounts(organizationId?: string, signal?: AbortSignal): Promise<AccountSummary[]>;
  /** The mailbox's own address (P21.12), or null when the answer has none; rejects when the server refuses it. */
  address(accountId: string, organizationId?: string, signal?: AbortSignal): Promise<string | null>;
  /** Approves; resolves to the client redirect (with `code`). */
  approve(input: ApproveInput): Promise<string>;
  /** Denies; resolves to the client redirect (with `error=access_denied`). */
  deny(): Promise<string>;
}

export function createMcpConsentSource(api: McpConsentApi, requestId: string, o: { newKey?: () => string } = {}): McpConsentSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  const sig = (signal?: AbortSignal) => (signal ? { signal } : {});
  const org = (organizationId?: string) => (organizationId === undefined ? {} : { organizationId });
  const redirect = (r: { redirect_to?: unknown } | null | undefined): string => {
    if (typeof r?.redirect_to !== 'string' || !isWebUrl(r.redirect_to)) throw new Error('malformed redirect');
    return r.redirect_to;
  };
  return {
    load: async (signal) => {
      const a = await api.getMcpAuthorization({ authorizationId: requestId, ...sig(signal) });
      if (typeof a?.client_name !== 'string' || !Array.isArray(a.grantable_scopes) || !Array.isArray(a.requested_scopes)) {
        throw new Error('malformed authorization');
      }
      return a;
    },
    organizations: async (signal) => {
      const l = (await api.listOrganizations(sig(signal)))?.organizations;
      if (!Array.isArray(l) || l.length === 0 || !l.every((o) => typeof o?.organization_id === 'string' && typeof o.name === 'string')) {
        throw new Error('malformed organization list');
      }
      return l;
    },
    accounts: async (organizationId, signal) => {
      const l = (await api.listAccounts({ ...org(organizationId), ...sig(signal) }))?.accounts;
      if (!Array.isArray(l)) throw new Error('malformed account list');
      return l.filter((a) => a.connection_state !== 'disabled');
    },
    address: async (accountId, organizationId, signal) => {
      const l = (await api.listSenderAddresses({ accountId, ...org(organizationId), ...sig(signal) }))?.addresses;
      return (Array.isArray(l) ? l.find((a) => a.source === 'account')?.address : undefined) ?? null;
    },
    approve: async (i) => redirect(await api.decideMcpAuthorization({
      authorizationId: requestId,
      idempotencyKey: newKey(),
      ...org(i.organizationId),
      body: {
        decision: 'approve',
        scopes: [...new Set(i.scopes)],
        account_ids: [...new Set(i.accountIds)],
        ...(i.expiresAt === undefined ? {} : { expires_at: i.expiresAt }),
      },
    })),
    deny: async () => redirect(await api.decideMcpAuthorization({
      authorizationId: requestId,
      idempotencyKey: newKey(),
      body: { decision: 'deny' },
    })),
  };
}

function isWebUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

/** Whether a scope is high-risk (I-08: each action under it still waits for approval). */
export function isHighRisk(scope: string): boolean {
  return (HIGH_RISK_SCOPES as readonly string[]).includes(scope);
}

/**
 * The scopes ticked when the screen opens: those the client asked for that the member may approve (all approvable
 * ones when it named none), never a high-risk scope — the member ticks those explicitly.
 */
export function initialScopes(a: Pick<McpAuthorization, 'requested_scopes' | 'grantable_scopes'>): string[] {
  const base = a.requested_scopes.length === 0
    ? a.grantable_scopes
    : a.grantable_scopes.filter((s) => a.requested_scopes.includes(s));
  return base.filter((s) => !isHighRisk(s));
}

/** The host the code goes to (the redirect URI's host, with port), or the URI itself when it does not parse. */
export function redirectHost(uri: string): string {
  try {
    return new URL(uri).host || uri;
  } catch {
    return uri;
  }
}

/** Why an approval is not sendable yet (checked before any request). */
export type ApproveInvalid = 'scopes' | 'accounts';

export function approveInvalid(i: ApproveInput): ApproveInvalid | null {
  if (i.scopes.length === 0) return 'scopes';
  if (i.accountIds.length === 0 || i.accountIds.length > MAX_GRANT_ACCOUNTS) return 'accounts';
  return null;
}

/** Why a consent request failed, as the screen explains it. */
export type ConsentProblem =
  /** not_found: the request was already answered, expired (10 min) or never existed. */
  | 'gone'
  /** not_found on an approval while the request still loads: a chosen mailbox is no longer the member's to grant. */
  | 'mailbox'
  /** bad_request: the server refused the choice. */
  | 'invalid'
  /** scope_required: this sign-in may not grant agent access. */
  | 'forbidden'
  /** anything else (offline, server error, malformed answer): try again. */
  | 'failed';

export function consentProblem(e: unknown): ConsentProblem {
  switch ((e as { code?: unknown } | null)?.code) {
    case 'not_found': return 'gone';
    case 'bad_request': return 'invalid';
    case 'scope_required': return 'forbidden';
    default: return 'failed';
  }
}

const NO_ADDRESSES: ReadonlyMap<string, string> = new Map();

/**
 * Labels of the mailboxes: the own address (P21.12), the provider preset while that is not known, with the end of the
 * account ID when two would read the same.
 */
export function mailboxLabels(
  accounts: readonly Pick<AccountSummary, 'account_id' | 'provider_preset'>[], addresses = NO_ADDRESSES,
): Map<string, string> {
  const named = accounts.map((a) => ({ id: a.account_id, name: addresses.get(a.account_id) ?? a.provider_preset }));
  const count = new Map<string, number>();
  for (const { name } of named) count.set(name, (count.get(name) ?? 0) + 1);
  return new Map(named.map(({ id, name }) => [id, (count.get(name) ?? 0) > 1 ? `${name} (…${id.slice(-4)})` : name]));
}
