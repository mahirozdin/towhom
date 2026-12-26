// SPDX-License-Identifier: AGPL-3.0-only
// The page where a member lets an MCP client in (P22.06); only its chunk imports it (src/features/mcp/McpConsent.tsx).
export const consentCss = `
.mcp-consent { inline-size: min(33rem, 100% - 2.5rem); gap: 1rem; padding-block: 1.5rem 3rem; }
.mcp-consent > form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.25rem; padding: 1.25rem 1.5rem; border-radius: var(--radius-lg); background: var(--color-bg); }
.mcp-consent strong { font-weight: var(--font-weight-semibold); }
.mcp-consent dl { display: grid; gap: 0.25rem; }
.mcp-consent dt { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.mcp-consent dd + dt { margin-block-start: 0.5rem; }
.mcp-consent code { font: 400 var(--font-size-sm)/1.5 var(--font-mono); color: var(--color-text-muted); }
.mcp-consent dd code { color: var(--color-text); }
.mcp-consent fieldset { display: grid; gap: 0.75rem; }
.mcp-consent legend { margin-block-end: 0.5rem; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
.mcp-consent [role="alert"] { display: grid; gap: 1rem; }
.mcp-consent :is(.notice, .field-error)[role="alert"] { display: flex; }
@media (max-width: 39.9375rem) { .mcp-consent > form { padding: 1.25rem; } }
`;
