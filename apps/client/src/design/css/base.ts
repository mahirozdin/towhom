// SPDX-License-Identifier: AGPL-3.0-only
// Base rules and controls of design direction B (docs/development/live-mvp/p22-design.md): the classes the control
// components (src/design/controls) and plain buttons, fields and checkboxes use. The element reset has no weight, so any
// class wins over it.
export const baseCss = `
*, ::before, ::after { box-sizing: border-box; }
html { block-size: 100%; background: var(--color-app); }
:where(h1, h2, h3, h4, p, ul, ol, dl, dd, figure, fieldset) { margin: 0; padding: 0; border: 0; }
:where(h1, h2, h3, h4) { font-size: inherit; font-weight: inherit; }
:where(legend) { padding: 0; }
:where(ul, ol) { list-style: none; }
:where(button, input, select, textarea) { font: inherit; color: inherit; }
:where(button) { background: none; border: 0; padding: 0; text-align: start; cursor: pointer; }
:where(a) { color: var(--color-accent-text); text-underline-offset: 2px; }
:where(button, a, input) { transition-property: background-color, border-color, color; transition-duration: var(--motion-fast); transition-timing-function: var(--easing-standard); }
[hidden] { display: none !important; }
.visually-hidden { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.spacer { flex: 1 1 auto; }
.muted { color: var(--color-text-muted); }
.icon { inline-size: 1.125rem; block-size: 1.125rem; flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
.icon-sm { inline-size: 0.875rem; block-size: 0.875rem; }
.icon-filled { fill: currentColor; }
[dir="rtl"] .icon-dir { transform: scaleX(-1); }
.spin { animation: spin 900ms linear infinite; }
@keyframes spin { to { transform: rotate(1turn); } }
@keyframes rise { from { opacity: 0; transform: translateY(8px); } }
@media (prefers-reduced-motion: reduce) { :root:not([data-motion="full"]) :is(*, ::before) { animation: none !important; } }
:root[data-motion="reduced"] :is(*, ::before) { animation: none !important; }
kbd { display: inline-block; min-inline-size: 1.375rem; padding: 0 0.3125rem; border: 1px solid var(--color-border); border-radius: 0.3125rem; background: var(--color-surface-raised); color: var(--color-text-muted); font: var(--font-weight-medium) var(--font-size-xs)/1.6 var(--font-sans); text-align: center; white-space: nowrap; }

.btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2); min-block-size: var(--density-control); padding: 0 var(--space-3); border: 1px solid transparent; border-radius: var(--radius-md); font-weight: var(--font-weight-semibold); white-space: nowrap; text-decoration: none; }
.btn-primary { background: var(--color-accent); color: var(--color-on-accent); }
.btn-primary:is(:hover, .hover) { background: var(--color-accent-hover); }
.btn-secondary { background: var(--color-surface-raised); border-color: var(--color-border-strong); color: var(--color-text); }
.btn-quiet { padding: 0 var(--space-2); color: var(--color-text); }
.btn-link { min-block-size: 0; white-space: normal; padding: 0; color: var(--color-accent-text); text-decoration: underline; text-underline-offset: 2px; border-radius: 0.25rem; }
.btn-danger { background: var(--color-surface-raised); border-color: var(--color-danger); color: var(--color-danger); }
:is(.btn-secondary, .btn-quiet, .btn-icon, .btn-danger):is(:hover, .hover) { background: var(--color-current); }
.btn:is(:disabled, [aria-disabled="true"]) { background: var(--color-current); border-color: transparent; color: var(--color-text-muted); cursor: default; }
.btn-link:disabled { background: none; }
.btn-block { inline-size: 100%; }
.btn-icon { display: inline-grid; place-items: center; inline-size: var(--density-control); block-size: var(--density-control); flex: none; border-radius: var(--radius-md); color: var(--color-text-muted); }
.btn-icon:is(:hover, .hover, [aria-pressed="true"]) { color: var(--color-text); }
.btn-icon[aria-pressed="true"] .icon { fill: var(--color-star); stroke: var(--color-star); }
.btn[aria-busy="true"] { opacity: 0.7; cursor: progress; }
.btn-icon:is(:disabled, [aria-disabled="true"]:not([aria-busy])) { background: none; color: var(--color-text-muted); opacity: 0.5; cursor: default; }
.btn-split { display: inline-flex; }
.btn-split > :first-child { border-start-end-radius: 0; border-end-end-radius: 0; }
.btn-split > :last-child { padding: 0 var(--space-2); border-start-start-radius: 0; border-end-start-radius: 0; margin-inline-start: 1px; }

.field { display: grid; align-content: start; gap: 0.375rem; }
.field > label:not(.check-row), .field-legend { font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
.input { inline-size: 100%; min-inline-size: 0; min-block-size: var(--density-control); padding: 0 0.75rem; border: 1px solid var(--color-border-strong); border-radius: var(--radius-md); background: var(--color-bg); }
.input::placeholder { color: var(--color-text-muted); opacity: 1; }
textarea.input { padding-block: 0.625rem; resize: vertical; }
.input:focus-visible { outline-offset: -1px; border-color: var(--color-focus-ring); }
.input[aria-invalid="true"] { border-color: var(--color-danger); }
.input:disabled, .input[readonly] { background: var(--color-surface); color: var(--color-text-muted); }
select.input { appearance: none; padding-inline-end: 2.25rem; background: var(--color-bg) var(--chevron) right 0.75rem center / 1rem no-repeat; text-overflow: ellipsis; }
[dir="rtl"] select.input { background-position: left 0.75rem center; }
.input-with-button { display: flex; gap: var(--space-2); }
.field-hint { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.field-error { display: flex; scroll-margin-block: 1rem; gap: 0.375rem; font-size: var(--font-size-sm); color: var(--color-danger); }
.field-error .icon { inline-size: 1rem; block-size: 1rem; margin-block-start: 1px; }
.checkbox, .radio { appearance: none; inline-size: 1.25rem; block-size: 1.25rem; flex: none; margin: 0; border: 1.5px solid var(--color-border-strong); border-radius: var(--radius-sm); background: var(--color-bg); cursor: pointer; }
.checkbox:checked { border-color: var(--color-accent); background: var(--color-accent) var(--check) center / 0.875rem no-repeat; }
.radio { border-radius: 50%; }
.radio:checked { border: 0.375rem solid var(--color-accent); }
.switch { appearance: none; position: relative; inline-size: 2.75rem; block-size: 1.5rem; flex: none; margin: 0; border-radius: 1rem; background: var(--color-border-strong); cursor: pointer; }
.switch::before { content: ""; position: absolute; inset-block-start: 0.1875rem; inset-inline-start: 0.1875rem; inline-size: 1.125rem; block-size: 1.125rem; border-radius: 50%; background: var(--color-bg); transition: transform var(--motion-base) var(--easing-standard); }
.switch:checked { background: var(--color-accent); }
.switch:checked::before { transform: translateX(1.25rem); background: var(--color-on-accent); }
[dir="rtl"] .switch:checked::before { transform: translateX(-1.25rem); }
:is(.checkbox, .radio, .switch):is(:disabled, [aria-disabled="true"]) { opacity: 0.5; cursor: default; }
.check-row { display: flex; gap: 0.75rem; align-items: flex-start; }
.check-row > span { display: grid; }
@media (max-width: 39.9375rem) {
  .check-row { min-block-size: 2.75rem; }
  /* a link keeps its place in the text; the finger meets it on 44 px */
  .btn-link { position: relative; }
  .btn-link::after { content: ""; position: absolute; inset-inline: 0; inset-block: min(0px, (100% - 2.75rem) / 2); }
  label.check-row { align-items: center; }
  .check-row > .checkbox { position: relative; }
  .check-row > .checkbox::after { content: ""; position: absolute; inset: -0.875rem; }
}

.notice { display: flex; align-items: flex-start; gap: 0.75rem; padding: 0.75rem 1rem; border-radius: var(--radius-md); background: var(--color-surface); font-size: var(--font-size-sm); }
.notice > .icon { margin-block-start: 1px; color: var(--color-text-muted); }
.notice > div { flex: 1; min-inline-size: 0; overflow-wrap: anywhere; }
.notice > .btn-link { max-inline-size: 45%; }
.notice b { font-weight: var(--font-weight-semibold); }
.notice[data-tone="warning"] { background: var(--color-warning-soft); }
.notice[data-tone="warning"] > .icon { color: var(--color-warning); }
.notice[data-tone="danger"] { background: var(--color-danger-soft); }
.notice[data-tone="danger"] > .icon { color: var(--color-danger); }
.notice .btn { min-block-size: 2rem; margin-block: -0.375rem; }
.notice > .btn { align-self: center; }
.badge { display: inline-flex; align-items: center; gap: 0.25rem; min-block-size: 1.375rem; padding: 0 0.5rem; border-radius: var(--radius-sm); background: var(--color-current); font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); white-space: nowrap; }
.badge[data-tone="warning"] { background: var(--color-warning-soft); color: var(--color-warning); }
.badge[data-tone="danger"] { background: var(--color-danger-soft); color: var(--color-danger); }
.badge[data-tone="success"] { background: var(--color-selected); color: var(--color-accent-text); }
.account-dot { display: inline-block; inline-size: 0.5rem; block-size: 0.5rem; flex: none; border-radius: 0.1875rem; }
${[1, 2, 3, 4, 5, 6].map((n) => `.account-dot[data-dot="${n}"] { background: var(--account-${n}); }`).join('\n')}
.avatar { display: grid; place-items: center; inline-size: 2.25rem; block-size: 2.25rem; flex: none; overflow: hidden; border-radius: 50%; font-size: min(var(--font-size-xs), 1rem); font-weight: var(--font-weight-semibold); }
.avatar-sm { inline-size: 1.75rem; block-size: 1.75rem; }
${[1, 2, 3, 4, 5, 6].map((n) => `.avatar[data-tint="${n}"] { background: var(--tint-${n}); color: var(--on-tint-${n}); }`).join('\n')}

.menu { position: absolute; z-index: 40; inline-size: max-content; min-inline-size: 15rem; padding: 0.375rem; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-raised); box-shadow: var(--shadow-pop); animation: rise var(--motion-base) var(--easing-standard); }
.menu-item { display: flex; align-items: center; gap: 0.75rem; inline-size: 100%; min-block-size: 2.25rem; padding: 0.25rem 0.625rem; border-radius: 0.5rem; cursor: pointer; }
.menu-item > .icon { color: var(--color-text-muted); }
.menu-item:is(:hover, .hover, :focus-visible, [aria-selected="true"], [data-active]) { background: var(--color-current); }
.menu-item:is(:disabled, [aria-disabled="true"]) { background: none; color: var(--color-text-muted); cursor: default; }
.menu-item[data-danger], .menu-item[data-danger] > .icon { color: var(--color-danger); }
.menu-item .spacer { min-inline-size: 1rem; }
.menu-item:has(.menu-text small) { min-block-size: 3.25rem; }
.menu-item > .menu-text { display: grid; min-inline-size: 0; overflow-wrap: anywhere; }
.menu-item small { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.menu-item:has(> .menu-detail) { flex-wrap: wrap; }
.menu-detail { margin-inline-start: auto; white-space: nowrap; font-size: var(--font-size-sm); color: var(--color-text-muted); }
.menu-item:disabled > .menu-detail { white-space: normal; overflow-wrap: anywhere; }
.menu > .menu-caption { max-inline-size: 20rem; padding-block: 0.375rem; }
.menu-separator { block-size: 1px; margin: 0.375rem; background: var(--color-border); }
.menu-layer { position: relative; display: inline-flex; }
.menu-layer > .menu { inset-block-start: calc(100% + 0.25rem); inset-inline-start: 0; max-inline-size: min(24rem, 100vw - 2rem); }
.menu-layer > .menu-end { inset-inline: auto 0; }
.menu-layer > .menu-up { inset-block: auto calc(100% + 0.25rem); }
.menu-search { display: flex; flex-direction: column; inline-size: 20rem; max-block-size: 32rem; }
.menu-search > .input { flex: none; margin-block-end: 0.375rem; }
.menu-search > [role="listbox"] { flex: 0 1 auto; min-block-size: 0; overflow: auto; }
/* its scroll bar is there all the time it has something to scroll, also where the system hides the others: it says that more follows */
.menu-search > [role="listbox"]::-webkit-scrollbar { width: 0.625rem; }
.menu-search > [role="listbox"]::-webkit-scrollbar-thumb { border: 0.125rem solid transparent; border-radius: 0.3125rem; background: var(--color-text-muted) padding-box; }
@supports not selector(::-webkit-scrollbar) {
  .menu-search > [role="listbox"] { scrollbar-width: thin; scrollbar-color: var(--color-text-muted) transparent; }
}
.menu-caption { display: flex; align-items: center; gap: 0.5rem; padding: 0.25rem 0.625rem; font-size: var(--font-size-xs); color: var(--color-text-muted); }
.menu-empty { padding: 0.75rem 0.625rem; color: var(--color-text-muted); }
.tooltip-anchor { position: relative; display: inline-flex; }
.tooltip { position: absolute; z-index: 45; inset-block-start: calc(100% + 0.25rem); inset-inline-start: 0; display: flex; align-items: center; gap: 0.5rem; padding: 0.25rem 0.625rem; border-radius: 0.5rem; background: var(--color-toast); color: var(--color-on-toast); font-size: var(--font-size-xs); white-space: nowrap; }
.tooltip-end { inset-inline: auto 0; }
.tooltip::before { content: ""; position: absolute; inset-inline: 0; inset-block-end: 100%; block-size: 0.25rem; }
.tooltip-up { inset-block: auto calc(100% + 0.25rem); }
.tooltip-up::before { inset-block: 100% auto; }
.tooltip kbd { background: transparent; border-color: currentColor; color: inherit; }
.dialog-backdrop { position: fixed; inset: 0; z-index: 50; display: grid; place-items: center; padding: var(--space-3); background: var(--color-scrim); }
.dialog { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); inline-size: min(28rem, 100%); max-block-size: 100%; overflow: auto; padding: var(--space-4); border-radius: 1.25rem; background: var(--color-surface-raised); color: var(--color-text); box-shadow: var(--shadow-pop); animation: rise var(--motion-base) var(--easing-standard); }
.dialog-wide { inline-size: min(36rem, 100%); }
.dialog h2 { overflow-wrap: anywhere; font-size: var(--font-size-lg); line-height: 1.4; font-weight: var(--font-weight-semibold); }
.dialog h2:focus-visible { outline: none; }
.dialog-body { display: grid; gap: var(--space-3); min-inline-size: 0; }
.dialog-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); margin-block-start: var(--space-2); }
.date-time { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 9rem); gap: 0.75rem; }
.skeleton-line { display: block; block-size: 0.75rem; border-radius: var(--radius-sm); background: var(--color-current); }
.skeleton { display: grid; gap: 0.5rem; }
.skeleton > .skeleton-line:last-child { inline-size: 60%; }
`;
