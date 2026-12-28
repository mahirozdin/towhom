// SPDX-License-Identifier: AGPL-3.0-only
// A password that can be shown (SecretField.tsx) and the numbered steps to a new one: onboarding and the mail area each load it with their own styles.
export const secretCss = `
.secret-field { position: relative; }
.secret-field .input { padding-inline-end: calc(var(--density-control) + 0.5rem); font-family: var(--font-mono); font-size: var(--font-size-reading); letter-spacing: 0.04em; }
.secret-field .btn-icon { position: absolute; inset-block-start: 0; inset-inline-end: 0; }
.secret-field .btn-icon:hover { background: none; }
.steps { display: grid; counter-reset: step; }
.steps > li { position: relative; display: grid; grid-template-columns: 1.75rem minmax(0, 1fr); gap: 0 0.875rem; padding-block-end: 1.25rem; counter-increment: step; }
.steps > li:last-child { padding-block-end: 0; }
.steps > li::before { content: counter(step); display: grid; place-items: center; inline-size: 1.75rem; block-size: 1.75rem; border-radius: 50%; background: var(--color-selected); color: var(--color-accent-text); font-size: min(var(--font-size-sm), 1.125rem); font-weight: var(--font-weight-semibold); }
.steps > li:not(:last-child)::after { content: ""; position: absolute; inset-block: 2.125rem 0.375rem; inset-inline-start: calc(0.875rem - 1px); inline-size: 2px; background: var(--color-border); }
.steps > li > div { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 0.5rem; min-inline-size: 0; padding-block-start: 0.1875rem; }
.steps b { font-weight: var(--font-weight-semibold); }
`;
