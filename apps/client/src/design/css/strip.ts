// SPDX-License-Identifier: AGPL-3.0-only
// The strip with Primary and the pinned folders over list and reader (P26.03), and its one scrolling row on a phone.
export const stripCss = `
.folder-strip { position: relative; display: flex; grid-row: 1; grid-column: -3 / -1; min-inline-size: 0; min-block-size: 2.75rem; padding-inline: 0.8125rem 0.5rem; border-block-end: 1px solid var(--color-border); background: var(--color-bg); }
.workspace[data-layout="three"] > .folder-strip { border-start-start-radius: var(--radius-lg); border-start-end-radius: var(--radius-lg); }
.workspace[data-layout="three"] > .folder-strip ~ :is(.mail-list, .mail-detail) { border-start-start-radius: 0; border-start-end-radius: 0; }
/* clipped sideways only, for a name wider than everything there is */
.strip-items { display: flex; flex: 1 1 0; min-inline-size: 0; overflow: clip visible; }
.strip-items > li { position: relative; display: flex; flex: 0 1 auto; align-items: center; min-inline-size: 0; }
.strip-items[data-measuring] > li { flex: none; }
.strip-item { position: relative; display: flex; align-items: center; gap: 0.375rem; min-inline-size: 0; min-block-size: 2rem; padding-inline: 0.4375rem; border-radius: 0.5rem; font-size: var(--font-size-sm); font-weight: var(--font-weight-medium); white-space: nowrap; }
.strip-item::before { content: ""; position: absolute; inset: -0.375rem 0; }
.strip-item:is(:hover, [aria-expanded="true"]) { background: var(--color-current); }
.strip-item:focus-visible { outline-offset: -2px; }
.strip-item > .icon, .strip-item > .folder-ink > .icon { flex: none; inline-size: 1rem; block-size: 1rem; }
.strip-item > .icon { color: var(--color-text-muted); }
.strip-name { min-inline-size: 0; overflow: clip visible; text-overflow: ellipsis; }
/* the bold name takes its room from the start: opening a folder moves no other item */
.strip-name::after { content: attr(data-bold); content: attr(data-bold) / ""; display: block; block-size: 0; overflow: hidden; visibility: hidden; font-weight: var(--font-weight-semibold); }
.strip-count { flex: none; font-size: var(--font-size-xs); font-variant-numeric: tabular-nums; color: var(--color-text-muted); }
.strip-item[aria-current="page"] { font-weight: var(--font-weight-semibold); }
.strip-item[aria-current="page"] > :is(.icon, .folder-ink) { color: var(--color-accent-text); }
.strip-item[aria-current="page"] > .strip-count { font-weight: var(--font-weight-medium); color: var(--color-text); }
.strip-items > li:has(> [aria-current="page"])::after { content: ""; position: absolute; inset: auto 0.4375rem 0; block-size: 2px; background: var(--color-accent-text); }
/* the menu of an item, under its start or its end: outside the row, which clips */
.strip-menu { position: absolute; inset-block: 0; inline-size: 0; }
.strip-items > li:not(:first-child) > .strip-item { -webkit-touch-callout: none; user-select: none; }
.strip-more { flex: none; align-items: center; }
.strip-more > .strip-item { font-variant-numeric: tabular-nums; }
.strip-more > .strip-item > .icon { inline-size: 0.875rem; block-size: 0.875rem; }
.strip-more > .menu { min-inline-size: 14rem; }
/* its room is always there, so that the strip does not change with it */
.strip-dot { flex: none; inline-size: 0.375rem; block-size: 0.375rem; border-radius: 50%; }
[data-unread] > .strip-dot { background: var(--color-accent-text); }
.folder-strip[data-phone] { grid-column: 1 / -1; padding-inline: 0; }
.folder-strip[data-phone] > .strip-items { overflow: auto hidden; padding-inline-end: 0.8125rem; scrollbar-width: none; }
.folder-strip[data-phone] > .strip-items::-webkit-scrollbar { display: none; }
.folder-strip[data-phone] > .strip-items > li { flex: none; }
.folder-strip[data-phone] .strip-item { min-block-size: 2.75rem; }
.folder-strip[data-phone] .strip-item::before { inset: 0; }
.folder-strip[data-phone] > .strip-items > li:first-child { position: sticky; inset-inline-start: 0; z-index: 1; margin-inline-end: 0.4375rem; padding-inline: 0.8125rem 0.4375rem; border-inline-end: 1px solid var(--color-border); background: var(--color-bg); }
.folder-strip[data-phone] > .strip-items > li:first-child::after { inset-inline: 1.25rem 0.875rem; }
`;
