// SPDX-License-Identifier: AGPL-3.0-only
// G-08 guided Gmail app-password flow: a pure state machine (no DOM, no network). The page (app.mjs) renders the
// current screen; tests drive step() directly. Screens and branches follow docs/architecture/providers.md
// (2-Step Verification required, not available under Advanced Protection, Workspace admins can block it) and the
// storage note of ADR-0009 (explain before the credential is submitted).

export const STEPS = [
  'email',                     // the address decides personal Gmail vs Google Workspace
  'advancedProtection',        // enrolled → app passwords are unavailable
  'twoStep',                   // 2-Step Verification already on?
  'enableTwoStep',             // how to turn it on
  'createPassword',            // open the App passwords page, create one named "ToWhom"
  'missingAppPasswords',       // personal account without the App passwords page: troubleshooting
  'storageNote',               // what the backend stores, before the password field appears
  'enterPassword',             // paste the 16-letter app password
  'done',                      // prototype end: nothing is sent anywhere
  'blockedAdvancedProtection', // dead end with an explanation
  'blockedAdmin',              // Workspace admin blocks 2SV or app passwords: message for the admin
];

export const ERRORS = ['emailInvalid', 'passwordEmpty', 'passwordLength', 'passwordNotAppPassword'];

const PERSONAL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);
const EMAIL_RE = /^[^\s@]+@([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+)$/;

/** Classifies the address: gmail.com / googlemail.com → personal, any other valid domain → workspace. */
export function classifyAddress(input) {
  const v = typeof input === 'string' ? input.trim() : '';
  const m = EMAIL_RE.exec(v);
  if (!m) return { ok: false, error: 'emailInvalid' };
  return { ok: true, kind: PERSONAL_DOMAINS.has(m[1].toLowerCase()) ? 'personal' : 'workspace' };
}

/** Google shows an app password as 16 letters in four groups; any whitespace is dropped, nothing else changes. */
export function normalizeAppPassword(input) {
  const v = typeof input === 'string' ? input.replace(/\s+/g, '') : '';
  if (!v) return { ok: false, error: 'passwordEmpty' };
  if (/^[A-Za-z]+$/.test(v) && v.length !== 16) return { ok: false, error: 'passwordLength' };
  if (!/^[A-Za-z]{16}$/.test(v)) return { ok: false, error: v.length === 16 ? 'passwordNotAppPassword' : guessError(v) };
  return { ok: true, value: v };
}

// A non-letter input of the wrong length is most likely the account password, not a mistyped app password.
const guessError = (v) => (/[^A-Za-z]/.test(v) ? 'passwordNotAppPassword' : 'passwordLength');

/** answers[screen][answer] → next screen; a function receives the state (for kind-dependent branches). */
const ANSWERS = {
  advancedProtection: { yes: 'blockedAdvancedProtection', no: 'twoStep' },
  twoStep: { yes: 'createPassword', no: 'enableTwoStep' },
  enableTwoStep: { done: 'createPassword', cannot: (s) => (s.kind === 'workspace' ? 'blockedAdmin' : null) },
  createPassword: { created: 'storageNote', missing: (s) => (s.kind === 'workspace' ? 'blockedAdmin' : 'missingAppPasswords') },
  missingAppPasswords: { retry: 'twoStep', restart: 'email' },
  storageNote: { accept: 'enterPassword' },
  blockedAdvancedProtection: { restart: 'email' },
  blockedAdmin: { restart: 'email' },
  done: { restart: 'email' },
};

export function initialState(now = 0) {
  return { screen: 'email', kind: null, error: null, errors: 0, history: [], trail: ['email'], visits: [{ screen: 'email', at: now }], started: now, lastAt: now };
}

function go(s, screen, now) {
  const restart = screen === 'email' && s.screen !== 'email';
  return {
    ...s,
    screen,
    error: null,
    kind: restart ? null : s.kind,
    history: restart ? [] : [...s.history, s.screen],
    trail: [...s.trail, screen],
    visits: [...s.visits, { screen, at: now }],
    lastAt: now,
  };
}

const fail = (s, error, now) => ({ ...s, error, errors: s.errors + 1, lastAt: now });

/** One user action. Returns the same object when the action does not apply to the current screen. */
export function step(s, event, now = s.lastAt) {
  const type = event?.type;
  if (type === 'back') {
    if (!s.history.length) return s;
    const prev = s.history[s.history.length - 1];
    return { ...go(s, prev, now), history: s.history.slice(0, -1) };
  }
  if (type === 'email' && s.screen === 'email') {
    const r = classifyAddress(event.value);
    return r.ok ? { ...go(s, 'advancedProtection', now), kind: r.kind } : fail(s, r.error, now);
  }
  if (type === 'submit' && s.screen === 'enterPassword') {
    const r = normalizeAppPassword(event.value);
    return r.ok ? go(s, 'done', now) : fail(s, r.error, now);
  }
  if (type === 'answer') {
    const target = ANSWERS[s.screen]?.[event.value];
    const next = typeof target === 'function' ? target(s) : target;
    return next ? go(s, next, now) : s;
  }
  return s;
}

/** What the facilitator copies after an MV-02 session: screens, time per screen, errors. No address, no password. */
export function sessionLog(s) {
  const steps = s.visits.map((v, i) => ({ screen: v.screen, ms: (s.visits[i + 1]?.at ?? s.lastAt) - v.at }));
  return { result: s.screen, kind: s.kind, errors: s.errors, totalMs: s.lastAt - s.started, steps };
}
