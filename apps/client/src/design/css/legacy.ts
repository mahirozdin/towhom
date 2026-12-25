// SPDX-License-Identifier: AGPL-3.0-only
// The look of the mail area from before P22 (P11.02 on), kept until each screen is redrawn: the task that owns a screen
// (docs/development/live-mvp/p22-design.md "Order and file ownership") deletes its lines here, and P22.08 the file.
// Every selector is inside :where(), so it has no weight and any new class wins; the lines are therefore in the order of
// the weight they had, which keeps the old result among themselves.
export const legacyCss = `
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
:where(.mail-actions) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding-block: var(--space-2); padding-inline: var(--density-row-padding-x); border-block-end: 1px solid var(--color-border); }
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
:where(.workspace-reader button:not([class^="btn"])) { font: inherit; color: inherit; min-block-size: var(--density-control); }
:where(.reader-remote p, .reader-unsubscribe p) { margin: 0; }
:where(.reader-header dd) { margin: 0; }
:where(.contact-history h4) { margin: 0; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:where(.attachment-confirm p) { margin: 0; font-size: var(--font-size-sm); }
:where(.explorer-form label) { display: flex; align-items: center; gap: var(--space-1); font-size: var(--font-size-sm); }
:where(.contact-list button, .contact-messages button) { display: grid; inline-size: 100%; text-align: start; row-gap: var(--space-1); padding: var(--space-2); font: inherit; color: inherit; border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface); cursor: pointer; }
:where(.settings button, .smart-boxes button) { min-block-size: var(--density-control); }
:where(.box-form input, .box-form textarea) { font: inherit; min-block-size: var(--density-control); }
:where(.box-clarify p, .box-clarify ul) { margin: 0 0 var(--space-2); }
:where(.settings nav a) { display: inline-block; min-block-size: var(--density-control); }
:where(.recipient-suggestions[hidden]) { display: none; }
:where(.recipient-suggestions [role="option"]) { display: flex; flex-wrap: wrap; align-items: center; column-gap: var(--space-2); min-block-size: var(--density-control); padding-inline: var(--space-2); overflow-wrap: anywhere; cursor: pointer; }
:where(.recipient-suggestions [aria-selected="true"]) { background: var(--color-accent); color: var(--color-on-accent); }
:where(.box-item[draggable="true"]) { cursor: grab; }
:where(.explorer-form input[type="search"]) { flex: 1 1 12rem; min-inline-size: 0; min-block-size: var(--density-control); font: inherit; }
:where(.box-open[aria-current="true"] .box-name) { color: var(--color-accent-text); }
:where(.workspace-reader button:not([class^="btn"], .menu-item)) { padding-block: 0; padding-inline: var(--space-2); border: 1px solid var(--color-border); border-radius: var(--radius-sm); background: var(--color-surface-raised); white-space: nowrap; cursor: pointer; }
`;
