// SPDX-License-Identifier: AGPL-3.0-only
// Settings sources for BYOK keys and the member's own data (P12.11, UX-12; ADR-0015). Everything goes through the
// backend (I-03, I-10):
//   - BYOK: `GET /v1/ai/byok-keys`, `PUT`/`DELETE /v1/ai/byok-keys/{provider}`. The key leaves this device once, in
//     the PUT body, together with the member's explicit consent bound to BYOK_CONSENT_VERSION; it is never stored
//     here and the backend never answers it again (the list carries metadata only);
//   - export: `POST /v1/privacy/export` answers the JSON document this device saves as a download;
//   - deletion: `DELETE /v1/me` (step-up protected) records the irreversible request and signs the member out on
//     every device; the erase completes within the ADR-0015 rule (DELETION_DEADLINE_DAYS);
//   - the public deletion link (P16.13, store checklist S-04): the web client answers ACCOUNT_DELETION_PATH without a
//     session (AccountDeletionInfo.tsx above the sign-in); its URL on the official web origin goes into the Play
//     listing (apps/shell-capacitor/src/privacy.cjs `accountDeletionUrl`).
import type { AccountDeletion, AccountExport, ApiClient, ByokKey } from '../../generated/api';
import type { SettingsApiOptions } from './settings';

/** Version of the BYOK consent text the member is shown (`settings.byok.consent`); sent with every stored key. */
export const BYOK_CONSENT_VERSION = 'byok-consent-2026-12';

/** Days within which a requested deletion completes (ADR-0015 [PROPOSED]); the screen states it. */
export const DELETION_DEADLINE_DAYS = 30;

/**
 * Path of the public account-deletion page of the web client (Play's account-deletion web link, S-04). The mobile
 * shell's store answers name the same path (apps/shell-capacitor/src/privacy.cjs, checked by its test).
 */
export const ACCOUNT_DELETION_PATH = '/delete-account';

/** Whether a page path is the public account-deletion page (one trailing slash tolerated; case-sensitive). */
export function isAccountDeletionPath(pathname: string | undefined): boolean {
  return pathname === ACCOUNT_DELETION_PATH || pathname === `${ACCOUNT_DELETION_PATH}/`;
}

export type ByokApi = Pick<ApiClient, 'listByokKeys' | 'putByokKey' | 'revokeByokKey'>;

export interface ByokKeyInput {
  provider: string;
  key: string;
  /** Optional custom `https` endpoint. */
  baseUrl?: string;
  /** The member ticked the consent. */
  consented: boolean;
}

export interface ByokSource {
  /** The member's stored keys, metadata only. */
  list(signal?: AbortSignal): Promise<ByokKey[]>;
  /** Stores one key (replacing an earlier one for the same provider). */
  add(input: ByokKeyInput): Promise<ByokKey>;
  /** Revokes the key of `provider`; resolves also when none was stored any more. */
  remove(provider: string): Promise<void>;
}

const withOrg = (o: SettingsApiOptions) => (o.organizationId === undefined ? {} : { organizationId: o.organizationId });

export function createByokSource(api: ByokApi, o: SettingsApiOptions = {}): ByokSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return {
    list: async (signal) => (await api.listByokKeys({ ...withOrg(o), ...(signal ? { signal } : {}) })).keys,
    add: (input) => api.putByokKey({
      provider: input.provider,
      idempotencyKey: newKey(),
      ...withOrg(o),
      body: {
        key: input.key,
        ...(input.baseUrl ? { base_url: input.baseUrl } : {}),
        consent: { accepted: input.consented, version: BYOK_CONSENT_VERSION },
      },
    }),
    remove: async (provider) => {
      try {
        await api.revokeByokKey({ provider, idempotencyKey: newKey(), ...withOrg(o) });
      } catch (e) {
        // Already gone (another device revoked it): the outcome the member asked for.
        if (codeOf(e) !== 'not_found') throw e;
      }
    },
  };
}

/** Why a key could not be stored or removed, as the screen tells it. */
export type ByokProblem = 'invalid' | 'consent' | 'not_allowed' | 'unavailable' | 'failed';

function codeOf(e: unknown): unknown {
  return (e as { code?: unknown } | null)?.code;
}

export function byokProblem(e: unknown): ByokProblem {
  switch (codeOf(e)) {
    case 'bad_request': return 'invalid';
    case 'consent_required': return 'consent';
    case 'ai_unavailable':
    case 'scope_required': return 'not_allowed';
    case 'provider_unavailable': return 'unavailable';
    default: return 'failed';
  }
}

const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * The same shape checks the backend runs (ai_gateway::byok), so an obvious typo is caught before the key leaves this
 * device: provider ID, 8–4096 visible ASCII characters without spaces, optional `https` URL without credentials or
 * fragment. The backend stays the authority.
 */
export function byokInputValid(input: Pick<ByokKeyInput, 'provider' | 'key' | 'baseUrl'>): boolean {
  if (!PROVIDER.test(input.provider)) return false;
  if (input.key.length < 8 || input.key.length > 4096 || !/^[\x21-\x7e]+$/.test(input.key)) return false;
  if (input.baseUrl) {
    const u = input.baseUrl;
    const authority = u.startsWith('https://') ? (u.slice(8).split(/[/?]/)[0] ?? '') : '';
    if (!authority || authority.includes('@') || u.includes('#') || u.includes('\\') || !/^[\x21-\x7e]+$/.test(u)) return false;
  }
  return true;
}

export type AccountDataApi = Pick<ApiClient, 'exportAccountData' | 'requestAccountDeletion'>;

export interface AccountDataSource {
  /** What ToWhom stores about the member (`POST /v1/privacy/export`). */
  exportData(): Promise<AccountExport>;
  /** Requests deletion of the member's account (`DELETE /v1/me`, step-up protected). */
  requestDeletion(): Promise<AccountDeletion>;
}

export function createAccountDataSource(api: AccountDataApi, o: SettingsApiOptions = {}): AccountDataSource {
  const newKey = o.newKey ?? (() => crypto.randomUUID());
  return {
    exportData: () => api.exportAccountData({ idempotencyKey: newKey(), ...withOrg(o) }),
    requestDeletion: () => api.requestAccountDeletion({ idempotencyKey: newKey(), ...withOrg(o) }),
  };
}

/**
 * How a deletion request ended, as the screen tells it. `owner_of_team`: the member owns a team organization that
 * still has other members (owner decision KR44, P17.03); they remove them first, nothing was recorded.
 */
export type DeletionOutcome = 'requested' | 'step_up' | 'owner_of_team' | 'failed';

export function deletionOutcome(e: unknown): Exclude<DeletionOutcome, 'requested'> {
  const code = codeOf(e);
  if (code === 'step_up_required') return 'step_up';
  if (code === 'owner_of_team') return 'owner_of_team';
  return 'failed';
}

/** The export's file name: `towhom-export-YYYY-MM-DD.json` (UTC date of the document). */
export function exportFileName(doc: Pick<AccountExport, 'generated_at'>): string {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(doc.generated_at)?.[0] ?? 'data';
  return `towhom-export-${day}.json`;
}

/** Saves a text file through the browser's download (the default `save` of the data section). */
export function downloadText(fileName: string, text: string, doc: Document = document): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const a = doc.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
