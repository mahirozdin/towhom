// SPDX-License-Identifier: AGPL-3.0-only
// Onboarding (P22.06b); only its chunk imports it (src/features/onboarding/Onboarding.tsx). The page around it is in auth.ts.
export const onboardingCss = `
.onboarding { flex: 1; display: grid; grid-template-columns: minmax(0, 1fr); align-content: center; gap: 2rem 3rem; inline-size: min(33rem, 100% - 2.5rem); margin-inline: auto; padding-block: 1.5rem 3rem; }
.onboarding[data-aside] { grid-template-columns: minmax(0, 1fr) 19rem; inline-size: min(62.5rem, 100% - 2.5rem); }
.onboarding-main, .onboarding-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.5rem; }
.onboarding h1 { font-size: var(--font-size-3xl); line-height: 1.27; font-weight: var(--font-weight-semibold); letter-spacing: -0.025em; text-wrap: balance; overflow-wrap: anywhere; }
.onboarding h1:focus { outline: none; }
.onboarding-main > .notice { background: var(--color-bg); }
.onboarding-progress { display: flex; align-items: center; gap: 0.75rem; margin-block-end: 0.75rem; font-size: var(--font-size-sm); color: var(--color-text-muted); }
.onboarding-progress .bar { display: flex; gap: 0.25rem; }
.onboarding-progress i { inline-size: 1.75rem; block-size: 4px; border-radius: 2px; background: var(--color-border-strong); opacity: 0.45; }
.onboarding-progress i[data-on] { background: var(--color-accent-text); opacity: 1; }
.server-id { display: inline-flex; align-items: center; gap: 0.5rem; min-inline-size: 0; font-size: var(--font-size-sm); color: var(--color-text-muted); }
.server-id > span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.auth-top > .btn { flex: none; }
.auth-top > .btn:first-child { margin-inline-start: -0.5rem; }
.onboarding-presets { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(18rem, 100%), 1fr)); gap: 0.75rem; }
.onboarding-presets > li { display: grid; }
.preset { display: flex; align-items: center; gap: 1rem; inline-size: 100%; min-block-size: 5.25rem; padding: 0.75rem 1rem; border: 1px solid var(--color-border); border-radius: var(--radius-lg); background: var(--color-bg); }
.preset > .icon { color: var(--color-text-muted); }
.preset-mark { display: grid; place-items: center; inline-size: 2.5rem; block-size: 2.5rem; flex: none; border-radius: var(--radius-md); background: var(--color-current); font-size: var(--font-size-lg); font-weight: var(--font-weight-semibold); }
${[1, 2, 3, 4, 5, 6].map((n) => `.preset-mark[data-tint="${n}"] { background: var(--tint-${n}); color: var(--on-tint-${n}); }`).join('\n')}
.preset-text { display: grid; flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
.preset-text b { font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); }
.preset-text small { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.preset-method { display: flex; align-items: center; gap: 0.25rem; margin-block-start: 0.125rem; font-size: var(--font-size-xs); }
.preset-method .icon { color: var(--color-text-muted); }
@media (hover: hover) { .preset:hover { border-color: var(--color-border-strong); } }
.panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; padding: 1.25rem 1.5rem; border-radius: var(--radius-lg); background: var(--color-bg); }
.onboarding-note { display: grid; align-self: center; gap: 0.625rem; padding: 1.25rem 1.5rem; border-radius: var(--radius-lg); background: color-mix(in srgb, var(--color-bg) 55%, var(--color-app)); font-size: var(--font-size-sm); }
.onboarding-note h2 { font-size: var(--font-size-base); font-weight: var(--font-weight-semibold); }
.onboarding-note ul { display: grid; gap: 0.375rem; }
.onboarding-note ul + h2 { margin-block-start: 0.5rem; }
.onboarding-note li { display: flex; gap: 0.625rem; }
.onboarding-note .icon { inline-size: 1rem; block-size: 1rem; margin-block-start: 2px; color: var(--color-text-muted); }
.onboarding-note .yes .icon { color: var(--color-success); }
.onboarding-answers { display: grid; gap: 0.5rem; }
.onboarding-answers .btn { justify-content: space-between; min-block-size: 3.25rem; padding-inline: 1.25rem 1rem; border-radius: var(--radius-lg); text-align: start; }
.onboarding-text { gap: 0.375rem; }
.onboarding-text h2 { font-weight: var(--font-weight-semibold); }
.onboarding-text > :is(p, .page-actions) + :is(h2, p) { margin-block-start: 0.75rem; }
.onboarding [role="status"]:empty { display: none; }
.onboarding-looking { display: flex; align-items: center; gap: 0.5rem; }
.steps { display: grid; counter-reset: step; }
.steps > li { position: relative; display: grid; grid-template-columns: 1.75rem minmax(0, 1fr); gap: 0 0.875rem; padding-block-end: 1.25rem; counter-increment: step; }
.steps > li:last-child { padding-block-end: 0; }
.steps > li::before { content: counter(step); display: grid; place-items: center; inline-size: 1.75rem; block-size: 1.75rem; border-radius: 50%; background: var(--color-selected); color: var(--color-accent-text); font-size: min(var(--font-size-sm), 1.125rem); font-weight: var(--font-weight-semibold); }
.steps > li:not(:last-child)::after { content: ""; position: absolute; inset-block: 2.125rem 0.375rem; inset-inline-start: calc(0.875rem - 1px); inline-size: 2px; background: var(--color-border); }
.steps > li > div { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 0.5rem; min-inline-size: 0; padding-block-start: 0.1875rem; }
.steps b { font-weight: var(--font-weight-semibold); }
.secret-field { position: relative; }
.secret-field .input { padding-inline-end: calc(var(--density-control) + 0.5rem); font-family: var(--font-mono); font-size: var(--font-size-reading); letter-spacing: 0.04em; }
.secret-field .btn-icon { position: absolute; inset-block-start: 0; inset-inline-end: 0; }
.secret-field .btn-icon:hover { background: none; }
.copy-box { padding: 0.75rem 1rem; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface); font-size: var(--font-size-sm); overflow-wrap: anywhere; }
.server-grid { display: grid; grid-template-columns: minmax(0, 1fr) 7.5rem 8.25rem; align-items: end; gap: 0.75rem; margin-block-start: 0.375rem; }
.server-grid:has(.field-error) { align-items: start; }
.server-grid[data-columns="2"] { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.sync-stages { display: grid; }
.sync-stages > li { display: grid; grid-template-columns: 1.125rem minmax(0, 1fr); gap: 0.75rem; padding-block: 0.75rem; }
.sync-stages > li:first-child { padding-block-start: 0; }
.sync-stages > li + li { border-block-start: 1px solid var(--color-border); }
.sync-stages > li:last-child { padding-block-end: 0; }
.sync-stages > li > div { display: grid; gap: 0.25rem; min-inline-size: 0; overflow-wrap: anywhere; }
.sync-stages b { font-weight: var(--font-weight-semibold); }
.sync-stages .icon { color: var(--color-text-muted); }
.sync-stages [data-state="done"] > .icon { color: var(--color-success); }
.sync-stages [data-state="problem"] > .icon { color: var(--color-danger); }
.progress { appearance: none; display: block; inline-size: 100%; block-size: 6px; margin-block-start: 0.25rem; border: 0; border-radius: 3px; background: var(--color-current); overflow: hidden; }
.progress::-webkit-progress-bar { background: var(--color-current); }
.progress::-webkit-progress-value { background: var(--color-accent-text); border-radius: 3px; }
.progress::-moz-progress-bar { background: var(--color-accent-text); border-radius: 3px; }
.onboarding .mailbox-reconnect { display: grid; justify-items: start; gap: 0.75rem; padding: 0; font-size: inherit; overflow-wrap: anywhere; }
.onboarding .mailbox-reconnect form { display: grid; justify-items: start; gap: 0.75rem; inline-size: 100%; }
.onboarding .mailbox-reconnect [role="alert"] { color: var(--color-danger); }
.onboarding-screen { block-size: 100dvh; overflow: auto; }
.onboarding-screen > .auth-shell { min-block-size: 100%; }
@media (max-width: 63.9375rem) { .onboarding[data-aside] { grid-template-columns: minmax(0, 1fr); } }
@media (max-width: 39.9375rem) {
  .onboarding { align-content: start; padding-block: 1rem 2.5rem; }
  .onboarding h1 { font-size: calc(var(--font-size-3xl) * 0.867); }
  .panel { padding: 1.25rem; }
  .server-grid { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
  .server-grid > :first-child { grid-column: 1 / -1; }
}
`;
