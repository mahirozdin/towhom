// SPDX-License-Identifier: AGPL-3.0-only
// The search in place of the list head, its filters and what its results cover (P22.03).
export const searchCss = `
.mail-search { flex: none; display: grid; gap: 0.625rem; padding: 0.625rem 0.75rem 0.75rem; border-block-end: 1px solid var(--color-border); }
.mail-search-row { display: flex; align-items: center; gap: 0.25rem; }
.search-input { position: relative; flex: 1; min-inline-size: 0; }
.search-input > .icon { position: absolute; inset-inline-start: 0.75rem; inset-block-start: calc(50% - 0.5625rem); color: var(--color-text-muted); pointer-events: none; }
.search-input > .input { padding-inline: 2.5rem; }
.search-input > .input::-webkit-search-cancel-button { display: none; }
.search-input > .tooltip-anchor { position: absolute; inset-block: 0; inset-inline-end: 0.25rem; align-items: center; }
.search-input > .tooltip-anchor > .btn-icon { inline-size: 2rem; block-size: 2rem; }
.mail-search-chips { display: flex; flex-wrap: wrap; gap: 0.375rem; }
.filter-chip { display: inline-flex; align-items: center; gap: 0.25rem; min-block-size: 2rem; padding: 0 0.625rem; border: 1px solid var(--color-border-strong); border-radius: 1rem; font-size: var(--font-size-sm); white-space: nowrap; }
.filter-chip:hover { background: var(--color-hover); }
.filter-chip[aria-pressed="true"] { border-color: var(--color-accent-text); background: var(--color-selected); color: var(--color-accent-text); font-weight: var(--font-weight-semibold); }
.mail-search-filters { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(9rem, 100%), 1fr)); gap: 0.75rem; }
.mail-search-filters > :is(legend, .mail-search-done) { grid-column: 1 / -1; }
.mail-search-filters .check-row { align-items: center; min-block-size: 2rem; }
.mail-search-error { font-size: var(--font-size-sm); color: var(--color-danger); }
.mail-search-coverage { flex: none; display: grid; gap: 0.25rem; padding: 0.625rem 1.25rem 0.375rem; font-size: var(--font-size-xs); color: var(--color-text-muted); }
.mail-search-coverage > .coverage-line { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.5rem; }
.mail-search-coverage p { overflow-wrap: anywhere; }
.mail-search-coverage .btn-link { font-size: inherit; font-weight: var(--font-weight-regular); }
.search-more { flex: none; padding: 0.5rem 1.25rem; }
`;
