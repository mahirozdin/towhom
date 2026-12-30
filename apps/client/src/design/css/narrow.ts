// SPDX-License-Identifier: AGPL-3.0-only
// Narrow layouts of the mail area: 1024 to 1279, two panes and one pane (P22.02), and everything of a phone (P22.08): it is the
// last of the mail styles, so that it needs no more weight than what it changes. On a phone menus and dialogs are sheets from
// the lower edge, the palette and the file preview fill the screen, a control is 48 px and what is smaller to the eye has a hit
// area of 44 px.
import { grid } from './workspace';

/**
 * The notices while somebody writes and the keyboard leaves little height (P22.46): of the sends the first with its Undo, of the
 * others one line. `root` = the keyboard laid over the page, which no media query sees (app/keyboardInset.ts).
 */
const shortNotices = (root = ''): string => {
  const at = `${root}.signed-in-mail:has(> .workspace .composer:not([data-frame="min"])) > .shell-notices`;
  return `${at} :is(.outgoing-hint, .outgoing-about, .outgoing-list > li:not(:first-child)) { display: none; }
  ${at} .mail-notice-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`;
};
/** On a phone upright the button stands under that line, which else has no room for its words. */
const buttonBelow = (root = ''): string => `${root}.signed-in-mail:has(> .workspace .composer:not([data-frame="min"])) > .shell-notices .mail-notice-actions { grid-column: 1 / -1; grid-row: auto; }`;
/** A phone turned, with the keyboard: the lower bar is one row. */
const oneRow = (root = ''): string => `${root}.composer-format { display: none; }
  ${root}.composer-actions.composer-actions { padding-block: 0.25rem; }`;

