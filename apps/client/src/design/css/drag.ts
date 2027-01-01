// SPDX-License-Identifier: AGPL-3.0-only
// While messages or folders are dragged (P26.08): the dragged rows, the targets, the card at the pointer and the line of a new place. Nothing here
// has a size of its own in the lists, so no row changes its place; a target is drawn 2 px inside its row or its item of the strip.
// P26.14: no text fades. What is no target takes the muted colour and keeps 4.5:1; the frame is what tells a target.
export const dragCss = `
[data-dragging] * { cursor: grabbing !important; user-select: none; -webkit-user-select: none; }
[data-dragging] iframe { pointer-events: none; }
[data-dragging] .tooltip { display: none; }
.inbox-item[data-dragged] > .inbox-row, .inbox-item[data-dragged] > .inbox-row :is(.inbox-date, mark) { color: var(--color-text-muted); }
.inbox-item[data-dragged] > .inbox-row { outline: 2px dashed var(--color-border-strong); outline-offset: -4px; }

[data-dragging="mail"] .workspace-sidebar :is(.wordmark, .account-row, .tree-item:not([data-drop="on"], [data-drop="over"]), .tree-item:not([data-drop="on"], [data-drop="over"]) > .tree-count) { color: var(--color-text-muted); }
[data-dragging="mail"] .strip-item:not([data-drop="on"], [data-drop="over"], [data-drop-more]) { color: var(--color-text-muted); }
[data-dragging="mail"] .folder-row :is(.folder-pin, .folder-more) { visibility: hidden; }
[data-dragging] :is(.tree-item, .strip-item):not([aria-current="page"], [data-drop]) { background: none; }
.tree-item:is([data-drop="on"], [data-drop="over"]) { position: relative; isolation: isolate; background: none !important; }
.tree-item:is([data-drop="on"], [data-drop="over"])::before { content: ""; position: absolute; inset: 0.125rem 0; z-index: -1; border-radius: 0.625rem; background: var(--color-bg); box-shadow: inset 0 0 0 1px var(--color-border-strong); }
.strip-item:is([data-drop="on"], [data-drop="over"]) { isolation: isolate; background: none; }
/* 2 px inside the item, so the frames of two neighbours are 4 px apart */
.strip-item:is([data-drop="on"], [data-drop="over"])::after { content: ""; position: absolute; inset: 0 2px; z-index: -1; border-radius: 0.5rem; background: var(--color-bg); box-shadow: inset 0 0 0 1px var(--color-border-strong); }
.tree-item[data-drop="over"]::before, .strip-item[data-drop="over"]::after, .drop-menu > [data-drop="over"] { background: var(--color-selected); box-shadow: inset 0 0 0 2px var(--color-accent-text); }
[data-drop="over"] { color: var(--color-accent-text); }
[data-drop="over"] :is(.tree-name, .menu-text) { font-weight: var(--font-weight-semibold); }
/* the bold name has the room of the pin, which is hidden */
.folder-row > .tree-item[data-drop="over"] { padding-inline-end: 0.75rem; }
.drop-menu > [data-drop="off"] { color: var(--color-text-muted); }
.drop-menu > .menu-item:not([data-drop="over"]) { background: none; }

.drag-card { position: fixed; inset-block-start: 0; inset-inline-start: 0; z-index: 60; display: flex; align-items: center; gap: 0.625rem; min-block-size: 2.75rem; max-inline-size: min(17.5rem, 100vw - 1rem); padding-block: 0.375rem; padding-inline: 0.5rem 1rem; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-raised); color: var(--color-text); box-shadow: var(--shadow-pop); pointer-events: none; }
.drag-card:not(:has(> .avatar)) { padding-inline: 1rem; }
.drag-card-text { display: grid; min-inline-size: 0; font-size: var(--font-size-sm); }
.drag-card-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--font-weight-semibold); }
[dir="rtl"] .drag-card-name:dir(ltr) { text-align: end; }
.drag-card-note { color: var(--color-text-muted); overflow-wrap: anywhere; }

/* The new place of a folder among the others. */
[data-sorted] > :is(.tree-item, .strip-item) { outline: 2px dashed var(--color-border-strong); outline-offset: -2px; color: var(--color-text-muted); }
.folder-row[data-line]::after { content: ""; position: absolute; inset-inline: 0.75rem; block-size: 2px; background: var(--color-accent-text); pointer-events: none; }
.folder-row[data-line="before"]::after { inset-block-start: -1px; }
.folder-row[data-line="after"]::after { inset-block-end: -1px; }
.strip-items > li[data-line]::before { content: ""; position: absolute; inset-block: 0.375rem; z-index: 1; inline-size: 2px; background: var(--color-accent-text); pointer-events: none; }
.strip-items > li[data-line="before"]::before { inset-inline-start: 0; }
.strip-items > li[data-line="after"]::before { inset-inline-end: 0; }
`;
