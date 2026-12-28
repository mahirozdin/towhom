// SPDX-License-Identifier: AGPL-3.0-only
// The composer (P22.05): a window over the lower end of the reader pane, the lower half of the pane under the message it
// answers, the whole pane, or a bar with the subject. The share of a reply is also in Composer.tsx (REPLY_SHARE).
export const composerCss = `
.mail-detail { position: relative; }
.reader-behind { display: contents; }
.composer { --edge: 1.5rem; display: flex; flex-direction: column; min-block-size: 0; min-inline-size: 0; background: var(--color-surface-raised); }
.composer:is([data-frame="window"], [data-frame="full"]) { position: absolute; z-index: 20; inset-block-end: 0; inset-inline-end: 0; animation: rise var(--motion-slow) var(--easing-standard); }
.composer[data-frame="window"] { inline-size: min(41rem, 100%); block-size: min(45rem, 100%); border: 1px solid var(--color-border); border-block-end: 0; border-inline-end: 0; border-start-start-radius: var(--radius-lg); box-shadow: var(--shadow-pop); }
.composer[data-frame="full"] { inline-size: 100%; block-size: 100%; }
.composer[data-frame="reply"] { flex: none; block-size: 52%; border-block-start: 1px solid var(--color-border-strong); }
.composer[data-frame="min"] { display: none; }
.composer-min { position: absolute; z-index: 20; inset-block-end: 0; inset-inline-end: 1rem; display: flex; flex-wrap: wrap; align-items: center; gap: 0 0.25rem; inline-size: min(24rem, calc(100% - 2rem)); min-block-size: 3rem; padding-inline: 0.5rem 0.375rem; border: 1px solid var(--color-border-strong); border-block-end: 0; border-radius: var(--radius-md) var(--radius-md) 0 0; background: var(--color-surface-raised); box-shadow: var(--shadow-pop); }
.composer-min > .btn { flex: 1; justify-content: flex-start; min-inline-size: 0; }
/* always there, so that what comes into it is announced */
.composer-min-state { flex: 0 0 100%; padding-inline: 0.75rem; font-size: var(--font-size-xs); font-weight: var(--font-weight-semibold); }
.composer-min-state:not(:empty) { padding-block-start: 0.5rem; }
.composer-min-subject { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* the bar covers no button of the message under it */
.mail-detail:has(> .composer-min) :is(.reply-actions, .pane-empty) { padding-block-end: 3.75rem; }
.mail-detail:has(> .composer-min > .composer-min-state:not(:empty)) :is(.reply-actions, .pane-empty) { padding-block-end: calc(1.5rem + 4.25rem * var(--text-scale)); }

.composer-head { display: flex; flex-wrap: wrap; align-items: center; flex: none; gap: 0.125rem; min-block-size: 3.25rem; padding-inline: var(--edge) 0.625rem; }
.composer-head h2 { font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); white-space: nowrap; }
.composer-about { display: flex; flex: 0 1 auto; max-inline-size: 60%; align-items: baseline; gap: 0.5rem; min-inline-size: 0; margin-inline-start: 0.75rem; font-size: var(--font-size-sm); }
.composer-about-subject { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.composer-about > .btn { flex: none; white-space: nowrap; }
.composer-hint { display: inline-flex; align-items: center; gap: 0.25rem; margin-inline-start: 0.75rem; font-size: var(--font-size-xs); color: var(--color-text-muted); white-space: nowrap; }

.composer-scroll { display: flex; flex-direction: column; flex: 1 1 0; min-block-size: 0; overflow: auto; padding-inline: var(--edge); }
/* A line of the text stays on screen, whatever stands below it: the notices in the foot scroll (P22.46). A review needs the room itself. */
.composer:not([data-composer="review"]) > .composer-scroll { min-block-size: 4.5rem; }
.composer-scroll > * { flex: none; }
.composer-row { position: relative; display: flex; flex-wrap: wrap; align-items: flex-start; gap: 0 0.5rem; min-block-size: 2.75rem; border-block-end: 1px solid var(--color-border); }
.composer-row[hidden] { display: none; }
.composer-row > :is(label, .btn-link) { display: inline-flex; align-items: center; min-block-size: 2.75rem; }
.composer-row > label { inline-size: calc(4.25rem * var(--text-scale)); flex: none; color: var(--color-text-muted); }
.composer-row :is(input, select) { flex: 1; min-inline-size: 2.5rem; min-block-size: 2.25rem; padding: 0; border: 0; background: none; outline: 0; }
.composer-row > :is(input, select) { min-block-size: 2.75rem; }
.composer-row select { appearance: none; inline-size: 0; padding-inline-end: 1.5rem; background: var(--chevron) right 0.125rem center / 1rem no-repeat; text-overflow: ellipsis; cursor: pointer; }
.composer-row select:disabled { cursor: default; }
[dir="rtl"] .composer-row select { background-position: left 0.125rem center; }
.composer-row option, .composer-row optgroup { background: var(--color-surface-raised); color: var(--color-text); }
.composer-row:focus-within { border-block-end-color: var(--color-focus-ring); box-shadow: 0 1px 0 var(--color-focus-ring); }
.composer-row > .field-hint { flex: 1 1 100%; padding-block-end: 0.5rem; }
.composer-row > .btn-link { margin-inline-start: 0.25rem; }
/* the name recipients see, asked for once (P22.36): its label is longer than the column */
.composer-row[data-field="sender-name"] > label { inline-size: auto; max-inline-size: 100%; }
.composer-row[data-field="sender-name"] > input { flex: 1 1 8rem; }
#composer-subject { font-weight: var(--font-weight-semibold); }
.composer-row[data-invalid="true"] { border-block-end-color: var(--color-danger); }
.chips { display: flex; flex: 1 1 8rem; flex-wrap: wrap; align-items: center; gap: 0.25rem; min-inline-size: 0; min-block-size: 2.75rem; padding-block: 0.25rem; }
/* Many recipients scroll by themselves, so that the place to write stays on screen (P22.47). */
.chips { max-block-size: 8.5rem; overflow-y: auto; }
.chips > input { flex: 1 1 6rem; }
.chip { display: inline-flex; align-items: center; min-inline-size: 0; max-inline-size: 100%; min-block-size: 2rem; padding-inline: 0.75rem 0.25rem; border-radius: 1rem; background: var(--color-current); }
.chip:focus-within { outline: 2px solid var(--color-focus-ring); outline-offset: -2px; }
.chip:not(:has(> .chip-remove)) { padding-inline-end: 0.75rem; }
.chip-name { min-inline-size: 1.5rem; min-block-size: 1.5rem; overflow: hidden; outline: 0; text-overflow: ellipsis; white-space: nowrap; cursor: default; }
.chip[data-invalid="true"] { background: var(--color-danger-soft); color: var(--color-danger); }
.chip[data-invalid="true"] > .chip-name { cursor: text; }
.chip-remove { display: grid; place-items: center; flex: none; inline-size: 1.5rem; block-size: 1.5rem; border-radius: 50%; }
.chip-remove:hover { background: var(--color-border); }
.recipient-suggestions { position: absolute; z-index: 1; inset-block-start: 100%; inset-inline: calc(4.75rem * min(1, 1 / var(--text-scale))) 0; max-block-size: 18rem; overflow: auto; padding: 0.375rem; border: 1px solid var(--color-border); border-radius: var(--radius-md); background: var(--color-surface-raised); box-shadow: var(--shadow-pop); }
.recipient-suggestions[hidden] { display: none; }
.recipient-suggestions > li { display: flex; align-items: center; gap: 0.75rem; min-block-size: 3.25rem; padding-inline: 0.625rem; border-radius: 0.5rem; overflow-wrap: anywhere; cursor: pointer; }
.recipient-suggestions > li:is(:hover, [aria-selected="true"]) { background: var(--color-current); }
.recipient-text { display: grid; min-inline-size: 0; }
.recipient-name { font-weight: var(--font-weight-semibold); }
.recipient-address { font-size: var(--font-size-xs); color: var(--color-text-muted); }

.composer-body, .composer-rich-root { font-size: var(--font-size-md); line-height: 1.6; outline: 0; overflow-wrap: anywhere; }
.composer-body { display: block; inline-size: 100%; padding: 0; border: 0; background: none; resize: none; field-sizing: content; }
.composer-scroll > :is(.composer-body, .composer-rich) { flex: 1 0 auto; min-block-size: 8rem; padding-block: 1rem; }
.composer-rich { display: flex; flex-direction: column; }
.composer-rich-host { display: flex; flex-direction: column; flex: 1; }
.composer-rich-root { flex: 1; }
.composer-rich-root :is(ul, ol) { margin-inline-start: 1.5rem; }
.composer-rich-root ul { list-style: disc; }
.composer-rich-root ol { list-style: decimal; }
.composer-rich-root blockquote { padding-inline-start: 1rem; border-inline-start: 2px solid var(--color-border-strong); color: var(--color-text-muted); }
.composer-rich-root img { max-inline-size: 100%; }
.composer-rich-root a { color: var(--color-accent-text); text-decoration: underline; }
.composer-signature { padding-block-end: 1rem; color: var(--color-text-muted); }
.composer-signature-text { font-size: var(--font-size-md); line-height: 1.6; white-space: pre-wrap; overflow-wrap: anywhere; }
.composer :is(.composer-signature, .composer-quote) summary { inline-size: fit-content; min-block-size: 1.5rem; font-size: var(--font-size-sm); cursor: pointer; }
.composer-signature .field { padding-block: 0.5rem; }
.composer-quote { margin-block-end: 1rem; padding-inline-start: 1rem; border-inline-start: 2px solid var(--color-border-strong); color: var(--color-text-muted); }
.composer-quote > pre { font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.composer-attachments { display: grid; gap: 0.5rem; min-inline-size: 0; padding-block-end: 1rem; }
.composer-ai { display: grid; justify-items: start; gap: 0.5rem; padding-block-end: 1rem; }

.composer-foot { display: flex; flex-direction: column; flex: 0 1 auto; min-block-size: 0; max-block-size: calc(100% - 3.25rem); }
.composer-notices { display: grid; flex: 0 1 auto; gap: 0.5rem; min-block-size: 0; overflow: auto; padding-inline: var(--edge); }
.composer-notices > :last-child { margin-block-end: 0.75rem; }
.composer-actions { display: flex; flex-wrap: wrap; align-items: center; flex: none; gap: 0.125rem; padding: 0.625rem 0.75rem 0.75rem var(--edge); border-block-start: 1px solid var(--color-border); }
.composer-actions > :is(.btn, .btn-split) { margin-inline-end: 0.5rem; }
/* the menu starts at the Send button, so it stays on the page with large text */
.btn-split { position: relative; }
.btn-split > .menu-layer { position: static; padding: 0; margin-inline-start: 1px; }
.btn-split > .menu-layer > .btn { padding-inline: var(--space-2); border-start-start-radius: 0; border-end-start-radius: 0; }
.btn-single { display: contents; }
.composer-format { display: inline-flex; }
.composer-format .btn-icon[aria-pressed="true"] { background: var(--color-selected); color: var(--color-accent-text); }
.composer-format .btn-icon[aria-pressed="true"] .icon { fill: none; stroke: currentColor; }
.composer-review { display: flex; flex-direction: column; flex: 0 1 auto; gap: 0.75rem; min-block-size: 0; padding: 1rem var(--edge); border-block-start: 1px solid var(--color-border); background: var(--color-surface); }
.composer-review h3 { font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); }
.composer-review-body { display: grid; flex: 0 1 auto; gap: 0.75rem; min-block-size: 0; overflow: auto; }
.composer-review .dialog-actions { flex: none; }
.composer-review-list > span { margin-inline-end: 0.375rem; }
.composer-review-list > ul { display: inline; }
.composer-review-list li { display: inline-block; max-inline-size: 100%; margin-inline-end: 0.25em; font-weight: var(--font-weight-semibold); overflow-wrap: anywhere; }
.composer-review-list li:not(:last-child)::after { content: ","; }

@media (max-width: 79.9375rem) {
  .composer { --edge: 1.25rem; }
  .composer[data-frame="window"] { inline-size: 100%; block-size: 100%; border: 0; border-radius: 0; box-shadow: none; }
  /* the subject has a line of its own: it is never cut away */
  .composer-about { order: 1; flex: 1 1 100%; max-inline-size: none; margin-inline: 0 0.625rem; padding-block-end: 0.375rem; }
}
.workspace[data-layout="one"] .composer-head { min-block-size: 3.5rem; padding-block: 0.25rem; padding-inline: 0.25rem 0.5rem; border-block-end: 1px solid var(--color-border); }
/* with large text the title gives way, not the row of Send (P22.46) */
.workspace[data-layout="one"] .composer-head h2 { flex: 100 1 4rem; min-inline-size: 0; max-inline-size: max-content; overflow: hidden; text-overflow: ellipsis; }
.workspace[data-layout="one"] .recipient-suggestions { inset-inline: 0; }
/* a phone shows the check mark alone: with its words Send would go to a second row (P22.18) */
.workspace[data-layout="one"] .composer-hint { flex: none; gap: 1rem; inline-size: 1rem; margin-inline-start: 0.5rem; overflow: hidden; }
.workspace[data-layout="one"] :is(.composer-body, .composer-rich-root, .composer-row :is(input, select)) { font-size: max(1rem, var(--font-size-reading)); }
.workspace[data-layout="one"] .composer-actions { padding: 0.25rem 0.5rem max(0.25rem, env(safe-area-inset-bottom)); }
`;
