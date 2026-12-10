// SPDX-License-Identifier: AGPL-3.0-only
// Responsive pane layout of the mail workspace (P11.02; docs/product/ux.md design system): one component tree,
//   - three panes (sidebar, message list, reader) from 1024 px, the sidebar collapsible;
//   - two adaptive panes from 640 px: the open sidebar pairs with the list, otherwise list + reader;
//   - one pane below 640 px: a navigation stack (mailboxes → list → reader) driven by buttons, so nothing needs a
//     gesture.
export type PaneLayout = 'three' | 'two' | 'one';
/** Where the one-pane stack stands; in wider layouts the reader stage only matters for two panes. */
export type PaneStage = 'nav' | 'list' | 'reader';

export const LAYOUT_BREAKPOINTS = { two: 640, three: 1024 } as const;

export function paneLayout(width: number): PaneLayout {
  if (!Number.isFinite(width)) return 'one';
  if (width >= LAYOUT_BREAKPOINTS.three) return 'three';
  if (width >= LAYOUT_BREAKPOINTS.two) return 'two';
  return 'one';
}

export interface VisiblePanes {
  sidebar: boolean;
  list: boolean;
  reader: boolean;
}

export function visiblePanes(layout: PaneLayout, stage: PaneStage, sidebarOpen: boolean): VisiblePanes {
  if (layout === 'three') return { sidebar: sidebarOpen, list: true, reader: true };
  if (layout === 'two') return sidebarOpen ? { sidebar: true, list: true, reader: false } : { sidebar: false, list: true, reader: true };
  return { sidebar: stage === 'nav', list: stage === 'list', reader: stage === 'reader' };
}
