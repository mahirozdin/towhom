// SPDX-License-Identifier: AGPL-3.0-only
// The mailbox tree, the foot of the sidebar and the state of the sync (P22.03).
export const sidebarCss = `
.mailbox-tree { padding: 0 0.75rem 0.5rem; }
.tree-section + :is(.tree-section, .tree-heading) { margin-block-start: 1rem; }
.tree-section[data-section="mailbox"] + .tree-section[data-section="mailbox"], .tree-heading + .tree-section { margin-block-start: 0; }
.tree-heading { padding: 0 0.75rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); line-height: 1.75rem; color: var(--color-text-muted); }
:is(.tree-item, .tree-mailbox) { display: flex; align-items: center; gap: 0.75rem; inline-size: 100%; min-block-size: 2.125rem; padding: 0 0.75rem; border-radius: 0.625rem; }
:is(.tree-item, .tree-mailbox):focus-visible { outline-offset: -2px; }
.tree-item > .icon { color: var(--color-text-muted); }
:is(.tree-item, .tree-mailbox):hover { background: color-mix(in srgb, var(--color-text) 6%, transparent); }
.tree-item[aria-current="page"] { background: var(--color-bg); font-weight: var(--font-weight-semibold); }
.tree-item[aria-current="page"] > .icon { color: var(--color-accent-text); }
.tree-item[data-tone="danger"], .tree-item[data-tone="danger"] > :is(.icon, .tree-count) { color: var(--color-danger); font-weight: var(--font-weight-semibold); }
.tree-name { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tree-count { font-size: var(--font-size-xs); font-variant-numeric: tabular-nums; color: var(--color-text-muted); }
[aria-current="page"]:not([data-tone]) > .tree-count { color: var(--color-text); font-weight: var(--font-weight-semibold); }
.tree-mailbox { gap: 0.5rem; font-size: var(--font-size-sm); font-weight: var(--font-weight-medium); }
.tree-mailbox > .icon { inline-size: 0.875rem; block-size: 0.875rem; color: var(--color-text-muted); }
.tree-mailbox > .account-dot { margin-inline: 0.25rem 0.375rem; }
.tree-mailbox-name { flex: 1; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tree-state { display: inline-flex; color: var(--color-warning); }
.tree-items[data-level="2"] .tree-item { padding-inline-start: 2.375rem; }

.mailbox-reconnect { display: grid; justify-items: start; gap: 0.5rem; padding: 0.25rem 0.75rem 0.5rem 2.375rem; font-size: var(--font-size-sm); overflow-wrap: anywhere; }
[dir="rtl"] .mailbox-reconnect { padding-inline: 2.375rem 0.75rem; }
:is(.list-notice, .dialog) .mailbox-reconnect { padding: 0; }
.dialog .mailbox-reconnect, .dialog .mailbox-reconnect form { gap: 1rem; font-size: inherit; }
.mailbox-reconnect .field { inline-size: 100%; }
.mailbox-reconnect form { display: grid; justify-items: start; gap: 0.5rem; inline-size: 100%; }
.mailbox-reconnect [role="alert"] { color: var(--color-danger); }

.sync-foot { display: flex; align-items: center; min-inline-size: 0; gap: 0.5rem; min-block-size: 2rem; margin-inline-start: -0.5rem; padding: 0 0.5rem; border-radius: 0.5rem; }
.sync-foot:hover { background: color-mix(in srgb, var(--color-text) 6%, transparent); }
.sync-foot > span:last-child { overflow-wrap: anywhere; }
.sync-dot { inline-size: 0.5rem; block-size: 0.5rem; flex: none; border-radius: 50%; background: var(--color-success); }
[data-level="offline"] > .sync-dot { border: 2px solid var(--color-text-muted); background: transparent; }
:is([data-level="server_unavailable"], [data-level="signed_out"], [data-level="provider_outage"], [data-level="attention"], [data-level="unknown"]) > .sync-dot { background: var(--color-warning); }
[data-level="syncing"] > .sync-dot { background: var(--color-text-muted); }
.list-notice { flex: none; margin: 0 0.75rem 0.5rem; }
.sync-health-status b { display: block; }
.notice-actions { display: flex; flex-wrap: wrap; gap: 0 1rem; }
.sync-health-details { display: grid; gap: 0.5rem; font-size: var(--font-size-sm); overflow-wrap: anywhere; }
.sync-health-details h3 { margin-block-start: 0.75rem; font-weight: var(--font-weight-semibold); }
.sync-health-details ul { display: grid; gap: 0.375rem; }
:is(.sync-health-rolled-back li, .sync-health-scopes label, .scope-confirm) { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; min-inline-size: 0; }
.rolled-back-text { flex: 1 1 100%; }
.sync-health-scopes li { display: grid; gap: 0.25rem; }
:is(.mailbox-last, .scope-held, .sync-health-scope-note, .sync-health-eviction) { font-size: var(--font-size-xs); color: var(--color-text-muted); }
`;
