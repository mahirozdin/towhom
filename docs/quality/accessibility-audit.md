# Accessibility audit

> Last updated: 2026-12-26 — P22.08, P22.07, P22.06, P22.05, P22.04, P22.02, P22.01, P21.05, P17.07
> Source: blueprint §3.1, §17.1 · docs/product/ux.md (accessibility is mandatory) · Owner of: the accessibility audit — what the axe, keyboard-only and focus checks cover, the findings fixed, and the screen-reader scripts of the manual pass MV-04

The audit has three layers. The first two are automated and run in the normal gates. The third is a manual pass on
real devices (MV-04 in the manual verification queue of [TODO.md](../../TODO.md)). Until a person has run that pass, it is
**NOT RUN**. No result below claims WCAG conformance. The checks show only that the automated rules find no
serious or critical problem on the screens listed.

## Automated layers

| Check | Where | What it asserts |
|---|---|---|
| Full axe coverage | `apps/client/tests/accessibility-audit.test.tsx` | Every exported component and hook in `src/features` and `src/app` is reached by an axe audit. A component counts as reached when one of these mounts it: an `accessibility*.test.tsx` file, a harness listed in `e2e/a11y.spec.ts`, or the start page (`App`). A component rendered by a reached component also counts. A new screen that no audit reaches fails the test. |
| axe, component layer | `apps/client/tests/accessibility.test.tsx`, `apps/client/tests/accessibility-audit.test.tsx` | No serious or critical WCAG 2.0–2.2 A/AA violation in EN and TR. The screens checked are sign-in, onboarding, the workspace (with the palette open and with a message open), the composer and Settings. The panels and dialogs that open on demand are checked too: the approval review, MCP consent and its sign-in, device sessions, the app lock, the command palette, the shortcut dialog, the reminder pickers, working hours, the smart-box form, the AI panel, the search form, the action bar with its notice and the account-deletion info. Colour contrast is checked in the browser layer. |
| axe, browser layer | `apps/client/e2e/a11y.spec.ts`, for the composer `composer.spec.ts` (P22.05) for Settings `settings.spec.ts` (P22.07), and for every state without content and every screen of the mail and of Settings at 390 px `states.spec.ts` (P22.08) (Chromium, `verify:smoke`) | The same rule set runs on the start page and on these harnesses: workspace, reader, inbox, smart boxes, Screener, action views, optimistic actions, search, sync health, box groups, the attachment and contacts explorer, the Drafts view with its composer and Undo notice (P21.05), and the controls page with every control of `src/design/controls` in every state, also with an open menu, search menu, dialog and tooltip (P22.01), and the shell of the shipped app with its notification question, notice, folder menu, drawer, sign-out question and other tab (P22.02), and the reader with each of its menus and dialogs, a warning, a long conversation and a file of each kind (P22.04), and the screens before a session in thirteen states and every screen of onboarding by keyboard, also at 360 px (P22.06), and the nine pages of Settings, one mailbox and each of their dialogs by keyboard (P22.07). It covers EN and TR, light and dark themes, more contrast, RTL, phone width and text scale 2. |
| Keyboard only, component layer | `accessibility-audit.test.tsx` (`mouseOnly`) | No element reacts only to the pointer. Every click, mouse or pointer handler must sit on one of these: a tab stop, an element that holds a tab stop (delegation or a backdrop), or a listbox option driven from its combobox. Positive `tabindex` is not allowed. The check is proven live: it flags a planted clickable `<div>`. |
| Keyboard-only journey | `a11y.spec.ts` "keyboard only…" | The journey uses no pointer event at all, and the test fails if one fires. Tab reaches a message and Enter opens it. J and K step through the list, and Shift+R and Shift+I switch views. Mod+K opens the palette with the focus in its field. Typing then Enter runs a command, and Escape closes the palette and gives the focus back. The shortcut dialog opens from the palette. The focus never falls to `<body>`. |
| Focus order and ring | `a11y.spec.ts` "keyboard: Tab walks…" | Tab moves through sidebar → list → reader (RTL too), and every stop shows a focus ring. |
| Modal focus trap | `accessibility-audit.test.tsx`, `a11y.spec.ts` | In an `aria-modal` dialog, Tab and Shift+Tab never leave the dialog (`src/design/focusTrap.ts`). This holds for the command palette, the shortcut dialog, the reminder picker, the app lock and every `Dialog` of `src/design/controls`. |
| Focus of menus and dialogs | `apps/client/tests/controls.test.tsx`, `a11y.spec.ts` | A menu or dialog of `src/design/controls` takes the focus when it opens and gives it back to its opener, or to the list heading when the opener is gone. |

