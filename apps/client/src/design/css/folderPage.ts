// SPDX-License-Identifier: AGPL-3.0-only
// A folder's page in the list pane (P25.09; measures in docs/development/folders/p25-folders-and-filters.md): the icon at its title,
// the line of its filter, the scanned part, and what its rows say of other folders. The editor in the place of the list is in
// css/folders.ts, which comes with it.
export const folderPageCss = `
.folder-page-ink { margin-inline-end: 0.25rem; }
.folder-page-ink > .icon { inline-size: 1.25rem; block-size: 1.25rem; }
.folder-filter { flex: none; min-inline-size: 0; padding: 0 0.75rem 0.5rem; }
.folder-filter[data-editing="true"] { display: flex; flex: 1 1 auto; min-block-size: 0; padding: 0; }
.filter-slot { display: flex; flex: 1 1 auto; min-inline-size: 0; min-block-size: 0; }
.part-opening:focus-visible { outline: none; }
.part-opening-place { display: grid; flex: 1; align-content: start; justify-items: start; gap: 0.75rem; min-inline-size: 0; padding: 0.875rem 1.25rem; }
.filter-line { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.75rem; inline-size: 100%; min-block-size: 2.25rem; padding: 0.5rem 0.625rem; border-radius: 0.625rem; background: var(--color-surface); font-size: var(--font-size-sm); text-align: start; }
button.filter-line:hover { background: var(--color-current); }
.filter-line[data-tone="warning"] { gap: 0.75rem; background: var(--color-warning-soft); }
.filter-line[data-tone="warning"] > .icon { align-self: flex-start; color: var(--color-warning); }
.filter-line > .btn { min-block-size: 2rem; padding-inline: 0.75rem; font-size: var(--font-size-sm); white-space: normal; }
.filter-line-text { position: relative; display: grid; flex: 1 1 14rem; gap: 0.125rem; min-inline-size: 0; overflow-wrap: anywhere; }
.filter-line-text > small { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.filter-line-sentence { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
.filter-line-sentence b { font-weight: var(--font-weight-semibold); white-space: nowrap; }
.filter-line-sentence b[data-cut] { display: inline-block; max-inline-size: 100%; overflow: hidden; text-overflow: ellipsis; vertical-align: bottom; }
.filter-line-measure { position: absolute; inset-block-start: 0; inset-inline-start: 0; display: block; inline-size: 100%; block-size: 0; visibility: hidden; }
.filter-line-count { font-variant-numeric: tabular-nums; }
.filter-line-edit { flex: none; max-inline-size: 45%; font-weight: var(--font-weight-semibold); color: var(--color-accent-text); }
.folder-scan { padding: 0.375rem 0.625rem 0; font-size: var(--font-size-xs); color: var(--color-text-muted); overflow-wrap: anywhere; }
${[1, 2, 3, 4, 5, 6].map((n) => `.folder-empty[data-ink="${n}"] > .icon { color: var(--account-${n}); }`).join('\n')}
.inbox-third { grid-area: 3 / 2; display: flex; flex-wrap: wrap; gap: 0 0.5rem; min-inline-size: 0; block-size: calc(1.125rem * var(--text-scale)); overflow: hidden; }
.inbox-third > .inbox-snippet { flex: 1 1 6rem; min-inline-size: 0; }
.inbox-folders { display: inline-flex; flex: 0 1 auto; min-inline-size: 0; max-inline-size: 100%; overflow: hidden; font-size: var(--font-size-xs); line-height: calc(1.125rem * var(--text-scale)); color: var(--color-text); white-space: pre; }
.inbox-folders > span { flex: 0 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
.inbox-folders > .inbox-folder { flex-shrink: 100; min-inline-size: 1.5rem; }
.inbox-meta > .inbox-folders { display: inline-flex; max-inline-size: 11rem; }
.inbox-meta > .inbox-tag { align-items: center; gap: 0.25rem; min-inline-size: 0; max-inline-size: 9rem; white-space: pre; }
.inbox-tag .icon { inline-size: 1rem; block-size: 1rem; }
.inbox-tag-name { flex: 0 1 auto; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }
@media (max-width: 39.9375rem) {
  .filter-line, .filter-line > .btn { min-block-size: 2.75rem; }
}
`;