export const narrowCss = `
@media (max-width: 79.9375rem) {
  ${grid('[data-layout="three"][data-sidebar="open"]')} { grid-template-columns: 14rem 20rem minmax(0, 1fr); }
  ${grid('[data-layout="three"][data-sidebar="closed"]')} { grid-template-columns: 20rem minmax(0, 1fr); }
  .sidebar-head { padding-inline-start: 1.25rem; }
  .sidebar-compose { padding-inline: 0.75rem; }
  .mailbox-tree { padding-inline: 0.5rem; }
  .account-row { gap: 0.375rem; font-size: var(--font-size-xs); }
  .pane-header { padding-inline-start: 1rem; }
  .folder-strip:not([data-phone]) { padding-inline-start: 0.5625rem; }
  .inbox-account { max-inline-size: 6.5rem; }
  .reminder-hint, .reminders > .reminder-error { padding-inline: 1rem; }
  .workspace[data-layout="three"][data-sidebar="closed"] .pane-title { font-size: var(--font-size-lg); }
  .unified-filter-text { display: none; }
  .unified-filter { padding-inline: 0.5rem; }
}
.workspace[data-layout="two"] .pane-header { gap: 0; padding-inline: 0.5rem; }
.workspace[data-layout="two"] .pane-title { font-size: var(--font-size-lg); }
@media (max-width: 47.9375rem) { .workspace[data-layout="two"] .pane-title { font-size: var(--font-size-md); } }
.workspace[data-layout="one"] { --density-control: 3rem; }
.workspace[data-layout="one"] .pane-header { padding-inline: 1.25rem 0.5rem; }
:is(.list-bar, .selection-bar) { position: sticky; inset-block-end: 0; z-index: 3; display: flex; flex: none; flex-wrap: wrap; gap: 0.25rem; margin-block-start: auto; padding: 0.375rem 0.5rem max(0.375rem, env(safe-area-inset-bottom)); border-block-start: 1px solid var(--color-border); background: var(--color-surface); }
.list-bar > .btn { flex: 1 1 auto; min-inline-size: 0; padding-inline: 0.5rem; }
.workspace[data-layout="one"] .composer-row[data-field="to"] > .chips { flex: 1 1 calc(100% - 4.75rem * var(--text-scale)); }
.workspace[data-layout="one"] .composer-row[data-field="to"] > .btn-link { margin-inline: 0 1rem; }
.workspace[data-layout="one"] .composer-about { padding-inline-start: 1rem; }
/* the button of a notice stands under its text, not beside it in a narrow column (P22.36) */
.workspace[data-layout="one"] .composer-notices .notice { flex-wrap: wrap; }
.workspace[data-layout="one"] .composer-notices .notice > .btn-link { flex: 0 1 auto; max-inline-size: none; margin-block: 0; margin-inline: 1.875rem auto; text-align: start; }
.workspace[data-layout="one"] .composer-notices .notice > .icon + div { flex: 1 1 calc(100% - 1.875rem); }
/* ticked rows (P26.09): the count over the list, the actions under it */
.selection-head { display: flex; align-items: center; gap: 0.25rem; min-block-size: 3.75rem; padding-inline: 0.5rem; }
.selection-head .btn-icon { inline-size: 2.75rem; block-size: 2.75rem; }
.selection-head > .mail-actions-count { font-size: var(--font-size-lg); }
.workspace[data-layout="one"] .selection-bar { gap: 0; min-block-size: 3.75rem; padding: 0.375rem 0.5rem max(0.375rem, env(safe-area-inset-bottom)); border-block: 1px solid var(--color-border); border-block-end: 0; }
/* one row at 360 px in both languages */
.selection-bar > .btn { flex: 1 1 auto; min-inline-size: 0; padding-inline: 0.5rem; }
.selection-bar > :is(.tooltip-anchor, .menu-layer) { margin-inline: auto; }
.selection-bar:has(.menu) { z-index: 48; }
.folder-strip[data-phone][inert] > .strip-items { opacity: 0.5; }
/* the boxes of a phone (P24.08): what is pressed is 44 px high, and the foot, not the scroll area, draws the line between them */
.workspace[data-layout="one"] .sidebar-head { flex-wrap: wrap; padding-inline: 1.25rem 0.5rem; }
.workspace[data-layout="one"] .sidebar-head .btn-icon { inline-size: 2.75rem; block-size: 2.75rem; }
.workspace[data-layout="one"] .sidebar-head .btn-icon.btn-primary { inline-size: 3rem; color: var(--color-on-accent); }
.workspace[data-layout="one"] .sidebar-head .btn-icon.btn-primary:hover { background: var(--color-accent-hover); }
.workspace[data-layout="one"] :is(.tree-item, .tree-fold, .account-row) { min-block-size: 2.75rem; }
.workspace[data-layout="one"] :is(.folder-heading .btn-icon, .folder-more, .folder-pin) { inline-size: 2.75rem; block-size: 2.75rem; opacity: 1; }
.workspace[data-layout="one"] .folder-row > .tree-item { padding-inline-end: 5.5rem; }
.workspace[data-layout="one"] .folder-more { inset-inline-end: 2.75rem; }
.workspace[data-layout="one"] .folder-pin { inset-block-start: 0; }
.workspace[data-layout="one"] .tree-item { font-size: var(--font-size-md); }
.workspace[data-layout="one"] .account-row { gap: 0.5rem; font-size: var(--font-size-base); }
.workspace[data-layout="one"] .sidebar-scroll::after { border-block-end: 0; }
.workspace[data-layout="one"] .sidebar-foot { padding-block: 0.25rem max(0.25rem, env(safe-area-inset-bottom)); border-block-start: 1px solid var(--color-border); }
.workspace[data-layout="one"] .filter-chip { min-block-size: 2.75rem; }
:root:not([data-density="compact"]) .workspace[data-layout="one"] .inbox-row { grid-template-rows: calc(1.375rem * var(--text-scale)) calc(1.25rem * var(--text-scale)) minmax(calc(1.1875rem * var(--text-scale)), auto); }
:root:not([data-density="compact"]) .workspace[data-layout="one"] .inbox-sender { font-size: var(--font-size-md); line-height: calc(1.375rem * var(--text-scale)); }
:root:not([data-density="compact"]) .workspace[data-layout="one"] .inbox-subject { font-size: var(--font-size-base); line-height: calc(1.25rem * var(--text-scale)); }
@media (max-width: 39.9375rem) {
  :is(.signed-in, .dialog-backdrop) { --density-control: 3rem; }
  .signed-in { padding-block-start: env(safe-area-inset-top); }
  .shell-notices:not(:empty) { padding-block-end: env(safe-area-inset-bottom); }
  .input { font-size: max(1rem, var(--font-size-base)); }
  .switch::after { content: ""; position: absolute; inset: -0.625rem 0; }
  :is(.notice > .btn, .inbox-aside > .btn, .filter-chip, .reader-more-messages, .sync-foot):not(.btn-link) { min-block-size: 2.75rem; }
  .notice > .btn:not(.btn-link) { margin-block: 0; }
  /* a link beside fields or rows, which would lie over its area (base.ts), has the height itself */
  :is(.composer-about, .coverage-line) > .btn-link, .search-more { min-block-size: 2.75rem; }
  .composer .composer-about { align-items: center; padding-block-end: 0; }
  .mail-search-coverage { padding-block: 0 0.25rem; }
  .notice :is(.notice-actions .btn, .mailbox-reconnect .btn:not(.btn-link)) { min-block-size: 2.75rem; margin-block: 0; }
  .notice .mailbox-reconnect, .notice .mailbox-reconnect form { gap: 0.75rem; }
  :is(.mail-notice, .outgoing) .btn { min-block-size: 2.75rem; }
  :is(.mail-notice, .outgoing) .btn-icon { inline-size: 2.75rem; block-size: 2.75rem; }
  .search-input > .tooltip-anchor > .btn-icon { inline-size: 2.75rem; block-size: 2.75rem; }
  .search-input > .tooltip-anchor { inset-inline-end: 0; }
  .search-input > .input { padding-inline-end: 0.75rem; }
  .search-input:has(> .tooltip-anchor) > .input { padding-inline-end: 3rem; }
  .composer :is(.composer-signature, .composer-quote) summary { display: list-item; min-block-size: 2.75rem; line-height: 2.75rem; }
  /* 36 px to the eye: the clear edge belongs to the chip, and its two buttons reach over it */
  .chip { min-block-size: 2.75rem; border-block: 0.25rem solid transparent; border-radius: 1.375rem; background-clip: padding-box; }
  .chip-name { min-block-size: 2.75rem; margin-block: -0.25rem; line-height: 2.75rem; }
  .chip-remove { inline-size: 2.25rem; block-size: 2.75rem; margin-block: -0.25rem; }
  .chip-remove:hover { background: none; }
  .chips > input, .command-palette-input input, .mail-search-filters .check-row { min-block-size: 2.75rem; }

  /* A press beside a sheet closes it and reaches nothing under it: it lands on the scrim, which belongs to the sheet. */
  .menu-layer:has(> .menu)::before { content: ""; position: fixed; inset: 0; z-index: 47; background: var(--color-scrim); }
  .menu-layer.menu-layer > .menu.menu { position: fixed; z-index: 48; inset: auto 0 0; inline-size: 100%; max-inline-size: none; max-block-size: 85dvh; overflow: auto; padding: 0.75rem 0.75rem max(0.75rem, env(safe-area-inset-bottom)); border-width: 1px 0 0; border-radius: 1.25rem 1.25rem 0 0; }
  .menu-item { min-block-size: 3rem; }
  :is(.menu-item, .command-palette-option) kbd { display: none; }
  .menu > .menu-caption { max-inline-size: none; }
  .menu-search > [role="listbox"] { max-block-size: 50dvh; }
  .dialog-backdrop { place-items: end stretch; padding: 0; }
  .dialog { inline-size: 100%; max-block-size: 92dvh; padding: 1.5rem 1.25rem max(1.5rem, env(safe-area-inset-bottom)); border-end-start-radius: 0; border-end-end-radius: 0; }
  .pin-swap h2 { padding-inline-end: 2.5rem; }
  .pin-swap > .dialog-body > .tooltip-anchor { inset-block-start: 1rem; inset-inline-end: 0.5rem; }
  .pin-swap-close { inline-size: 2.75rem; block-size: 2.75rem; }
  .dialog-actions .btn { flex: 1 1 auto; white-space: normal; }
  .dialog-backdrop:has(> .file-preview) { padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom); background: var(--color-surface-raised); }
  .file-preview { inline-size: 100%; block-size: 100%; border-radius: 0; box-shadow: none; }
  .command-palette-backdrop { padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom); background: var(--color-surface-raised); }
  .command-palette { inline-size: 100%; block-size: 100%; border-radius: 0; box-shadow: none; }
  .command-palette-list { flex: 1; }
  .command-palette-option { min-block-size: 3rem; }
  .shortcut-settings-table :is(th, td) { overflow-wrap: anywhere; }
  .shortcut-settings-table .shortcut-actions .btn { display: flex; justify-content: flex-end; min-block-size: 2.75rem; margin-inline: auto 0; white-space: nowrap; }
  .command-palette-foot { display: none; }

  .settings { display: block; padding: 0; }
  .settings[data-stage="section"] { background: var(--color-bg); }
  .settings-nav { block-size: 100%; padding: 0.25rem 0.75rem max(0.75rem, env(safe-area-inset-bottom)); }
  .settings-nav .tree-item { min-block-size: 3rem; font-size: var(--font-size-md); }
  .settings-content { block-size: 100%; border-radius: 0; }
  .settings-up { margin: 0.25rem 0.75rem 0; }
  .settings-page { padding: 0.75rem 1.25rem max(2.5rem, env(safe-area-inset-bottom)); }
  .settings-row-control:not(:has(> :is(.switch, .btn-icon):only-child)) { flex: 1 1 100%; justify-content: flex-start; }
  .settings-row:has(> .settings-row-control > :is(.switch, .btn-icon):only-child) { flex-wrap: nowrap; }
  .settings-row:has(> .settings-row-control > :is(.switch, .btn-icon):only-child):has(> .settings-row-after) { flex-wrap: wrap; }
  .settings-row:has(> .settings-row-control > :is(.switch, .btn-icon):only-child) > div:first-child { flex: 1 1 0; }
  .settings-row-control > .input:not([type="time"]) { flex: 1 1 100%; inline-size: 100%; }
}
@media (max-width: 39.9375rem) and (max-height: 28rem), (max-height: 20rem) {
  ${shortNotices()}
}
@media (max-width: 39.9375rem) and (max-height: 28rem) { ${buttonBelow()} }
@media (min-width: 40rem) and (max-height: 20rem) {
  ${oneRow()}
}
@media (max-width: 39.9375rem) {
  ${shortNotices(':root[data-room] ')}
  ${buttonBelow(':root[data-room] ')}
}
@media (min-width: 40rem) {
  ${shortNotices(':root[data-room="lowest"] ')}
  ${oneRow(':root[data-room="lowest"] ')}
}
`;
