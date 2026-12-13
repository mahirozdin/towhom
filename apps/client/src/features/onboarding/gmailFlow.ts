// SPDX-License-Identifier: AGPL-3.0-only
// The guided Gmail / Google Workspace app-password flow (P12.06; the G-08 prototype in spikes/G-08 made product,
// docs/benchmarks/g08-gmail-app-password.md). A pure state machine: the screen renders the current step. Branches
// follow docs/architecture/providers.md#authentication-reality: app passwords need 2-Step Verification, are not
// available under Advanced Protection, and a Workspace admin can block them. The storage note always comes before the
// password field (ADR-0009, I-10). The flow ends in `ready` with the normalized app password, which the connect step
// sends straight to the backend vault; nothing here keeps it anywhere else.

export type GmailScreen =
  | 'email'
  | 'advancedProtection'
  | 'twoStep'
  | 'enableTwoStep'
  | 'createPassword'
  | 'missingAppPasswords'
  | 'storageNote'
  | 'enterPassword'
  | 'ready'
  | 'blockedAdvancedProtection'
  | 'blockedAdmin';

export type GmailError = 'emailInvalid' | 'passwordEmpty' | 'passwordLength' | 'passwordNotAppPassword';
export type AccountKind = 'personal' | 'workspace';

export interface GmailState {
  readonly screen: GmailScreen;
  readonly kind: AccountKind | null;
  readonly email: string;
  readonly error: GmailError | null;
  readonly history: readonly GmailScreen[];
  /** The normalized app password, only in `ready`. */
  readonly secret: string | null;
}

export type GmailEvent =
  | { type: 'back' }
  | { type: 'email'; value: string }
  | { type: 'submit'; value: string }
  | { type: 'answer'; value: string };

const PERSONAL = new Set(['gmail.com', 'googlemail.com']);
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const EMAIL = new RegExp(`^[^\\s@]+@(${LABEL}(?:\\.${LABEL})+)$`);

/** gmail.com / googlemail.com → personal; any other valid domain → Google Workspace. */
export function classifyAddress(input: string): { ok: true; kind: AccountKind; email: string } | { ok: false; error: GmailError } {
  const v = input.trim();
  const m = EMAIL.exec(v);
  if (!m?.[1]) return { ok: false, error: 'emailInvalid' };
  return { ok: true, kind: PERSONAL.has(m[1].toLowerCase()) ? 'personal' : 'workspace', email: v };
}

/** Google shows an app password as 16 letters in four groups; whitespace is dropped, nothing else changes. */
export function normalizeAppPassword(input: string): { ok: true; value: string } | { ok: false; error: GmailError } {
  const v = input.replace(/\s+/g, '');
  if (!v) return { ok: false, error: 'passwordEmpty' };
  if (/^[A-Za-z]{16}$/.test(v)) return { ok: true, value: v };
  // Letters only but the wrong count: a mis-copy. Anything with digits or symbols looks like the account password.
  return { ok: false, error: /^[A-Za-z]+$/.test(v) ? 'passwordLength' : 'passwordNotAppPassword' };
}

type Target = GmailScreen | ((s: GmailState) => GmailScreen | null);
const ANSWERS: Partial<Record<GmailScreen, Record<string, Target>>> = {
  advancedProtection: { yes: 'blockedAdvancedProtection', no: 'twoStep' },
  twoStep: { yes: 'createPassword', no: 'enableTwoStep' },
  enableTwoStep: { done: 'createPassword', cannot: (s) => (s.kind === 'workspace' ? 'blockedAdmin' : null) },
  createPassword: { created: 'storageNote', missing: (s) => (s.kind === 'workspace' ? 'blockedAdmin' : 'missingAppPasswords') },
  missingAppPasswords: { retry: 'twoStep', restart: 'email' },
  storageNote: { accept: 'enterPassword' },
  blockedAdvancedProtection: { restart: 'email' },
  blockedAdmin: { restart: 'email' },
};

/** The answers a screen offers, in display order. */
export function answersOf(screen: GmailScreen): string[] {
  return Object.keys(ANSWERS[screen] ?? {}).filter((a) => a !== 'restart');
}

export function initialGmail(): GmailState {
  return { screen: 'email', kind: null, email: '', error: null, history: [], secret: null };
}

function go(s: GmailState, screen: GmailScreen): GmailState {
  if (screen === 'email') return initialGmail();
  return { ...s, screen, error: null, history: [...s.history, s.screen] };
}

/** One user action; the same object when it does not apply to the current screen. */
export function stepGmail(s: GmailState, e: GmailEvent): GmailState {
  if (e.type === 'back') {
    const prev = s.history[s.history.length - 1];
    if (prev === undefined) return s;
    return { ...s, screen: prev, error: null, secret: null, history: s.history.slice(0, -1) };
  }
  if (e.type === 'email' && s.screen === 'email') {
    const r = classifyAddress(e.value);
    return r.ok ? { ...go(s, 'advancedProtection'), kind: r.kind, email: r.email } : { ...s, error: r.error };
  }
  if (e.type === 'submit' && s.screen === 'enterPassword') {
    const r = normalizeAppPassword(e.value);
    return r.ok ? { ...go(s, 'ready'), secret: r.value } : { ...s, error: r.error };
  }
  if (e.type === 'answer') {
    const target = ANSWERS[s.screen]?.[e.value];
    const next = typeof target === 'function' ? target(s) : target;
    return next ? go(s, next) : s;
  }
  return s;
}
