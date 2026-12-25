// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in, the lock screen, onboarding and the consent page: in the entry, before a session exists (P22.06).
// P22.02: the frame around onboarding, the screens of an app that is opening or runs in another tab, and what the question
// before a sign-out lists; the rest is P22.06.
export const authCss = `
.lock-screen { display: grid; place-content: center; justify-items: center; gap: 1rem; min-block-size: 100dvh; padding: 1.5rem; text-align: center; }
.lock-screen > .icon { inline-size: 1.75rem; block-size: 1.75rem; color: var(--color-text-muted); }
.lock-screen > h1 { font-size: var(--font-size-xl); font-weight: var(--font-weight-semibold); }
.lock-screen > .lead { max-inline-size: 26rem; color: var(--color-text-muted); }
.lock-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: var(--space-2); }
.pending-list { display: grid; border-block: 1px solid var(--color-border); }
.pending-list li { padding-block: 0.75rem; overflow-wrap: anywhere; }
.pending-list li + li { border-block-start: 1px solid var(--color-border); }
.onboarding-screen { block-size: 100dvh; overflow: auto; padding: 0 1.5rem 1.5rem; }
.screen-head { display: flex; align-items: center; gap: 0.5rem; min-block-size: 3.75rem; }
`;
