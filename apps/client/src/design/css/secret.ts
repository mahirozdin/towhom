// SPDX-License-Identifier: AGPL-3.0-only
// A password that can be shown (SecretField.tsx): onboarding and the mail area each load it with their own styles.
export const secretCss = `
.secret-field { position: relative; }
.secret-field .input { padding-inline-end: calc(var(--density-control) + 0.5rem); font-family: var(--font-mono); font-size: var(--font-size-reading); letter-spacing: 0.04em; }
.secret-field .btn-icon { position: absolute; inset-block-start: 0; inset-inline-end: 0; }
.secret-field .btn-icon:hover { background: none; }
`;
