// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding's backend side (P12.06, blueprint §3.2 steps 3–6). Everything goes through the generated client over the
// backend-only network layer (I-03, I-16); the client never talks to a mail provider:
//   * connect (POST /v1/accounts): a password / app password goes once, in the request body, to the backend vault
//     (I-10) — it is never stored, logged or kept in state after the request;
//   * Other (P12.12): POST /v1/accounts/discovery runs autodiscovery on the backend (the client never looks up DNS or
//     probes a server itself, I-03); its proposal — or the user's own host / port / security — goes as `servers` of
//     the connect with preset `other`;
//   * Microsoft (OAuth only): connect with `oauth2`, then POST …/oauth/authorize for the provider's authorization URL,
//     opened outside the app (system browser); the backend's callback returns to the surface's redirect URI with
//     account_id, the client's state and result or error. The authoritative outcome is the account's connection
//     state (GET …/snapshot), so the web — where the provider page opens in another tab — just checks again;
//   * first inbox: history backfill progress (GET …/backfill) and the offline-scope choice as the backfill plan
//     (PUT …/backfill);
//   * optional AI: the member's data-transfer consent (GET/POST /v1/ai/consent) and the plan's AI trial
//     (GET /v1/entitlements). Nothing here sends mail or starts an AI request (I-08).
import type {
  AccountDiscovery,
  AccountServers,
  ApiClient,
  Backfill,
  ConnectedAccount,
  ConnectionState,
  Entitlements,
  MailProtocol,
} from '../../generated/api';
import type { KeyValueStorage } from '../../session/serverAddress';
import { type OfflineScope, scopeCutoff } from '../../store/offlineScope';
import type { PresetOption } from './presets';

export type OnboardingApi = Pick<
  ApiClient,
  | 'connectAccount'
  | 'discoverAccountSettings'
  | 'authorizeAccountOAuth'
  | 'getAccountSnapshot'
  | 'getBackfill'
  | 'setBackfillPlan'
  | 'getAiConsent'
  | 'setAiConsent'
  | 'getEntitlements'
>;

/** Why a connect or a sign-in start failed, for a localized message. */
export type ConnectProblem = 'already_connected' | 'refused' | 'unavailable' | 'not_allowed' | 'signed_out' | 'busy' | 'failed';

/** The generated client's ApiError carries the HTTP status (read structurally: features import types only, I-11). */
function httpStatus(e: unknown): number | null {
  const s = (e as { name?: unknown; status?: unknown } | null)?.status;
  return (e as { name?: unknown } | null)?.name === 'ApiError' && typeof s === 'number' ? s : null;
}

/** The backend answered something that is not a usable authorization URL. */
export class AuthorizationUrlError extends Error {
  constructor() {
    super('the authorization URL is not https');
    this.name = 'AuthorizationUrlError';
  }
}

export function connectProblem(e: unknown): ConnectProblem {
  switch (httpStatus(e)) {
    case 409:
      return 'already_connected';
    case 400:
      return 'refused';
    case 503:
      return 'unavailable';
    case 403:
      return 'not_allowed';
    case 401:
      return 'signed_out';
    case 429:
      return 'busy';
    default:
      return 'failed';
  }
}

export interface ConnectInput {
  preset: PresetOption;
  email: string;
  /** Password or app password; absent for OAuth presets. */
  secret?: string;
  /** Other (P12.12): the protocol and servers to connect with, instead of the preset's own. */
  servers?: { protocol: MailProtocol; servers: AccountServers };
}

const newKey = () => crypto.randomUUID();

/** POST /v1/accounts for one preset; the secret is only in this request's body. */
export function connectMailbox(api: OnboardingApi, input: ConnectInput, key: string = newKey()): Promise<ConnectedAccount> {
  const { preset } = input;
  return api.connectAccount({
    idempotencyKey: key,
    body: {
      provider_preset: preset.key,
      protocol: input.servers?.protocol ?? preset.protocol,
      email: input.email.trim(),
      auth_method: preset.method,
      ...(preset.method === 'oauth2' || input.secret === undefined ? {} : { secret: input.secret }),
      ...(input.servers ? { servers: input.servers.servers } : {}),
    },
  });
}

/** Why autodiscovery gave no proposal: the address was refused (400) or discovery is not available / failed. */
export type DiscoveryProblem = 'address' | 'unavailable' | 'signed_out' | 'busy';

export function discoveryProblem(e: unknown): DiscoveryProblem {
  switch (httpStatus(e)) {
    case 400:
      return 'address';
    case 401:
      return 'signed_out';
    case 429:
      return 'busy';
    default:
      return 'unavailable';
  }
}

/** POST /v1/accounts/discovery (P12.12): the backend's proposal for an address. Nothing is stored or connected. */
export function discoverServers(api: OnboardingApi, email: string, key: string = newKey()): Promise<AccountDiscovery> {
  return api.discoverAccountSettings({ idempotencyKey: key, body: { email: email.trim() } });
}

/** Storage key of the pending mailbox sign-in (the account and the state the callback must carry). */
export const MAILBOX_OAUTH_KEY = 'towhom.mailboxOAuth';

