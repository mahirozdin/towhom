// SPDX-License-Identifier: AGPL-3.0-only
// The mailbox tree with the user's own folders and their dialogs (P25.07), the foot of the sidebar and the state of the sync (P22.03, P24.07).
export const sidebarCss = `
/* While something is below, a line and a shade lie over the last rows. They stick to the lower edge; at the end the ground of the tree covers them. */
.mailbox-tree { position: relative; padding: 0 0.75rem 1rem; }
.sidebar-scroll::after { content: ""; position: sticky; inset-block-end: 0; z-index: 1; display: block; block-size: 0.875rem; margin-block-start: -0.875rem; border-block-end: 1px solid var(--color-border); background: linear-gradient(to top, var(--shade-scroll), transparent); pointer-events: none; }
.mailbox-tree::after { content: ""; position: absolute; inset: auto 0 0; z-index: 2; block-size: 0.875rem; background: var(--color-app); pointer-events: none; }
.tree-section + .tree-section { margin-block-start: 1rem; }
.tree-section + .tree-section[data-section="accounts"] { margin-block-start: 0.5rem; }
.tree-heading { padding: 0 0.75rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); line-height: calc(1.75rem * var(--text-scale)); color: var(--color-text-muted); }
.tree-fold { display: flex; align-items: center; gap: 0.5rem; inline-size: 100%; border-radius: 0.625rem; }
.tree-fold > span { flex: 1; min-inline-size: 0; }
.tree-item { display: flex; align-items: center; gap: 0.75rem; inline-size: 100%; min-block-size: 2.125rem; padding: 0 0.75rem; border-radius: 0.625rem; }
:is(.tree-item, .tree-fold, .account-row):focus-visible { outline-offset: -2px; }
.tree-item > .icon { color: var(--color-text-muted); }
:is(.tree-item, .tree-fold, button.account-row):hover { background: color-mix(in srgb, var(--color-text) 6%, transparent); }
.tree-item[aria-current="page"] { background: var(--color-bg); font-weight: var(--font-weight-semibold); }
.tree-item[aria-current="page"] > .icon { color: var(--color-accent-text); }
.tree-item[data-tone="danger"], .tree-item[data-tone="danger"] > :is(.icon, .tree-count) { color: var(--color-danger); font-weight: var(--font-weight-semibold); }
/* cut at the end only: the letters of another script may be taller than the line */
:is(.tree-name, .tree-mailbox-name) { min-inline-size: 0; overflow: hidden; overflow: clip visible; text-overflow: ellipsis; white-space: nowrap; }
/* a name has its own direction (dir="auto") and still stands beside its icon */
[dir="rtl"] :is(.tree-name, .tree-mailbox-name):dir(ltr) { text-align: end; }
.tree-count { font-size: var(--font-size-xs); font-variant-numeric: tabular-nums; color: var(--color-text-muted); }
[aria-current="page"]:not([data-tone]) > .tree-count { color: var(--color-text); font-weight: var(--font-weight-semibold); }
.tree-group { position: relative; }
.tree-group > .tree-item { scroll-margin-block: 3rem 1rem; }
/* The user's own folders (P25.07): one ground lies under name, count, menu button and pin. The pin is always in view; the menu button takes its room when it comes. */
.folder-heading { display: flex; align-items: center; justify-content: space-between; padding-inline-end: 0.25rem; }
.folder-heading .btn-icon { inline-size: 2rem; block-size: 2rem; margin-block: -0.125rem; border-radius: 0.5rem; }
.folder-row { position: relative; display: flex; }
.folder-row > .tree-item { padding-inline-end: 2.375rem; }
.folder-row:is(:hover, :has([aria-expanded="true"])) > .tree-item:not([aria-current="page"]) { background: color-mix(in srgb, var(--color-text) 6%, transparent); }
.folder-row > :is(.menu-layer, .tooltip-anchor), .folder-row > .menu-layer > .tooltip-anchor { position: static; }
.folder-row .tooltip { max-inline-size: 100%; white-space: normal; overflow-wrap: anywhere; }
.folder-row .folder-more { position: absolute; inset-block-start: 0; inset-inline-end: 2rem; inline-size: 2rem; block-size: 2.125rem; border-radius: 0.625rem; opacity: 0; }
.folder-row :is(.folder-more, .folder-pin):hover { background: none; color: var(--color-text); }
.folder-row:is(:hover, :has(:focus-visible, [aria-expanded="true"])) .folder-more { opacity: 1; }
.folder-row:is(:hover, :has(:focus-visible, [aria-expanded="true"])) > .tree-item { padding-inline-end: 4.125rem; }
@media (hover: none) {
  .folder-row .folder-more { opacity: 1; }
  .folder-row > .tree-item { padding-inline-end: 4.125rem; }
}
.folder-row .folder-pin { position: absolute; inset-block-start: 0.0625rem; inset-inline-end: 0; inline-size: 2rem; block-size: 2rem; border-radius: 0.625rem; }
.folder-pin > .icon { inline-size: 0.9375rem; block-size: 0.9375rem; }
.folder-row .folder-pin[aria-pressed="true"] > .icon { fill: currentColor; stroke: currentColor; }
/* the question for the ninth pin (P26.04) */
.pin-swap h2 { font-size: var(--font-size-sm); }
.dialog.pin-swap { position: relative; }
.pin-swap > .dialog-body > .tooltip-anchor { position: absolute; inset-block-start: 0.375rem; inset-inline-end: 0.375rem; }
.pin-swap-close { inline-size: 2rem; block-size: 2rem; }
.pin-swap > .dialog-body { gap: 0; }
@media (min-width: 40rem) {
  .dialog.pin-swap { gap: 0; inline-size: 17rem; padding: 0.375rem; border: 1px solid var(--color-border); border-radius: var(--radius-md); }
  .dialog.pin-swap[data-beside] { position: fixed; inset-block-start: var(--swap-y); inset-inline-start: var(--swap-x); max-block-size: calc(100dvh - 1rem); }
  .dialog-backdrop:has(> .pin-swap[data-beside]) { background: none; }
  .pin-swap h2 { padding-block: 0.375rem 0.5rem; padding-inline: 0.625rem 2.25rem; line-height: 1.4; text-wrap: balance; }
}
.folder-row > .menu-layer > .menu { inset-inline: 0; inline-size: auto; min-inline-size: 0; font-weight: var(--font-weight-regular); }
.folder-ink { display: inline-flex; flex: none; color: var(--color-text-muted); }
.tree-item[aria-current="page"] > .folder-ink[data-ink="0"] { color: var(--color-accent-text); }
${[1, 2, 3, 4, 5, 6].map((n) => `.folder-ink[data-ink="${n}"] { color: var(--account-${n}); }`).join('\n')}
.folder-fields { display: grid; gap: 1rem; }
.folder-choices { display: flex; flex-wrap: wrap; gap: 0.25rem; min-inline-size: 0; margin: 0; padding: 0; border: 0; }
.folder-choices > legend { padding: 0 0 0.375rem; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
.folder-choice { position: relative; display: grid; place-items: center; inline-size: 2.75rem; block-size: 2.75rem; border-radius: 0.625rem; cursor: pointer; }
.folder-choice:hover { background: var(--color-current); }
.folder-choice:has(:checked) { background: var(--color-selected); outline: 2px solid var(--color-accent-text); outline-offset: -2px; }
.folder-choice:has(:focus-visible) { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }
.folder-swatch { inline-size: 1.25rem; block-size: 1.25rem; border-radius: 0.375rem; background: currentColor; }
.folder-swatch[data-ink="0"] { border: 2px solid var(--color-border-strong); background: none; }
.tree-tip { inset-inline: 0.75rem; white-space: normal; overflow-wrap: anywhere; pointer-events: none; }
.account-row { display: flex; align-items: center; gap: 0.5rem; inline-size: 100%; min-block-size: 1.75rem; padding: 0 0.6875rem 0 0.75rem; border-radius: 0.625rem; font-size: var(--font-size-sm); }
li:not([data-state="connected"]) > .account-row { min-block-size: 2.625rem; padding-block: 0.125rem; }
.account-row > .account-dot { margin-inline: 0.3125rem 0.4375rem; }
.account-text { display: grid; grid-template-columns: minmax(0, 1fr); flex: 1; min-inline-size: 0; line-height: 1.35; }
.tree-name { flex: 1; }
.tree-state { display: flex; gap: 0.3125rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); color: var(--color-warning); }
.tree-state > .icon { margin-block-start: 0.0625rem; }
[data-state="pending"] .tree-state { font-weight: var(--font-weight-regular); color: var(--color-text-muted); }

.mailbox-reconnect { display: grid; justify-items: start; gap: 0.5rem; padding: 0.25rem 0.75rem 0.5rem 2.375rem; font-size: var(--font-size-sm); overflow-wrap: anywhere; }
[dir="rtl"] .mailbox-reconnect { padding-inline: 2.375rem 0.75rem; }
:is(.list-notice, .dialog) .mailbox-reconnect { padding: 0; }
.dialog .mailbox-reconnect, .dialog .mailbox-reconnect form { gap: 1rem; font-size: inherit; }
.mailbox-reconnect .field { inline-size: 100%; }
.mailbox-reconnect form { display: grid; justify-items: start; gap: 0.5rem; inline-size: 100%; }
.mailbox-reconnect [role="alert"] { color: var(--color-danger); }

.sync-foot { display: flex; align-items: center; min-inline-size: 0; gap: 0.5rem; min-block-size: 2rem; margin-inline-start: -0.5rem; padding: 0 0.5rem; border-radius: 0.5rem; }
.sync-foot:hover { background: color-mix(in srgb, var(--color-text) 6%, transparent); }
.sync-foot > span:last-child { min-inline-size: 0; overflow-wrap: anywhere; }
.cut-middle { display: inline-flex; max-inline-size: 100%; white-space: pre; }
.cut-middle > :is(.cut-start, .cut-end) { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
.cut-middle > .cut-start { flex-shrink: 9999; }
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
