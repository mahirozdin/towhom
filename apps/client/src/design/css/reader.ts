// SPDX-License-Identifier: AGPL-3.0-only
// The reader (P22.04): its bar with the menus, the message, a conversation, the pane without a message,
// files and their preview.

/** A menu stands under its own button and never leaves the bar; its place among the controls is known by counting. */
const under = [1, 2, 3, 4, 5, 6].map((n) => `.reader-bar :is(.mail-actions, .reader-tools) > .menu-layer:nth-child(${n + 1}) { --at: ${n}; }`).join('\n');

export const readerCss = `
.reader-bar { --bar-gap: 0.125rem; --bar-start: 1.25rem; position: relative; display: flex; align-items: center; flex: none; gap: var(--bar-gap); min-block-size: 3.75rem; padding-inline: var(--bar-start) 0.75rem; }
.reader-bar > :is(.mail-actions, .reader-tools) { position: static; display: flex; align-items: center; gap: var(--bar-gap); padding: 0; border: 0; }
.reader-bar :is(.mail-actions, .reader-tools) > .menu-layer { --at: 0; position: static; }
${under}
@media (min-width: 40rem) { .reader-bar .menu-layer > .menu { inline-size: min(20rem, calc(100% - 1rem)); inset-block-start: calc(100% - 0.375rem); inset-inline-start: max(0.5rem, min(var(--bar-start) + var(--at) * (var(--density-control) + var(--bar-gap)), 100% - 20.5rem)); } }
:root[data-density="compact"] .reader-bar { min-block-size: 3rem; }
@media (max-width: 79.9375rem) { .reader-bar { --bar-gap: 0rem; --bar-start: 0.5rem; padding-inline-end: 0.5rem; } }
.workspace[data-layout="one"] .reader-bar { --bar-start: 0.25rem; min-block-size: 3.5rem; padding-inline: 0.25rem; }

.reader-scroll { flex: 1 1 auto; min-block-size: 0; overflow: auto; }
.reader-scroll:focus-visible { outline-offset: -2px; }
/* reached with J, K or O: the row beside it shows where the user is (P22.47) */
.reader-scroll[data-quiet]:focus-visible { outline: none; }
.reader { max-inline-size: 45rem; margin-inline: auto; padding: 0.25rem 2rem 1.5rem; }
.reader > h2 { margin-block-end: 1.25rem; font-size: var(--font-size-2xl); line-height: 1.34; font-weight: var(--font-weight-semibold); letter-spacing: -0.02em; text-wrap: balance; overflow-wrap: anywhere; }
/* the subject stands at the upper edge of a box that scrolls: a frame around it would be cut */
.reader > h2:focus-visible { outline-offset: -2px; }
.reader-panel:focus-visible { outline-offset: 0.25rem; }
.reader-actions { margin-block-end: 1rem; }
.reader-remote-only { max-inline-size: 45rem; margin-inline: auto; padding: 0.25rem 2rem 0.75rem; }
.reader > .reader-message, .reader-thread > li { border-block-start: 1px solid var(--color-border); }
.reader-collapsed { display: flex; align-items: center; gap: 0.75rem; inline-size: 100%; min-block-size: 3.25rem; }
.reader-collapsed > .avatar { margin-inline: 0.25rem; }
.reader-collapsed-sender { flex: 0 1 auto; min-inline-size: 3rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: var(--font-weight-semibold); }
.reader-collapsed-snippet { flex: 1 1 0; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-muted); }
.reader-collapsed time, .reader-date { flex: none; font-size: var(--font-size-xs); color: var(--color-text-muted); white-space: nowrap; }
.reader-unread { flex: none; inline-size: 0.5rem; block-size: 0.5rem; margin-inline-end: -0.25rem; border-radius: 50%; background: var(--color-accent-text); }
.reader-collapsed[data-unread="true"] :is(.reader-collapsed-snippet, time) { font-weight: var(--font-weight-semibold); }
.reader-collapsed[data-unread="true"] .reader-collapsed-snippet { color: inherit; }
.reader-collapsed[data-unread="true"] time { color: var(--color-accent-text); }
.reader-more-messages { inline-size: 100%; min-block-size: 2.5rem; color: var(--color-accent-text); font-weight: var(--font-weight-semibold); text-align: center; }
@media (hover: hover) { :is(.reader-collapsed, .reader-more-messages):hover { background: var(--color-hover); } }
:is(.reader-collapsed, .reader-more-messages):focus-visible { outline-offset: -2px; }
.reader-message:focus-visible { outline-offset: 0.25rem; }
.reader-message { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; padding-block: 1rem; }
.reader-head { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0.25rem 0.75rem; }
.reader-who { flex: 1 1 8rem; min-inline-size: 0; }
.reader-from { font-size: var(--font-size-md); overflow-wrap: anywhere; }
.reader-from b { font-weight: var(--font-weight-semibold); }
.reader-address, .reader-to { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.reader-to { display: flex; flex-wrap: wrap; gap: 0 0.75rem; overflow-wrap: anywhere; }
.reader-account { display: inline-flex; align-items: center; gap: 0.375rem; }
.reader-date { margin-block-start: 0.1875rem; }
.reader-own { display: inline-flex; margin-block-start: -0.5rem; margin-inline-end: -0.5rem; }
.reader-skeleton { gap: 0.75rem; padding-block: 0.5rem; }
/* The sender's design is not inverted: HTML mail stands on white in both themes. The wrapper has the corners. */
/* no anchor for the browser: when the frame takes a new height, the place in the message is the distance from its top (P22.31) */
.reader-body { overflow: hidden; overflow-anchor: none; }
.reader-body[data-kind="html"] { position: relative; border-radius: var(--radius-md); }
.reader-body[data-kind="html"]::after { content: ""; position: absolute; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 1px var(--frame-line); pointer-events: none; }
.reader-body[data-kind="html"] > .reader-frame { background: #FFFFFF; color-scheme: light; }
.reader-frame { inline-size: 100%; border: 0; }
:is(.reader-body, .reader-source) > .reader-frame { display: block; }
.reader-quoted { display: grid; justify-items: start; gap: 1rem; }
.reader-quoted > .btn { max-inline-size: 100%; white-space: normal; }
.reader-quoted > .reader-body { inline-size: 100%; }
.reader-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; padding: 0.875rem 1rem; border-radius: var(--radius-md); background: var(--color-surface); font-size: var(--font-size-sm); }
.reader-source { padding: 0.75rem; border-radius: var(--radius-sm); background: var(--color-bg); }
.reader-headers-title { font-weight: var(--font-weight-semibold); }
.reader-headers { max-block-size: 40dvh; overflow: auto; font-size: var(--font-size-xs); }
.reader-header { display: grid; grid-template-columns: minmax(6rem, 30%) minmax(0, 1fr); gap: 0 0.5rem; overflow-wrap: anywhere; }
.reader-header dt { color: var(--color-text-muted); }
.reader-answer { flex: none; padding: 0.5rem 1.25rem; }
.reply-actions { display: flex; flex: none; flex-wrap: wrap; justify-content: center; gap: 0.5rem; padding: 0.75rem 1.25rem; border-block-start: 1px solid var(--color-border); }
@media (pointer: coarse) { .mail-detail .pane-empty > p { display: none; } }
@media (max-width: 79.9375rem) { :is(.reader, .reader-remote-only) { padding-inline: 1.25rem; } }
.workspace[data-layout="one"] .reader > h2 { margin-block-end: 1rem; font-size: calc(1.375rem * var(--text-scale)); line-height: 1.28; }
.workspace[data-layout="one"] .reader-collapsed-snippet { visibility: hidden; }
.workspace[data-layout="one"] .reader-from .reader-address { display: block; }
/* this line lies under the buttons of the message, not beside them: an ordinary address stays whole (P22.46) */
.workspace[data-layout="one"] .reader-head:has(> .reader-own) .reader-from:has(.reader-address) + .reader-to { margin-inline-end: -3rem; }
.workspace[data-layout="one"] .reader-head:has(> .reader-own > :nth-child(2)) .reader-from:has(.reader-address) + .reader-to { margin-inline-end: -6rem; }
/* under the addresses, in line with them: beside them it breaks an ordinary address (P22.20) */
.workspace[data-layout="one"] .reader-date { order: 1; flex: 1 1 100%; margin-block: 0; margin-inline-start: 3rem; }
@media (max-width: 47.9375rem) {
  .workspace[data-layout="two"] .reader-from .reader-address { display: block; }
  .workspace[data-layout="two"] .reader-date { order: 1; flex: 1 1 100%; margin-block: 0; margin-inline-start: 3rem; }
}
.workspace[data-layout="one"] .reply-actions { gap: 0.375rem; padding: 0.5rem 0.5rem max(0.5rem, env(safe-area-inset-bottom)); }
.workspace[data-layout="one"] .reply-actions .btn { flex: 1 1 auto; padding-inline: 0.5rem; }

.attachments-title { margin-block-end: 0.5rem; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
.attachment-list { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(15.5rem, 100%), 1fr)); gap: 0.5rem; }
.attachment { display: flex; flex-wrap: wrap; align-items: center; min-inline-size: 0; border-radius: var(--radius-md); background: var(--color-surface); }
.attachment-open { display: flex; flex: 1; align-items: center; gap: 0.75rem; min-inline-size: 0; min-block-size: 3.25rem; padding: 0.5rem 0.375rem 0.5rem 0.875rem; border-radius: var(--radius-md); }
.attachment-open > .icon { color: var(--color-text-muted); }
.attachment > .tooltip-anchor { margin-inline-end: 0.375rem; }
@media (hover: hover) { .attachment-open:hover { background: var(--color-current); } }
.attachment-dialog { display: contents; }
.attachment-text { display: grid; flex: 1; min-inline-size: 0; }
.attachment-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
:is(.attachment-meta, .attachment-context, .attachment-status) { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.attachment-meta[data-tone="danger"], .attachment-status[role="alert"] { color: var(--color-danger); }
.attachment > :is(.attachment-context, .attachment-status, .btn-link) { flex: 1 1 100%; padding: 0 0.875rem 0.5rem; overflow-wrap: anywhere; }
.file-preview { display: flex; flex-direction: column; inline-size: min(60rem, 100%); block-size: min(46rem, 100%); overflow: hidden; border-radius: 1.25rem; background: var(--color-surface-raised); color: var(--color-text); box-shadow: var(--shadow-pop); animation: rise var(--motion-base) var(--easing-standard); }
.file-preview > header { display: flex; align-items: center; flex: none; gap: 0.25rem; min-block-size: 4rem; padding-inline: 1.25rem 0.75rem; border-block-end: 1px solid var(--color-border); }
.file-preview > header > .icon { color: var(--color-text-muted); }
.file-preview-name { flex: 1; min-inline-size: 0; padding: 0.5rem; }
.file-preview h2 { font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); overflow-wrap: anywhere; }
.file-preview h2:focus-visible { outline: none; }
.file-preview header p, .file-preview-at { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.file-preview-at { white-space: nowrap; }
.file-preview header > .btn { margin-inline-start: 0.5rem; }
.file-preview-status { flex: none; padding: 0.5rem 1.25rem; border-block-end: 1px solid var(--color-border); font-size: var(--font-size-sm); }
.file-preview-status[role="alert"] { color: var(--color-danger); }
.file-preview-body { display: grid; flex: 1; align-content: safe center; min-block-size: 0; overflow: auto; background: var(--color-surface); }
.file-preview-body:focus-visible { outline-offset: -2px; }
.file-preview-page { margin: 1.5rem; padding: 1rem; border-radius: var(--radius-md); background: var(--color-bg); }
.file-preview-page[data-kind="image"] { background: #FFFFFF; }
.attachment-preview { display: block; inline-size: 100%; border: 0; }
.file-preview-page[data-kind="image"] > .attachment-preview { color-scheme: light; }
.file-preview-page[data-kind="text"] { align-self: start; }
.file-preview-none { display: grid; justify-items: center; gap: 0.5rem; padding: 2rem 1.5rem; text-align: center; }
.file-preview-none > .icon { inline-size: 2rem; block-size: 2rem; color: var(--color-text-muted); }
.file-preview-none > h3 { font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); }
.file-preview-none > p { max-inline-size: 26rem; color: var(--color-text-muted); }
.file-preview-none > div { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.5rem; margin-block-start: 0.5rem; }
@media (max-width: 39.9375rem) {
  .file-preview > header { flex-wrap: wrap; padding: 0.25rem 0.5rem 0.5rem 1rem; }
  .file-preview > header > .icon { display: none; }
  .file-preview-name { order: -2; flex: 1 1 calc(100% - 4rem); padding: 0.25rem 0; }
  .file-preview > header > .file-preview-close { order: -1; }
  .file-preview header > .btn { margin-inline-start: auto; }
}
`;
