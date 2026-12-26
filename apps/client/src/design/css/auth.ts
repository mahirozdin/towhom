// SPDX-License-Identifier: AGPL-3.0-only
// The screens before a session exists: sign-in, the lock screen, the consent page and what the page says above the sign-in
// (P22.06). They are in the entry, so onboarding, a chunk of its own, brings its rules itself (onboarding.ts).
export const authCss = `
.wordmark { font-size: var(--font-size-lg); font-weight: var(--font-weight-semibold); letter-spacing: -0.01em; }
.lock-screen { display: grid; place-content: center; justify-items: center; gap: 1rem; min-block-size: 100dvh; padding: 1.5rem; text-align: center; }
.lock-screen > .icon { inline-size: 1.75rem; block-size: 1.75rem; color: var(--color-text-muted); }
.lock-screen > h1 { font-size: var(--font-size-xl); font-weight: var(--font-weight-semibold); }
.lock-screen > .lead { max-inline-size: 26rem; margin: 0; font-size: inherit; line-height: inherit; }
.lock-screen form { display: grid; gap: 0.75rem; inline-size: min(20rem, 100vw - 3rem); text-align: start; }
.lock-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: var(--space-2); }
.pending-list { display: grid; border-block: 1px solid var(--color-border); }
.pending-list li { padding-block: 0.75rem; overflow-wrap: anywhere; }
.pending-list li + li { border-block-start: 1px solid var(--color-border); }
.screen-head { display: flex; align-items: center; gap: 0.5rem; min-block-size: 3.75rem; }
.auth-shell { display: flex; flex-direction: column; min-block-size: 100dvh; }
.auth-shell .btn { white-space: normal; text-align: center; }
.auth-top { display: flex; flex: none; align-items: center; gap: 0.5rem; min-block-size: 4rem; padding-inline: 2rem; }
.lead { max-inline-size: 58ch; margin-block-start: 0.5rem; font-size: var(--font-size-reading); line-height: 1.5; color: var(--color-text-muted); }
.signin-column { flex: 1; display: grid; align-content: center; gap: 1rem; padding-block: 1.5rem 6rem; }
.signin, .signin-left-behind, .page-text { inline-size: min(25rem, 100% - 2.5rem); margin-inline: auto; }
.signin { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.5rem; }
.auth-shell > .signin { flex: 1; align-content: center; padding-block-end: 6rem; }
:is(.signin, .page-text) h1 { font-size: var(--font-size-3xl); line-height: 1.27; font-weight: var(--font-weight-semibold); letter-spacing: -0.025em; text-wrap: balance; }
.signin-server { display: grid; gap: 0.75rem; padding: 1rem 1.25rem; border-radius: var(--radius-lg); background: var(--color-bg); }
.signin-server-summary { display: flex; align-items: center; gap: 0.75rem; }
.signin-server-summary > div { flex: 1; display: grid; min-inline-size: 0; overflow-wrap: anywhere; }
.signin-server-summary b { font-weight: var(--font-weight-semibold); }
.signin-server-summary > .icon { color: var(--color-text-muted); }
.signin-server-summary[data-state="verified"] > .icon { color: var(--color-success); }
.page-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; }
.signin-more { justify-self: start; }
.signin-left-behind { display: grid; justify-items: center; gap: 0.5rem; text-align: center; }
.signin-left-behind .dialog { text-align: start; }
.signin-left-behind > [role="status"]:focus { outline: none; }
.page-text { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; padding-block: 1rem; overflow-wrap: anywhere; }
.page-text h2 { font-size: var(--font-size-xl); font-weight: var(--font-weight-semibold); }
.page-text h3 { font-weight: var(--font-weight-semibold); }
.page-text ol { padding-inline-start: 1.5rem; list-style: decimal; }
@media (max-width: 39.9375rem) {
  .auth-top { flex-wrap: wrap; min-block-size: 3.5rem; padding-inline: 1.25rem; }
  .auth-top > .server-id { flex: 1 1 0; justify-content: flex-end; }
  .auth-top:has(> .server-id) > .spacer { flex: 0 0 0; }
  .auth-top > .server-id > span { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; white-space: normal; overflow-wrap: anywhere; line-height: 1.3; }
  .signin-column { align-content: start; padding-block: 2rem 3rem; }
  .auth-shell > .signin { align-content: start; padding-block: 2rem 3rem; }
  :is(.signin, .page-text) h1 { font-size: calc(var(--font-size-3xl) * 0.867); }
  :is(.auth-shell, .lock-screen) :is(.btn:not(.btn-link), .input, .btn-icon) { --density-control: 3rem; }
  .page-actions .btn:not(.btn-link) { inline-size: 100%; }
  :is(.auth-shell, .lock-screen) .input { font-size: max(1rem, var(--font-size-base)); }
}
`;
