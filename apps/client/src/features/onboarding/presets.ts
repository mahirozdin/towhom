// SPDX-License-Identifier: AGPL-3.0-only
// Provider presets as the onboarding picker offers them (P12.06, blueprint §3.2 step 3 and §7.2;
// docs/architecture/providers.md#provider-presets). The backend's `provider_presets` table decides what a connect
// may use (POST /v1/accounts refuses anything else); this list only says how the client guides the user per preset:
// Gmail and Google Workspace through the guided app-password flow (G-08), Outlook.com and Microsoft 365 through
// Microsoft sign-in in the system browser (OAuth only, no password field), iCloud / Yahoo / Fastmail with an
// app-specific password, and "Other (IMAP/JMAP)". Only IMAP/SMTP and JMAP exist (I-04).
import type { CredentialMethod, MailProtocol } from '../../generated/api';

export type PresetKey =
  | 'gmail'
  | 'google_workspace'
  | 'outlook_com'
  | 'microsoft_365'
  | 'icloud'
  | 'yahoo'
  | 'fastmail'
  | 'thundermail'
  | 'other';

/** How the client guides a preset's connect. */
export type Guide = 'gmail' | 'microsoft' | 'app_password' | 'other';

export interface PresetOption {
  readonly key: PresetKey;
  readonly guide: Guide;
  /** Protocol the client connects with (Fastmail's JMAP needs an API token, which the backend does not accept yet). */
  readonly protocol: MailProtocol;
  readonly method: CredentialMethod;
  /** The provider's own page where the app password is created, when there is one to link. */
  readonly passwordPage?: string;
}

/** The picker, in display order; "Other" last. Thundermail is reached through "Other" (address domain). */
export const PICKER: readonly PresetOption[] = [
  { key: 'gmail', guide: 'gmail', protocol: 'imap', method: 'app_password', passwordPage: 'https://myaccount.google.com/apppasswords' },
  { key: 'google_workspace', guide: 'gmail', protocol: 'imap', method: 'app_password', passwordPage: 'https://myaccount.google.com/apppasswords' },
  { key: 'outlook_com', guide: 'microsoft', protocol: 'imap', method: 'oauth2' },
  { key: 'microsoft_365', guide: 'microsoft', protocol: 'imap', method: 'oauth2' },
  { key: 'icloud', guide: 'app_password', protocol: 'imap', method: 'app_password', passwordPage: 'https://account.apple.com' },
  { key: 'yahoo', guide: 'app_password', protocol: 'imap', method: 'app_password', passwordPage: 'https://login.yahoo.com/account/security' },
  { key: 'fastmail', guide: 'app_password', protocol: 'imap', method: 'app_password' },
  { key: 'other', guide: 'other', protocol: 'imap', method: 'password' },
];

const THUNDERMAIL: PresetOption = { key: 'thundermail', guide: 'app_password', protocol: 'jmap', method: 'password' };

export function presetOption(key: PresetKey): PresetOption {
  return key === 'thundermail' ? THUNDERMAIL : (PICKER.find((p) => p.key === key) ?? THUNDERMAIL);
}

// Address domains that select a preset directly: the backend's `Preset::domains` (provider-presets/src/preset.rs).
// Workspace and Microsoft 365 run on customer domains and are never chosen by domain.
const DOMAINS: Readonly<Record<string, PresetKey>> = {
  'gmail.com': 'gmail',
  'googlemail.com': 'gmail',
  'outlook.com': 'outlook_com',
  'hotmail.com': 'outlook_com',
  'live.com': 'outlook_com',
  'msn.com': 'outlook_com',
  'icloud.com': 'icloud',
  'me.com': 'icloud',
  'mac.com': 'icloud',
  'yahoo.com': 'yahoo',
  'ymail.com': 'yahoo',
  'rocketmail.com': 'yahoo',
  'fastmail.com': 'fastmail',
  'fastmail.fm': 'fastmail',
  'thundermail.com': 'thundermail',
};

const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const EMAIL = new RegExp(`^[^\\s@]+@(${LABEL}(?:\\.${LABEL})+)$`);

/** The address's domain (lower case), or null when it is not a full address with a DNS domain. */
export function addressDomain(input: string): string | null {
  const m = EMAIL.exec(input.trim());
  return m?.[1] ? m[1].toLowerCase() : null;
}

/** The preset an address domain selects without any lookup, or null (custom domain: Other / Workspace / 365). */
export function presetForAddress(input: string): PresetKey | null {
  const d = addressDomain(input);
  return d ? (DOMAINS[d] ?? null) : null;
}