interface PendingOAuth {
  accountId: string;
  state: string;
}

/**
 * Starts the provider sign-in of an OAuth account: asks the backend for the authorization URL (bound to this
 * surface's exact redirect URI and a fresh state) and returns it for the system browser. Only an https URL is
 * accepted.
 */
export async function startMailboxSignIn(
  api: OnboardingApi,
  accountId: string,
  redirectUri: string,
  pending: KeyValueStorage | undefined,
  newState: () => string = newKey,
): Promise<string> {
  const state = `mbx.${newState()}`;
  const auth = await api.authorizeAccountOAuth({
    accountId,
    idempotencyKey: newKey(),
    body: { redirect_uri: redirectUri, state },
  });
  let url: URL;
  try {
    url = new URL(auth.authorization_url);
  } catch {
    throw new AuthorizationUrlError();
  }
  if (url.protocol !== 'https:') throw new AuthorizationUrlError();
  try {
    pending?.setItem(MAILBOX_OAUTH_KEY, JSON.stringify({ accountId, state } satisfies PendingOAuth));
  } catch {
    // Blocked storage: the connection state is still checked from the server.
  }
  return url.href;
}

/** The backend callback's stable error codes the client explains; anything else is `failed`. */
export const OAUTH_ERRORS = [
  'oauth_admin_consent_required',
  'oauth_access_denied',
  'oauth_reconnect_required',
  'oauth_mailbox_mismatch',
  'oauth_transient',
] as const;
export type OAuthError = (typeof OAUTH_ERRORS)[number] | 'failed';

export interface MailboxCallback {
  accountId: string;
  state: string;
  /** null = authorized. */
  error: OAuthError | null;
  /** The callback belongs to the sign-in this tab started (same account and state). */
  ours: boolean;
}

/**
 * A mailbox sign-in redirect (it names an account_id; a product sign-in redirect never does), or null. The pending
 * entry is consumed when it matches.
 */
export function parseMailboxCallback(url: string, pending?: KeyValueStorage): MailboxCallback | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const accountId = u.searchParams.get('account_id');
  if (!accountId) return null;
  const state = u.searchParams.get('state') ?? '';
  const raw = u.searchParams.get('error');
  const ok = u.searchParams.get('result') === 'authorized' && raw === null;
  const error: OAuthError | null = ok ? null : (OAUTH_ERRORS as readonly string[]).includes(raw ?? '') ? (raw as OAuthError) : 'failed';
  let ours: boolean;
  try {
    const saved = JSON.parse(pending?.getItem(MAILBOX_OAUTH_KEY) ?? 'null') as PendingOAuth | null;
    ours = saved !== null && saved.accountId === accountId && saved.state === state && state !== '';
    if (ours) pending?.removeItem(MAILBOX_OAUTH_KEY);
  } catch {
    ours = false;
  }
  return { accountId, state, error, ours };
}

/** The account's connection state as the server reports it. */
export async function connectionState(api: OnboardingApi, accountId: string, signal?: AbortSignal): Promise<ConnectionState> {
  const snap = await api.getAccountSnapshot({ accountId, limit: 1, ...(signal ? { signal } : {}) });
  return snap.account.connection_state;
}

/** What step 4 says about the mailbox: its state, or `arriving` when mail is there before the first sync ended (P20.13). */
export async function firstInboxState(api: OnboardingApi, accountId: string, signal?: AbortSignal): Promise<ConnectionState | 'arriving'> {
  const snap = await api.getAccountSnapshot({ accountId, limit: 1, ...(signal ? { signal } : {}) });
  const state = snap.account.connection_state;
  return state === 'pending' && snap.messages.length > 0 ? 'arriving' : state;
}

/** History coverage, 0–100 (null when there is no backfill to report). */
export function coveragePercent(b: Backfill): number | null {
  if (b.status === 'none' || b.status === 'cancelled') return null;
  if (b.status === 'done') return 100;
  if (b.stages_total <= 0) return null;
  const stage = b.stage_total > 0 ? Math.min(1, b.stage_done / b.stage_total) : 0;
  return Math.max(0, Math.min(99, Math.floor(((b.stages_done + stage) / b.stages_total) * 100)));
}

/** The backfill plan for an offline-scope choice: the window back to the scope's cutoff; all mail = full archive. */
export function backfillPlanFor(scope: OfflineScope, now: Date): { recent_since: string; full_archive: boolean } {
  const cutoff = scopeCutoff(scope, now) ?? (scopeCutoff(30, now) as string);
  return { recent_since: cutoff, full_archive: scope === 'full' };
}

export function chooseHistory(api: OnboardingApi, accountId: string, scope: OfflineScope, now: Date = new Date()): Promise<Backfill> {
  return api.setBackfillPlan({ accountId, idempotencyKey: newKey(), body: backfillPlanFor(scope, now) });
}

/** The plan's AI trial length in days, when the plan has one and managed AI. */
export function aiTrialDays(e: Entitlements): number | null {
  return e.managed_ai_credits && typeof e.ai_trial_days === 'number' && e.ai_trial_days > 0 ? e.ai_trial_days : null;
}
