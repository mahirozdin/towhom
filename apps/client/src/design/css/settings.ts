// SPDX-License-Identifier: AGPL-3.0-only
// Settings (P22.07): the menu, one page at a time, rows with a control, the previews of the appearance, approvals.
import { type Palette, type Theme, palettes } from '../tokens';

const preview = (theme: Theme): string => {
  const p: Palette = palettes[theme].standard;
  return `.preview-theme[data-preview="${theme}"] { --pa: ${p.app}; --pb: ${p.bg}; --pt: ${p.text}; --pm: ${p.borderStrong}; --pc: ${p.accent}; }`;
};

export const settingsCss = `
.settings { display: grid; grid-template-columns: 16.5rem minmax(0, 1fr); block-size: 100%; padding: var(--density-pane-gap) var(--density-pane-gap) var(--density-pane-gap) 0; background: var(--color-app); }
.settings-nav { display: flex; flex-direction: column; min-block-size: 0; overflow: auto; padding: 0.5rem 0.75rem; }
.settings-nav > .btn { flex: none; align-self: start; }
.settings-nav > [data-action="settings-back"] { margin-block-end: 0.75rem; }
.settings-nav > .spacer { min-block-size: 1rem; }
.settings-nav .tree-name { padding-block: 0.25rem; white-space: normal; overflow-wrap: anywhere; }
/* positioned: it holds the texts that only a screen reader gets, which would else make the page itself scroll */
.settings-content { position: relative; overflow: auto; border-radius: var(--radius-lg); background: var(--color-bg); }
.settings-page { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 1.75rem; max-inline-size: 45rem; margin-inline: auto; padding: 2rem 2rem 3rem; }
.settings-page > h1 { font-size: var(--font-size-2xl); line-height: 1.34; font-weight: var(--font-weight-semibold); letter-spacing: -0.02em; overflow-wrap: anywhere; }
.settings-page :is(h1, h2):focus { outline: none; }
.settings-page-body { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.75rem; }
.settings-group .settings-page-body, .settings-group .device-security { gap: 0.75rem; }
.device-security { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.75rem; }
.settings-group { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; min-inline-size: 0; overflow-wrap: anywhere; }
.settings-group h2 { display: flex; align-items: center; gap: 0.5rem; min-block-size: 2rem; font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); }
.settings-group :is(h3, h4) { font-weight: var(--font-weight-semibold); }
.settings-group h3 { margin-block-start: 0.75rem; }
:is(.settings-senders, .settings-senders-account, .settings-byok) { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; }
:is(.settings-senders-name, .settings-senders-add, .settings-byok-add) { margin-block-start: 0.5rem; }
.settings-group > .btn { justify-self: start; }
.settings-group-head { display: flex; align-items: center; gap: 0.5rem; }
.settings-text { max-inline-size: 65ch; font-size: var(--font-size-sm); color: var(--color-text-muted); }
.settings-problem { font-size: var(--font-size-sm); color: var(--color-danger); overflow-wrap: anywhere; }
.settings-row { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1.5rem; min-block-size: 3.5rem; padding-block: 0.75rem; border-block-start: 1px solid var(--color-border); }
.settings-row > div:first-child { flex: 1 1 14rem; min-inline-size: 0; }
:is(.settings-rows, .settings-rows > li:last-child, .settings-group, .working-hours, [data-current-server], .settings-telemetry) > .settings-row:last-of-type { border-block-end: 1px solid var(--color-border); }
.settings-rows > .settings-telemetry:not(:last-child) > .settings-row { border-block-end: 0; }
.settings-group > .settings-row + .settings-row, .settings-group > .settings-row + .working-hours { margin-block-start: -0.75rem; }
.settings-group > .settings-row:is(:not(:last-of-type), :has(+ .working-hours)) { border-block-end: 0; }
.settings-row-title { display: flex; flex-wrap: wrap; align-items: center; gap: 0 0.5rem; font-weight: var(--font-weight-medium); overflow-wrap: anywhere; }
.settings-row-title:has(> .account-dot) { flex-wrap: nowrap; }
.settings-row-title > :not(.account-dot) { min-inline-size: 0; }
.settings-row-hint { max-inline-size: 60ch; font-size: var(--font-size-sm); color: var(--color-text-muted); overflow-wrap: anywhere; }
.settings-row-control { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 0.5rem; min-inline-size: 0; max-inline-size: 100%; }
.settings-row-control > .input { inline-size: 14rem; }
.settings-row-control > select.input { inline-size: auto; min-inline-size: 14rem; max-inline-size: 100%; }
.settings-row-control > .input[type="time"] { inline-size: calc(8.5rem * max(1, var(--text-scale))); max-inline-size: 100%; }
.settings-row-control > .mailbox-reconnect { padding: 0; }
.settings-row-after { flex: 1 1 100%; min-inline-size: 0; }
.settings-row-after:not(:has(*)), .settings-row-after:has(> [role="status"]:empty:only-child) { display: none; }
.settings-next { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; }
.settings-next > p { flex: 1 1 14rem; font-size: var(--font-size-sm); }
.settings-form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; }
.settings-form fieldset { display: grid; gap: 0.625rem; min-inline-size: 0; }
.settings-form .field-legend { margin-block-end: 0.5rem; }
.settings-form .check-row code { overflow-wrap: anywhere; }
.settings-add, .settings-all { justify-self: start; }
.settings-all { display: inline-flex; }
.settings :is(.btn, .badge) { white-space: normal; }
.settings-steps { display: grid; gap: 0.375rem; padding-inline-start: 1.5rem; list-style: decimal; font-size: var(--font-size-sm); }
.settings-facts { display: grid; grid-template-columns: minmax(0, max-content) minmax(0, 1fr); gap: 0.375rem 1rem; }
.settings-facts dt { color: var(--color-text-muted); }
.settings-facts dd { min-inline-size: 0; overflow-wrap: anywhere; }
.settings-signature { max-inline-size: 32rem; }
.settings .input-with-button { flex-wrap: wrap; }
.settings .input-with-button > .input { flex: 1 1 12rem; }

.settings .sync-health-scopes li { border-block: 1px solid var(--color-border); padding-block: 0.75rem; }
.settings .sync-health-scopes label { justify-content: space-between; gap: 0.5rem 1.5rem; }
.settings .sync-health-scopes label > span { flex: 1 1 14rem; min-inline-size: 0; font-weight: var(--font-weight-medium); }
.settings .sync-health-scopes label small { display: block; max-inline-size: 60ch; font-size: var(--font-size-sm); font-weight: var(--font-weight-regular); color: var(--color-text-muted); }
.settings .sync-health-scopes .input { inline-size: 14rem; }
.settings .scope-result[role="alert"] { color: var(--color-danger); }

.choice-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(6rem * var(--text-scale), 100%), 1fr)); gap: 0.75rem; max-inline-size: 30rem; }
.choice-cards[data-count="2"] { max-inline-size: 22rem; }
.choice-card { display: grid; gap: 0.5rem; align-content: start; font-size: var(--font-size-sm); cursor: pointer; }
.choice-card > span:last-child { display: flex; align-items: center; gap: 0.5rem; min-inline-size: 0; }
.choice-preview { display: block; block-size: 5.25rem; border: 1px solid var(--color-border-strong); border-radius: var(--radius-md); overflow: hidden; }
.choice-card:has(:checked) .choice-preview { outline: 2px solid var(--color-accent-text); outline-offset: 2px; }
.preview-both { display: grid; grid-template-columns: 1fr 1fr; block-size: 100%; }
.preview-theme { display: grid; grid-template-columns: 30% 1fr; block-size: 100%; background: var(--pa); }
.preview-theme i { margin: 6px; margin-inline-start: 0; border-radius: 6px; background: linear-gradient(var(--pt) 0 0) 8px 10px / 60% 4px no-repeat, linear-gradient(var(--pm) 0 0) 8px 20px / 75% 4px no-repeat, linear-gradient(var(--pm) 0 0) 8px 30px / 50% 4px no-repeat, var(--pb); }
.preview-theme::before { content: ""; margin: 10px 8px; background: linear-gradient(var(--pc) 0 0) 0 0 / 100% 10px no-repeat, linear-gradient(var(--pm) 0 0) 0 18px / 80% 4px no-repeat, linear-gradient(var(--pm) 0 0) 0 28px / 60% 4px no-repeat; }
${preview('light')}
${preview('dark')}
.preview-rows { display: grid; align-content: start; gap: 8px; block-size: 100%; padding: 10px 12px; background: var(--color-bg); }
.preview-rows i { block-size: 14px; border-radius: 4px; background: var(--color-current); }
.preview-rows[data-preview="compact"] { gap: 5px; }
.preview-rows[data-preview="compact"] i { block-size: 7px; }
.code { display: inline-block; margin-block-start: 0.25rem; padding: 0.25rem 0.5rem; border-radius: 6px; background: var(--color-surface); font: var(--font-weight-regular) var(--font-size-sm)/1.5 var(--font-mono); overflow-wrap: anywhere; }
.day-picker { display: flex; flex-wrap: wrap; gap: 0.25rem; }
.working-hours { display: grid; grid-template-columns: minmax(0, 1fr); }
.working-hours > :not(.settings-row) { margin-block-start: 0.75rem; }

.approvals { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; }
.approval { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1rem; padding: 1.25rem; border: 1px solid var(--color-border); border-radius: var(--radius-lg); }
.approval[data-status="pending"] { border-color: var(--color-border-strong); }
.approval-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1rem; }
.approval-head > div { flex: 1 1 14rem; min-inline-size: 0; }
.approval b { font-weight: var(--font-weight-semibold); }
.approval-preview { display: grid; grid-template-columns: minmax(0, 1fr); gap: 0.75rem; }
.approval-preview h3 { margin: 0; }
.approval-body { margin: 0; padding: 0.875rem 1rem; border-radius: var(--radius-md); background: var(--color-surface); font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.deliveries { display: grid; gap: 0.5rem; justify-items: start; margin-block-start: 0.75rem; overflow: auto; font-size: var(--font-size-sm); }
.deliveries table { border-collapse: collapse; overflow-wrap: normal; }
.deliveries :is(th, td) { padding: 0.375rem 1rem 0.375rem 0; border-block-end: 1px solid var(--color-border); text-align: start; vertical-align: top; }
.deliveries th { font-weight: var(--font-weight-semibold); }

.settings-way { position: relative; display: inline-flex; }
.settings-waiting { position: absolute; inset-block-start: 0; inset-inline-end: 0; min-inline-size: 1.125rem; padding-inline: 0.25rem; border-radius: 0.5625rem; background: var(--color-accent); color: var(--color-on-accent); font-size: min(var(--font-size-xs), 0.875rem); line-height: 1.125rem; font-weight: var(--font-weight-semibold); text-align: center; pointer-events: none; }

@media (max-width: 79.9375rem) {
  .settings { grid-template-columns: 14rem minmax(0, 1fr); }
  .settings-nav { padding-inline: 0.5rem; }
}
@media (max-width: 63.9375rem) { .settings { padding: 0; } .settings-content { border-radius: 0; } }
`;
