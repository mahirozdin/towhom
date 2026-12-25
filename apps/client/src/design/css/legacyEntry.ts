// SPDX-License-Identifier: AGPL-3.0-only
// The screens that P22 has not redrawn yet had no styles of their own: they showed the browser's. The reset of base.ts
// would turn their buttons, headings and lists into plain text, so it is taken back here for them only. The task that
// redraws a screen deletes it from the list (docs/development/live-mvp/p22-design.md), and P22.08 deletes the file.
const SCREENS = [
  '[data-start]', '.signin', '.signin-left-behind', '.signin-ended', '.app-lock', '.mailbox-returned', '.account-deletion-info', // P22.06
  '.mcp-consent', '.mcp-consent-signin', '.onboarding', '[data-onboarding="done"]',
  '.mail-sections', '.signout-question', '.command-palette', '.shortcut-settings', '.outgoing', '.mail-notice', // P22.02
  '.workspace', '.mail-toolbar', '.unified-views', '.inbox', '.smart-boxes', '.reminders', '.explorer', '.contact-history', '.sync-health', '.screener', // P22.03
  '.reader', '.mail-actions', '.reminder-picker', '.attachments', '.ai-panel', // P22.04
  '.composer', '.settings', '.device-security', '[data-approvals]', '.plan-panel', '.working-hours', // P22.05, P22.07
].join(', ');
const RESET = 'h1, h2, h3, h4, p, ul, ol, dl, dd, figure, fieldset, legend, button, input, select, textarea';

export const legacyEntryCss = `
:where(${SCREENS}):where(${RESET}), :where(${SCREENS}) :where(${RESET}), :where(.signed-in > :is(${RESET})) {
  margin: revert; padding: revert; border: revert; background: revert; font-size: revert; font-weight: revert; list-style: revert; text-align: revert;
}
:where(${SCREENS}) :where(button, select) { min-block-size: 1.5rem; }
:where(.signed-in > button, .mail-sections button, .onboarding button, [data-onboarding="done"] button) { min-block-size: var(--density-control); }
`;
