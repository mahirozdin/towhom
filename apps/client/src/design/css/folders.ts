// SPDX-License-Identifier: AGPL-3.0-only
// The editor of a folder's filter (P25.08; measures in docs/development/folders/p25-folders-and-filters.md). Three layouts of one
// tree: two columns over a foot; one column under 960 px; the whole screen on a phone. The foot is always in view.
export const foldersCss = `
.dialog.folder-editor { position: relative; grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr); gap: 0; inline-size: min(67rem, 100%); block-size: min(46.5rem, 100%); min-inline-size: 0; min-block-size: 0; overflow: clip; padding: 0; }
.folder-editor > h2 { padding: 1.125rem 4rem 0.625rem 1.5rem; font-size: 1.0625rem; }
.folder-editor > .dialog-body { display: contents; }
.folder-editor-close { inline-size: 2.5rem; block-size: 2.5rem; }
.folder-editor > .dialog-body > .tooltip-anchor { position: absolute; z-index: 2; inset-block-start: 0.75rem; inset-inline-end: 0.75rem; }
.folder-editor-scroll { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; min-block-size: 0; overflow: auto; overscroll-behavior: contain; }
/* the keyboard of iOS lies over the page: the foot stands on it. What is scrolled to is whole, with its focus ring, also over a failure that sticks to the foot */
.dialog-backdrop:has(> .folder-editor) { inset-block-end: var(--keyboard, 0px); }
:is(.folder-editor-scroll, .folder-editor-filter) { scroll-padding-block: 0.5rem; }
.folder-editor-scroll:has(> .filter-failure) { scroll-padding-block-end: 4.5rem; }
.folder-editor-filter { display: grid; align-content: start; gap: 1rem; min-inline-size: 0; padding: 0 1.5rem 1.5rem; }
.folder-editor-preview { min-inline-size: 0; padding: 1rem 1.25rem 1.5rem; background: var(--color-surface); }
.folder-editor-preview > h3 { padding-block-end: 0.5rem; font-weight: var(--font-weight-semibold); }
.folder-editor > .dialog-actions { align-items: center; margin: 0; padding: 0.75rem 1.5rem; border-block-start: 1px solid var(--color-border); }
.folder-editor > .dialog-actions > .btn { max-inline-size: 100%; white-space: normal; }
:is(.filter-hint.folder-editor-lives, .folder-editor-more) { flex: 1 1 12rem; min-inline-size: 0; }
.folder-editor-more { display: flex; flex-wrap: wrap; gap: 0.25rem; margin-inline-start: -0.5rem; }
.folder-editor-more .btn { font-size: var(--font-size-sm); }
.folder-editor-more .folder-editor-delete { color: var(--color-danger); }
.folder-editor-name { display: grid; grid-template-columns: 3.75rem minmax(0, 1fr); gap: 0.5rem; }
.folder-editor-name > .field { gap: 0; }
.folder-editor-name > .field > label { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
.folder-editor-name .input { font-weight: var(--font-weight-semibold); }
.folder-editor-name .field-error { margin-block-start: 0.375rem; }
.folder-editor-look { display: flex; align-items: center; justify-content: center; gap: 0.25rem; block-size: var(--density-control); border: 1px solid var(--color-border-strong); border-radius: var(--radius-md); }
.folder-editor-look:hover { background: var(--color-hover); }
.folder-suggestions { display: grid; margin-block-start: -0.5rem; margin-inline-start: 4.25rem; padding: 0.375rem; border: 1px solid var(--color-border); border-radius: 0.75rem; }
.folder-suggestion { position: relative; display: flex; align-items: center; gap: 0.75rem; min-block-size: 3.25rem; padding: 0.25rem 0.625rem; border-radius: 0.5rem; font-weight: var(--font-weight-medium); cursor: pointer; }
.folder-suggestion:hover { background: var(--color-hover); }
.folder-suggestion > .icon { color: var(--color-text-muted); }
.folder-suggestion > .menu-text { display: grid; flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
.folder-suggestion small { font-size: var(--font-size-xs); font-weight: var(--font-weight-regular); color: var(--color-text-muted); }
.folder-suggestion-count { font-size: var(--font-size-sm); font-weight: var(--font-weight-regular); color: var(--color-text-muted); }
.folder-suggestion:has(:checked) { background: var(--color-selected); }
.folder-suggestion:has(:checked) > .icon { color: var(--color-accent-text); }
.folder-suggestion:has(:checked) > .folder-suggestion-count { font-weight: var(--font-weight-semibold); color: var(--color-text); }
.folder-suggestion:has(:focus-visible) { outline: 2px solid var(--color-focus-ring); outline-offset: -2px; }
.folder-editor-section { display: grid; gap: 0.625rem; min-inline-size: 0; }
.folder-editor-heading { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
.folder-editor-heading > .btn { min-block-size: 2rem; margin-inline-end: -0.5rem; padding-inline: 0.5rem; font-size: var(--font-size-sm); }
.folder-editor-heading > h3 { display: flex; align-items: center; gap: 0.5rem; font-size: 0.9375rem; font-weight: var(--font-weight-semibold); }
.filter-sentence { margin-block-start: -0.375rem; font-size: var(--font-size-sm); color: var(--color-text-muted); overflow-wrap: anywhere; }
.filter-sentence b { font-weight: var(--font-weight-semibold); color: var(--color-text); }
.folder-editor-checks { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(15rem, 100%), 1fr)); gap: 0.5rem 1rem; margin-block-start: 0.5rem; }
.folder-editor-past small { font-size: var(--font-size-xs); }
.filter-cards, .filter-part { display: grid; gap: 0.5rem; min-inline-size: 0; }
.filter-part { gap: 0.25rem; }
.filter-card { display: grid; gap: 0.25rem; min-inline-size: 0; padding: 0.375rem 0.5rem; border: 1px solid var(--color-border); border-radius: 0.75rem; }
.filter-except { background: var(--color-surface); }
.filter-row { display: grid; grid-template-columns: 6.25rem minmax(0, 1fr) auto; align-items: start; gap: 0.25rem 0.5rem; }
.filter-field { display: flex; align-items: center; justify-content: space-between; gap: 0.125rem; inline-size: 6.25rem; min-block-size: 2.5rem; padding: 0.25rem; padding-inline-start: 0.5rem; border-radius: 0.5rem; font-weight: var(--font-weight-semibold); overflow-wrap: anywhere; }
:is(.filter-field, .filter-add):hover:not(:disabled) { background: var(--color-current); }
.filter-values { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.5rem; min-inline-size: 0; min-block-size: 2.5rem; }
.filter-word, .filter-and { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.filter-and { padding-inline: 0.5rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); }
.filter-else { display: flex; align-items: center; gap: 1rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); }
.filter-else::before, .filter-else::after { content: ""; flex: 1; border-block-start: 1px solid var(--color-border); }
.filter-hint { flex: 1 1 100%; font-size: var(--font-size-xs); color: var(--color-text-muted); overflow-wrap: anywhere; }
.filter-hint[data-hint="public"] { color: var(--color-warning); }
.filter-wrong { flex: 1 1 100%; }
/* "or" and the value after it; a value goes on in the next line at its own places, inside a word only when that word has no line */
.value-group { display: inline-flex; align-items: center; gap: 0.5rem; min-inline-size: 0; max-inline-size: 100%; }
.value-group > .filter-word { flex: none; }
.value-chip { display: inline-flex; align-items: center; max-inline-size: 100%; min-block-size: 2rem; min-inline-size: 0; border-radius: 0.5rem; background: var(--color-selected); }
.value-chip[data-except] { background: var(--color-current); }
.value-text { display: grid; min-inline-size: 0; padding: 0.125rem 0 0.125rem 0.625rem; overflow-wrap: anywhere; }
[dir="rtl"] .value-text { padding: 0.125rem 0.625rem 0.125rem 0; }
.value-text small { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.value-remove { display: grid; place-items: center; flex: none; inline-size: 1.75rem; block-size: 2rem; border-radius: 0.5rem; }
.value-remove:hover { color: var(--color-danger); }
.value-input { flex: 1 1 10rem; inline-size: auto; min-block-size: 2rem; max-inline-size: 20rem; padding: 0 0.5rem; border-radius: 0.5rem; }
.size-value { display: inline-flex; align-items: center; gap: 0.5rem; }
.size-value > .value-input { flex: none; inline-size: 5rem; }
.value-select { inline-size: auto; min-block-size: 2rem; border-radius: 0.5rem; }
.filter-add { display: inline-flex; align-items: center; gap: 0.25rem; min-block-size: 2rem; padding: 0 0.5rem; border-radius: 0.5rem; font-weight: var(--font-weight-medium); color: var(--color-accent-text); }
.filter-add:disabled { color: var(--color-text-muted); cursor: default; }
.filter-adds { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem; }
.filter-remove-card { margin-inline-start: auto; color: var(--color-text-muted); }
.filter-remove-card:hover { color: var(--color-danger); }
.btn-icon.filter-remove { inline-size: 2rem; block-size: 2.5rem; }
.filter-cards .menu { inline-size: 25.75rem; }
.menu > .menu-note { max-inline-size: none; margin-block-start: 0.375rem; padding-block: 0.5rem 0.25rem; border-block-start: 1px solid var(--color-border); }
.filter-question { display: grid; gap: 0.5rem; padding: 0.75rem; border-radius: 0.5rem; background: var(--color-warning-soft); font-size: var(--font-size-sm); overflow-wrap: anywhere; }
.filter-choice { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem; }
.filter-choice > p { flex: 1 1 12rem; min-inline-size: 0; }
.filter-failure { position: sticky; z-index: 1; inset-block-end: 0; grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 0.5rem 1rem; padding: 0.625rem 1.5rem; background: var(--color-danger-soft); }
.preview-count { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.preview-number { overflow-wrap: anywhere; color: var(--color-text); }
.preview-number b { font-size: 1.25rem; font-weight: var(--font-weight-semibold); font-variant-numeric: tabular-nums; }
.preview-kinds { display: flex; flex-wrap: wrap; gap: 0.375rem; padding-block: 0.5rem 0.25rem; }
.folder-editor-preview > .filter-hint { padding-block: 0.375rem 0; }
.preview-list { display: grid; margin: 0.5rem -0.75rem 0; }
.preview-row { position: relative; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; column-gap: 0.75rem; padding: 0.5rem 0.75rem; border-radius: 0.625rem; }
.preview-row:is(:hover, :focus-within) { background: var(--color-current); }
.preview-row:focus-visible { outline-offset: -2px; }
.preview-face { position: relative; grid-row: 1 / span 2; align-self: start; }
.preview-mark { position: absolute; inset-block-end: -0.375rem; inset-inline-end: -0.375rem; display: grid; place-items: center; inline-size: 1.125rem; block-size: 1.125rem; border: 2px solid var(--color-surface); border-radius: 50%; background: var(--color-success); color: var(--color-bg); }
[data-change="out"] .preview-mark { background: var(--color-danger); }
.preview-mark > .icon { inline-size: 0.625rem; block-size: 0.625rem; stroke-width: 4; }
.preview-from { display: flex; gap: 0.5rem; align-items: baseline; min-inline-size: 0; overflow: hidden; white-space: nowrap; }
.preview-name { flex: 0 1 auto; min-inline-size: 3rem; overflow: hidden; text-overflow: ellipsis; }
.preview-address { flex: 1 2 0; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; font-size: var(--font-size-xs); color: var(--color-text-muted); }
.preview-date { justify-self: end; font-size: var(--font-size-xs); color: var(--color-text-muted); }
.preview-subject { grid-column: 2; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-sm); }
.preview-row > .inbox-account { grid-area: 2 / 3; max-inline-size: 7rem; }
.preview-why { grid-column: 2 / -1; font-size: var(--font-size-xs); color: var(--color-success); overflow-wrap: anywhere; }
[data-change="out"] > .preview-why { color: var(--color-danger); }
[data-change="out"] > :is(.preview-from, .preview-subject) { color: var(--color-text-muted); }
.btn.preview-refuse { position: absolute; inset-block-start: 0.5rem; inset-inline-end: 0.5rem; min-block-size: 2rem; padding: 0 0.5rem; font-size: var(--font-size-sm); opacity: 0; }
.preview-row:is(:hover, :focus-within) > .preview-refuse { opacity: 1; }
/* conditions, foot and matches under each other. The conditions take at most 55 % of the pane, leave room for three rows (--row) under the numbers, and scroll by themselves;
   in a low window all of it scrolls together */
.filter-place { display: flex; flex: 1; flex-direction: column; min-inline-size: 0; overflow: auto; overscroll-behavior: contain; }
.filter-place-form { display: contents; }
.filter-place-form > * { flex: none; margin-inline: 0.75rem; }
.filter-place-form > .filter-place-conditions { position: relative; flex: 0 1 auto; min-block-size: 8rem; max-block-size: 55%; overflow: auto; overscroll-behavior: contain; padding: 0.875rem; border-start-start-radius: 0.75rem; border-start-end-radius: 0.75rem; background: var(--color-surface); scroll-padding-block: 0.5rem; }
.filter-place .filter-row { grid-template-columns: minmax(0, 1fr) auto; }
.filter-place .filter-row > .menu-layer { grid-area: 1 / 1; }
.filter-place .filter-row > .tooltip-anchor { grid-area: 1 / 2; }
.filter-place .filter-values { grid-column: 1 / -1; }
.filter-place .filter-field { inline-size: auto; font-size: var(--font-size-sm); }
.filter-place .value-chip { background: var(--color-bg); box-shadow: inset 0 0 0 1px var(--color-border-strong); font-size: var(--font-size-sm); }
.filter-place .value-chip[data-new] { background: var(--color-selected); box-shadow: inset 0 0 0 1px var(--color-accent-text); }
.filter-place .filter-cards .menu { inline-size: 18rem; }
.filter-place .filter-failure { position: static; padding-inline: 0.875rem; }
.filter-place-foot { display: flex; align-items: center; justify-content: flex-end; gap: 0.5rem; margin-block-end: 0.5rem; padding: 0.75rem 0.875rem 0.875rem; border-block-start: 1px solid var(--color-border); border-end-start-radius: 0.75rem; border-end-end-radius: 0.75rem; background: var(--color-surface); }
.filter-place-foot > .btn { min-inline-size: 0; min-block-size: 2.25rem; padding-inline: 0.75rem; white-space: normal; }
.filter-place-foot > .btn-secondary { flex: none; }
.filter-place-list { flex: 1 0 0; min-block-size: max(9rem, min(3 * var(--row, 0px) + 7.5rem * var(--text-scale), 48%)); padding: 0 0.5rem 0.5rem; overflow: auto; }
@media (max-height: 43.7475rem) {
  .filter-place { display: block; scroll-padding-block: 0.5rem 4.75rem; }
  .filter-place-form > .filter-place-conditions { max-block-size: none; overflow: visible; }
  .filter-place-foot { position: sticky; z-index: 2; inset-block-end: 0; }
  .filter-place-list { min-block-size: 20rem; overflow: visible; }
}
.filter-place-list > :is(.preview-count, .preview-kinds, .filter-hint) { padding-inline: 0.75rem; }
.filter-place-list > .preview-list { margin-inline: 0; }
.filter-place .preview-row { grid-template-rows: auto auto auto; align-content: center; padding-block: 0; }
.filter-place .preview-face { grid-row: 1 / span 3; align-self: center; }
.filter-place .preview-from { grid-area: 1 / 2; }
.filter-place .preview-date { grid-area: 1 / 3; }
.filter-place .preview-subject { grid-area: 2 / 2; }
.filter-place [data-change="in"] { background: var(--color-selected); }
.filter-place .preview-badge { grid-area: 2 / 3; justify-self: end; padding: 0 0.375rem; border-radius: var(--radius-sm); font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); background: var(--color-current); color: var(--color-text); white-space: nowrap; }
.filter-place [data-change="in"] > .preview-badge { background: var(--color-accent); color: var(--color-on-accent); }
.filter-place .preview-row > .inbox-account { grid-area: 3 / 3; }
.filter-place .preview-why { grid-column: 2; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.preview-open { position: absolute; inset: 0; border-radius: inherit; }
.preview-open:focus-visible { outline-offset: -2px; }
.filter-place .btn.preview-refuse { z-index: 1; inset-block: auto 0.375rem; }
:root[data-density="compact"] .filter-place :is(.preview-why, .preview-face) { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); }
:root[data-density="compact"] .filter-place .preview-row { padding-inline-start: 0; }
:root[data-density="compact"] .filter-place .preview-row > .inbox-account { display: none; }
.dialog.folder-changes { align-content: start; }
.change-list { display: grid; }
.change-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 0 1rem; min-block-size: 3.25rem; padding: 0.5rem 0; border-block-end: 1px solid var(--color-border); }
.change-row:last-child { border-block-end: 0; }
.change-row:focus-visible { outline-offset: -2px; }
.change-what { overflow-wrap: anywhere; }
.change-row[data-undone="true"] .change-what { color: var(--color-text-muted); }
.change-when { grid-row: 2; font-size: var(--font-size-xs); color: var(--color-text-muted); }
.change-row > :is(.btn, .badge) { grid-area: 1 / 2 / 3 / 3; }
.change-said { padding: 0.625rem 0.75rem; border-radius: var(--radius-md); background: var(--color-surface); font-size: var(--font-size-sm); overflow-wrap: anywhere; }
.change-said[data-failed="true"] { background: var(--color-danger-soft); }
.change-end { font-size: var(--font-size-xs); }
@media (hover: none), (max-width: 39.9375rem) {
  .btn.preview-refuse { position: static; grid-column: 2 / -1; justify-self: start; margin-block-start: 0.375rem; min-block-size: 2.75rem; opacity: 1; }
}
@media (min-width: 60rem) {
  .dialog.folder-editor { grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr) 27.5rem; }
  .folder-editor-scroll { display: contents; }
  .folder-editor-filter { grid-area: 2 / 1; overflow: auto; }
  .folder-editor-preview { grid-area: 1 / 2 / 3 / 3; overflow: auto; }
  .folder-editor-preview > .preview-count { padding-inline-end: 2.5rem; }
  .folder-editor > .dialog-actions { grid-area: 3 / 1 / 4 / 3; }
  .filter-failure { grid-area: 2 / 1; align-self: end; }
}
@media (min-width: 80rem) {
  .dialog-backdrop:has(> .folder-editor) { padding-inline-start: 17.5rem; }
}
@media (max-width: 39.9375rem) {
  .dialog-backdrop:has(> .folder-editor) { background: var(--color-app); }
  .dialog.folder-editor { inline-size: 100%; block-size: 100%; max-block-size: none; padding: env(safe-area-inset-top) 0 0; border-radius: 0; background: var(--color-app); box-shadow: none; }
  .folder-editor > h2 { display: flex; align-items: center; min-block-size: 3.25rem; padding: 0.25rem 1rem 0.25rem 3.75rem; font-size: var(--font-size-lg); }
  .folder-editor > .dialog-body > .tooltip-anchor { inset-block-start: calc(env(safe-area-inset-top) + 0.25rem); inset-inline: 0.5rem auto; }
  .folder-editor-close { inline-size: 2.75rem; block-size: 2.75rem; }
  .folder-editor-filter, .folder-editor-preview { padding: 0 1rem 1rem; background: none; }
  .folder-editor > .dialog-actions { display: grid; grid-template-columns: minmax(0, 1fr); justify-content: stretch; gap: 0.5rem; padding: 0.5rem 1rem max(0.75rem, env(safe-area-inset-bottom)); background: var(--color-surface); text-align: center; }
  .folder-editor > .dialog-actions .preview-number b { font-size: inherit; }
  .folder-suggestions { margin-inline-start: 0; border: 0; border-radius: 1rem; background: var(--color-bg); }
  .filter-card { padding: 0.5rem 0.75rem; border: 0; border-radius: 1rem; background: var(--color-bg); }
  .filter-row { grid-template-columns: minmax(0, 1fr) auto; }
  .filter-row > .menu-layer { grid-area: 1 / 1; }
  .filter-row > .tooltip-anchor { grid-area: 1 / 2; }
  .filter-values { grid-column: 1 / -1; }
  .filter-field { inline-size: auto; min-block-size: 2.75rem; margin-inline-start: -0.5rem; }
  .btn-icon.filter-remove { inline-size: 2.75rem; block-size: 2.75rem; }
  :is(.filter-add, .value-chip, .value-input, .value-select) { min-block-size: 2.75rem; }
  .value-remove { inline-size: 2.75rem; block-size: 2.75rem; }
  .filter-and { padding-inline: 0; }
  .filter-card > .filter-adds { margin-inline-start: -0.5rem; }
  .folder-editor-past { padding: 0.75rem; border-radius: 1rem; background: var(--color-bg); }
  .folder-editor-preview > .preview-list { margin-inline: 0; border-radius: 1rem; background: var(--color-bg); }
  .preview-mark { border-color: var(--color-bg); }
  .filter-choice > .btn { min-block-size: 2.75rem; }
  .filter-failure { padding-inline: 1rem; }
  /* the keyboard leaves little: a value and why it was refused have it, the button still says the numbers */
  :root[data-room] .folder-editor > .dialog-actions > .preview-count { display: none; }
}
@media (max-width: 39.9375rem) and (max-height: 28rem) { .folder-editor > .dialog-actions > .preview-count { display: none; } }
`;