## Findings fixed in P17.07

| Finding | Seen in | Fix |
|---|---|---|
| A view switched by a shortcut or by the palette (Shift+R, Shift+I, "Go to …") unmounted the focused row, and the keyboard focus fell to `<body>`. A screen reader then restarted from the top of the document. | The keyboard-only journey (red before the fix) | `MailWorkspace` remembers the last focused element. When that element leaves the tree, the list heading takes the focus. |
| Tab walked out of the open command palette into the page behind it, although the dialog is `aria-modal`. | The keyboard-only journey (red before the fix) | `trapTab` on the command palette, the shortcut dialog, the reminder picker and the app lock. The shortcut dialog's recording button now lets Tab through to the trap. |

## Screen-reader scripts (MV-04)

Run each script with the screen reader's default settings, in English and then in Turkish (set the system language
to match). Use a fresh account with two mailboxes and some unread mail. For each step, record the platform, OS
version, screen-reader version, build and the result (PASS, FAIL with what was announced, or NOT RUN with the
reason) in the MV-04 row of the manual verification queue.

| Surface | Screen reader | Start / stop | Move | Activate |
|---|---|---|---|---|
| iOS (Capacitor) | VoiceOver | Settings → Accessibility → VoiceOver, or triple-click the side button | swipe right / left; rotor for headings | double-tap |
| Android (Capacitor) | TalkBack | hold both volume keys for 3 s | swipe right / left; reading controls for headings | double-tap |
| Windows (Electron, and web in Edge) | NVDA | Ctrl+Alt+N / Insert+Q | Tab; H for headings, D for landmarks; browse mode | Enter / Space |

Expected in every journey:

- every control is announced with a name, a role and, where it has one, a state (selected, expanded, checked or
  disabled);
- no English is left on the Turkish UI;
- the focus never jumps to the top of the screen after an action.

1. **Sign in.** Enter the server address and connect. Expected: the field is announced with its label. "Checking"
   and the verified server name are announced without moving the focus. An error is announced as an alert.
2. **Onboarding.** Pick a provider, connect a mailbox and choose the offline scope. Expected: each step's heading
   is announced when it appears. Provider buttons have names. Progress is announced.
3. **Read mail.** Move through the mailbox tree, open Important, then open a message. Expected: each tree item is
   announced with its unread count and current state. Each list row is announced as sender, subject and unread
   state. When a message opens, its subject is read as the reader's heading. On a phone, Back returns to the list
   heading.
4. **Act on mail.** Archive the open message and use Undo. On a desktop, also select two rows and move them.
   Expected: the action notice is announced as a status message. Undo can be reached without hunting for it. After
   the row leaves the list, the focus stays in the list (not at the top of the screen).
5. **Commands.** On a desktop, press Mod+K, type "review" and press Enter. Open the palette again, then open the
   keyboard shortcuts dialog and close it with Escape. Expected: the palette is announced as a dialog with its
   field. The active result is read as you press the arrow keys. Tab stays inside the dialog. Escape returns the
   focus to where it was.
6. **Compose.** Start a new message, add a recipient, a subject and a body, and save the draft. Expected: every
   field is announced with its label. The rich-text toolbar buttons have names. Saving is announced. Nothing is
   sent (I-08).
7. **Search.** Search for a sender. Expected: the result count and the coverage line ("local only" or "server
   added") are announced.
8. **Approvals and settings.** Open the approval queue, review a request and deny it. Open Settings and step
   through every page. Its heading is read when a page opens. Expected: the preview is read as plain text. Headings divide the sections. Toggles
   announce their state.
9. **App lock.** Turn on the app lock, wait until it locks, then unlock. Expected: the lock screen is announced as
   a dialog, with its passcode field focused. A wrong passcode is announced.
