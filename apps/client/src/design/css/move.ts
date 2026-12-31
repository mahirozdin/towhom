// SPDX-License-Identifier: AGPL-3.0-only
// A move to a folder (P26.06): the groups of the Move menu and the panel after the move. P26.09: on a phone both are sheets.
export const moveCss = `
.menu-group { padding: 0.5rem 0.625rem 0.25rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); color: var(--color-text-muted); }
[role="listbox"] > [role="group"][data-line] { margin-block-start: 0.375rem; border-block-start: 1px solid var(--color-border); }
.menu-item > .folder-ink > .icon { color: inherit; }
@media (min-width: 40rem) { [role="listbox"][data-grouped] .menu-item:not(:has(small)) { min-block-size: 2.125rem; } }

/* No height of its own: it stands just above the buttons at the end of its pane, whatever their height is. */
.move-question-place { position: relative; z-index: 10; flex: none; block-size: 0; }
.mail-detail:has(> .move-question-place) .reply-actions { order: 1; }
.move-question { position: absolute; inset-block-end: 1rem; inset-inline-end: 1rem; display: flex; flex-direction: column; gap: 0.75rem; inline-size: 25rem; max-inline-size: calc(100% - 2rem); padding: 0.75rem 1rem 1rem; overflow: auto; border: 1px solid var(--color-border); border-radius: var(--radius-lg); background: var(--color-surface-raised); box-shadow: var(--shadow-pop); animation: rise var(--motion-base) var(--easing-standard); }
.move-question-head { display: flex; flex: 0 1 auto; align-items: center; gap: 0.5rem; min-block-size: 2rem; }
.move-question-head > .icon { flex: none; color: var(--color-success); }
.move-question-title { flex: 1; align-self: stretch; align-content: safe center; min-inline-size: 0; overflow: auto; overflow-wrap: anywhere; font-weight: var(--font-weight-semibold); }
.move-question-head .btn-icon { inline-size: 2rem; block-size: 2rem; }
.move-question-card { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.75rem; min-block-size: 3.5rem; padding: 0.5rem 0.75rem; border-radius: var(--radius-md); background: var(--color-surface); }
.move-question-faces { display: flex; flex: none; }
/* Several stand over each other by 8 px, each with a ring in the ground of the card; the letters stand in the part that is seen. */
.move-question-faces:has(> .avatar + .avatar) > .avatar { inline-size: 1.75rem; block-size: 1.75rem; font-size: 0.625rem; box-shadow: 0 0 0 2px var(--color-surface); }
.move-question-faces > .avatar + .avatar { margin-inline-start: -0.5rem; }
.move-question-faces > .avatar:not(:last-child) { padding-inline-end: 0.625rem; }
.move-question-about { display: grid; flex: 1 1 8rem; min-inline-size: 0; }
.move-question-about > * { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.move-question-about > strong { font-weight: var(--font-weight-semibold); }
.move-question-about > span { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.move-question-faces:has(> .avatar + .avatar) + .move-question-about > span { white-space: normal; }
.move-question-card > .btn { flex: none; min-block-size: 2.25rem; margin-inline-start: auto; padding-inline: 0.25rem; color: var(--color-accent-text); }
/* What scrolls when the pane is too low for all of it. It gives way before the title does; MoveQuestion.tsx keeps three lines of it. */
.move-question-middle { flex: 0 99999 auto; margin-inline: -0.5rem; padding-inline: 0.5rem; overflow: auto; scroll-padding-block-end: 4rem; font-size: var(--font-size-sm); }
.move-question-also { color: var(--color-text-muted); overflow-wrap: anywhere; }
.move-question-result:empty { margin-block-start: -0.75rem; }
.move-question-result { display: grid; gap: 0.25rem; overflow: auto; overflow-wrap: anywhere; }
.move-question-after { display: flex; flex: none; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.5rem; }
.move-question-after > .btn-quiet { color: var(--color-accent-text); }
.move-question-both { flex: none; font-size: var(--font-size-xs); color: var(--color-text-muted); }
/* P26.07: the question. A choice hangs over the text on both sides, so that its ground has room around the words. */
.move-question-also + .move-choices { margin-block-start: 0.75rem; }
.move-choices > fieldset { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
.move-choices legend { padding: 0; margin-block-end: 0.5rem; font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); }
.move-option { display: flex; align-items: center; gap: 0.75rem; min-block-size: 3.125rem; margin-inline: -0.5rem; padding: 0.375rem 0.5rem; border-radius: 0.5rem; cursor: pointer; }
.move-option:hover { background: var(--color-hover); }
.move-option:has(:checked) { background: var(--color-selected); }
.move-option > span, .move-sender > span { display: grid; flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
.move-option b { font-weight: var(--font-weight-medium); }
.move-option:has(:checked) b { font-weight: var(--font-weight-semibold); }
.move-choices small { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.move-option-note { display: flex; gap: 0.75rem; padding: 0.375rem 0; color: var(--color-text-muted); overflow-wrap: anywhere; }
.move-option-note > .icon { flex: none; }
.move-more { display: grid; gap: 0.75rem; margin-block-start: 0.875rem; padding-block-start: 0.875rem; border-block-start: 1px solid var(--color-border); overflow-wrap: anywhere; }
.move-more > * { min-inline-size: 0; }
.move-sender { display: flex; align-items: center; gap: 0.75rem; min-block-size: 2.75rem; margin-inline: -0.5rem; padding: 0.25rem 0.5rem; border-radius: 0.5rem; cursor: pointer; }
.move-sender:hover { background: var(--color-hover); }
.move-sender b { font-weight: var(--font-weight-medium); }
.move-sender[data-off] b { color: var(--color-text-muted); }
.move-sender small:not(.move-sender-count) { font-size: var(--font-size-sm); }
.move-sender-count { flex: none; font-variant-numeric: tabular-nums; }
.move-choices .check-row { cursor: pointer; }
.move-more > [role="group"] + .move-earlier { padding-block-start: 0.75rem; border-block-start: 1px solid var(--color-border); }
.move-earlier > ul { margin: 0.375rem 0 0; padding: 0; padding-inline-start: 2rem; list-style: none; font-size: var(--font-size-xs); }
.move-earlier li { display: flex; align-items: center; gap: 0.75rem; min-block-size: 1.375rem; }
.move-earlier li > span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.move-earlier time { flex: none; color: var(--color-text-muted); }
.move-earlier > p { margin-block-start: 0.375rem; padding-inline-start: 2rem; color: var(--color-text-muted); }
.move-also { display: grid; gap: 0.375rem; }
.move-pin { display: flex; gap: 0.75rem; padding: 0.75rem; border-radius: var(--radius-md); background: var(--color-surface); }
.move-pin > .icon { flex: none; }
.move-pin > div { display: grid; gap: 0.5rem; min-inline-size: 0; }
.move-pin .check-row { font-weight: var(--font-weight-semibold); }
/* the button stays at the lower edge while the middle scrolls */
.move-apply { position: sticky; inset-block-end: 0; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 0.5rem 0.75rem; margin: 0.25rem -0.5rem 0; padding: 0.5rem 0.5rem 0; background: var(--color-surface-raised); }
.move-apply > p { flex: 1; color: var(--color-text-muted); }
.move-apply > .btn { min-block-size: 2.5rem; max-inline-size: 100%; white-space: normal; }
@media (max-width: 39.9375rem) {
  .move-question-head .btn-icon { inline-size: 2.75rem; block-size: 2.75rem; }
  .move-question-card > .btn { min-block-size: 2.75rem; }
}

/* The panel as a sheet: over the bar at the lower edge, but above the bar of ticked rows. */
.workspace[data-layout="one"] .move-question-place { order: 2; }
.workspace[data-layout="one"] .mail-list:has(> .selection-bar) > .move-question-place { order: 0; }
.move-question[data-sheet] { inset-block-end: 0; inset-inline: 0; inline-size: 100%; max-inline-size: none; padding: 0.75rem 1.25rem max(0.75rem, env(safe-area-inset-bottom)); border-width: 1px 0 0; border-radius: 1.25rem 1.25rem 0 0; }
.mail-list:has(> .selection-bar) .move-question[data-sheet] { padding-block-end: 0.75rem; }
[data-sheet] .move-question-head { min-block-size: 2.75rem; }
[data-sheet] .move-question-title { font-size: var(--font-size-lg); }
[data-sheet] .move-question-middle { scroll-padding-block-end: 5rem; }
[data-sheet] .move-option { min-block-size: 3.75rem; padding-inline: 0.75rem; border-radius: 0.75rem; }
[data-sheet] .move-option b { font-size: var(--font-size-md); }
[data-sheet] .move-option small { font-size: var(--font-size-sm); }
[data-sheet] .move-earlier li { min-block-size: 1.5rem; }
[data-sheet] .move-apply > p { flex: 1 1 100%; }
[data-sheet] :is(.move-apply > .btn, .move-question-finish) { flex: 1 1 100%; min-block-size: 3rem; white-space: normal; }
[data-sheet] .move-question-finish { flex: none; }
[data-sheet] .move-question-after > .btn { flex: 1 1 8rem; min-block-size: 3rem; white-space: normal; }

.dialog-backdrop:has(> .move-sheet) { inset-block-end: var(--keyboard, 0px); }
.dialog.move-sheet { position: relative; display: flex; flex-direction: column; gap: 0.75rem; max-block-size: calc((100dvh - var(--keyboard, 0px)) * 0.92); overflow: hidden; padding: 0.75rem 1.25rem max(0.75rem, env(safe-area-inset-bottom)); }
.move-sheet > .dialog-body { display: contents; }
.move-sheet > h2 { flex: none; align-content: center; min-block-size: 2.75rem; padding-inline-end: 2.5rem; }
.move-sheet > .dialog-body > .tooltip-anchor { position: absolute; inset-block-start: 0.75rem; inset-inline-end: 0.75rem; }
.move-sheet-close.btn-icon { inline-size: 2.75rem; block-size: 2.75rem; }
.move-sheet-card:focus-visible { outline: none; }
.move-sheet .input { flex: none; }
.move-sheet [role="listbox"] { flex: 0 1 auto; min-block-size: 3rem; margin-inline: -0.625rem; overflow: auto; }
.move-sheet .menu-item { min-block-size: 3rem; font-size: var(--font-size-md); }
.move-sheet [role="listbox"]:not([data-grouped]), .move-sheet [role="group"] > ul { display: flex; flex-wrap: wrap; }
.move-sheet .menu-item { flex: 1 1 100%; }
/* three buttons of one width, in two rows when their words need it */
.move-sheet .menu-item:is([data-role="archive"], [data-role="junk"], [data-role="trash"]) { flex: 1 1 calc(6.25rem * var(--text-scale)); justify-content: center; gap: 0.5rem; inline-size: auto; padding-inline: 0.375rem; }
/* the keyboard, or a phone that was turned, leaves little: the field and the folders have it */
@media (max-height: 28rem) { .move-sheet-card { display: none; } }
:root[data-room] .move-sheet-card { display: none; }
`;
