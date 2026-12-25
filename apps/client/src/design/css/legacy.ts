// SPDX-License-Identifier: AGPL-3.0-only
// The look of the mail area from before P22 (P11.02 on), kept until each screen is redrawn: the task that owns a screen
// (docs/development/live-mvp/p22-design.md "Order and file ownership") deletes its lines here, and P22.08 the file.
// Every selector is inside :where(), so it has no weight and any new class wins; the lines are therefore in the order of
// the weight they had, which keeps the old result among themselves.
export const legacyCss = `
:where(.workspace) { display: grid; box-sizing: border-box; block-size: 100vh; gap: var(--density-pane-gap); padding: var(--density-pane-gap); background: var(--color-bg); color: var(--color-text); }
:where(.workspace-pane) { display: flex; flex-direction: column; min-inline-size: 0; min-block-size: 0; overflow: auto; background: var(--color-surface); border: 1px solid var(--color-border); border-radius: var(--radius-md); }
:where(.inbox-why) { font-size: var(--font-size-sm); margin-inline: var(--space-2); }
:where(.pane-header) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding-block: var(--space-2); padding-inline: var(--density-row-padding-x); border-block-end: 1px solid var(--color-border); }
:where(.pane-title) { margin: 0; font-size: var(--font-size-lg); font-weight: var(--font-weight-semibold); }
:where(.pane-kind) { font-size: var(--font-size-xs); color: var(--color-text-muted); }
:where(.pane-spacer) { flex: 1 1 auto; }
:where(.unified-filter) { display: inline-flex; align-items: center; gap: var(--space-1); max-inline-size: 100%; }
:where(.tree-mailbox-name) { min-inline-size: 0; overflow-wrap: anywhere; }
:where(.mailbox-tree) { padding-block: var(--space-2); }
:where(.tree-heading) { margin: 0; padding-block: var(--space-2) 0; padding-inline: var(--density-row-padding-x); font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); text-transform: uppercase; letter-spacing: 0.04em; color: var(--color-text-muted); }
:where(.tree-group) { margin-block-start: var(--space-3); border-block-start: 1px solid var(--color-border); padding-block-start: var(--space-3); }
:where(.tree-hint) { margin: 0; padding-inline: var(--density-row-padding-x); padding-block-end: var(--space-1); font-size: var(--font-size-xs); color: var(--color-text-muted); }
:where(.tree-mailbox) { display: flex; gap: var(--space-2); align-items: baseline; margin: 0; padding-block: var(--space-2) var(--space-1); padding-inline: var(--density-row-padding-x); font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:where(.tree-state) { font-weight: var(--font-weight-regular); color: var(--color-warning); }
:where(.tree-items) { list-style: none; margin: 0; padding: 0; }
:where(.tree-item) { display: flex; align-items: center; gap: var(--space-2); inline-size: 100%; box-sizing: border-box; padding-block: 0; padding-inline: var(--density-row-padding-x); border: 0; border-inline-start: 3px solid transparent; border-radius: var(--radius-sm); background: transparent; text-align: start; cursor: pointer; }
:where(.tree-name) { flex: 1 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:where(.tree-count, .inbox-count) { font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); padding-inline: var(--space-1); border-radius: var(--radius-sm); background: var(--color-accent); color: var(--color-on-accent); }
:where(.inbox-row) { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-content: center; column-gap: var(--space-2); inline-size: 100%; block-size: 100%; font-size: var(--font-size-sm); line-height: var(--line-height-tight); box-sizing: border-box; padding-inline: var(--density-row-padding-x); border: 0; border-block-end: 1px solid var(--color-border); background: transparent; text-align: start; cursor: pointer; }
:where(.draft-list) { list-style: none; margin: 0; padding: 0; }
:where(.draft-row) { flex: 1 1 auto; min-inline-size: 0; }
:where(.outgoing) { padding: var(--space-2) var(--density-row-padding-x); border-block-end: 1px solid var(--color-border); font-size: var(--font-size-sm); }
:where(.outgoing-list) { list-style: none; margin: 0; padding: 0; display: grid; row-gap: var(--space-2); }
:where(.outgoing-hint) { margin: 0; }
:where(.outgoing-about) { overflow-wrap: anywhere; }
:where(.inbox-account) { grid-column: 1; grid-row: 1; max-inline-size: 9rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:where(.inbox-sender) { grid-column: 2; grid-row: 1; }
:where(.inbox-importance, .inbox-pending) { grid-column: 3; grid-row: 1; }
:where(.inbox-subject) { grid-column: 1 / -1; grid-row: 2; }
:where(.inbox-snippet) { grid-column: 1 / -1; grid-row: 3; color: var(--color-text-muted); }
:where(.inbox-account, .inbox-importance, .inbox-pending) { font-size: var(--font-size-xs); color: var(--color-text-muted); }
:where(.inbox-sender, .inbox-subject, .inbox-snippet) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:where(.inbox-empty, .pane-empty) { padding-inline: var(--density-row-padding-x); color: var(--color-text-muted); }
:where(.workspace-reader) { padding-inline: var(--density-row-padding-x); }
:where(.recipient-field) { position: relative; display: inline-block; max-inline-size: 100%; }
:where(.recipient-suggestions) { position: absolute; z-index: 1; inset-block-start: 100%; inset-inline-start: 0; min-inline-size: 100%; max-inline-size: 80vw; margin: 0; padding: 0; list-style: none; background: var(--color-surface-raised); color: var(--color-text); border: 1px solid var(--color-border); border-radius: var(--radius-sm); font-size: var(--font-size-sm); }
:where(.reader-thread) { list-style: none; margin: 0; padding: 0; display: grid; row-gap: var(--space-2); }
:where(.reader-message, .reader-collapsed) { border-block-end: 1px solid var(--color-border); padding-block: var(--space-2); }
:where(.reader-collapsed) { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: var(--space-2); inline-size: 100%; border-inline: 0; border-block-start: 0; background: transparent; text-align: start; cursor: pointer; }
:where(.reader-collapsed-snippet) { grid-column: 1 / -1; color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
:where(.reader-address, .reader-date) { font-size: var(--font-size-xs); color: var(--color-text-muted); overflow-wrap: anywhere; }
:where(.reader-warning) { font-size: var(--font-size-sm); padding: var(--space-1) var(--space-2); border-radius: var(--radius-sm); border: 1px solid var(--color-accent-text); color: var(--color-accent-text); }
:where(.reader-tools, .reader-quoted) { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-block: var(--space-2); }
:where(.reader-frame) { inline-size: 100%; border: 0; }
:where(.reader-remote, .reader-unsubscribe) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-block: var(--space-2); font-size: var(--font-size-sm); }
:where(.reader-note) { margin: 0; }
:where(.reader-note) { font-size: var(--font-size-sm); color: var(--color-text-muted); }
:where(.reader-details) { margin-block: 0 var(--space-2); font-size: var(--font-size-sm); overflow-wrap: anywhere; }
:where(.reader-headers-title) { margin: 0; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:where(.reader-headers) { font-size: var(--font-size-xs); max-block-size: 40vh; overflow: auto; overflow-wrap: anywhere; }
:where(.reader-header) { display: grid; grid-template-columns: minmax(6rem, 30%) minmax(0, 1fr); column-gap: var(--space-2); }
:where(.inbox-select) { flex: 0 0 auto; margin-inline: var(--space-2) 0; min-inline-size: 1.25rem; min-block-size: 1.25rem; }
:where(.inbox-star) { grid-column: 3; grid-row: 2; font-size: var(--font-size-xs); color: var(--color-accent-text); }
:where(.mail-actions) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding-block: var(--space-2); padding-inline: var(--density-row-padding-x); border-block-end: 1px solid var(--color-border); }
:where(.mail-actions-count) { font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:where(.mail-actions-move, .mark-read-setting) { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
:where(.mark-read-setting) { padding: var(--space-2) var(--density-row-padding-x); font-size: var(--font-size-sm); }
:where(.mail-notice) { position: fixed; inset-block-end: var(--space-3); inset-inline: 0; margin-inline: auto; inline-size: fit-content; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); max-inline-size: min(36rem, calc(100vw - 2rem)); padding: var(--space-2) var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-raised); color: var(--color-text); z-index: 10; }
:where(.mail-notice-text) { margin: 0; font-size: var(--font-size-sm); }
:where(.mail-search) { display: grid; row-gap: var(--space-2); padding-block: var(--space-2); padding-inline: var(--density-row-padding-x); border-block-end: 1px solid var(--color-border); }
:where(.mail-search-row) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
:where(.mail-search-filters) { display: grid; grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr)); gap: var(--space-2); margin: 0; padding: var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-sm); font-size: var(--font-size-sm); }
:where(.mail-search-error) { margin: 0; font-size: var(--font-size-sm); color: var(--color-danger); }
:where(.mail-search-coverage) { padding-block: var(--space-1); padding-inline: var(--density-row-padding-x); font-size: var(--font-size-xs); color: var(--color-text-muted); border-block-end: 1px solid var(--color-border); }
:where(.inbox-source) { grid-column: 3; grid-row: 1; font-size: var(--font-size-xs); color: var(--color-accent-text); }
:where(.attachments, .explorer, .contact-history) { display: grid; row-gap: var(--space-2); padding-block: var(--space-2); padding-inline: var(--density-row-padding-x); }
:where(.attachments-title) { margin: 0; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:where(.attachment-list, .contact-list, .contact-messages) { display: grid; row-gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
:where(.attachment) { display: grid; row-gap: var(--space-1); padding: var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface); min-inline-size: 0; }
:where(.attachment-head) { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-2); min-inline-size: 0; }
:where(.attachment-name) { font-weight: var(--font-weight-semibold); overflow-wrap: anywhere; min-inline-size: 0; }
:where(.attachment-meta, .attachment-context, .explorer-note, .contact-summary, .contact-address) { font-size: var(--font-size-xs); color: var(--color-text-muted); margin: 0; overflow-wrap: anywhere; }
:where(.attachment-warning) { margin: 0; font-size: var(--font-size-sm); color: var(--color-danger); }
:where(.attachment-actions, .attachment-confirm, .explorer-form) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
:where(.attachment-status) { margin: 0; font-size: var(--font-size-sm); }
:where(.attachment-preview) { inline-size: 100%; block-size: 20rem; border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface-raised); }
:where(.contact-name, .contact-subject) { font-weight: var(--font-weight-semibold); overflow-wrap: anywhere; }
:where(.contact-roles, .contact-mailbox) { font-size: var(--font-size-xs); color: var(--color-accent-text); }
:where(.sync-health) { display: grid; row-gap: var(--space-2); padding-block: var(--space-2); padding-inline: var(--density-row-padding-x); border-block-end: 1px solid var(--color-border); background: var(--color-surface); }
:where(.sync-health-bar, .scope-confirm) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-inline-size: 0; }
:where(.sync-health-status) { flex: 1 1 16rem; margin: 0; font-size: var(--font-size-sm); overflow-wrap: anywhere; }
:where(.sync-health-level) { font-weight: var(--font-weight-semibold); }
:where(.sync-health-explain) { margin: 0; font-size: var(--font-size-sm); overflow-wrap: anywhere; }
:where(.sync-health-details) { display: grid; row-gap: var(--space-2); }
:where(.mailbox-last, .scope-held, .sync-health-scope-note, .sync-health-eviction) { font-size: var(--font-size-xs); color: var(--color-text-muted); }
:where(.smart-boxes) { display: grid; row-gap: var(--space-3); padding-block-end: var(--space-3); }
:where(.boxes-intro, .box-explain, .box-coverage, .boxes-empty, .box-why, .box-problem) { margin: 0; padding-inline: var(--density-row-padding-x); font-size: var(--font-size-sm); overflow-wrap: anywhere; }
:where(.box-problem) { color: var(--color-danger); }
:where(.boxes-notice, .box-form-actions) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding-inline: var(--density-row-padding-x); }
:where(.box-list, .box-matches) { display: grid; row-gap: var(--space-1); margin: 0; padding-inline: var(--density-row-padding-x); list-style: none; }
:where(.box-item, .box-match) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface); }
:where(.box-open) { display: grid; flex: 1 1 12rem; min-inline-size: 0; text-align: start; font: inherit; color: inherit; border: 0; background: transparent; cursor: pointer; }
:where(.box-name) { font-weight: var(--font-weight-semibold); overflow-wrap: anywhere; }
:where(.box-status) { font-size: var(--font-size-xs); color: var(--color-text-muted); }
:where(.box-form) { display: grid; row-gap: var(--space-2); padding-inline: var(--density-row-padding-x); }
:where(.box-form-title, .box-matches-title) { margin: 0; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:where(.box-matches-title) { padding-inline: var(--density-row-padding-x); }
:where(.box-preview) { display: grid; row-gap: var(--space-2); border-block-start: 1px solid var(--color-border); }
:where(.box-clarify) { margin-inline: var(--density-row-padding-x); padding: var(--space-2); border: 1px solid var(--color-warning); border-radius: var(--radius-sm); font-size: var(--font-size-sm); }
:where(.workspace-pane button) { font: inherit; color: inherit; min-block-size: var(--density-control); }
:where(.unified-filter select, .mail-search-filters select) { min-inline-size: 0; max-inline-size: 100%; }
:where(.draft-list > li) { display: flex; align-items: center; block-size: 64px; }
:where(.reader-remote p, .reader-unsubscribe p) { margin: 0; }
:where(.reader-header dd) { margin: 0; }
:where(.mail-notice button) { font: inherit; color: inherit; background: transparent; min-block-size: var(--density-control); cursor: pointer; }
:where(.mail-search-filters label) { display: grid; row-gap: var(--space-1); }
:where(.mail-search-coverage p) { margin: 0; }
:where(.contact-history h4) { margin: 0; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:where(.attachment-confirm p) { margin: 0; font-size: var(--font-size-sm); }
:where(.explorer-form label) { display: flex; align-items: center; gap: var(--space-1); font-size: var(--font-size-sm); }
:where(.contact-list button, .contact-messages button) { display: grid; inline-size: 100%; text-align: start; row-gap: var(--space-1); padding: var(--space-2); font: inherit; color: inherit; border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface); cursor: pointer; }
:where(.sync-health-rolled-back li, .sync-health-scopes label) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); min-inline-size: 0; }
:where(.sync-health-details p, .sync-health-details li) { margin: 0; font-size: var(--font-size-sm); overflow-wrap: anywhere; }
:where(.sync-health-details h3) { margin: 0; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:where(.sync-health-details ul) { display: grid; row-gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
:where(.sync-health-scopes li) { display: grid; row-gap: var(--space-1); }
:where(.settings button, .smart-boxes button) { min-block-size: var(--density-control); }
:where(.box-form input, .box-form textarea) { font: inherit; min-block-size: var(--density-control); }
:where(.box-clarify p, .box-clarify ul) { margin: 0 0 var(--space-2); }
:where(.settings nav a) { display: inline-block; min-block-size: var(--density-control); }
:where(.workspace[data-layout="three"]) { grid-template-columns: minmax(12rem, 16rem) minmax(18rem, 28rem) minmax(0, 1fr); }
:where(.workspace[data-layout="two"]) { grid-template-columns: minmax(15rem, 22rem) minmax(0, 1fr); }
:where(.workspace[data-layout="one"]) { grid-template-columns: minmax(0, 1fr); }
:where(.workspace-pane > .inbox) { flex: 1 1 auto; min-block-size: 0; }
:where(.pane-kind[data-kind="view"]) { color: var(--color-accent-text); }
:where(.tree-item[aria-current="page"]) { background: var(--color-surface-raised); border-inline-start-color: var(--color-accent); }
:where(.tree-badge[data-badge="view"]) { font-size: var(--font-size-xs); padding-inline: var(--space-1); border: 1px dashed var(--color-accent-text); border-radius: var(--radius-sm); color: var(--color-accent-text); }
:where(.tree-badge[data-badge="folder"]) { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
:where(.inbox-row[aria-current="true"]) { background: var(--color-surface-raised); }
:where(.recipient-suggestions[hidden]) { display: none; }
:where(.recipient-suggestions [role="option"]) { display: flex; flex-wrap: wrap; align-items: center; column-gap: var(--space-2); min-block-size: var(--density-control); padding-inline: var(--space-2); overflow-wrap: anywhere; cursor: pointer; }
:where(.recipient-suggestions [aria-selected="true"]) { background: var(--color-accent); color: var(--color-on-accent); }
:where(.box-item[draggable="true"]) { cursor: grab; }
:where(.mail-search-row input[type="search"]) { flex: 1 1 12rem; min-inline-size: 0; min-block-size: var(--density-control); font: inherit; }
:where(.mail-search-filters label.mail-search-check) { display: flex; align-items: center; gap: var(--space-1); }
:where(.explorer-form input[type="search"]) { flex: 1 1 12rem; min-inline-size: 0; min-block-size: var(--density-control); font: inherit; }
:where(.workspace[data-layout="three"][data-sidebar="closed"]) { grid-template-columns: minmax(18rem, 28rem) minmax(0, 1fr); }
:where(.tree-item[data-kind="view"] .tree-name) { font-style: italic; }
:where(.inbox-row[data-unread="true"] .inbox-sender) { font-weight: var(--font-weight-semibold); }
:where(.inbox-row[data-flagged="true"] .inbox-subject) { grid-column: 1 / 3; }
:where(.sync-health[data-level="offline"] .sync-health-level, .sync-health[data-level="server_unavailable"] .sync-health-level, .sync-health[data-level="signed_out"] .sync-health-level, .sync-health[data-level="provider_outage"] .sync-health-level, .sync-health[data-level="attention"] .sync-health-level) { color: var(--color-danger); }
:where(.box-open[aria-current="true"] .box-name) { color: var(--color-accent-text); }
:where(.workspace-pane button:not(.tree-item):not(.inbox-row)) { padding-block: 0; padding-inline: var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface-raised); white-space: nowrap; cursor: pointer; }
`;
