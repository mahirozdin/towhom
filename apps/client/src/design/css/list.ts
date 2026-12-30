// SPDX-License-Identifier: AGPL-3.0-only
// The message list (P22.03): its head and the bulk bar in place of it, rows in both densities, the lists of other entries.
// A row is placed by index × height (InboxList.tsx), so its height comes from the code; the lines inside grow with the text
// size. Its elements stand in the order in which they are read, and the grid puts them where they are looked for.
const line = (rem: number) => `calc(${rem}rem * var(--text-scale))`;

export const listCss = `
.pane-header { display: flex; align-items: center; flex: none; gap: 0.25rem; min-block-size: 3.75rem; padding: 0.25rem 0.75rem 0.25rem 1.25rem; }
[dir="rtl"] .pane-header { padding-inline: 1.25rem 0.75rem; }
.pane-title { flex: 0 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-xl); line-height: 1.4; font-weight: var(--font-weight-semibold); letter-spacing: -0.015em; }
.pane-title:focus-visible { outline-offset: -2px; }
/* The native select lies over its text and icon: it is what is clicked, focused and read. */
/* its text gives way before the title does (P22.37) */
.unified-filter { position: relative; flex: 0 1000000 auto; min-inline-size: 0; font-weight: var(--font-weight-regular); color: var(--color-text-muted); }
.unified-filter-text { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* The list head also holds the menu button and New message then: the title needs the room (as below 1280 px, narrow.ts). */
.workspace[data-layout="three"][data-sidebar="closed"] .unified-filter-text { display: none; }
.workspace[data-layout="three"][data-sidebar="closed"] .unified-filter { padding-inline: 0.5rem; }
.unified-filter > select { position: absolute; inset: 0; inline-size: 100%; block-size: 100%; opacity: 0; cursor: pointer; }
.unified-filter > select > option { color: var(--color-text); background: var(--color-surface-raised); }
.unified-filter:focus-within { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }
.action-window > .input { inline-size: auto; }
.mail-actions-bulk { display: flex; align-items: center; flex: none; gap: 0.125rem; min-block-size: 3.75rem; padding: 0.25rem 0.75rem; border-block-end: 1px solid var(--color-border); }
.mail-actions-count { margin-inline: 0.25rem 0.5rem; font-weight: var(--font-weight-semibold); min-inline-size: 0; }

.inbox { flex: 1 1 auto; min-block-size: 0; block-size: 100%; overflow: auto; overflow-anchor: none; padding-inline: 0.5rem; }
:is(.inbox, .entry-list) { scrollbar-width: thin; scrollbar-color: var(--color-border-strong) transparent; }
.inbox > ul { position: relative; }
.inbox > p { padding: 0.5rem 0.75rem; font-size: var(--font-size-sm); color: var(--color-text-muted); }
/* A finger that goes sideways is a swipe (gestures.ts), up and down it scrolls the list; what the list holds says so, because
   the browser asks only up to the box that scrolls. */
.inbox-item { position: absolute; inset-inline: 0; display: flex; align-items: stretch; touch-action: pan-y pinch-zoom; }
/* a finger that rests on a row selects the row, not its words (P26.09) */
@media (pointer: coarse) { .inbox-item { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; } }
.entry-list { flex: 1 1 auto; min-block-size: 0; overflow: auto; padding-inline: 0.5rem; }
.entry-list > .inbox-item { position: relative; }
.inbox-row { display: grid; flex: 1 1 0; min-inline-size: 0; grid-template-columns: 2.25rem minmax(0, 1fr) auto; grid-template-rows: ${line(1.25)} ${line(1.1875)} minmax(${line(1.125)}, auto); align-content: center; column-gap: 0.75rem; padding: 0 var(--density-row-padding-x); border-radius: var(--radius-md); }
.entry-list .inbox-row { padding-block: 0.375rem; }
.inbox-row > * { min-inline-size: 0; }
.inbox-item[data-below] { flex-wrap: wrap; align-content: center; }
.inbox-item[data-below] > .inbox-row { flex-basis: 100%; }
.inbox-item[data-below] > .inbox-aside { flex: 1 1 100%; max-inline-size: none; justify-content: flex-start; padding-block-end: 0.5rem; padding-inline-start: 3.75rem; }
.inbox-aside > .btn { min-block-size: 2rem; font-size: var(--font-size-sm); }
.inbox-row[data-short] > .inbox-snippet { grid-row: 2 / 4; }
.entry-ask { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.entry-ask > p { flex: 1 1 100%; font-size: var(--font-size-sm); }
.reminders { display: flex; flex-direction: column; flex: 1 1 auto; min-block-size: 0; }
.reminder-hint { padding: 0 1.25rem 0.5rem; font-size: var(--font-size-xs); color: var(--color-text-muted); }
.reminder-error { font-size: var(--font-size-sm); color: var(--color-danger); }
.reminders > .reminder-error { padding: 0 1.25rem 0.5rem; }
.inbox-row:focus-visible { outline-offset: -2px; }
.inbox-avatar { grid-area: 1 / 1 / 4 / 2; align-self: center; }
.avatar-nobody { background: var(--color-current); color: var(--color-text-muted); }
.inbox-sender { grid-area: 1 / 2; font-size: var(--font-size-base); line-height: ${line(1.25)}; }
/* The lines stand where the text comes, in rows of the same height. */
.inbox-line { display: flex; align-items: center; }
.inbox-line > .skeleton-line { inline-size: 40%; }
.inbox-subject.inbox-line > .skeleton-line { inline-size: 70%; }
.inbox-meta { grid-area: 1 / 3; display: flex; align-items: center; justify-content: flex-end; gap: 0.375rem; color: var(--color-text-muted); font-size: var(--font-size-xs); }
.inbox-meta > span { display: inline-flex; }
.inbox-subject { grid-area: 2 / 2 / 3 / 4; font-size: var(--font-size-sm); line-height: ${line(1.1875)}; }
.inbox-snippet { grid-area: 3 / 2; color: var(--color-text-muted); font-size: var(--font-size-sm); line-height: ${line(1.125)}; }
.inbox-account { grid-area: 3 / 3; justify-self: end; display: flex; align-items: center; justify-content: flex-end; gap: 0.375rem; max-inline-size: 9.5rem; color: var(--color-text-muted); font-size: var(--font-size-xs); }
.inbox-account > span:last-child, .inbox-sender, .inbox-subject, .inbox-snippet { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.inbox-state { white-space: normal; overflow-wrap: anywhere; }
.inbox-state > .inbox-reason { display: block; }
/* a row of a reminder has no date: the mailbox stands there, and the state has the whole line (P22.37) */
:root:not([data-density="compact"]) .reminder-item .inbox-account { grid-row: 1; }
:root:not([data-density="compact"]) .reminder-item .inbox-state { grid-column: 2 / 4; }
.inbox-date { font-variant-numeric: tabular-nums; white-space: nowrap; }
.inbox-star { color: var(--color-star); }
.inbox-importance { white-space: nowrap; }
.inbox-row[data-unread="true"] :is(.inbox-sender, .inbox-subject) { font-weight: var(--font-weight-semibold); }
.inbox-row[data-unread="true"] .inbox-date { color: var(--color-accent-text); font-weight: var(--font-weight-semibold); }
.inbox-row mark { border-radius: 3px; background: var(--color-selected); color: inherit; font-weight: var(--font-weight-semibold); }
/* The dot is cut out of the avatar in the colour of the row. */
.inbox-row { --row: var(--color-bg); }
.inbox-unread { grid-area: 1 / 1 / 4 / 2; z-index: 1; align-self: center; justify-self: end; inline-size: 0.75rem; block-size: 0.75rem; margin-block-start: -1.625rem; margin-inline-end: -0.125rem; border: 2px solid var(--row); border-radius: 50%; background: var(--color-accent-text); }
.inbox-row[aria-current="true"] { --row: var(--color-current); background: var(--row); box-shadow: inset 3px 0 0 var(--color-accent-text); }
[dir="rtl"] .inbox-row[aria-current="true"] { box-shadow: inset -3px 0 0 var(--color-accent-text); }
.inbox-item[data-checked="true"] .inbox-row { --row: var(--color-selected); background: var(--row); }
.inbox-item[data-checked="true"] mark { background: var(--color-bg); }

/* The box of a row takes the place of its avatar. Its whole area ticks the row; the visible box is drawn inside it. */
.inbox-select-hit { position: absolute; z-index: 2; inset-block: 0; inset-inline-start: 0.375rem; inline-size: 3rem; opacity: 0; cursor: pointer; }
.inbox-select.checkbox { display: grid; place-items: center; inline-size: 100%; block-size: 100%; border: 0; border-radius: var(--radius-md); background: none; }
.inbox-select::before { content: ""; inline-size: 1.25rem; block-size: 1.25rem; border: 1.5px solid var(--color-border-strong); border-radius: var(--radius-sm); background: var(--color-bg); }
.inbox-select:checked::before { border-color: var(--color-accent); background: var(--color-accent) var(--check) center / 0.875rem no-repeat; }
.inbox-select:focus-visible { outline: none; }
.inbox-select:focus-visible::before { outline: 2px solid var(--color-focus-ring); outline-offset: 2px; }
:is(.inbox-select-hit:focus-within, .inbox[data-selecting="true"] .inbox-select-hit) { opacity: 1; }
:is(.inbox-select-hit:focus-within ~ .inbox-row, .inbox[data-selecting="true"] .inbox-item[data-checked] .inbox-row) .inbox-avatar { visibility: hidden; }
@media (hover: hover) {
  .inbox-row:is(button):not([aria-current="true"]):hover { --row: var(--color-hover); background: var(--row); }
  .inbox-item[data-checked="true"]:hover .inbox-row { --row: var(--color-selected); background: var(--row); }
  .inbox-item:hover .inbox-select-hit { opacity: 1; }
  .inbox-item[data-checked]:hover .inbox-avatar { visibility: hidden; }
}
.inbox-aside { display: flex; align-items: center; flex: none; flex-wrap: wrap; justify-content: flex-end; gap: 0.25rem; max-inline-size: 50%; padding-inline-end: 0.25rem; }
.screener-actions { display: inline-flex; gap: 0.25rem; }
/* Where it has too little room its pane scrolls. */
.pane-empty { display: grid; flex: 1 0 auto; align-content: center; justify-items: center; gap: 0.5rem; padding: 2rem; color: var(--color-text-muted); text-align: center; overflow-wrap: anywhere; }
.pane-empty > .icon { inline-size: 2rem; block-size: 2rem; margin-block-end: 0.25rem; }
.pane-empty > h2 { font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); color: var(--color-text); }
.pane-empty > p { max-inline-size: 22rem; font-size: var(--font-size-sm); }
.pane-empty > .pane-empty-foot { font-size: var(--font-size-xs); }
.pane-empty > .btn { margin-block-start: 0.5rem; white-space: normal; }
/* As high as a row: the first rows take their place without a move. */
.inbox-skeleton { display: grid; grid-template-columns: 2.25rem minmax(0, 1fr); align-content: center; gap: 0.375rem 0.75rem; padding: 0 0.75rem; }
.inbox-skeleton > :first-child { grid-row: 1 / 4; align-self: center; block-size: 2.25rem; border-radius: 50%; background: var(--color-current); }
.inbox-skeleton > :nth-child(2) { inline-size: 40%; }
.inbox-skeleton > :nth-child(4) { inline-size: 85%; }
.inbox-skeleton:nth-child(3n) > :nth-child(2) { inline-size: 28%; }
.inbox-skeleton:nth-child(2n) > :nth-child(3) { inline-size: 70%; }
:root[data-density="compact"] .inbox-skeleton { grid-template-columns: 0.5rem minmax(0, 1fr); column-gap: 0.625rem; padding-inline: 0.625rem; }
:root[data-density="compact"] .inbox-skeleton > :first-child { grid-row: 1 / 3; block-size: 0.5rem; }
:root[data-density="compact"] .inbox-skeleton > :last-child { display: none; }

:root[data-density="compact"] :is(.pane-header, .mail-actions-bulk) { min-block-size: 3rem; }
:root[data-density="compact"] .inbox-row { grid-template-columns: 0.5rem minmax(0, 1fr) auto; grid-template-rows: ${line(1.125)} ${line(1.0625)} auto; column-gap: 0.625rem; padding-inline: 0.625rem; border-radius: 0.5rem; }
:root[data-density="compact"] .inbox-sender { font-size: var(--font-size-sm); line-height: ${line(1.125)}; }
:root[data-density="compact"] .inbox-subject { grid-area: 2 / 2; line-height: ${line(1.0625)}; }
:root[data-density="compact"] .inbox-account { grid-area: 2 / 3; }
:root[data-density="compact"] .inbox-snippet { grid-area: 3 / 2 / 4 / 4; }
:root[data-density="compact"] .inbox-unread { grid-area: 1 / 1; margin: 0; inline-size: 0.5rem; block-size: 0.5rem; border: 0; }
:root[data-density="compact"] .inbox-select-hit { inset-inline-start: 0; inline-size: 2rem; }
:root[data-density="compact"] .inbox-select::before { inline-size: 1rem; block-size: 1rem; border-radius: 5px; background-size: 0.75rem; }
:root[data-density="compact"] :is(.inbox-select-hit:focus-within ~ .inbox-row, .inbox[data-selecting="true"] .inbox-row) .inbox-unread { visibility: hidden; }
:root[data-density="compact"] .inbox[data-selecting="true"] .inbox-row { padding-inline-start: 1rem; }
@media (hover: hover) { :root[data-density="compact"] .inbox-item[data-checked]:hover .inbox-unread { visibility: hidden; } }
`;
