// SPDX-License-Identifier: AGPL-3.0-only
// Narrow layouts of the mail area: 1024 to 1279, two panes and one pane (P22.02, P22.08).
import { grid } from './workspace';

export const narrowCss = `
@media (max-width: 79.9375rem) {
  ${grid('[data-layout="three"][data-sidebar="open"]')} { grid-template-columns: 14rem 20rem minmax(0, 1fr); }
  ${grid('[data-layout="three"][data-sidebar="closed"]')} { grid-template-columns: 20rem minmax(0, 1fr); }
  .sidebar-head { padding-inline-start: 1.25rem; }
  .sidebar-compose { padding-inline: 0.75rem; }
  .mailbox-tree { padding-inline: 0.5rem; }
  .pane-header { padding-inline-start: 1rem; }
  .inbox-account { max-inline-size: 6.5rem; }
  .reminder-hint, .reminders > .reminder-error { padding-inline: 1rem; }
  .unified-filter-text { display: none; }
  .unified-filter { padding-inline: 0.5rem; }
}
.workspace[data-layout="two"] .pane-header { gap: 0; padding-inline: 0.5rem; }
.workspace[data-layout="two"] .pane-title { font-size: var(--font-size-lg); }
@media (max-width: 47.9375rem) { .workspace[data-layout="two"] .pane-title { font-size: var(--font-size-md); } }
.workspace[data-layout="one"] { --density-control: 3rem; }
.workspace[data-layout="one"] .pane-header { padding-inline: 1.25rem 0.5rem; }
.workspace[data-layout="one"] :is(.tree-item, .tree-mailbox) { min-block-size: 3rem; font-size: var(--font-size-md); }
.workspace[data-layout="one"] .filter-chip { min-block-size: 2.75rem; }
:root:not([data-density="compact"]) .workspace[data-layout="one"] .inbox-row { grid-template-rows: calc(1.375rem * var(--text-scale)) calc(1.25rem * var(--text-scale)) minmax(calc(1.1875rem * var(--text-scale)), auto); }
:root:not([data-density="compact"]) .workspace[data-layout="one"] .inbox-sender { font-size: var(--font-size-md); line-height: calc(1.375rem * var(--text-scale)); }
:root:not([data-density="compact"]) .workspace[data-layout="one"] .inbox-subject { font-size: var(--font-size-base); line-height: calc(1.25rem * var(--text-scale)); }
`;
