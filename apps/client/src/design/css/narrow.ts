// SPDX-License-Identifier: AGPL-3.0-only
// Narrow layouts of the mail area: 1024 to 1279, two panes and one pane (P22.02, P22.08).
import { grid } from './workspace';

export const narrowCss = `
@media (max-width: 79.9375rem) {
  ${grid('[data-layout="three"][data-sidebar="open"]')} { grid-template-columns: 14rem 20rem minmax(0, 1fr); }
  ${grid('[data-layout="three"][data-sidebar="closed"]')} { grid-template-columns: 20rem minmax(0, 1fr); }
  .sidebar-head { padding-inline-start: 1.25rem; }
  .sidebar-compose { padding-inline: 0.75rem; }
}
.workspace[data-layout="one"] { --density-control: 3rem; }
`;
