// SPDX-License-Identifier: AGPL-3.0-only
// A move to a folder (P26.06): the groups of the Move menu and the panel after the move.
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
.move-question-faces > .avatar + .avatar { margin-inline-start: -0.625rem; }
.move-question-about { display: grid; flex: 1 1 8rem; min-inline-size: 0; }
.move-question-about > * { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.move-question-about > strong { font-weight: var(--font-weight-semibold); }
.move-question-about > span { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.move-question-faces:has(> .avatar + .avatar) + .move-question-about > span { white-space: normal; }
.move-question-card > .btn { flex: none; min-block-size: 2.25rem; margin-inline-start: auto; padding-inline: 0.25rem; color: var(--color-accent-text); }
/* What scrolls when the pane is too low for all of it. It gives way before the title does; MoveQuestion.tsx keeps three lines of it. */
.move-question-middle { flex: 0 99999 auto; margin-inline: -0.5rem; padding-inline: 0.5rem; overflow: auto; font-size: var(--font-size-sm); }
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
.move-apply { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 0.5rem 0.75rem; margin-block-start: 0.75rem; }
.move-apply > p { flex: 1; color: var(--color-text-muted); }
.move-apply > .btn { min-block-size: 2.5rem; max-inline-size: 100%; white-space: normal; }
@media (max-width: 39.9375rem) {
  .move-question-head .btn-icon { inline-size: 2.75rem; block-size: 2.75rem; }
  .move-question-card > .btn { min-block-size: 2.75rem; }
}
`;
