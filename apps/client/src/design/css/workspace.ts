// SPDX-License-Identifier: AGPL-3.0-only
// Shell, sidebar, list, reader, composer, search, command palette and file preview (P22.02 to P22.05).
// The shell (P22.02): `.signed-in` holds the one screen on show; `.signed-in-mail` is the grid of the mail screen. The
// workspace lies over that grid with the same tracks (subgrid), so what stands in the row below the sidebar, the notices,
// takes its room from the sidebar and covers nothing. A workspace that stands alone (harnesses) has the tracks itself.
/** Whoever holds the tracks for a workspace in this state. */
export const grid = (state: string): string => `:not(.signed-in-mail) > .workspace${state}, .signed-in-mail[data-mail-section="mail"]:has(> .workspace${state})`;
/** The same for something inside. */
const inGrid = (state: string, what: string) => grid(state).split(', ').map((g) => `${g} > ${what}`).join(', ');

export const workspaceCss = `
.signed-in { display: flex; flex-direction: column; block-size: 100dvh; background: var(--color-app); }
.signed-in > * { flex: none; }
.signed-in > :is(.signed-in-mail, .onboarding-screen, .shell-opening) { flex: 1 1 0; min-block-size: 0; }
.signed-in[data-screen="onboarding"] > .signed-in-mail { flex: none; }
.signed-in-mail { display: grid; grid-template: minmax(0, 1fr) auto / minmax(0, 1fr); }
.signed-in-mail > :is(.settings-screen, .boxes-screen) { min-inline-size: 0; overflow: auto; background: var(--color-bg); padding: var(--space-3) var(--space-4); }
.shell-problem { margin: var(--space-2) var(--space-2) 0; }
.shell-notices { grid-row: 2; min-inline-size: 0; }

.workspace { display: grid; grid-template: minmax(0, 1fr) auto / minmax(0, 1fr); block-size: 100dvh; background: var(--color-app); color: var(--color-text); }
.signed-in-mail > .workspace { grid-area: 1 / 1 / -1 / -1; grid-template: subgrid / subgrid; block-size: auto; min-block-size: 0; padding: 0; }
.workspace-pane { display: flex; flex-direction: column; position: relative; grid-row: 1; min-inline-size: 0; min-block-size: 0; overflow: auto; }
:is(.mail-list, .mail-detail) { background: var(--color-bg); }
.workspace-sidebar { overflow: visible; }
.sidebar-head { display: flex; align-items: center; flex: none; min-block-size: 3.25rem; padding-inline: 1.5rem 0.75rem; }
.wordmark { font-size: var(--font-size-lg); font-weight: var(--font-weight-semibold); letter-spacing: -0.01em; }
.sidebar-compose { flex: none; padding: 0.25rem 1rem 0.75rem; }
.sidebar-scroll { flex: 1 1 auto; min-block-size: 0; overflow: auto; scrollbar-width: thin; scrollbar-color: var(--color-border-strong) transparent; }
.sidebar-foot { display: flex; align-items: center; flex: none; gap: 0.25rem; min-block-size: var(--density-control); padding: 0.25rem 0.75rem 0 1.5rem; font-size: var(--font-size-xs); color: var(--color-text-muted); }

${grid('[data-layout="three"]')} { grid-template-columns: 16.5rem 25.75rem minmax(0, 1fr); padding: var(--density-pane-gap) var(--density-pane-gap) var(--density-pane-gap) 0; }
${grid('[data-layout="three"][data-sidebar="closed"]')} { grid-template-columns: 25.75rem minmax(0, 1fr); padding-inline-start: var(--density-pane-gap); }
${grid('[data-layout="two"]')} { grid-template-columns: clamp(18.5rem, 40vw, 20rem) minmax(0, 1fr); }
.workspace[data-layout="three"] .workspace-sidebar { grid-column: 1; }
.workspace[data-layout="three"] :is(.mail-list, .mail-detail) { grid-row: 1 / -1; }
.workspace[data-layout="three"][data-sidebar="closed"] :is(.mail-list, .mail-detail) { grid-row: 1; }
.workspace[data-layout="three"] .mail-list { grid-column: -3; border-start-start-radius: var(--radius-lg); border-end-start-radius: var(--radius-lg); }
.workspace[data-layout="three"] .mail-detail { grid-column: -2; border-start-end-radius: var(--radius-lg); border-end-end-radius: var(--radius-lg); }
.workspace:not([data-layout="one"]) .mail-list { border-inline-end: 1px solid var(--color-border); }
.workspace[data-layout="two"] .mail-list { grid-column: 1; }
.workspace[data-layout="two"] .mail-detail { grid-column: 2; }
.shell-notices { grid-column: 1 / -1; }
${inGrid('[data-layout="three"][data-sidebar="open"]', '.shell-notices')} { grid-column: 1; }

.workspace[data-drawer="open"] > .workspace-sidebar { position: fixed; z-index: 45; inset-block: 0; inset-inline-start: 0; inline-size: 18rem; padding-block: 0.5rem; background: var(--color-app); box-shadow: var(--shadow-pop); animation: slide var(--motion-slow) var(--easing-standard); }
.drawer-scrim { position: fixed; inset: 0; z-index: 44; background: var(--color-scrim); }
@keyframes slide { from { transform: translateX(-100%); } }
[dir="rtl"] .workspace[data-drawer="open"] > .workspace-sidebar { animation-name: rise; }
`;
