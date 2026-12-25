// SPDX-License-Identifier: AGPL-3.0-only
// Layout stylesheet of the mail workspace (P11.02): three / two / one pane grids (src/features/mail/layout.ts picks
// the layout), the mailbox tree and the list header. Only design tokens (colours, density, spacing, type) and logical
// properties are used, so dark mode, more contrast, compact/comfortable density and right-to-left scripts need no
// extra rules: the grid and inline-start/end follow the document direction.
const rules: [string, string[]][] = [
  ['.workspace', [
    'display: grid;', 'box-sizing: border-box;', 'block-size: 100vh;', 'gap: var(--density-pane-gap);',
    'padding: var(--density-pane-gap);', 'background: var(--color-bg);', 'color: var(--color-text);',
  ]],
  ['.workspace[data-layout="three"]', ['grid-template-columns: minmax(12rem, 16rem) minmax(18rem, 28rem) minmax(0, 1fr);']],
  ['.workspace[data-layout="three"][data-sidebar="closed"]', ['grid-template-columns: minmax(18rem, 28rem) minmax(0, 1fr);']],
  ['.workspace[data-layout="two"]', ['grid-template-columns: minmax(15rem, 22rem) minmax(0, 1fr);']],
  ['.workspace[data-layout="one"]', ['grid-template-columns: minmax(0, 1fr);']],
  ['.workspace-pane', [
    'display: flex;', 'flex-direction: column;', 'min-inline-size: 0;', 'min-block-size: 0;', 'overflow: auto;',
    'background: var(--color-surface);', 'border: 1px solid var(--color-border);', 'border-radius: var(--radius-md);',
  ]],
  ['.workspace-pane > .inbox', ['flex: 1 1 auto;', 'min-block-size: 0;']],
  ['.workspace-pane button', ['font: inherit;', 'color: inherit;', 'min-block-size: var(--density-control);']],
  ['.workspace-pane button:not(.tree-item):not(.inbox-row)', [
    'padding-block: 0;', 'padding-inline: var(--space-2);', 'border: 1px solid var(--color-border);',
    'border-radius: var(--radius-sm);', 'background: var(--color-surface-raised);', 'white-space: nowrap;', 'cursor: pointer;',
  ]],
  ['.inbox-why', ['font-size: var(--font-size-sm);', 'margin-inline: var(--space-2);']],
  ['.pane-header', [
    'display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);',
    'padding-block: var(--space-2);', 'padding-inline: var(--density-row-padding-x);', 'border-block-end: 1px solid var(--color-border);',
  ]],
  ['.pane-title', ['margin: 0;', 'font-size: var(--font-size-lg);', 'font-weight: var(--font-weight-semibold);']],
  ['.pane-kind', ['font-size: var(--font-size-xs);', 'color: var(--color-text-muted);']],
  ['.pane-kind[data-kind="view"]', ['color: var(--color-accent-text);']],
  ['.pane-spacer', ['flex: 1 1 auto;']],
  ['.unified-filter', ['display: inline-flex;', 'align-items: center;', 'gap: var(--space-1);', 'max-inline-size: 100%;']],
  // P21.12: mailboxes are named by address, which can be long.
  ['.unified-filter select, .mail-search-filters select', ['min-inline-size: 0;', 'max-inline-size: 100%;']],
  ['.tree-mailbox-name', ['min-inline-size: 0;', 'overflow-wrap: anywhere;']],
  ['.mailbox-tree', ['padding-block: var(--space-2);']],
  ['.tree-heading', [
    'margin: 0;', 'padding-block: var(--space-2) 0;', 'padding-inline: var(--density-row-padding-x);',
    'font-size: var(--font-size-xs);', 'font-weight: var(--font-weight-semibold);', 'text-transform: uppercase;',
    'letter-spacing: 0.04em;', 'color: var(--color-text-muted);',
  ]],
  ['.tree-group', ['margin-block-start: var(--space-3);', 'border-block-start: 1px solid var(--color-border);', 'padding-block-start: var(--space-3);']],
  ['.tree-hint', [
    'margin: 0;', 'padding-inline: var(--density-row-padding-x);', 'padding-block-end: var(--space-1);',
    'font-size: var(--font-size-xs);', 'color: var(--color-text-muted);',
  ]],
  ['.tree-mailbox', [
    'display: flex;', 'gap: var(--space-2);', 'align-items: baseline;', 'margin: 0;', 'padding-block: var(--space-2) var(--space-1);',
    'padding-inline: var(--density-row-padding-x);', 'font-size: var(--font-size-sm);', 'font-weight: var(--font-weight-semibold);',
  ]],
  ['.tree-state', ['font-weight: var(--font-weight-regular);', 'color: var(--color-warning);']],
  ['.tree-items', ['list-style: none;', 'margin: 0;', 'padding: 0;']],
  ['.tree-item', [
    'display: flex;', 'align-items: center;', 'gap: var(--space-2);', 'inline-size: 100%;', 'box-sizing: border-box;',
    'padding-block: 0;', 'padding-inline: var(--density-row-padding-x);', 'border: 0;',
    'border-inline-start: 3px solid transparent;', 'border-radius: var(--radius-sm);',
    'background: transparent;', 'text-align: start;', 'cursor: pointer;',
  ]],
  ['.tree-item[aria-current="page"]', ['background: var(--color-surface-raised);', 'border-inline-start-color: var(--color-accent);']],
  ['.tree-item[data-kind="view"] .tree-name', ['font-style: italic;']],
  ['.tree-name', ['flex: 1 1 auto;', 'min-inline-size: 0;', 'overflow: hidden;', 'text-overflow: ellipsis;', 'white-space: nowrap;']],
  ['.tree-badge[data-badge="view"]', [
    'font-size: var(--font-size-xs);', 'padding-inline: var(--space-1);', 'border: 1px dashed var(--color-accent-text);',
    'border-radius: var(--radius-sm);', 'color: var(--color-accent-text);',
  ]],
  ['.tree-badge[data-badge="folder"], .visually-hidden', [
    'position: absolute;', 'inline-size: 1px;', 'block-size: 1px;', 'overflow: hidden;', 'clip-path: inset(50%);', 'white-space: nowrap;',
  ]],
  ['.tree-count, .inbox-count', [
    'font-size: var(--font-size-xs);', 'font-weight: var(--font-weight-semibold);', 'padding-inline: var(--space-1);',
    'border-radius: var(--radius-sm);', 'background: var(--color-accent);', 'color: var(--color-on-accent);',
  ]],
  ['.inbox-row', [
    'display: grid;', 'grid-template-columns: auto minmax(0, 1fr) auto;', 'align-content: center;', 'column-gap: var(--space-2);',
    'inline-size: 100%;', 'block-size: 100%;', 'font-size: var(--font-size-sm);', 'line-height: var(--line-height-tight);',
    'box-sizing: border-box;', 'padding-inline: var(--density-row-padding-x);', 'border: 0;',
    'border-block-end: 1px solid var(--color-border);', 'background: transparent;', 'text-align: start;', 'cursor: pointer;',
  ]],
  // P21.05 drafts: the same rows, not placed by index.
  ['.draft-list', ['list-style: none;', 'margin: 0;', 'padding: 0;']],
  ['.draft-list > li', ['display: flex;', 'align-items: center;', 'block-size: 64px;']],
  ['.draft-row', ['flex: 1 1 auto;', 'min-inline-size: 0;']],
  // P21.06 outgoing messages: one line each above the sections.
  ['.outgoing', ['padding: var(--space-2) var(--density-row-padding-x);', 'border-block-end: 1px solid var(--color-border);', 'font-size: var(--font-size-sm);']],
  ['.outgoing-list', ['list-style: none;', 'margin: 0;', 'padding: 0;', 'display: grid;', 'row-gap: var(--space-2);']],
  ['.outgoing-hint', ['margin: 0;']],
  ['.outgoing-about', ['overflow-wrap: anywhere;']],
  ['.inbox-account', ['grid-column: 1;', 'grid-row: 1;', 'max-inline-size: 9rem;', 'overflow: hidden;', 'text-overflow: ellipsis;', 'white-space: nowrap;']],
  ['.inbox-sender', ['grid-column: 2;', 'grid-row: 1;']],
  ['.inbox-importance, .inbox-pending', ['grid-column: 3;', 'grid-row: 1;']],
  ['.inbox-subject', ['grid-column: 1 / -1;', 'grid-row: 2;']],
  ['.inbox-snippet', ['grid-column: 1 / -1;', 'grid-row: 3;', 'color: var(--color-text-muted);']],
  ['.inbox-row[aria-current="true"]', ['background: var(--color-surface-raised);']],
  ['.inbox-row[data-unread="true"] .inbox-sender', ['font-weight: var(--font-weight-semibold);']],
  ['.inbox-account, .inbox-importance, .inbox-pending', ['font-size: var(--font-size-xs);', 'color: var(--color-text-muted);']],
  ['.inbox-sender, .inbox-subject, .inbox-snippet', ['overflow: hidden;', 'text-overflow: ellipsis;', 'white-space: nowrap;']],
  ['.inbox-empty, .pane-empty', ['padding-inline: var(--density-row-padding-x);', 'color: var(--color-text-muted);']],
  ['.workspace-reader', ['padding-inline: var(--density-row-padding-x);']],
  // P21.12 recipient suggestions, over what follows the field.
  ['.recipient-field', ['position: relative;', 'display: inline-block;', 'max-inline-size: 100%;']],
  ['.recipient-suggestions', [
    'position: absolute;', 'z-index: 1;', 'inset-block-start: 100%;', 'inset-inline-start: 0;', 'min-inline-size: 100%;', 'max-inline-size: 80vw;', 'margin: 0;', 'padding: 0;',
    'list-style: none;', 'background: var(--color-surface-raised);', 'color: var(--color-text);', 'border: 1px solid var(--color-border);',
    'border-radius: var(--radius-sm);', 'font-size: var(--font-size-sm);',
  ]],
  ['.recipient-suggestions[hidden]', ['display: none;']],
  ['.recipient-suggestions [role="option"]', [
    'display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'column-gap: var(--space-2);', 'min-block-size: var(--density-control);',
    'padding-inline: var(--space-2);', 'overflow-wrap: anywhere;', 'cursor: pointer;',
  ]],
  ['.recipient-suggestions [aria-selected="true"]', ['background: var(--color-accent);', 'color: var(--color-on-accent);']],
  // P11.03 reader: thread list, sender facts, notices, tools, headers, quoted history.
  ['.reader-thread', ['list-style: none;', 'margin: 0;', 'padding: 0;', 'display: grid;', 'row-gap: var(--space-2);']],
  ['.reader-message, .reader-collapsed', ['border-block-end: 1px solid var(--color-border);', 'padding-block: var(--space-2);']],
  ['.reader-collapsed', [
    'display: grid;', 'grid-template-columns: minmax(0, 1fr) auto;', 'column-gap: var(--space-2);', 'inline-size: 100%;',
    'border-inline: 0;', 'border-block-start: 0;', 'background: transparent;', 'text-align: start;', 'cursor: pointer;',
  ]],
  ['.reader-collapsed-snippet', ['grid-column: 1 / -1;', 'color: var(--color-text-muted);', 'overflow: hidden;', 'text-overflow: ellipsis;', 'white-space: nowrap;']],
  ['.reader-address, .reader-date', ['font-size: var(--font-size-xs);', 'color: var(--color-text-muted);', 'overflow-wrap: anywhere;']],
  ['.reader-warning', [
    'font-size: var(--font-size-sm);', 'padding: var(--space-1) var(--space-2);', 'border-radius: var(--radius-sm);',
    'border: 1px solid var(--color-accent-text);', 'color: var(--color-accent-text);',
  ]],
  ['.reader-tools, .reader-quoted', ['display: flex;', 'flex-wrap: wrap;', 'gap: var(--space-2);', 'margin-block: var(--space-2);']],
  ['.reader-frame', ['inline-size: 100%;', 'border: 0;']],
  ['.reader-remote, .reader-unsubscribe', [
    'display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);', 'margin-block: var(--space-2);',
    'font-size: var(--font-size-sm);',
  ]],
  ['.reader-remote p, .reader-unsubscribe p, .reader-note', ['margin: 0;']],
  ['.reader-note', ['font-size: var(--font-size-sm);', 'color: var(--color-text-muted);']],
  ['.reader-details', ['margin-block: 0 var(--space-2);', 'font-size: var(--font-size-sm);', 'overflow-wrap: anywhere;']],
  ['.reader-headers-title', ['margin: 0;', 'font-size: var(--font-size-sm);', 'font-weight: var(--font-weight-semibold);']],
  ['.reader-headers', ['font-size: var(--font-size-xs);', 'max-block-size: 40vh;', 'overflow: auto;', 'overflow-wrap: anywhere;']],
  ['.reader-header', ['display: grid;', 'grid-template-columns: minmax(6rem, 30%) minmax(0, 1fr);', 'column-gap: var(--space-2);']],
  ['.reader-header dd', ['margin: 0;']],
  // P11.06 optimistic actions: selection, action bar, result/undo notice, mark-read preference.
  ['.inbox-select', ['flex: 0 0 auto;', 'margin-inline: var(--space-2) 0;', 'min-inline-size: 1.25rem;', 'min-block-size: 1.25rem;']],
  ['.inbox-star', ['grid-column: 3;', 'grid-row: 2;', 'font-size: var(--font-size-xs);', 'color: var(--color-accent-text);']],
  ['.inbox-row[data-flagged="true"] .inbox-subject', ['grid-column: 1 / 3;']],
  ['.mail-actions', [
    'display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);', 'padding-block: var(--space-2);',
    'padding-inline: var(--density-row-padding-x);', 'border-block-end: 1px solid var(--color-border);',
  ]],
  ['.mail-actions-count', ['font-size: var(--font-size-sm);', 'font-weight: var(--font-weight-semibold);']],
  ['.mail-actions-move, .mark-read-setting', ['display: inline-flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-1);']],
  ['.mark-read-setting', ['padding: var(--space-2) var(--density-row-padding-x);', 'font-size: var(--font-size-sm);']],
  ['.mail-notice', [
    'position: fixed;', 'inset-block-end: var(--space-3);', 'inset-inline: 0;', 'margin-inline: auto;', 'inline-size: fit-content;',
    'display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);', 'max-inline-size: min(36rem, calc(100vw - 2rem));',
    'padding: var(--space-2) var(--space-3);', 'border: 1px solid var(--color-border);', 'border-radius: var(--radius-md);',
    'background: var(--color-surface-raised);', 'color: var(--color-text);', 'z-index: 10;',
  ]],
  ['.mail-notice-text', ['margin: 0;', 'font-size: var(--font-size-sm);']],
  ['.mail-notice button', ['font: inherit;', 'color: inherit;', 'background: transparent;', 'min-block-size: var(--density-control);', 'cursor: pointer;']],
  // P11.07 search: form and filters over the list, coverage line, server-added rows.
  ['.mail-search', [
    'display: grid;', 'row-gap: var(--space-2);', 'padding-block: var(--space-2);', 'padding-inline: var(--density-row-padding-x);',
    'border-block-end: 1px solid var(--color-border);',
  ]],
  ['.mail-search-row', ['display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);']],
  ['.mail-search-row input[type="search"]', ['flex: 1 1 12rem;', 'min-inline-size: 0;', 'min-block-size: var(--density-control);', 'font: inherit;']],
  ['.mail-search-filters', [
    'display: grid;', 'grid-template-columns: repeat(auto-fill, minmax(12rem, 1fr));', 'gap: var(--space-2);', 'margin: 0;',
    'padding: var(--space-2);', 'border: 1px solid var(--color-border);', 'border-radius: var(--radius-sm);', 'font-size: var(--font-size-sm);',
  ]],
  ['.mail-search-filters label', ['display: grid;', 'row-gap: var(--space-1);']],
  ['.mail-search-filters label.mail-search-check', ['display: flex;', 'align-items: center;', 'gap: var(--space-1);']],
  ['.mail-search-error', ['margin: 0;', 'font-size: var(--font-size-sm);', 'color: var(--color-danger);']],
  ['.mail-search-coverage', [
    'padding-block: var(--space-1);', 'padding-inline: var(--density-row-padding-x);', 'font-size: var(--font-size-xs);',
    'color: var(--color-text-muted);', 'border-block-end: 1px solid var(--color-border);',
  ]],
  ['.mail-search-coverage p', ['margin: 0;']],
  ['.inbox-source', ['grid-column: 3;', 'grid-row: 1;', 'font-size: var(--font-size-xs);', 'color: var(--color-accent-text);']],
  // P11.08 attachments (reader list, explorer, a contact's files) and contacts.
  ['.attachments, .explorer, .contact-history', ['display: grid;', 'row-gap: var(--space-2);', 'padding-block: var(--space-2);', 'padding-inline: var(--density-row-padding-x);']],
  ['.attachments-title, .contact-history h4', ['margin: 0;', 'font-size: var(--font-size-sm);', 'font-weight: var(--font-weight-semibold);']],
  ['.attachment-list, .contact-list, .contact-messages', ['display: grid;', 'row-gap: var(--space-2);', 'margin: 0;', 'padding: 0;', 'list-style: none;']],
  ['.attachment', [
    'display: grid;', 'row-gap: var(--space-1);', 'padding: var(--space-2);', 'border: 1px solid var(--color-border);',
    'border-radius: var(--radius-sm);', 'background: var(--color-surface);', 'min-inline-size: 0;',
  ]],
  ['.attachment-head', ['display: flex;', 'flex-wrap: wrap;', 'align-items: baseline;', 'gap: var(--space-2);', 'min-inline-size: 0;']],
  ['.attachment-name', ['font-weight: var(--font-weight-semibold);', 'overflow-wrap: anywhere;', 'min-inline-size: 0;']],
  ['.attachment-meta, .attachment-context, .explorer-note, .contact-summary, .contact-address', ['font-size: var(--font-size-xs);', 'color: var(--color-text-muted);', 'margin: 0;', 'overflow-wrap: anywhere;']],
  ['.attachment-warning', ['margin: 0;', 'font-size: var(--font-size-sm);', 'color: var(--color-danger);']],
  ['.attachment-actions, .attachment-confirm, .explorer-form', ['display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);']],
  ['.attachment-confirm p, .attachment-status', ['margin: 0;', 'font-size: var(--font-size-sm);']],
  ['.attachment-preview', [
    'inline-size: 100%;', 'block-size: 20rem;', 'border: 1px solid var(--color-border);', 'border-radius: var(--radius-sm);',
    'background: var(--color-surface-raised);',
  ]],
  ['.explorer-form input[type="search"]', ['flex: 1 1 12rem;', 'min-inline-size: 0;', 'min-block-size: var(--density-control);', 'font: inherit;']],
  ['.explorer-form label', ['display: flex;', 'align-items: center;', 'gap: var(--space-1);', 'font-size: var(--font-size-sm);']],
  ['.contact-list button, .contact-messages button', [
    'display: grid;', 'inline-size: 100%;', 'text-align: start;', 'row-gap: var(--space-1);', 'padding: var(--space-2);', 'font: inherit;',
    'color: inherit;', 'border: 1px solid var(--color-border);', 'border-radius: var(--radius-sm);', 'background: var(--color-surface);', 'cursor: pointer;',
  ]],
  ['.contact-name, .contact-subject', ['font-weight: var(--font-weight-semibold);', 'overflow-wrap: anywhere;']],
  ['.contact-roles, .contact-mailbox', ['font-size: var(--font-size-xs);', 'color: var(--color-accent-text);']],
  // P11.09 connection / sync health and offline scope.
  ['.sync-health', [
    'display: grid;', 'row-gap: var(--space-2);', 'padding-block: var(--space-2);', 'padding-inline: var(--density-row-padding-x);',
    'border-block-end: 1px solid var(--color-border);', 'background: var(--color-surface);',
  ]],
  ['.sync-health-bar, .scope-confirm, .sync-health-rolled-back li, .sync-health-scopes label', [
    'display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);', 'min-inline-size: 0;',
  ]],
  ['.sync-health-status', ['flex: 1 1 16rem;', 'margin: 0;', 'font-size: var(--font-size-sm);', 'overflow-wrap: anywhere;']],
  ['.sync-health-level', ['font-weight: var(--font-weight-semibold);']],
  ['.sync-health[data-level="offline"] .sync-health-level, .sync-health[data-level="server_unavailable"] .sync-health-level, .sync-health[data-level="signed_out"] .sync-health-level, .sync-health[data-level="provider_outage"] .sync-health-level, .sync-health[data-level="attention"] .sync-health-level', [
    'color: var(--color-danger);',
  ]],
  ['.sync-health-explain, .sync-health-details p, .sync-health-details li', ['margin: 0;', 'font-size: var(--font-size-sm);', 'overflow-wrap: anywhere;']],
  ['.sync-health-details', ['display: grid;', 'row-gap: var(--space-2);']],
  ['.sync-health-details h3', ['margin: 0;', 'font-size: var(--font-size-sm);', 'font-weight: var(--font-weight-semibold);']],
  ['.sync-health-details ul', ['display: grid;', 'row-gap: var(--space-1);', 'margin: 0;', 'padding: 0;', 'list-style: none;']],
  ['.mailbox-last, .scope-held, .sync-health-scope-note, .sync-health-eviction', ['font-size: var(--font-size-xs);', 'color: var(--color-text-muted);']],
  ['.sync-health-scopes li', ['display: grid;', 'row-gap: var(--space-1);']],
  // P10.05 custom smart boxes (UX-07): list with drag reorder, form, preview with coverage and clarification.
  // P21.11: the shell's own buttons keep the smallest allowed target size (WCAG 2.5.8); its design is P22
  ['.signed-in > button, .mail-sections button, .onboarding button, [data-onboarding="done"] button, .settings button, .smart-boxes button', ['min-block-size: var(--density-control);']],
  ['.settings nav a', ['display: inline-block;', 'min-block-size: var(--density-control);']],
  ['.smart-boxes', ['display: grid;', 'row-gap: var(--space-3);', 'padding-block-end: var(--space-3);']],
  ['.boxes-intro, .box-explain, .box-coverage, .boxes-empty, .box-why, .box-problem', [
    'margin: 0;', 'padding-inline: var(--density-row-padding-x);', 'font-size: var(--font-size-sm);', 'overflow-wrap: anywhere;',
  ]],
  ['.box-problem', ['color: var(--color-danger);']],
  ['.boxes-notice, .box-form-actions', [
    'display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);', 'padding-inline: var(--density-row-padding-x);',
  ]],
  ['.box-list, .box-matches', ['display: grid;', 'row-gap: var(--space-1);', 'margin: 0;', 'padding-inline: var(--density-row-padding-x);', 'list-style: none;']],
  ['.box-item, .box-match', [
    'display: flex;', 'flex-wrap: wrap;', 'align-items: center;', 'gap: var(--space-2);', 'padding: var(--space-2);',
    'border: 1px solid var(--color-border);', 'border-radius: var(--radius-sm);', 'background: var(--color-surface);',
  ]],
  ['.box-item[draggable="true"]', ['cursor: grab;']],
  ['.box-open', [
    'display: grid;', 'flex: 1 1 12rem;', 'min-inline-size: 0;', 'text-align: start;', 'font: inherit;', 'color: inherit;',
    'border: 0;', 'background: transparent;', 'cursor: pointer;',
  ]],
  ['.box-open[aria-current="true"] .box-name', ['color: var(--color-accent-text);']],
  ['.box-name', ['font-weight: var(--font-weight-semibold);', 'overflow-wrap: anywhere;']],
  ['.box-status', ['font-size: var(--font-size-xs);', 'color: var(--color-text-muted);']],
  ['.box-form', ['display: grid;', 'row-gap: var(--space-2);', 'padding-inline: var(--density-row-padding-x);']],
  ['.box-form input, .box-form textarea', ['font: inherit;', 'min-block-size: var(--density-control);']],
  ['.box-form-title, .box-matches-title', ['margin: 0;', 'font-size: var(--font-size-sm);', 'font-weight: var(--font-weight-semibold);']],
  ['.box-matches-title', ['padding-inline: var(--density-row-padding-x);']],
  ['.box-preview', ['display: grid;', 'row-gap: var(--space-2);', 'border-block-start: 1px solid var(--color-border);']],
  ['.box-clarify', [
    'margin-inline: var(--density-row-padding-x);', 'padding: var(--space-2);', 'border: 1px solid var(--color-warning);',
    'border-radius: var(--radius-sm);', 'font-size: var(--font-size-sm);',
  ]],
  ['.box-clarify p, .box-clarify ul', ['margin: 0 0 var(--space-2);']],
];

export function buildLayoutStylesheet(): string {
  return rules.map(([selector, decls]) => `${selector} {\n${decls.map((d) => `  ${d}`).join('\n')}\n}`).join('\n\n') + '\n';
}
