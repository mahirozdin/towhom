// SPDX-License-Identifier: AGPL-3.0-only
// The reader (P22.04): its bar with the menus, the message, a conversation, and the pane without a message.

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

.reader-scroll { flex: 1 1 auto; min-block-size: 0; overflow: auto; }
.reader-scroll:focus-visible { outline-offset: -2px; }
.reader { max-inline-size: 45rem; margin-inline: auto; padding: 0.25rem 2rem 1.5rem; }
.reader > h2 { margin-block-end: 1.25rem; font-size: var(--font-size-2xl); line-height: 1.34; font-weight: var(--font-weight-semibold); letter-spacing: -0.02em; text-wrap: balance; overflow-wrap: anywhere; }
.reader > h2:focus-visible, .reader-panel:focus-visible { outline-offset: 0.25rem; }
.reader-actions { margin-block-end: 1rem; }
.reader-remote-only { max-inline-size: 45rem; margin-inline: auto; padding: 0.25rem 2rem 0.75rem; }
.reader > .reader-message, .reader-thread > li { border-block-start: 1px solid var(--color-border); }
.reader-collapsed { display: flex; align-items: center; gap: 0.75rem; inline-size: 100%; min-block-size: 3.25rem; }
.reader-collapsed > .avatar { margin-inline: 0.25rem; }
.reader-collapsed-sender { flex: 0 1 auto; min-inline-size: 3rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--font-weight-semibold); }
.reader-collapsed-snippet { flex: 1 1 0; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-muted); }
.reader-collapsed time, .reader-date { flex: none; font-size: var(--font-size-xs); color: var(--color-text-muted); white-space: nowrap; }
.reader-more-messages { inline-size: 100%; min-block-size: 2.5rem; color: var(--color-accent-text); font-weight: var(--font-weight-semibold); text-align: center; }
@media (hover: hover) { :is(.reader-collapsed, .reader-more-messages):hover { background: var(--color-hover); } }
:is(.reader-collapsed, .reader-more-messages):focus-visible { outline-offset: -2px; }
.reader-message { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; padding-block: 1rem; }
.reader-head { display: flex; align-items: flex-start; gap: 0.75rem; }
.reader-who { flex: 1; min-inline-size: 0; }
.reader-from { font-size: var(--font-size-md); overflow-wrap: anywhere; }
.reader-from b { font-weight: var(--font-weight-semibold); }
.reader-address, .reader-to { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.reader-to { display: flex; flex-wrap: wrap; gap: 0 0.75rem; overflow-wrap: anywhere; }
.reader-account { display: inline-flex; align-items: center; gap: 0.375rem; }
.reader-date { margin-block-start: 0.1875rem; }
.reader-head > .menu-layer { margin-block-start: -0.5rem; margin-inline-end: -0.5rem; }
.reader-skeleton { gap: 0.75rem; padding-block: 0.5rem; }
/* The sender's design is not inverted: HTML mail stands on white in both themes. The wrapper has the corners. */
.reader-body { overflow: hidden; }
.reader-body[data-kind="html"] { position: relative; border-radius: var(--radius-md); }
.reader-body[data-kind="html"]::after { content: ""; position: absolute; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 1px var(--frame-line); pointer-events: none; }
.reader-body[data-kind="html"] > .reader-frame { background: #FFFFFF; color-scheme: light; }
.reader-frame { display: block; inline-size: 100%; border: 0; }
.reader-quoted { display: grid; justify-items: start; gap: 1rem; }
.reader-quoted > .reader-body { inline-size: 100%; }
.reader-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; padding: 0.875rem 1rem; border-radius: var(--radius-md); background: var(--color-surface); font-size: var(--font-size-sm); }
.reader-source { padding: 0.75rem; border-radius: var(--radius-sm); background: var(--color-bg); }
.reader-headers-title { font-weight: var(--font-weight-semibold); }
.reader-headers { max-block-size: 40dvh; overflow: auto; font-size: var(--font-size-xs); }
.reader-header { display: grid; grid-template-columns: minmax(6rem, 30%) minmax(0, 1fr); gap: 0 0.5rem; overflow-wrap: anywhere; }
.reader-header dt { color: var(--color-text-muted); }
.reader-answer { flex: none; padding: 0.5rem 1.25rem; }
.reply-actions { display: flex; flex: none; flex-wrap: wrap; justify-content: center; gap: 0.5rem; padding: 0.75rem 1.25rem; border-block-start: 1px solid var(--color-border); }
.mail-detail > .pane-empty { display: grid; flex: 1; align-content: center; justify-items: center; gap: 0.5rem; padding: 2rem; text-align: center; }
.mail-detail > .pane-empty > .icon { inline-size: 2rem; block-size: 2rem; margin-block-end: 0.25rem; }
.mail-detail > .pane-empty > h2 { font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); color: var(--color-text); }
.mail-detail > .pane-empty > p { font-size: var(--font-size-sm); }
@media (pointer: coarse) { .mail-detail > .pane-empty > p { display: none; } }
@media (max-width: 79.9375rem) { :is(.reader, .reader-remote-only) { padding-inline: 1.25rem; } }
.workspace[data-layout="one"] .reader > h2 { margin-block-end: 1rem; font-size: calc(1.375rem * var(--text-scale)); line-height: 1.28; }
.workspace[data-layout="one"] .reader-collapsed-snippet { visibility: hidden; }
.workspace[data-layout="one"] .reader-from .reader-address { display: block; }
.workspace[data-layout="one"] .reply-actions { gap: 0.375rem; padding: 0.5rem 0.5rem max(0.5rem, env(safe-area-inset-bottom)); }
.workspace[data-layout="one"] .reply-actions .btn { flex: 1 1 auto; padding-inline: 0.5rem; }
`;
