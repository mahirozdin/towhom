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
.move-question-middle { flex: 0 99999 auto; overflow: auto; font-size: var(--font-size-sm); }
.move-question-also { color: var(--color-text-muted); overflow-wrap: anywhere; }
@media (max-width: 39.9375rem) {
  .move-question-head .btn-icon { inline-size: 2.75rem; block-size: 2.75rem; }
  .move-question-card > .btn { min-block-size: 2.75rem; }
}
`;
