// SPDX-License-Identifier: AGPL-3.0-only
// The reader (P22.04): its bar with the menus.

/** A menu stands under its own button and never leaves the bar; its place among the controls is known by counting. */
const under = [2, 3, 4, 5, 6].map((n) => `.reader-bar :is(.mail-actions, .reader-tools) > .menu-layer:nth-child(${n + 1}) { --at: ${n}; }`).join('\n');

export const readerCss = `
.reader-bar { --bar-gap: 0.125rem; --bar-start: 1.25rem; position: relative; display: flex; align-items: center; flex: none; gap: var(--bar-gap); min-block-size: 3.75rem; padding-inline: var(--bar-start) 0.75rem; }
.reader-bar > :is(.mail-actions, .reader-tools) { position: static; display: flex; align-items: center; gap: var(--bar-gap); padding: 0; border: 0; }
.reader-bar :is(.mail-actions, .reader-tools) > .menu-layer { --at: 0; position: static; }
${under}
.reader-bar .menu-layer > .menu { inline-size: min(20rem, calc(100% - 1rem)); inset-block-start: calc(100% - 0.375rem); inset-inline-start: max(0.5rem, min(var(--bar-start) + var(--at) * (var(--density-control) + var(--bar-gap)), 100% - 20.5rem)); }
.reader-bar[data-size="phone"] .menu-layer > .menu { inset-inline: auto 0.5rem; }
:root[data-density="compact"] .reader-bar { min-block-size: 3rem; }
@media (max-width: 79.9375rem) { .reader-bar { --bar-gap: 0rem; --bar-start: 0.5rem; padding-inline-end: 0.5rem; } }
.workspace[data-layout="one"] .reader-bar { --bar-start: 0.25rem; min-block-size: 3.5rem; padding-inline: 0.25rem; }
`;
