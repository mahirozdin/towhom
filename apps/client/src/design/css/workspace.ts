// SPDX-License-Identifier: AGPL-3.0-only
// Shell, sidebar, list, reader, composer, search, command palette and file preview (P22.02 to P22.05).
// The shell (P22.02): `.signed-in` holds the one screen on show; `.signed-in-mail` is the grid of the mail screen. The
// workspace lies over that grid with the same tracks (subgrid), so what stands in the row below the sidebar, the notices,
// takes its room from the sidebar and covers nothing. A workspace that stands alone (harnesses) has the tracks itself.
/** Whoever holds the tracks for a workspace in this state. */
export const grid = (state: string): string => `:not(.signed-in-mail) > .workspace${state}, .signed-in-mail[data-mail-section="mail"]:has(> .workspace${state})`;
/** The same for something inside. */
const inGrid = (state: string, what: string) => grid(state).split(', ').map((g) => `${g} > ${what}`).join(', ');

/** Where the notices lie across the bottom instead of under the sidebar. */
const WIDE = ':is(.workspace:not([data-layout="three"]), .signed-in-mail:has(> .workspace:not([data-layout="three"])), .signed-in-mail:not([data-mail-section="mail"]))';

export const workspaceCss = `
.signed-in { display: flex; flex-direction: column; block-size: calc(100dvh - var(--keyboard, 0px)); background: var(--color-app); }
.signed-in > * { flex: none; }
.signed-in > :is(.signed-in-mail, .onboarding-screen, .shell-opening) { flex: 1 1 0; min-block-size: 0; }
.signed-in[data-screen="onboarding"] > .signed-in-mail { flex: none; }
.signed-in-mail { display: grid; grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr); }
.signed-in-mail > :is(.settings-screen, .boxes-screen) { grid-row: 2; min-inline-size: 0; min-block-size: 0; overflow: auto; }
.boxes-screen { background: var(--color-bg); padding: var(--space-3) var(--space-4); }
.shell-problem { margin: var(--space-2) var(--space-2) 0; }
.shell-notices { grid-row: 3; min-inline-size: 0; }

/* The first row is the strip with the pinned folders (P26.03), without them it has no height. */
.workspace { display: grid; grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr); block-size: 100dvh; background: var(--color-app); color: var(--color-text); }
.signed-in-mail > .workspace { grid-area: 1 / 1 / -1 / -1; grid-template: subgrid / subgrid; block-size: auto; min-block-size: 0; padding: 0; }
.workspace-pane { display: flex; flex-direction: column; position: relative; grid-row: 2; min-inline-size: 0; min-block-size: 0; overflow: auto; }
:is(.mail-list, .mail-detail) { background: var(--color-bg); }
.workspace-sidebar { overflow: visible; }
.sidebar-head { display: flex; align-items: center; flex: none; min-block-size: 3.25rem; padding-inline: 1.5rem 0.75rem; }
.sidebar-head > .wordmark { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
.sidebar-compose { flex: none; padding: 0.25rem 1rem 0.75rem; }
/* positioned: it also holds the texts that only a screen reader gets, which would else make the page itself scroll (P22.37) */
.sidebar-scroll { position: relative; flex: 1 1 auto; min-block-size: 0; overflow: auto; scrollbar-width: thin; scrollbar-color: var(--color-border-strong) transparent; }
.sidebar-foot { display: flex; align-items: center; flex: none; gap: 0.25rem; min-block-size: var(--density-control); padding: 0.25rem 0.75rem 0 1.5rem; font-size: var(--font-size-xs); color: var(--color-text-muted); }

${grid('[data-layout="three"]')} { grid-template-columns: 16.5rem 25.75rem minmax(0, 1fr); padding: var(--density-pane-gap) var(--density-pane-gap) var(--density-pane-gap) 0; }
${grid('[data-layout="three"][data-sidebar="closed"]')} { grid-template-columns: 25.75rem minmax(0, 1fr); padding-inline-start: var(--density-pane-gap); }
${grid('[data-layout="two"]')} { grid-template-columns: clamp(18.5rem, 40vw, 20rem) minmax(0, 1fr); }
.workspace[data-layout="three"] .workspace-sidebar { grid-column: 1; grid-row: 1 / 3; }
.workspace[data-layout="three"] :is(.mail-list, .mail-detail) { grid-row: 2 / -1; }
.workspace[data-layout="three"][data-sidebar="closed"] :is(.mail-list, .mail-detail) { grid-row: 2; }
.workspace[data-layout="three"] .mail-list { grid-column: -3; border-start-start-radius: var(--radius-lg); border-end-start-radius: var(--radius-lg); }
.workspace[data-layout="three"] .mail-detail { grid-column: -2; border-start-end-radius: var(--radius-lg); border-end-end-radius: var(--radius-lg); }
.workspace:not([data-layout="one"]) .mail-list { border-inline-end: 1px solid var(--color-border); }
.workspace[data-layout="two"] .mail-list { grid-column: 1; }
.workspace[data-layout="two"] .mail-detail { grid-column: 2; }
.shell-notices { grid-column: 1 / -1; }
${inGrid('[data-layout="three"][data-sidebar="open"]', '.shell-notices')} { grid-column: 1; }

/* The notices have a row of their own: they cover no row, field or subject. */
.shell-notices > * { margin: 0.5rem 0.75rem 0; animation: rise var(--motion-base) var(--easing-standard); }
:is(.mail-notice, .outgoing) { position: relative; overflow: hidden; border-radius: var(--radius-md); background: var(--color-toast); color: var(--color-on-toast); font-size: var(--font-size-sm); }
:is(.mail-notice, .outgoing) .btn { min-block-size: 1.75rem; padding: 0; color: var(--color-toast-action); }
:is(.mail-notice, .outgoing) .btn-icon { inline-size: 2rem; block-size: 2rem; color: inherit; }
:is(.mail-notice, .outgoing) :is(.btn, .btn-icon):hover { background: transparent; color: inherit; text-decoration: underline; }
:is(.mail-notice, .outgoing) :focus-visible { outline-color: var(--color-toast-action); }
.mail-notice { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 0 0.25rem; padding: 0.375rem 0.375rem 0.375rem 0.875rem; }
.mail-notice .tooltip { display: none; }
.mail-notice-text { padding-block: 0.25rem; overflow-wrap: anywhere; }
.mail-notice-actions { grid-column: 1 / -1; display: flex; gap: 1rem; padding-block-end: 0.25rem; }
.mail-notice-time { position: absolute; inset-inline: 0; inset-block-end: 0; block-size: 3px; background: var(--color-toast-action); transform: scaleX(0); transform-origin: left; animation: notice-time linear; }
[dir="rtl"] .mail-notice-time { transform-origin: right; }
.mail-notice-time[data-held="true"] { animation-play-state: paused; }
@keyframes notice-time { from { transform: scaleX(1); } }
.outgoing { max-block-size: calc((100dvh - var(--keyboard, 0px)) * min(0.4 * var(--text-scale), 0.7)); overflow: auto; padding: 0.5rem 0.875rem; }
.outgoing-hint { padding-block-end: 0.25rem; font-size: var(--font-size-xs); }
.outgoing-list { display: grid; row-gap: 0.5rem; }
.outgoing-list > li { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 0.5rem; }
.outgoing-list > li > [role="alertdialog"] { flex: 1 1 100%; display: flex; flex-wrap: wrap; gap: 0 1rem; }
.outgoing-list > li > [role="alertdialog"] > p { flex: 1 1 100%; }
.outgoing-about { flex: 1 1 100%; overflow-wrap: anywhere; }
.outgoing-list > li > .btn { margin-inline-end: 0.5rem; }
.mail-prompt { display: grid; gap: 0.375rem; padding: 0.875rem; border: 1px solid var(--color-border-strong); border-radius: var(--radius-md); background: var(--color-surface-raised); font-size: var(--font-size-sm); }
.mail-prompt h2 { font-size: var(--font-size-base); font-weight: var(--font-weight-semibold); }
.mail-prompt > p { color: var(--color-text-muted); }
.mail-prompt > div { display: flex; flex-wrap: wrap; gap: 0.25rem; margin-block-start: 0.25rem; }
${WIDE} > .shell-notices > * { margin: 0.5rem; }
${WIDE} .mail-notice { grid-template-columns: minmax(0, 1fr) auto auto; padding-block: 0.125rem; }
${WIDE} .mail-notice-actions { grid-column: 2; grid-row: 1; padding: 0; }
${WIDE} .mail-notice > .tooltip-anchor { grid-column: 3; grid-row: 1; }

/* Commands. */
.command-palette-backdrop { position: fixed; inset: 0; z-index: 50; display: flex; align-items: flex-start; justify-content: center; padding: 15dvh 1rem 1rem; background: var(--color-scrim); }
.command-palette { display: flex; flex-direction: column; inline-size: min(38rem, 100%); max-block-size: 100%; overflow: hidden; border-radius: var(--radius-lg); background: var(--color-surface-raised); color: var(--color-text); box-shadow: var(--shadow-pop); animation: rise var(--motion-base) var(--easing-standard); }
.command-palette-input { display: flex; align-items: center; flex: none; gap: 0.75rem; min-block-size: 3.5rem; padding-inline: 1.25rem 0.5rem; border-block-end: 1px solid var(--color-border); font-size: var(--font-size-reading); }
.command-palette-input > .icon { color: var(--color-text-muted); }
.command-palette-input input { flex: 1; min-inline-size: 0; border: 0; background: none; outline: 0; }
.command-palette-input input::placeholder { color: var(--color-text-muted); opacity: 1; }
.command-palette-list { overflow: auto; padding: 0.375rem; }
.command-palette-group { padding: 0.625rem 0.75rem 0.25rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); color: var(--color-text-muted); }
.command-palette-option { display: flex; align-items: center; gap: 0.75rem; min-block-size: 2.75rem; padding: 0 0.75rem; border-radius: 0.625rem; cursor: pointer; }
.command-palette-option > .icon { color: var(--color-text-muted); }
.command-palette-option[aria-selected="true"] { background: var(--color-selected); }
.command-palette-label { flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
.command-palette-empty { padding: 1.5rem 0.75rem 0.75rem; text-align: center; color: var(--color-text-muted); }
.command-palette-foot { display: flex; align-items: center; flex: none; gap: 0.375rem; padding: 0.625rem 1.25rem; border-block-start: 1px solid var(--color-border); font-size: var(--font-size-xs); color: var(--color-text-muted); }
.command-palette-foot span { margin-inline-end: 0.75rem; }
.shortcut-settings-hint { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.shortcut-settings-status { position: sticky; inset-block-start: calc(-1 * var(--space-4)); z-index: 1; padding-block: 0.75rem; background: var(--color-surface-raised); font-weight: var(--font-weight-semibold); }
.shortcut-settings-status:empty { padding: 0; }
.shortcut-settings-table { inline-size: 100%; border-collapse: collapse; }
.shortcut-settings-table :is(th, td) { padding: 0.375rem 0.5rem 0.375rem 0; border-block-end: 1px solid var(--color-border); text-align: start; font-weight: inherit; }
.shortcut-settings-table .shortcut-group { padding-block: 1rem 0.375rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); color: var(--color-text-muted); }
.shortcut-settings-table .shortcut-actions { text-align: end; white-space: nowrap; }
/* the prompt takes the room of the keys: it widens no column, so no other row moves (P22.47) */
@media (min-width: 40rem) {
  .shortcut-settings-table td:nth-child(2) { inline-size: 32%; }
  .shortcut-settings-table td > [role="status"] { display: block; inline-size: 0; min-inline-size: 100%; }
}
.shortcut-actions .btn { margin-inline-start: 0.75rem; font-size: var(--font-size-sm); }

/* The folder menu lies under the whole bar, not under its button: so it fits into the narrowest list. */
.mail-actions { position: relative; }
.mail-actions > .menu-layer { position: static; }
@media (min-width: 40rem) { .mail-actions > .menu-layer > .menu { inset-inline-start: 0.5rem; inline-size: min(20rem, calc(100% - 1rem)); } }

.workspace[data-drawer="open"] > .workspace-sidebar { position: fixed; z-index: 45; inset-block: 0; inset-inline-start: 0; inline-size: 18rem; padding-block: 0.5rem; background: var(--color-app); box-shadow: var(--shadow-pop); animation: slide var(--motion-slow) var(--easing-standard); }
.drawer-scrim { position: fixed; inset: 0; z-index: 44; background: var(--color-scrim); }
@keyframes slide { from { transform: translateX(-100%); } }
[dir="rtl"] .workspace[data-drawer="open"] > .workspace-sidebar { animation-name: rise; }
`;
