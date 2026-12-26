// SPDX-License-Identifier: AGPL-3.0-only
// Custom boxes, the AI panel, "Why important?" and the two explorers (P22.08): behind server flags or in no screen, so the
// design draws none of them (p22-design.md, D29). They use the shared controls; here is only how their parts stand.
export const extrasCss = `
.smart-boxes, .box-preview, .box-form, .ai-panel, .explorer { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; overflow-wrap: anywhere; }
.smart-boxes { max-inline-size: 45rem; margin-inline: auto; padding-block-end: 2rem; }
.smart-boxes .pane-header { flex-wrap: wrap; padding-inline: 0; }
.box-preview { margin-block-start: 1rem; padding-block-start: 0.5rem; border-block-start: 1px solid var(--color-border); }
.box-text { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.box-form { padding: 1.25rem; border-radius: var(--radius-lg); background: var(--color-surface); }
:is(.box-form, .box-preview, .ai-panel, .explorer, .why-panel) :is(h3, h4) { font-weight: var(--font-weight-semibold); }
.box-form > label { font-size: var(--font-size-sm); font-weight: var(--font-weight-semibold); }
.box-list { display: grid; border-block-end: 1px solid var(--color-border); }
.box-item { display: flex; flex-wrap: wrap; align-items: center; gap: 0.25rem 0.75rem; min-block-size: 3.5rem; padding-block: 0.5rem; border-block-start: 1px solid var(--color-border); }
.box-item[draggable="true"] { cursor: grab; }
.box-item > .box-text { flex: 1 1 100%; }
.box-item > .inbox-subject { flex: 1 1 10rem; min-inline-size: 0; }
.box-item > .box-name, .box-open { flex: 1 1 12rem; min-inline-size: 0; }
.box-open { display: grid; min-block-size: 2.75rem; align-content: center; }
.box-name { font-weight: var(--font-weight-semibold); }
.box-open[aria-current="true"] .box-name { color: var(--color-accent-text); }
.box-status { font-size: var(--font-size-xs); color: var(--color-text-muted); }
.box-clarify { flex-direction: column; }
.box-clarify ul, .why-reasons { padding-inline-start: 1.25rem; list-style: disc; }
.notice-text { flex: 1; min-inline-size: 0; }
.reader-ai, .reader-ai > .ai-panel { max-inline-size: 45rem; margin-inline: auto; }
.reader-ai { padding: 0 2rem 1.5rem; }
.ai-panel { justify-items: start; margin-block: 0.5rem; padding: 1rem; border-radius: var(--radius-md); background: var(--color-surface); font-size: var(--font-size-sm); }
.ai-panel > :is(.field, .ai-features, .ai-preview) { inline-size: 100%; }
.mail-list > .ai-search { margin: 0 0.75rem 0.5rem; }
label.field > span { font-weight: var(--font-weight-semibold); }
.ai-features { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; }
.ai-preview { display: grid; gap: 0.5rem; padding: 0.875rem 1rem; border-radius: var(--radius-sm); background: var(--color-bg); }
.ai-preview-text { font-size: var(--font-size-base); }
.why-panel { flex: none; margin: 0 0.75rem 0.5rem; justify-items: start; }
.explorer { padding: 1rem; }
.explorer h2 { font-size: var(--font-size-xl); font-weight: var(--font-weight-semibold); }
.explorer-note, .contact-address { font-size: var(--font-size-sm); color: var(--color-text-muted); }
.explorer-form { display: flex; flex-wrap: wrap; align-items: end; gap: 0.5rem; }
.explorer-form > .input { flex: 1 1 12rem; }
.contact-history { padding: 0; }
.contact-items { display: grid; border-block-end: 1px solid var(--color-border); }
.contact-item { display: grid; gap: 0.125rem; inline-size: 100%; min-block-size: 3.25rem; padding-block: 0.5rem; border-block-start: 1px solid var(--color-border); }
.contact-name { font-weight: var(--font-weight-semibold); }
@media (max-width: 39.9375rem) { .boxes-screen { padding: 0 1.25rem max(1.5rem, env(safe-area-inset-bottom)); } .reader-ai { padding-inline: 1.25rem; } }
`;
