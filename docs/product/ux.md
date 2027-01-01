# Product and user experience

> Last updated: 2026-12-31 — P26.21, P26.20, P26.18, P26.17, P26.16, P26.15, P26.14, P26.13, P26.12, P24.09, P26.09, P26.08, P26.07, P26.06, P26.04, P26.03, P26.02, P25.09, P25.08, P25.07, P24.08, P24.07, P24.06, P24.05, P24.04, P24.02, P24.00, P22.47, P22.46, P22.44, P22.43, P22.41, P22.40, P22.38, P23.06, P22.37, P22.36, P22.35, P22.34, P22.33, P22.32, P22.31, P22.30, P22.22, P20.26, P22.21, P22.20, P22.19, P22.18, P22.17, P22.16, P22.15, P22.13, P22.12, P22.10, P20.25, P22.08, P22.07, P22.06, P22.05, P22.04, P22.03, P22.02, P22.01, P20.24, P21.14, P21.13, P20.23, P20.21, P20.18, P21.12, P21.10, P21.11, P21.09, P21.03, P21.08
> Source: blueprint §3.1–§3.4 · Owner of: ToWhom's design system, onboarding flow, screen acceptance criteria (UX-01…UX-16) and user workflows

How the single component tree is built and shipped to six surfaces: [client architecture](../architecture/client.md) (I-01).

## Design system — [DECISION] premium, minimal, keyboard-first

- Original design tokens and branding; competitor designs are not copied.
- One design system in the single codebase: light/dark/system, system contrast, type scaling, compact/comfortable density, 8-point spacing, one accent color, semantic colors.
- Lists are flat; mail content is highly legible; animations 100–200 ms and interruptible; reduced motion and reduced transparency honored.
- **Responsive layouts from one component tree:** desktop three panes (sidebar, message list, reader) with resize/collapse; tablet adaptive two panes; phone navigation stack with gesture-first interaction, large touch targets and a non-gesture alternative for every gesture.
- Accessibility is mandatory: screen readers (ARIA), focus order, full keyboard operability, RTL, IME composition, text selection, high contrast.
- Platform-appropriate shortcuts (Cmd on macOS, Ctrl elsewhere), user-remappable, with collision detection against browser and OS shortcuts on web.

Every user-facing string is localized in English and Turkish (I-14; [market and language](vision-and-scope.md#market-and-language)).
One message is "1 message" everywhere, also for a screen reader; a text names a folder as the list of folders does (Turkish: Spam, Çöp Kutusu,
Gönderilmiş); "offline" is "çevrimdışı" (P22.21, `apps/client/tests/texts.test.ts`).

**Tokens in code (P4.09, direction B since P22.01):** [`apps/client/src/design/`](../../apps/client/src/design/tokens.ts) is
the single source of the values; what each one is for stands in the
[design specification](../development/live-mvp/p22-design.md#tokens). Four palettes (light/dark × standard/more contrast)
with seven grounds; on every ground text reaches 4.5:1 (7:1 with more contrast), and focus ring, control edges, star and
account dots 3:1. One accent hue, six account and avatar colours without a meaning of their own, a rem type scale
multiplied by a user text scale (0.85–2), compact/comfortable density, 8-point spacing, a 48 px coarse-pointer touch
target, 100/150/200 ms motion collapsing to 0 under reduced motion, and opaque surfaces under reduced transparency.
`buildStylesheet()` emits CSS custom properties where OS preferences apply until `applyAppearance()` writes an explicit
`data-*` override; `resolveAppearance()` gives the same values to code that cannot read CSS. The contrast rules and the
stylesheet are locked by `apps/client/tests/design-tokens.test.ts` (with snapshots).

**Appearance choices (P22.01):** theme, density, text size and language are kept on the device and apply before the first
paint, also offline ([client architecture](../architecture/client.md#appearance)). They are chosen in Settings, Appearance and language (P22.07).

**Icons and controls (P22.01):** `src/design/Icon.tsx` draws the Lucide icons, kept as path data in `src/design/icons/`.
`src/design/controls/` holds what needs behaviour: icon button with tooltip, menu, menu with a search field, dialog, field,
date and time, switch, notice, badge, avatar, account dot and skeleton. Plain buttons, inputs and checkboxes are native
elements with the classes of `src/design/css/base.ts`. While a menu or dialog is open no workspace shortcut runs. A menu
opens on its side of the button, on the other one when it fits only there or has more room there, and scrolls in itself when neither side holds it (P26.17); on a phone it is a sheet. Every
control in every state is on the page `apps/client/e2e/harness/controls.html` (axe in `a11y.spec.ts`, look in
`controls-visual.spec.ts`). The screens use them as P22 redraws them.

**Accessibility and Turkish in code (P12.08):** `<html lang>` and `dir` follow the UI language (`src/i18n/document.ts`,
set by `App`; RTL scripts mirror the logical-property layout). `apps/client/e2e/a11y.spec.ts` runs axe-core
(WCAG 2.0–2.2 A/AA, no serious or critical violation allowed) on the start page and the workspace, reader, inbox,
Smart Boxes and Screener harnesses in EN/TR, light/dark, more contrast, RTL, phone width and text scale 2; it also
checks Tab order (sidebar → list → reader, RTL too) with a visible focus ring, OS reduced motion / more contrast /
reduced transparency applied without an app setting, and no sideways scroll at text scale 2.
`apps/client/tests/accessibility.test.tsx` runs axe in jsdom (structure rules; contrast stays in the browser) on
sign-in, onboarding, the workspace with the command palette open and the composer (EN/TR), and fails on any Turkish
text left equal to English outside a reviewed list of names and formats, and (P12.13) on Settings with every
delivered section (EN/TR). P17.07 (accessibility audit): every screen part is reached by an axe audit, nothing reacts
to the pointer alone, a modal dialog keeps Tab inside, and the keyboard focus never falls to `<body>` when the
focused element leaves (it moves to the list heading); details, findings and the screen-reader scripts in
[accessibility-audit.md](../quality/accessibility-audit.md). Contrast, motion and transparency follow the OS and browser;
theme, density, text size and language do too until the user chooses in Settings (P22.07).

<sub>Blueprint §3.1</sub>

## Onboarding flow

1. **Server.** The sign-in screen names the server with "Change" beside it ([ADR-0035](../adr/0035-onboarding-four-steps.md): in the column, no longer at the top right). Empty = official cloud. If the user enters an address: HTTPS required, certificate validated, capability/version handshake (`GET /v1/capabilities`), instance identity shown. The address is cached locally and reused until changed. ([custom server address](../self-hosting/deployment.md); [REST](../api/rest.md)) Details under **Sign-in screen** below.
2. **Create account / sign in** on that backend (OIDC or the backend's built-in auth; passkeys evaluated). There is no accountless or serverless mode. (I-12)
3. **Connect a mailbox:** pick a provider preset or "Other (IMAP/JMAP)". Guided credential flow per preset ([provider authentication](../architecture/providers.md)), plain-language explanation of what the backend stores and what it does not. (I-06, I-10)
4. **First sync:** the inbox can be opened at once; the newest page loads without blocking, the state of the mailbox and the progress of history coverage are visible. Nothing after this step is required.

Four steps instead of the six of the blueprint ([ADR-0035](../adr/0035-onboarding-four-steps.md)): the offline scope is in Settings, notifications are asked for when the first
new mail arrives, the introduction and AI (BYOK or the plan's trial, with data-transfer consent; nothing sends automatically, I-08) are links in step 4.

**Sign-in screen (P6.06, P22.06):** one column: a title, a sentence, the server, "public computer" with its explanation and one button.
"Continue in your browser" runs the handshake and goes on in the browser with its answer: one click for the official cloud and for a
server this device verified before. A server that is new to the device is shown first, with the open field for its **setup code** (the
one-time [admin bootstrap code](../self-hosting/deployment.md#admin-bootstrap-code), P16.10; never stored, never on the official cloud); this
includes the server a self-hosted web client comes from, whose name is then kept like an address. On the web that server is asked who it
is when the screen opens (P22.37): until it answers it is called by its host, never the official cloud; then its name and the field stand
there, so one click goes on; without an answer the host stays and Continue checks it. With a chosen address it is not asked (I-12). On a server known before the field is
behind "I have a setup code". "Change" opens the address with "Connect"; a failed check opens it too, with the reason under the field
(not HTTPS, invalid, credentials or query in the address, unreachable or bad certificate, not a ToWhom server, incompatible API
version, or, in a browser, a server that only a page of its own can reach, P22.19) and the typed address kept. An address changed meanwhile drops the answer to the earlier one, so no browser opens for it.
No password field exists here. The lock screen, the consent page, the account deletion page and the tab a mailbox sign-in ended in use the
same page. In code: `features/signin/SignInScreen.tsx`, `AuthPage.tsx`; locked by `apps/client/tests/sign-in-screen.test.tsx`,
`sign-in.test.tsx`, `sign-in-stale.test.tsx` and, with axe at 1280, 390 and 360 px, `e2e/a11y.spec.ts`.

**Onboarding in code (P12.06):** `apps/client/src/features/onboarding/`, mounted in the signed-in view (steps 1–2 are
the sign-in screen) with "Step n of 4". Every screen (`Screen.tsx`, P22.06) has the way back at the same place, the server and "Sign out"; the way
back keeps what was typed except a password; step 4 has none, because the mailbox is connected. **Step 3** (`ConnectMailbox.tsx`, `guides.tsx`, `OtherGuide.tsx`, `presets.ts`, `mailboxConnect.ts`): a card per provider that
says how its sign-in works (app password, sign-in at Microsoft, password), with a note on what the server keeps and what not:
Gmail, Google Workspace, Outlook.com, Microsoft 365, iCloud, Yahoo, Fastmail, Thundermail, Other. Gmail/Workspace run the G-08 guided
flow, one question per screen (`gmailFlow.ts`: Advanced Protection dead end, 2-Step Verification, Workspace admin block with a ready message
to copy, three numbered steps to the app password, 16 letters with spaces ignored, account-password hint); iCloud/Yahoo/Fastmail name where the app password is made. The
credential note (vault on the server, never on the device or in logs, revocable, deleted on disconnect) stands directly above
every password field; the password can be shown; it goes once in the `POST /v1/accounts` body and the field is cleared with it. After a refusal the address
stays, the empty field has the focus, and Gmail offers the steps again. Microsoft presets
have no password field: connect with `oauth2`, `POST …/oauth/authorize` with the surface's redirect URI, the https
authorization URL opens outside the app, and the step continues when the account's connection state (snapshot) leaves
`auth_required`; callback error codes (admin consent, denied, mismatch, transient) and `503` (not configured on this
server, M05) are explained. A redirect naming an `account_id` is a mailbox sign-in, never a product sign-in; a web tab
without a session that receives one says it can be closed. Other: a provider's own domain opens that preset; otherwise
the backend's autodiscovery (P12.12, `POST /v1/accounts/discovery`) proposes a preset (Workspace / Microsoft 365 by MX)
or IMAP / JMAP servers that fill the manual settings form (host, port, SSL/TLS or STARTTLS; never port 25); hosts
outside the address domain or guessed must be confirmed before the password field's value is sent; when nothing is
found the form is filled in by hand; an answer for an address the user has since edited is dropped (P12.22) ([ADR-0021](../adr/0021-onboarding-other-preset-and-journeys-deferred.md)). An error stands under its own field. **Step 4** (`Onboarding.tsx`): "Continue to your inbox" is the
first and only primary button and works at once; below it the mailbox with its state (mail that arrives before the first sync ended reads as arriving, not as signing in; a
refused password is replaced here, P20.13) and, while the server loads older mail by a plan, the percentage (`GET …/backfill`, never 100 % while running). "Connect another mailbox"
goes to step 3 with an empty form while the first one keeps syncing; Back there returns to step 4. Under the state stands **"Name shown to
recipients"** (P22.36), as in Settings: empty, because the server knows no name of the member, and never required. A typed name stays over the
other pages and is saved at the latest by "Continue to your inbox", which waits at most 3 s [PROPOSED] for it and goes on after a refusal too. **What the server lacks is
not mentioned (P21.11, [ADR-0030](../adr/0030-start-view-without-decision-model.md)):** only with the `classification`
flag step 4 links to the introduction (Primary as the start, Important, All Inbox, categories, VIP, visible pending classification), only with `ai` to the AI page (BYOK pointer, the plan's trial,
consent only on an explicit click). Locked by
`apps/client/tests/onboarding.test.ts` and `onboarding-ui.test.tsx` (journeys against a fake API). **What happened is said where the
user looks (P22.19):** the reason of a refusal stands in the panel of the password, directly above it; an empty or wrong field takes the focus and
comes into view with its reason; the reason of a wrong host or port stands under its whole row; every screen opens at its top. "I finished signing
in" says when Microsoft has not confirmed yet, or why the server could not be asked. Step 4 of a mailbox that was refused or is turned off says that
it could not be connected and promises no mail. "Continue to your inbox" shows the inbox also when one more mailbox was added from Settings, on
every width; "Back to Settings" leads to where the member was (`e2e/first-sign-in.spec.ts`). In the browsers and
Electron the shipped app runs steps 1–4 (iCloud app password) in `verify:smoke` (`apps/client/e2e/journeys*.spec.ts`,
P12.09); devices are MV-03; MV-02 usability is still owner-run.

<sub>Blueprint §3.2</sub>

## Screens and acceptance criteria

| ID | Screen / feature | MVP acceptance criterion |
|---|---|---|
| UX-01 | Important + Unified Inbox | Important mail from all active mailboxes; account filter; pending/needs-review surface; unread counter; "Why important?" on every item |
| UX-02 | All Inbox and provider folders | Correct list against provider state; mailbox identity visible; virtual vs physical clearly distinguished |
| UX-03 | Reader | Thread view; real sender and Reply-To; sandboxed HTML and plain text; attachments; headers/source view; remote images blocked by default |
| UX-04 | Compose | To/CC/BCC, subject, Reply / Reply all / Forward, rich and plain text, signature and alias, attachments, drafts, offline pending send |
| UX-05 | Search | Local full-text; date, from/to, subject, attachment, account, folder, unread filters; local results first; coverage indicator; server-side provider search fallback |
| UX-06 | Command palette | Switch account, search, compose, archive, snooze, filter, navigate; shortcut remapping |
| UX-07 | Smart boxes | Create from natural language; preview on existing mail; explanation; correction; drag reorder |
| UX-08 | Action Required / Awaiting Reply | Date filter; false positives correctable in one action |
| UX-09 | Scheduled / Snoozed | Capability-aware; state and cancel visible |
| UX-10 | Screener | Default off. When on, first-time senders wait in a Screener view for allow/deny; nothing is deleted or moved at the provider |
| UX-11 | Contacts / Attachment explorer | Locally searchable correspondent history and attachment metadata; no attachment copies on the server |
| UX-12 | Settings | Server address, accounts, offline cache scope, notifications, working hours, signatures, AI/BYOK, agent access, privacy, plan, export/delete |
| UX-13 | Connection / sync health | Offline state, last successful sync, pending operations, reconnect, provider outage, retry, human-readable errors |
| UX-14 | AI panel | Summary, draft, rewrite, translate, AI search with sources; model selection; credit indicator; preview then apply (built P13.06; AI search over search results P13.07: [AI panel](../architecture/ai-gateway.md#ai-features), [AI search](../architecture/ai-gateway.md#ai-search)) |
| UX-15 | Developer settings | Tokens and scopes, MCP connection instructions, webhook secret rotation, delivery log, revoke |
| UX-16 | Approval queue | Pending agent or automation actions that need the user's confirmation (send, new recipient, destructive change) with exact content preview |

**UX-01 in code (P11.01):** `apps/client/src/features/mail/ImportantInbox.tsx` over the local-store views in
`apps/client/src/store/importance.ts` ([client](../architecture/client.md#client-rules)). Important lists `important` mail
of every active mailbox (all but `disabled`) found in a provider inbox, newest first, each row with its mailbox; the
account filter narrows to one mailbox; "Needs review" holds `needs_review`, `pending` and not-yet-classified inbox mail,
each marked; the Important tab counts unread Important mail and the review tab its size; every row has "Why important?"
(reason codes in plain EN/TR words, unknown codes as "another signal", always with the caveat that they are signals,
not certainties). Results reach the client store through sync (P10.10: snapshot messages and `priority.updated`
changes carry the user's classification; [classification in sync](../architecture/sync.md#classification-in-sync-p1010)).

**A server without a decision model or AI (P21.11, [ADR-0030](../adr/0030-start-view-without-decision-model.md)):** the
app follows the server's `features` ([REST](../api/rest.md#endpoint-map)); a missing or unknown flag means "not offered".
The start and fallback view is Primary on every server, with and without `classification` (P26.02: [folders](folders.md), which also owns filters, pins
and the question after a move). Without `classification` there is no Important, Needs review, action view
(UX-08) or Smart box, no such command or shortcut row, no row label and no "Why important?", also when an earlier model
left results on the device. Custom boxes (UX-07) from before can only be deleted (`features/boxes/RemainingBoxes.tsx`);
the section is absent when there is none. Settings (UX-12) says once that automatic sorting is off and that new mail is in Primary and in the user's folders. Without `ai` Settings
says that the server does not offer AI and shows only what the user can take back: a recorded consent and stored keys.
The plan panel has no row, and agent access no scope, for what is not offered. With a flag the documented screens are
back without a new client. Locked by `apps/client/tests/app-without-model.test.tsx` and an axe and keyboard case in
`apps/client/e2e/a11y.spec.ts`.

**UX-07 in code (P10.05):** `apps/client/src/features/boxes/SmartBoxes.tsx` over `/v1/smart-boxes`
(`apps/client/src/sync/smartBoxes.ts`): create from a name and one sentence, preview on existing mail with coverage
and per-match "Why here?" (model score as an estimate), explicit "Save box", correction as a new box version,
clarification with EN/TR examples, drag reorder with Move up / Move down as the keyboard alternative (device-local
order). Details: [smart boxes](smart-boxes.md#smart-boxes-ui-p1005-ux-07-e10).

**UX-06 in code (P12.03):** `apps/client/src/features/commands/` wired into the mail workspace (`commands` prop with
the PlatformAdapter's `devicePlatform()`). The palette (Mod+K; every command has its own control on the screen too) lists only the commands
available now (those of the key table below, Primary / Important / All Inbox, one "Show only <mailbox>" per mailbox, all
mailboxes) and matches without case or accents, Turkish i forms folded, the other language's label as a
keyword. Mod = Cmd on macOS/iOS (also in a browser there), Ctrl elsewhere; letters come from the physical key (Turkish layouts, Alt on macOS);
single-key shortcuts never fire in a text field or during IME composition, and no shortcut fires while a modal
dialog (e.g. the Snooze / Follow up picker, the app lock) is open, so its focus trap keeps every key. Remaps are stored on the device
(`commands.shortcuts`, differences only) and refused when another command holds the chord, when the browser keeps it
(web: tabs, windows, reload, zoom, find, devtools) or when the OS / editing / focus keys keep it (every surface); the
palette always keeps a shortcut. What a pointer does on a row is decided in one place (`gestures.ts`): a click, a swipe, with a finger a [long press](#phone) (P26.09), or with a mouse a [drag](#screens-and-acceptance-criteria) (P26.08). Touch/pen swipes on a row archive (towards the start) or toggle read (towards the
end), mirrored in RTL, also from the avatar on (P22.20; `e2e/phone.spec.ts` with a real browser's touch events); each also has a shortcut (one per direction of read / unread), a palette entry and an action-bar
button. Locked by `apps/client/tests/commands.test.ts` and `apps/client/tests/commands-ui.test.tsx`.

**UX-06 in the shipped app (P21.10):** the default keys are Gmail's, each remappable in the list that `?` opens.

| Command | Key |
|---|---|
| New message / search | `C` / `/` |
| Next / previous message | `J` / `K` |
| Open the current message / back to the list | `O` / `U` |
| Archive / delete | `E` / `#` (also `Delete`) |
| Move to a folder (P22.02) | `V` |
| Reply / reply all / forward | `R` / `A` / `F` |
| Star / select | `S` / `X` |
| Mark as read / unread | `Shift+I` / `Shift+U` |
| Undo the last action | `Z` |
| Snooze | `B` |
| Send, in the composer | `Mod+Enter` |
| Commands / shortcut list | `Mod+K` / `?` |
| Primary (P26.02) | `1`, unless the user gave that key to another command |
| The first to the eighth pinned folder (P26.03) | `2` to `9`, the same; nothing without such a folder. "Go to {folder}" in the palette is there for every folder |
| Needs review (a server that sorts mail) | `Shift+R` |
| Open settings (P22.02) | `Mod+,`; none in a browser on a Mac, which keeps it |
| Make this move permanent (P26.07) | none, in the palette while the panel after a move asks; it puts the focus on the chosen answer |
| New folder (P26.12) | none, in the palette; what "+" beside "Folders" does. Not there on a server without folders |
| All Inbox, Drafts, Important, all mailboxes | none, in the palette |

- **Layouts.** A symbol is the character typed, without the Shift, AltGr or Option that typed it, so on Turkish Q `/`
  (Shift+7), `#` (AltGr+3) and `?` (Shift+*) work. With Mod held the physical key counts.
- **`Delete`** is a fixed second key: it works while Delete has a shortcut, and no other command can take it then.
- **The current message** is the row focused or opened last. `U` closes the open message, puts the focus on its row and
  changes nothing on the server; its button is "Back to the list". The list follows `J` / `K`.
- **Into the text (P22.35).** `J` / `K` give the focus to the text of the message they open (without a frame around the pane; Tab draws it, P22.47), so Space, PageDown, End and the
  arrows scroll it; a focused row hands the focus to the next row instead, and the buttons of the bar keep it. `O` or `Enter` on
  the row of the message that is open already goes into its text.
- **`Z`** takes back the last mail action or draft deletion, once; a mail action also after its notice closed. Nothing
  older is undone. Pressed before the action is saved, `Z` or Undo takes that action back once it is saved (P22.12).
  Undo on a notice takes back the action that notice names. Actions and undos on the same message are done in the order
  they were asked for, so the later one is the last word (P22.13). A snooze and a follow-up are actions like the others
  (P22.17, [Mail actions and undo](#mail-actions-and-undo)). After "Unsnooze" or "Stop waiting" in their list `Z` has nothing to take back.
- **Lists of entries (P22.17).** In Snoozed and Follow-ups `J` / `K` open the next or previous message and `O` the current one.
  In Drafts they go to a row and `O` opens it. In Scheduled and Not sent they go to a row; there is nothing to open, so the hint
  of the empty reader does not name `O`.
- **Writing.** The composer opens with the focus in it (an answer: in the text), so the next letter is text; an answer opens at
  once, also while its original is still being read ([below](#compose)). Until its field has the focus no single key is a command (P22.15); the same from "+" beside "Folders" to the name field (P26.12). No key
  changes a message that the composer covers ([Compose](#compose) says what each key does beside one). `Mod+Enter` is the Send button, with its review and undo, and does nothing elsewhere.
- Keys also work while the focus is in the message text (`ReaderFrame.tsx` hands them to the app).
- **Move (P22.02):** `V`, the palette or the button of the action bar open one menu (`features/mail/MoveMenu.tsx`) with the
  folders these messages can go to, by role and then by name; typing narrows it without case and accents, `Enter` takes the
  first. It acts on the ticked messages, else on the open one. Snoozed mail leaves the selection and comes back unticked (P22.44).
  For messages of several mailboxes the menu has one row per folder of the same name (P24.04, [below](#mail-actions-and-undo)).
  Once the user has [folders](folders.md), they stand first, under "Folders", and the provider's under "Moves in your account" (P26.06); a provider folder with the name of one of them names its mailbox. Primary stands over them for a
  message that lies in a folder. What cannot be chosen is dim and says why; beside a dim Primary stands "Move to inbox", a real move. A draft and mail that is only in Sent have no folder there.
  Drafts is a target only when all chosen messages are drafts, and Sent only when the user wrote them all (From is an own address or alias, none is a draft); a mixed selection has neither, over one mailbox or several (P26.18). The menu is as high as the room under its button, at most
  32rem [PROPOSED]; with more folders than that they scroll under the field, with a scroll bar that is always there. Firefox shows it as the system does.
- **Palette (P22.02):** the commands stand in the groups "On the open message", "Go to" and "Other", the group with the best
  match first. A text that matches none is offered as a search of the mail. The shortcut list has the groups "Navigation",
  "Writing" and "Message".

Locked by `apps/client/tests/app-commands.test.tsx`, `apps/client/tests/app-last-action.test.tsx` and the P21.10 cases of `apps/client/e2e/a11y.spec.ts`.

**UX-09 in code (P12.04):** `apps/client/src/features/reminders/` wired into the mail workspace (`reminders` prop:
a `RemindersSource` from `apps/client/src/sync/reminders.ts` and whether the server can push to this device). Snooze
in the bar over the open message or the selection (also from the palette and by `B`) and Follow up in its More menu open a
menu with Later today (+3 h), Tomorrow and Next week, each with its real time on this device and moved to the next working
start when working hours are set (P22.04); a time an earlier entry already has is left out, as Next week on a Sunday (P22.37). "Pick a date and time" opens a dialog: a sentence says when the message is back, a
past time is refused with the reason, and a time that the clock change of its day leaves out is moved forward and said so
(`apps/client/tests/reminder-clock-change.test.ts`). A live snooze hides its row; the row comes back by
itself at its time, also offline, and the lists are asked for again. The row leaves, and the entry stands in its list, as soon as
the server answered; a snooze that has ended says that the message is back, by the clock of the device (P22.37). Cancelling a scheduled
send closes the notice "Scheduled for …". Three entries of the mailbox tree open lists in the list pane (P22.03,
`ReminderLists.tsx`), with rows like those of the mail and their action in the row: **Snoozed** (sender, subject, until when,
Unsnooze, and whether this device gets a notification or the item only reappears in the list), **Scheduled** (server-held
sends with recipients and subject from the draft of this device, else "Scheduled message"; state, the pause / cancel reason
and Cancel only for a member who may send; a read-only mailbox lists without Cancel) and, while there is one, **Follow-ups**
(waiting, overdue, replied, or "maybe replied" for an uncertain thread match; Stop waiting). A change that did not go through
is told in the [notices](#notices), on every screen (P22.34); without an answer for them, also after a reload, the live
snoozes and follow-ups last read still hide and list (sealed in the local store), with every change the server took since then (P22.41). A list that could not be read is not called empty (`apps/client/tests/app-lists.test.tsx`). The working
hours editor (Settings, Notifications) stores days, a daily window and a time zone. Nothing here changes provider state
(**I-07**). Backend: [snooze, follow-up and working hours](../architecture/sync.md#snooze-follow-up-and-working-hours).
Locked by `apps/client/tests/reminders.test.ts` and `apps/client/tests/reminders-ui.test.tsx`. P12.10: the
signed-in app mounts the lists with the production source (`createRemindersSource`, `pushAvailable` from the surface's
and server's Web Push capability); the composer's **Send later** (a menu beside Send) offers the start of working hours (when now is outside
them), Tomorrow and Next week at the start of the working day (one entry per distinct time) or a custom future time;
a scheduled send has no Undo Send hold: the composer closes, a notice "Scheduled for {time}" leads to the list Scheduled (P22.15), and until
the backend holds it that list shows it as waiting for sync, cancellable on this device ([scheduled send](../architecture/sync.md#scheduled-send)). Locked by
`apps/client/tests/composer-schedule.test.tsx` and `apps/client/tests/app-signed-in-mail.test.tsx`.

**Sign-in and sign-out (P20.02, [ADR-0029](../adr/0029-product-session-persists-sealed.md)):** signing out deletes the
mail data on this device. When drafts, mails waiting to be sent or mail actions not done yet would be lost, a dialog names
their numbers and the subjects of the first five waiting mails first (P22.02; "Stay signed in" has the focus, Escape cancels, nothing changes); it also asks, without numbers, when
they cannot be counted. A draft whose copy is in the mailbox's Drafts and a scheduled mail the server took are not lost and not counted (P22.47). The copy has to be
there as this device last read that folder, with the same subject, recipients and text: one that another mail program deleted or changed
is no copy, nor is one not read back yet, so signing out right after a save can still ask. Where the preview is not the whole text (a long one, a signature,
a quote) the copy is read from the server first; one that cannot be read within 2 s is counted as lost, so offline such a draft asks.
This covers Sign out, "Switch and sign in" and this device's own entry in the device list. After a
session that expired the sign-in screen has its own title and says that the mail, drafts and unsent messages are locked on the device
(P22.06; no numbers, because the store is closed) and that what was being written is in Drafts (P22.47), and still offers "public computer"; after the lock screen it says that the drafts are still here, and after a
remote sign-out that the session's data was removed. It says so only once that is true (P20.18): when the data could not be
removed, after a sign-out here too, it says that and points to "Remove data from this device"; the next start tries again
by itself. While data of an earlier session is on the device it offers "Remove
data from this device", confirmed in a dialog first ("Keep it" has the focus, Escape keeps it). In code: `features/signin/SignOutQuestion.tsx`, `features/signin/SignInScreen.tsx`
(`LeftBehindData`); locked by `apps/client/tests/app-mail-runtimes.test.tsx` and `app-settings.test.tsx`.

**Staying signed in, tabs, public computer (P20.03):** after a reload or restart the mail is there without a sign-in, also
offline; until the app knows, it shows "Opening ToWhom…", never the sign-in form. With an app lock it opens on the lock
screen and the tries already used stay used. When the lock's settings on the device cannot be read, the lock screen says so
and offers only "Sign out", which keeps mail and drafts; after the next sign-in Settings can replace them (P20.18). A cancelled or failed sign-in leaves the session as it was and shows its
reason, dismissible. When the device's key storage fails, "Try again" and "Sign in instead" are offered. A second tab says
"ToWhom is open in another tab" and offers "Use here"; the first tab keeps the text being written as a draft, also what
is typed until it closes, and shows the same screen. When that draft cannot be saved, or not within 10 s, the first tab stays open and in use, its composer says so, and the second
tab asks the user to finish or copy the message there. When the save ends just as the second tab gives up, or the second tab is closed meanwhile, the first tab
opens the mail again and the text is in Drafts, on a public computer too. A public computer keeps nothing, so a reload ends at the sign-in form; the choice says that otherwise the user
stays signed in and that a copied browser profile is not protected. In code: `features/signin/StartScreen.tsx`; locked by
`apps/client/tests/session-record.test.tsx` and `session-tabs.test.tsx`.

**UX-12 in code (P12.05, P22.07):** `apps/client/src/features/settings/Settings.tsx` (sources in `settings.ts`): a menu with
nine pages (`[data-settings-page]`), one page at a time; the heading of a page that opens takes the focus, and the last page
stays chosen while the app is open. A page asks its sources when it opens. A switch saves at once and goes back with a reason
when it is refused; a text field has its own Save, active only after a change. `[data-section]` blocks mark what a page holds,
and no section is on two pages. "Sign out" is at the end of the menu.

- **Accounts** (`AccountSettings.tsx`): every mailbox with provider, last sync, offline window and state, "Add account"
  (step 3 of onboarding) and the default sender. "Manage" opens one mailbox: its sign-in; its offline window
  (`features/mail/OfflineScopeList.tsx`, shared with the sync health details), where a narrower one is confirmed and only changes
  this device, and a wider one first asks the server for the older mail (`PUT …/backfill`; refused, nothing changes; a member who
  may only read the mailbox changes this device alone); "Name shown to recipients" (P21.07: empty until the user writes a name,
  with a preview) and the sender addresses; and Disconnect, confirmed in a dialog that names waiting drafts and mails: `DELETE
  /v1/accounts/{account_id}` (the §9.2 cascade, fresh Idempotency-Key), then its copy on this device is purged (also on
  `not_found`) and the focus goes to the heading of the page; step-up, missing permission and other errors keep it and say why. A mailbox whose provider refused the sign-in
  offers **Reconnect** (P20.13, below) in a dialog, in the list and on its page.
- **Appearance and language** (`AppearanceSettings.tsx`): theme (system, light, dark), list (comfortable, compact), text size
  and language. A choice applies in the same frame and stays after a reload and a sign-out; on a public computer it is not
  kept. Text that is open (a draft, a search), the open message and the place in the list stay.
- **Reading and writing** (`ReadingSettings.tsx`): when a message counts as read, the Screener switch, the undo delay, and the
  shortcut dialog. **Signature** (`SignatureSettings.tsx`): one per mailbox, kept on this device and cleaned as in the composer.
  What was typed and not saved is still there after another page, the mail or onboarding, until the app is closed (P22.19).
- **Notifications** (`NotificationSettings.tsx`): how they reach this device, then one switch per capability with its limit:
  new mail while ToWhom is open (a server that does not sort mail; P21.09), background push where it is available (its state is
  the browser's subscription; P10.13), and sender and subject only with the member's `notification_previews` opt-in (default
  off). The click on either of the first two asks for the permission ([notifications](../architecture/client.md#notifications)).
  Then the working hours (`WorkingHours.tsx`).
- **Privacy and data** (`PrivacySettings.tsx`, `AccountData.tsx`): remote images blocked until loaded per message, no training on
  user mail, the usage count opt-in; AI consent (allow / withdraw), the server's models, each managed or BYOK, and the member's
  own keys by provider, custom URL and consent date, each removable (P12.11): a key is sent only with the consent tick (bound to
  `BYOK_CONSENT_VERSION`), its field is cleared once stored, and it is never shown again. The export is
  `towhom-export-<date>.json`; the account deletion states the 30-day rule and its legal exceptions first and needs an explicit
  tick in a dialog; a stale sign-in asks for a fresh one, and after the request the app signs out (`onAccountDeleted`).
- **Devices and lock**: the signed-in devices and the app lock (P12.07). **Agent access**: the approval queue (UX-16), then the
  UX-15 developer settings; without either source there is no such page.
- **The keyboard's place (P22.47):** a control that saves keeps the focus and takes no second press meanwhile (`aria-disabled`, not
  `disabled`); when it goes away with what it did, the button of its row or the heading has the focus. A wrong server or alias address is
  answered by the app, not by the browser. Locked by `apps/client/tests/app-small-truths.test.tsx` and `apps/client/e2e/small-truths.spec.ts`.
- **Server** (`ServerSettings.tsx`): the server in use (official, or custom by name and address with the I-12 note); another
  address is checked first (the sign-in handshake, not remembered) and a verified different server offers "Switch and sign in"
  (sign out here, sign in there; each server keeps its own local data, ADR-0002); that automatic sorting is off, where it is; the
  P15.06 plan panel with the mailbox count.

**Default sender (P22.07,** `apps/client/src/composer/sendFrom.ts`**):** a new message starts from the mailbox of the account
filter, else of the provider folder on screen when only one mailbox has it (P24.07), else the default chosen in Settings (`compose.default_account`, a setting of this device;
"The account used last" = none), else of the open message, else the one that sent last, else the first. A default whose mailbox
is gone counts as none.

**Mounted (P12.13):** once the session's store is open (`openSessionStore(…, { publicComputer })`, ADR-0022), the foot of the
mail's sidebar opens Settings (`features/mail/SignedInMail.tsx`, P22.02); `src/app/mailArea.tsx` passes every production source
in the store's organization and `src/app/App.tsx` the session's parts: the server check (verified, not remembered), the switch
(address remembered, sign-out here, sign-in there), a refresh after a store change and the sign-out after an account deletion.
Locked by `apps/client/tests/app-settings.test.tsx` (each section on one page, each source by its page), `settings.test.tsx`,
`app-appearance.test.tsx`, `app-default-sender.test.tsx`, `settings-account-data.test.tsx` and, in a real browser,
`apps/client/e2e/settings.spec.ts`. The slices and the no-placeholder fallback are
[ADR-0020](../adr/0020-settings-ux12-delivered-in-slices.md).

**UX-16 in code (P14.03, P22.07):** `apps/client/src/features/approvals/` ([client architecture](../architecture/client.md)),
first on Settings › Agent access. The number of requests that wait stands beside its heading, on "Agent access" in the menu and
on the Settings button of the mail, each with a text for screen readers. It is read when the session starts, when the window gets
the focus after 5 minutes [PROPOSED], and follows the queue and every decision (`useWaitingApprovals.ts`). Approving still needs
the loaded exact preview (I-08).

**UX-15 in code (P14.06):** `apps/client/src/features/developer/DeveloperSettings.tsx` (source and rules in
`developerSettings.ts`), reached from Settings (Agent access). Everything goes through the first-party REST façade
([agent grants](../api/rest.md#agent-grants-and-scopes), [webhooks](../api/webhooks.md)). **Agent tokens:** every
grant of the member with audience, scopes, mailboxes, expiry and state (active / revoked / expired); a new token takes
a name, one audience (MCP or REST, refused on the other), explicit scopes with nothing preselected, high-risk scopes in
their own group saying each such action still waits for approval (**I-08**), 1–50 mailboxes and an expiry (7, 30
(default) or 90 days, or none); the form is checked before any request; the token is shown once and leaves the screen
with "Done", which alone closes its dialog, and can be copied; Revoke is confirmed first. A new token and a new webhook open in
a dialog (P22.07). **MCP:** this server's `…/mcp` and `…/mcp/read-only` addresses (the REST base
with `/v1` replaced; served only when the operator enabled MCP, [MCP](../api/mcp.md)) and the three steps to connect
with an MCP token. **Webhooks:** endpoints with events, mailbox limit, state and last rotation; a new endpoint must pass
the validation challenge (a refused address or failed challenge says so and stores nothing; a server without webhook
delivery says so); its secret and a rotated secret are shown once, a rotation says until when the previous secret
still signs; Rotate and Delete are confirmed first. **Delivery log:** event, state, attempts, HTTP status, error code
and next try or time — never a payload — with "Send again" only for delivered, dead or skipped deliveries (a conflict
says so). Tokens and secrets stay only in component state. Locked by `apps/client/tests/developer-settings.test.tsx`
and `apps/client/tests/settings.test.tsx`; issuing and revoking a token through the mounted app is
`apps/client/tests/app-settings.test.tsx` (P12.13, jsdom app journey).

**Compose safety and Undo Send in code (P12.02):** library-agnostic pieces in `apps/client/src/composer/` used by the
composer (`apps/client/src/features/mail/Composer.tsx`). On Send the guards run once, never per keystroke
(`guards.ts`): a **Reply all** is always previewed (Reply-To or From plus To, Cc kept, the mailbox's own addresses and
duplicates removed; a warning when the user got the original only as Bcc, since replying to all would reveal it);
an **organization mailbox** (own address not at a public mail service) lists recipients outside its domains; a
visible list of ≥ 10 recipients across ≥ 3 outside domains suggests Bcc. The review is confirmed with Send or left
with "Back to editing" (nothing queued). What is sent is the draft as it was when Send was pressed: the fields are
read-only from then on, and a change that still arrives (a file that was being read, an AI text applied or undone) stops
the send and returns to editing; if Send is pressed again while the first one still saves, only the later one counts. So
nobody gets the message who was not in the review (P20.14; locked by `apps/client/tests/composer-safety.test.tsx`). Own addresses: the From addresses of the mailbox's cached Sent mail
(store `ownAddresses`) and the addresses it may send from (P22.18); none known = no external/Bcc-copy warning. **Undo Send** (`undoSend.ts`): the window is a
device setting (`compose.undoSendSeconds`, 5/10/20/30 s, default 10 s, chosen in Settings, Reading and writing); the queued draft
stores `sendAfter` and no dispatcher claims it earlier, so Undo always takes it back; the window starts once the message is
stored, however long a large file takes ([sync.md](../architecture/sync.md#drafts), P22.16), and the hold survives closing
the composer and restarts; when it ends the composer kicks the mail runtime. This hold is the only undo delay: the
dispatcher asks the backend for none of its own (`undo_window_seconds: 0`, P20.06). **Size** (`size.ts`): the estimate
counts text as UTF-8 and binary parts base64-encoded; with the mailbox's limit known the composer warns from 90 %
and blocks Send over it. **Paste** (`paste.ts`): the ADR-0004 paste policy for the rich editor (formatting kept as
elements, active content and remote images dropped, pasted raster images turned into `cid:` inline parts ≤ 256 KB,
only referenced parts sent, outgoing blocks `dir="auto"`); the plain composer drops control characters from pasted
text. Locked by `apps/client/tests/composer-guards.test.ts`, `composer-paste.test.ts` and `composer-safety.test.tsx`.
Reply / Reply all and the Bcc field are wired (P12.01: a link in the To row opens the field, a reopened draft with blind
recipients shows it; the Bcc list goes to `sendReview` and to the backend draft as `bcc`; the approval preview lists
Bcc when a draft has it); a reply or forward keeps its original's message ID with the draft so the backend writes
`In-Reply-To` / `References` (P12.18); **attachments** (P12.19): "Attach files" adds files (at most 25 MiB each, 35 MiB
together), each removable while editing, kept sealed in the local draft (offline drafts and queued sends carry them)
and streamed to the provider draft through the backend; a Forward lists the original's attachments, all kept at
first, and the user unticks the ones to leave out (before the preview has arrived they are asked for while the forward is open, and
without an answer it says that they are missing; a Reply carries none; a reopened forward draft lists the original
attachments it still keeps with its files, each removable, P12.26); attachment sizes count in the size estimate;
**rich text** (P12.20, ADR-0004): a Plain text / Rich text switch per draft, in the More formatting menu (plain by default, the first formatting button makes it rich, a reopened rich draft opens rich) shows the Lexical editor (`composer/lexicalEditor.ts`, pinned 0.53.0, its own chunk loaded on first use, `features/mail/RichEditor.tsx`) with bold, italic, underline, lists and quote; paste and drop run through the paste policy first (pasted raster images become `cid:` inline parts the editor shows from the part; remote images removed with a notice); the editable document holds only the user's text — the signature and quoted history are appended in their own blocks when saved and split off again when a rich draft is reopened (`composer/richText.ts`); the saved draft keeps the HTML, its plain-text alternative and only the referenced images, and Send is refused while the document shows an image the draft does not hold; switching back to plain text keeps the text; the mailbox's message limit comes with the account list
(`message_limit_bytes`, P21.06: the provider's documented limit or what its server announces, whichever is smaller; unknown = only
our own bounds apply). It is the one of the mailbox the message leaves from, and one exactly at the limit may be sent. Typing ≤ 30 ms stays a `[TARGET]` measured by E19 (P17): the composer does no
store work while typing (tested), the rich editor reports its HTML only after a 150 ms pause, and a jsdom check types
in the editor with ~860 KB of quoted history outside it (median under 30 ms, `composer-rich.test.tsx`); no
reference-device measurement in this task.

**Drafts in the shipped app (P21.05):** what is typed is saved by itself, on this device and in the mailbox's Drafts, also
when the user opens another message or section, or closes the page; an unfinished address stays as typed and only Send
refuses it. The composer says in a word where the draft is, and in a sentence when it could not be saved everywhere. One that was changed on another device is not written over: both copies
stay. A composer left without typing leaves no draft. A public computer keeps no drafts: the composer says so, and the browser asks
before the page is left while something exists only there ([sync](../architecture/sync.md#drafts)).
**Drafts** in the Library group, with their count, lists what is unfinished on this device, last changed first: recipients or
"No recipient", subject, mailbox (with more than one) and time. A click goes on where the user stopped, with the same text, recipients,
format and files. A queued send is not listed, and a draft written in another mail program is in the provider's own Drafts
folder. **Delete** takes a draft from the list at once and offers Undo for 10 s; then its copy in the mailbox moves to Trash,
offline as soon as there is a connection. If the mailbox refuses that (it has no Trash folder), the draft is listed again (P21.13). Disconnecting a mailbox first names the drafts and waiting mails that are deleted from this device with it. In code:
`features/mail/DraftsView.tsx`; locked by `apps/client/tests/app-drafts.test.tsx`.

**From (P21.07):** From is always shown and lists the usable addresses of every active mailbox, grouped by mailbox, with the
name recipients see. A new message starts from the mailbox of the open folder, else of the account filter, else the default from
Settings, else of the open message, else the one that sent last on this device, else the first; an answer from the mailbox of its original. Offline the
mailbox's own address is known from the last time. Choosing another mailbox keeps the text, recipients and files and moves the draft: one
draft in the new mailbox, the old one and its copy go. A signature the user did not edit becomes the new mailbox's, in the saved draft too, however soon the composer closes (P22.47); an edited one stays.
A reopened draft keeps the signature that is in its text. A forward that keeps files of its original cannot change mailbox [PROPOSED] and
says why. In code: `features/mail/FromField.tsx`; locked by `apps/client/tests/app-compose-sender.test.tsx`.

**The name recipients see is asked for once (P22.36):** while a mailbox has none, the composer has a row "Name shown to recipients" under
From, with "Save name" and "Not now". It never takes the focus and holds nothing back. It is gone for that mailbox on this device after a name,
"Not now" or the first message sent without one; a name that is typed but not saved goes with Send, which waits at most 3 s [PROPOSED] for
it. A typed name belongs to its mailbox: after From changes it waits there, and the other mailbox neither shows nor saves it (P22.42). A refused name says why and is asked for again in the next message. Offline, and before the server named the addresses of the mailbox,
there is no question. Locked by `apps/client/tests/{composer-truth,app-compose-sender,onboarding-ui}.test.tsx`.

**Recipient suggestions (P21.12):** To, Cc and Bcc are comboboxes over the people of the mail on this device. The part after
the last comma or semicolon is matched, Turkish letters folded, with the start of a name, an address or a domain; at most 8
rows [PROPOSED], people the user has written to first, then the latest contact. The arrow keys choose, Enter, Tab or a click
inserts the address and the focus stays, Escape closes; nothing is inserted by itself. The list is read from the local store
(`LocalStore.recipientBook`, at most 5000 people [PROPOSED]) when such a field first takes the focus or a composer opens with recipients, and no address leaves the
client for it. In code: `composer/recipients.ts`, `features/mail/RecipientField.tsx`; locked by
`apps/client/tests/app-recipient-suggestions.test.tsx` and `e2e/a11y.spec.ts`.

**What becomes of a send (P21.06):** after Send the composer closes, what was there before is back, and a card among
the [notices](#notices) (`features/mail/OutgoingBar.tsx`, on every screen) says what happens to the message:

| Shown | When | The user can |
|---|---|---|
| Will be sent in a moment, with the seconds left | Undo Send runs | Undo: the composer is back with the text |
| Sending… | the server has it, or takes it now | — |
| Waiting for the connection | a try did not get through | Undo |
| Your mail provider cannot be reached (P23.06) | the server answered that it found no provider, or the mailbox is `degraded` | Undo while it is still on this device |
| Waits until you sign in to this mailbox again (P22.34) | the provider refused the sign-in of the mailbox; the message leaves once it is renewed | Undo while it is still on this device |
| Sent. Your provider accepted the message (10 s) | the provider accepted it; never "delivered" | — |
| Not sent, with the reason | refused by the server or the provider, or the draft was changed elsewhere | Edit and send again (a new draft with the same recipients, text and files), Dismiss |
| This message may have been sent. Check Sent | nobody can tell; it is never sent again by itself | the same |

A message has one row there: "Sent" takes the place of "Sending…" at once (P22.36).
While a message has not left the device, the card asks to keep the tab open. "Not sent" and "may have been sent" are one line
of the card, which opens the list **Not sent** (P22.03, `UnsentList.tsx`): the first entry of the mailbox tree while there is
one, with the reason and both actions in the row. They stay there until the user acts, over a reload too; Dismiss asks first, as it deletes the text. A scheduled send stays in the list Scheduled until its
time; cancelled there it is a draft again. Signing out, switching the server and disconnecting the mailbox count all of these as
unsent mail, and the sync health line counts them. The seconds are not announced to screen readers. A bounce that arrives later is
ordinary mail. Locked by `apps/client/tests/app-send-outcome.test.tsx` and `e2e/a11y.spec.ts`.

**UX-10 in code (P10.06):** `apps/client/src/features/mail/Screener.tsx` in the workspace, over
`apps/client/src/store/screener.ts`. A switch in Settings (Reading and writing, P22.03), **off by default**; switching it on records the moment. While
on, a message waits in the **Screener** view (a View, with its count in the tree) when its From sender is new: no
allow/deny for the sender, no mail from them received before the switch was turned on, and the user never wrote to
them (To/Cc/Bcc of a message in a Sent folder); the same address is one sender across mailboxes and letter case. Mail
received after the switch whose sender is not synced yet waits too (Allow / Deny stay disabled until the sender is
known), so new mail never skips the Screener; older mail without a sender is not screened. Waiting mail and mail from denied senders stay out of
Important, Needs review and All Inbox; denied senders' mail is listed in **Screened out**, where it can still be
allowed. Allow / Deny on a row sends the override `screener_allow` / `screener_deny`
(`POST /v1/classifications/{message_id}/override`, `apps/client/src/sync/screener.ts`) and the local store records
the backend's answer by the sender's keyed address hash; a failed request says so and changes nothing. Switching it off
shows everything again and keeps the choices. Nothing is deleted, moved or queued at the provider (I-07). Choices made
on another device reach this one with the classification sync (P10.10), also when the sender becomes known later.

**UX-08 in code (P10.07):** Action Required, Awaiting Reply and Possibly missed in the workspace tree
(`apps/client/src/features/mail/ActionViews.tsx`), with a date filter and the one-action correction "Doesn't need
action" / "No reply needed" (a `task_correction` override, [ADR-0024](../adr/0024-task-correction-override.md)); the
message leaves only that view and stays in Important. Semantics: [smart boxes — action views](smart-boxes.md#action-views-and-safety-net-p1007-ux-08).

**Screens of the signed-in app (P22.02):** one at a time, each filling the window: **onboarding**, **mail** or **settings**
(`section.signed-in[data-screen]`, `apps/client/src/features/signin/SignedInView.tsx`).

- **Which one:** a mailbox on this device opens the mail, also offline. Without one the app says "Opening ToWhom…" until the
  server's account list answered, then shows onboarding; after 10 s it says that this takes long and offers
  "Settings" (devices, approvals), "Add account" and "Sign out", so a list that keeps failing or never answers locks nobody out of them.
  That decides only the first screen: onboarding stays until it is finished or left, although its new mailbox is stored on
  the device long before. Finished, it comes back only through "Add account" in Settings, or when the last mailbox is
  removed.
- **Mail** is the workspace with the Screener (UX-10) and the action views (UX-08); **Custom boxes** (UX-07) open in its
  place from the mailbox tree. **Settings** opens from the foot of the sidebar and holds the device list, the app lock, the
  approval queue (UX-16) and "Sign out"; onboarding has "Sign out" in its head too.
- **Back to mail** finds everything where it was: the open message, ticks, search and the row of the list, with the focus
  on what had it. While another screen shows, no key, timer or request of the mail runs. A composer is saved and closed
  before, and opens again with its text, its focused field and a chosen send time; one that nobody typed in opens again
  without leaving a draft, and a draft sent or deleted meanwhile does not come back. Images that were still loading are
  offered again; an unsubscribe on its way ends as done or failed after its one request.
- **After the app lock** (P22.47) the mail stands where it was too: the mailbox, the open message and the composer with its text and its
  focused field. That place is kept in memory only, as long as the sign-in shows.
- Code: `apps/client/src/features/mail/SignedInMail.tsx`, its production sources in `apps/client/src/app/mailArea.tsx`
  (own chunk), acting in the store's organization. Tests: `apps/client/tests/app-shell-screens.test.tsx`,
  `apps/client/e2e/shell.spec.ts`.

**UX-02 and the layouts in code (P11.02):** `apps/client/src/features/mail/MailWorkspace.tsx` with the sidebar
`MailboxTree.tsx` ([client](../architecture/client.md#client-rules)). The tree (P22.03) starts with the boxes over every mailbox:
Not sent (while there is one), **Primary** (the start view), **All Inbox**, **Starred**, Snoozed, Drafts, **Sent**, Scheduled, Follow-ups (while there is
one), **Archive**, **Spam**, **Trash** (P24.06) and the Screener's; **Focus** follows with the views of a decision model, then Smart and Library. What ToWhom computes is
marked "View" for screen readers, with the note that it never changes mail at the provider. **Folders in your accounts** (P24.07) holds the
provider folders that no box shows: the provider's Drafts ("Drafts in your accounts"), Important, All Mail, then the others by name, each a
"Provider folder" — a Gmail folder called "Important" stays a folder. Folders of the same role or path in several mailboxes are one row
([merge key](../development/folders/p24-shared-boxes.md#merge-key)) with the sum of their unread mail; with several mailboxes its title, and a tooltip for the
keyboard focus, say in which it is. The heading folds the list; the choice is kept on the device, and without an entry the section is
absent. An open row stays while one of its folders is left, else Primary opens.
**Folders** (P25.07, only on a server that keeps them) stand before those: the user's own, in the user's order, each with its icon in its colour, the name and the number of unread messages. Their hidden
badge says "Folder", so a provider folder of the same name is told apart. "+" opens the filter editor for a new folder; it opens at once when it was made, and the focus goes to its heading.
The "…" of a row (on hover, on focus, always without a hover and on a phone) has Edit filter (or Add filter), Pause filter (or Resume), Rename, Icon and color, Changes, Move earlier, Move later and Delete folder with the line "Your messages are not deleted". A deletion asks with the number of messages, and
its notice has Undo (`Z` too). A name that cannot be one is refused in the dialog; what the server refuses later is taken back with a notice that says why. While mail is still being read or
tested, the number says "at least" in the tooltip and to screen readers, and an empty folder says how far the scan is instead of being called empty. When another device deletes the open
folder, the start view opens. The list works like All Inbox; archive keeps a row in it, Spam and Trash take it out. Meaning and texts: [folders](folders.md); code: `apps/client/src/features/folders/`; tests:
`apps/client/tests/{app-folder-sidebar,folder-list-ui,folder-suggest}.test.ts*`. **The filter editor** (P25.08) is a dialog of two columns: name, look, suggestions from the name (a company whose mail is here, compared without accents, P26.20; the subject; or no filter), the filter as one
sentence and as cards; beside it the number of messages after saving and now, what comes in and goes out with the reason in words and a sign, and "Don't let in" for a sender. Under 960 px it is one column, on a phone the whole screen with the count over one
button; every condition has its own bin, all in one column, and a group "Remove this group" as a text at its lower end. A value goes on in the next line only after "@", "." or "-", and "or" stays beside the value after it (P26.17). Nothing is written before Save, whose button says how many come in and go out ("at least" until all mail was seen). A value in the filter and under "Except" is refused at both. Save first takes what the open fields still hold; what cannot be a value stops it in every
frame: each such field has its reason, the first one the focus, and both lie between head and foot, also over the keyboard of a phone (P26.13). `Esc` with changes asks, a text that is no value yet counts as one. A new folder opens in its name, an existing one at its filter: at a
question, else in the empty field, else on "+ or", which opens no keyboard; a filter that cannot be edited here at the title. When another device
changed the same condition, both versions stand there with a button each; an edit that waits for this answer is announced in the filter line of the folder's page. Code: `apps/client/src/features/folders/FilterEditor.tsx`; tests:
`apps/client/tests/{app-filter-editor,filter-draft,filter-sentence,folder-preview}.test.ts*`, `apps/client/e2e/folders.spec.ts`. **The page of a folder** (P25.09): icon and name, the "…" of its row, and under them the filter as one line that is one
button: it begins with the field, has three lines at most at every width and text size, leaves out whole values, groups and conditions with their number, and has the whole sentence as tooltip and for screen readers (P26.16). It turns into the editor in the same place, with what saving would do where the list was, as rows of the same height; "Widen" takes the unsaved filter into the dialog and "Shrink" back. There the values stand under their field, the readable sentence is for screen readers only, and
the foot has Cancel and Save in one row ("Pause filter" is in the menu of the folder and in the large form). The conditions take at most 55 % of the pane and scroll by themselves, so that three matches are whole in view at 900 px; in a window under 700 px the pane scrolls as a
whole, with the foot in view (P26.17). On a phone the line also says the number of messages and its scope, and opens the whole screen. Going to another list with unsaved changes asks. Paused, a change that waits and a filter of a newer app take the line's place; the scanned part stands below it. A row says "Also in" with
the first other folder (16 characters) and "and n more", or "Moved by hand"; the text of the message stands beside it with at least 6rem or not at all (P26.16). **Changes** lists what was done to the folder on any device, 50 a page, each with Undo; the focus stays on the row, what the undo did is said once. Undo of "Folder created" is the question of a deletion. Tests:
`apps/client/tests/{app-folder-page.test.tsx,folder-changes.test.ts}`. At the end **Accounts** has one row per active mailbox: colour, address and
the state of its connection in words, for the eye only when it is not connected. It has no folders and no number, and opens the details of the sync.
While more is below, a line and a shade lie over the lower edge of the tree. Counts of
mail are unread messages, counts of the other lists their entries; Starred and Sent have none. Above 99 a count reads "99+", and screen readers
get the exact number. Archive, Spam and Trash hold the mail of every active mailbox by the role of its folder (on Gmail, Archive is All Mail without
inbox, Sent, Drafts, Spam and Trash); their rows are always there, their counts ignore the account filter, and none of them is an inbox for notifications
(`apps/client/tests/app-shared-boxes.test.tsx`). Starred holds flagged mail of
every folder except Spam and Trash, Sent what is in a folder of that role; a row leaves them when its message no longer
belongs there: archive keeps it in Starred, and in Sent only on Gmail (P24.05, `leavesShown`, `apps/client/tests/{app-tree,app-starred,app-list-head}.test.tsx`). The list
head has the title (the `h1`), the account filter ("All accounts" / "Tüm hesaplar", the same words as in search, attachments, the palette and Settings, P26.20) in a list over several mailboxes (in a row of provider folders with the mailboxes that have it; one that has none does not narrow it), and New message while the sidebar's own
button is out of sight. All Inbox =
every provider-inbox message of the active mailboxes, any decision; a folder lists what the provider holds there, and
folder unread/total counts follow pending (optimistic) actions. The list header names the kind of list and, for provider folders,
their mailboxes. Layout by width: ≥ 1024 px three panes with a collapsible sidebar (the choice is kept on the device, P22.17; collapsed, the account filter shows only its icon; its text gives way before the heading does, P22.37), 640–1023 px list and reader with the
sidebar as a drawer over both (P22.02: the panes behind it are inert; `Escape`, a press beside it or choosing a box closes
it and gives the focus back), < 640 px one pane at a time ([Phone](#phone)). Styles (`src/design/css/`) use only tokens and logical properties, so dark, compact and RTL need no
extra rules; Chromium visual baselines cover light, dark, compact, RTL, two and one pane (`apps/client/e2e/workspace-visual.spec.ts`), and the screens of the shipped app in light and dark at 1440 and 390 px (`design-visual.spec.ts`, P22.08).
Since P11.18 the UX-01, UX-02 and UX-03 e2e scenarios (`apps/client/e2e/{inbox,workspace,reader}-support.ts`) run in Chromium,
Firefox, WebKit and the Electron shell (`playwright.surfaces.config.ts`, `verify:smoke`).
Pane resizing by drag is not built yet.

**The strip (P26.03,** `features/folders/FolderStrip.tsx`**):** once a folder is pinned, Primary and the pinned folders stand in one row over list and reader, over every list and the search, in the user's order, with the
number of unread messages ([counts](folders.md#counts)). It is a navigation with buttons, no tab list; the open one has `aria-current`, a line and a green icon, and the weight of the others, so the gaps are equal (P26.14). From 640 px what does not fit goes behind "{n} more" at the end,
with a dot, and words for a screen reader, when one of those has unread mail; the open folder is always in view. A name is cut after 16 characters; the tooltip and a screen reader have all of it. Opening a
folder moves no other item, and nothing moves under the mouse when a number goes. On a phone the strip stands with the list only, not in the search, and scrolls sideways while Primary stands still. The drawer covers it (`inert`).
Locked by `apps/client/tests/app-strip.test.tsx`, `apps/client/e2e/{overflow,a11y}.spec.ts` and the pictures `strip-*` of `design-visual.spec.ts`.

**Pinning (P26.04):** every folder of the user has a pin at the end of its row in the sidebar, always in view: filled = pinned, and its name says what a press does ("Pin {folder}", "Unpin {folder}"). The menu button of the row
comes beside it with the pointer or the keyboard, and always on a touch screen. When all eight places are taken, or another device took the last one meanwhile, a question beside the pin (a sheet on a phone) lists the eight; the chosen one
gives its place, and Escape, Back, the close button or a press outside change nothing. Unpinning has no undo; a notice says how many messages of the filter show in Primary again, also for a folder that gave its place. An item of the strip has a
menu with "Move earlier", "Move later" and "Unpin {folder}": right button, menu key, `Shift+F10`, or a finger that rests on it. The filter editor has the box "Pin above Primary", saved with the rest. Locked by
`apps/client/tests/app-pin.test.tsx`, `apps/client/e2e/{a11y,back}.spec.ts` and the pictures `ninth-pin-*`.

**A move to a folder (P26.06):** the row leaves Primary or the folder it was in at once, the next message opens, and its row has the focus, else the heading of the list; in All Inbox, a search and the lists of the provider the row stays.
One panel at the end of the reader pane, above the reply bar, says what moved where, also which other folder it left, with Undo; while a composer is in that pane it stands at the end of the list. When the pane is too low for all of it, the text under the message scrolls; title, close button and Undo stay. It takes no focus and stops no key.
It leaves after 10 s, by its button, by Escape inside it, with the next move, or when Settings opens; `Z` still takes the move back then. The time stands still under the pointer or the focus. Nothing goes to the provider.
Locked by `apps/client/tests/{app-move-question.test.tsx,folder-moves.test.ts}`, `apps/client/e2e/{folders,actions}.spec.ts` and the pictures `move-menu` and `move-once`.

**Make it permanent (P26.07):** under the moved message the same panel asks "What about the next ones?". "Only this message" is chosen; the others are everything from this sender and everyone at this domain, each with its number of messages, which follows
a moment later. At a public mail service a line says why the domain is not there; after a move to Primary the one other choice is "Don't put this sender in {source} anymore". Choosing one makes the panel longer and ends its time, also after going back: earlier mail (on) with the
last three, senders with a box each, other folders that take the sender, the pin when the folder is not pinned, and one button that says what it does and stays whole at the lower edge while the middle scrolls. No second window opens. While the folder is not pinned the panel says before the answer that this mail also shows in Primary, and after it how many earlier messages do; "out of Primary" stands only for the move alone or with the pin (P26.15). Then the panel says what came of it, with "Open filter" and one Undo for the filter and the
move together, and leaves after 10 s. By keyboard: "Make this move permanent" in the palette, arrows, Space, `Enter`; afterwards the focus is on the list. What is asked when, and every text: [folders](folders.md#moving-a-message).
Locked by `apps/client/tests/{move-choices.test.ts,sender-mail.test.ts,app-move-question.test.tsx}`, `apps/client/e2e/{folders,overflow}.spec.ts` and the pictures `move-{once,permanent,several,public,result}`.

**Dragging with the mouse (P26.08):** a row that is pulled 6 px with the main button is dragged: with all ticked ones when it is ticked, else alone, and then the ticks stay. Targets are the folders of the user in the sidebar and the strip, Primary for a message that is not only
there, and in the sidebar Archive, Spam, Trash and the folders of the accounts, which are real moves with their usual notice and no question. They get a frame without changing their place, in the strip 4 px from the next one; the one under the pointer shows its name in bold, in the strip as it is, and the card beside the pointer says what the drop does: "Drop in Archive", "Drop in {target}", for a folder of the accounts "Drop in {target} in your account" (P26.14).
A target where nothing would change or that is not allowed has no frame, and the card says why; the open list is none. "{n} more" opens after half a second of rest, and the sidebar scrolls within 40 px of its edges and up to 40 px beyond them, but not while the pointer is over a target that is whole in view. No text fades meanwhile: what is no target is in the muted colour, at 4.5:1 or more. Escape, another button, a window without focus and a dialog end the drag; no other key works
meanwhile. A drop elsewhere does nothing and says nothing. The focus stays in the list. Touch and pen do not drag: every drop is also in the Move menu (`V`). In the sidebar a folder, and in the strip a pin, is dragged to another place in its own list, shown by a line; that is
"Move earlier" and "Move later". Locked by `apps/client/tests/{gestures.test.ts,app-drag.test.tsx}`, `apps/client/e2e/{folders,actions,a11y,overflow}.spec.ts` and the pictures `dragging-*`.

**Names of mailboxes and folders (P21.12):** a mailbox is named by its own address in the tree, the filter, the rows, the
search, Settings and the agent consent page. The address is read once per mailbox and kept on the device, so it is there
offline; while it is not known the provider preset stands in, numbered when two are the same
(`features/mailboxes/mailboxAddresses.ts`). A folder with a role has a localized name: Inbox, Sent, Drafts, Trash, Spam,
Archive, All Mail, Starred, Important. Any other folder has its path joined by `/` (P24.02: `İş/Fatura`, whatever the
provider's delimiter is; the provider's name while the path is not known) without a leading `[Gmail]/` or `[Google Mail]/`, and
without `INBOX/` when every other folder of the mailbox stands under INBOX. When two folders of one mailbox would read the same (two with the role "sent", or a label called "Sent"), they keep
the provider's names or the whole path. In the tree a row that reads like another one or like a shared box also has the addresses of its
mailboxes: `Arşiv · deniz@kuzeyatolye.example` (P24.07). This is display only, in every place that names a folder (`features/mail/folderNames.ts`); the stored
name and the provider do not change (I-07). The consent page asks the server for the addresses of the chosen organization's
mailboxes and does not wait for them; two that would read the same show the end of the account ID. Locked by
`apps/client/tests/app-account-labels.test.tsx`.

**The reader's bar (P22.04):** `ActionBar` in `MailActions.tsx`; every action stands once, in the bar or in its More menu.
From 768 px: archive, delete, move, snooze, star, read / unread, More, and at the end the previous and the next message. From
640 px star, read / unread, previous and next are the first entries of More; below that the bar starts with Back, and there is
no previous and next. More also has Follow up, Report spam / Not spam, Unsubscribe (only when offered), Details, Show source
and, where there is no Back, "Back to the list". The other open messages of a conversation have their own More with Reply, Reply all
and Forward (not on a draft; also while the text is missing) and the last three tools, and a button that folds them (P22.35). A message that is not on this device has only the tools that read. The answers stand in a bar below the text and
cover nothing. Without an open message the pane says so and names the keys that lead to one, as they are set; a touch screen
gets no keys, and one pane shows the list instead. Locked by `apps/client/tests/{app-reader-bar,app-reader-empty}.test.tsx`
and, for sizes, overflow, themes and axe, `apps/client/e2e/{reader-pane,a11y}.spec.ts`.

**UX-03 in code (P11.03):** `apps/client/src/features/mail/MessageReader.tsx`. **Thread view:** the messages of the
opened message's thread in the same account (never across accounts), oldest first; the opened one expanded, the others
collapsed (sender, snippet, time) until clicked. Of more than four, the first and the last two stay and a button in each gap
brings the messages of that gap; the opened one and an unread one are never behind it (P22.04, P22.47, `apps/client/tests/reader-thread-view.test.tsx`).
**In place (P22.35):** a collapsed message that is unread says so; opened, it is marked by the
[mark-read preference](#mail-actions-and-undo) once its text is there, at most once per opening. Opening and folding take the focus
along. A message that arrives shows in the open conversation, and nothing that had a row goes behind a button then. A mail address
clicked in a message starts a message here, from the mailbox of that message, with only the To, Cc, subject and text of the link,
bounded; nothing is sent. Locked by `apps/client/tests/{app-conversation,mailto}.test.ts*` and `apps/client/e2e/conversation.spec.ts`. **Real sender and Reply-To** (`src/reader/sender.ts`): the actual
address always shows next to the display name, with "To: you and …" and the mailbox under it; "you" is only the mailbox's own
address, never an alias or a look-alike. A display name showing another address gets one warning directly under the head,
before everything the sender wrote; Reply-To shows whenever replies would not go to the sender, in that warning or, alone, as a
neutral note (newsletters do that too). **Encrypted mail** (P22.47): without a text, one line says that ToWhom cannot show it; for S/MIME "encrypted or signed", because its type does not tell. **Quoted history** (`src/reader/quotes.ts`, same markers as the
server segmentation) is collapsed behind "Show quoted text" and opens in its own sandboxed frame. **Details** (P21.12)
lists From, To, Cc, Bcc, Reply-To, the date and the authentication results, then every header field, all as text and bounded; a cut list says so. The results row (P21.14) shows only what the backend names in `authentication_results`: the topmost
`Authentication-Results` of a server in `TOWHOM_TRUSTED_AUTHSERV_IDS`. Without one there is no such row; the header itself stays in the
list below, where a sender can have written it. **Show source** asks the
backend for the raw message on the click only and shows at most 1 MiB [PROPOSED] of it escaped in the sandboxed frame; it is
never kept. The header fields come with the body and are kept with it
([ADR-0034](../adr/0034-client-caches-sanitized-html.md)); a copy from before that asks for them once when Details opens. Both are in the More menu and take the focus when they open (P22.04). A
server that sends none is reported as "not available". Locked by `apps/client/tests/app-message-details.test.tsx`. The message's
attachments are listed from its metadata as in UX-11 (P11.08), inline parts excluded. **At every width (P22.31)** the message is
whole: it takes its height again when the window, the pane or a phone turns, and keeps the place; a mail of a fixed width is made
smaller until it fits, to half its size at most, then it scrolls sideways. Web and mail addresses in plain text are links;
a mail address opens a message to exactly the address shown, also with an apostrophe in it (P22.43).

**Mail actions in code (P11.06):** the workspace action bar acts on the open message or a selection: Archive, Delete
(moves to the provider's Trash), Star / Remove star, Mark as read / unread, Move to a folder of each message's own mailbox. The
list shows the result at once (≤ 50 ms in the e2e gate), the store commits it as desired-state outbox actions and a
notice says what changed, with **Undo**: an action not yet sent is cancelled; one already sent is reversed by new
actions back to the previous state (read/star value, previous inbox folder; on JMAP every folder the message had, P20.26; on Gmail without the label the move added, P22.33). A selection across mailboxes becomes one
action per mailbox and at most 100 messages per action; messages that cannot change (removed by sync meanwhile, a
folder that is gone) are counted in the notice ("Archived: 2 of 3 messages. 1 could not be changed: …").
"Undone" appears only when every message is back (P20.09). A move that was already sent says "1 message is being moved
back." instead: the provider still has to do it. So does the undo of an action that failed at the provider: a part of it
may be done, so every message is sent back (P20.21). So does the undo of an action whose answer was lost, because it may
be done; without a network nothing was sent, and it is simply undone (P20.24); the same when the server
refused it because of too many requests (P20.25). Else "2 of 3 undone." or "Could not be undone.", followed by
where the rest is ("1 message is in Trash."): Trash, Archive or All Mail, or the chosen folder. Where a Gmail label cannot be
taken away again (All Mail is hidden from the app) the notice adds "The label {folder} cannot be removed and stays." and waits to be closed (P22.33).
On Gmail one mail is one row with several folders (P20.11): archive or a move takes it out of the inbox list and leaves it in
its other label lists and in All Mail, and the move menu names only folders that would change something, never Starred, Drafts or Sent (P22.32); elsewhere Drafts and Sent are for drafts and own mail only (P26.18). Another provider's
All Mail folder is a plain folder: a moved mail is shown only where it went (P20.23).
**Mark-read preference** "When I open a message" (Settings, Reading and writing): mark it as read (default), after 3 seconds, or leave it unread.
The automatic mark-read is quiet: no notice, and it keeps the ticked rows and the selection bar (P11.12).
Nothing is marked before the stored preference was read, nothing when it cannot be read, and never before the text is on the
screen: a message whose text did not load stays unread (P22.34). An opening marks at most
once: "Mark as unread" on the open message stays until the message is opened again (P21.02).
**Next message (P21.02):** when the open message leaves the list (archive, delete, move, spam, snooze) the next older row
of the same list opens, else the newer one, else none; one pane returns to the list. The user did not choose that message, so
under "Mark it as read" it is marked only after 3 seconds. **Report spam** moves each target to the Spam
folder of its own mailbox; when all are in Spam, **Not spam** moves each to its own inbox (P24.04). A selection of both kinds, or with
a draft, has neither. Where only some of the selected mailboxes have a Spam folder the item is off with "Not in {accounts}"; where none has one there is no
button. No text claims that the provider learns from it.
**A selection over several mailboxes (P24.04)** has Move too: one row for the folders of the same name or path
([merge key](../development/folders/p24-shared-boxes.md#merge-key)) and one each for Inbox, Archive, Spam and Trash; Archive of a Gmail mailbox is its All Mail,
also when all of the selected mailboxes are Gmail (P24.09).
Each message goes to the folder of its own mailbox, with one notice and one Undo. A row that one of the mailboxes does not have stays in
the menu, off, with "Not in {accounts}": typing finds it, the arrows and `Enter` pass over it. A move is never made for a part of the selection because
a folder is missing. A message that is in the chosen folder already stays as it is and is not counted, so on JMAP it keeps its other folders;
only one that is in Spam or Trash as well leaves those, and on Gmail the inbox, because its other labels stay. For messages of one mailbox the menu is that mailbox's own folders, as before.
**In the shipped app (P21.02):** `mailArea.tsx` hands the workspace its `actions`; a queued action or undo starts the
outbox of its mailbox at once. Locked by `apps/client/tests/app-mail-actions.test.tsx` and
`apps/client/tests/app-triage-flow.test.tsx`.
Rolled-back actions after the backend answered surface with the pending-operations view of UX-13 (P11.09).

**Search in code (P11.07, UX-05):** the search opens in place of the list head (P22.03) by its icon, by `/` or from the
palette. `Escape` empties the form, then closes it, and the list from before is back at its place; choosing a mailbox, view or
folder closes it too. The down arrow in the field goes to the first result, and the empty reader says so while the field has the focus; from
there the keys of a list work (P22.44). A form (free
text plus Filters: From, To, Subject, From date /
Until date as whole local days with the end day included, Has attachment, Unread only, Mailbox, Folder of that mailbox);
the chips Files and Unread switch at once, From, Date and Account open the panel at their field, and a filter that is chosen
while results show searches again. The words are marked in the rows (`markMatches.tsx`: folded, as text, never markup).
Results are newest first; every term must match; Turkish casing and diacritics fold (ışık = IŞIK = isik, çağrı = cagri)
and CJK words are found inside unsegmented runs (ADR-0002 tokenizer). Disabled mailboxes are never searched. **Local
first:** the device's results show at once under a **coverage line**: how the server search stands, and
behind Details what this device covers ("2 found on this device, in 2 mailboxes with 5
messages. Full text is on this device for 2 of 5 messages."; mailboxes still syncing are named; a capped result says
so). Only for mailboxes the device cannot answer in full (syncing, envelopes missing for a text filter, bodies missing
for free text) the server-side provider search is asked; what it adds is listed after the local results and marked
"From the server", never twice; the line then says how many it added and whether the search is complete, or that the
server search is unavailable / failed and the results are this device's only. Filters on metadata alone (dates, unread,
attachment) never need the server. A search with no term and no narrowing filter, an end date before the start date
or an invalid date is explained and not run. The backend endpoint is `POST /v1/search` (P8.21); a backend without a
configured search answers `provider_unavailable` and the line says server search is not available.
**In the shipped app (P21.03):** every result opens and can be answered. One that is not on this device yet is read from
the server, says that it can only be read and answered, and has no actions until it arrives by sync; offline it says it
needs a connection and offers a retry. Mail that is only in Spam or Trash is left out until "Search Spam and Trash too"
under the results, or a chosen folder. When the server did not search everything, the line names the mailboxes it was
asked for (the answer does not say which one was cut). Choosing a mailbox, view or folder ends the search. Locked by
`apps/client/tests/app-search.test.tsx`.

**Attachments and contacts in code (P11.08, UX-11):** `AttachmentExplorer.tsx`, `ContactsExplorer.tsx` and the
reader's attachment list (`Attachments.tsx`) ([client](../architecture/client.md#client-rules)). The **attachment
explorer** lists every file of the mail on this device (never inline parts, never a disabled mailbox), newest message
first, each with its kind and size and the message it came with (sender, subject, date, mailbox), with **Open
message**; it searches words of the file name with the search folding (Kasım = KASIM = kasim, CJK inside names), and
narrows by kind (image, PDF, document, spreadsheet, presentation, text, archive, audio, video, calendar, program,
other) and mailbox; a note says files are listed from the mail on this device and are not copied to the server. File
names are cleaned before they are shown or saved (no directories, control, bidi-override or zero-width characters).
**Preview** exists only for raster images (PNG, JPEG, GIF, WebP) and plain text, only on click; the bytes come through
the backend and must really be what the name and type claim (a program named "photo.jpg" is refused with a reason) and
stay within 10 MiB (image) / 1 MiB (text); they are shown in a sandboxed frame under the reader CSP, text as text.
The preview is one dialog for all files of a message (P22.04, `FilePreview.tsx`): a click on a card opens it, its icon saves;
previous and next walk the files, only the file on show is asked for, and leaving it cancels that request (a running save goes
on, `fileTransfer.ts`). PDF, SVG, HTML, documents and archives are not previewed: the dialog says why and offers Save. **Programs** (executables, installers,
scripts, macro-enabled Office files — by name or declared type, whatever else the name claims) are marked "Program"
on the card, have no preview, and the card and its icon both lead to the warning in the dialog; nothing of them is asked for
before "Save anyway" there, which is the confirmation; **Save** hands the file to the platform as a
download and the app never opens any file. **Contacts** lists everyone who sent or received mail on this device (one
entry per address, case-insensitive; the last display name seen), most recent contact first with the message count,
searchable by words of the name or address; a contact shows their messages newest first with the role they had (from
them / to them / Cc / Bcc; "Show older" pages back) and the files they sent. Everything is read from the local
store; the attachment bytes come with the backend stream (P8.15); a refused stream makes preview and save say the file is
not available from the server. Search matches whole words, not prefixes. The explorer and Contacts are not mounted in the
app shell yet (P6.11).
**In the shipped app (P21.04):** the reader's Save and Preview work: the bytes come through a stream grant and Save hands
them to the surface's `saveFile`. A dismissed save dialog is no error (Save is there again); a surface that cannot write
the file says "The file could not be saved." (always so on iOS and Android: their shell has no file plugin yet); without
a connection both say they need one and a later click tries again.

**Reconnect a mailbox (P20.13, UX-12/UX-13, [ADR-0033](../adr/0033-mailbox-credential-renewal.md)):**
`features/mailboxes/ReconnectMailbox.tsx`, over the mail list with the mailbox's name (the tree marks the mailbox), in Settings → Accounts (there in a dialog, P22.07) and in onboarding
step 4, while the state is `auth_required`: the password field of onboarding (`SecretField.tsx`, P22.19: it takes the focus when the form opens
and after a refusal, and is then brought on screen, P22.37) with the preset's app-password help, for Gmail as three numbered steps (a Microsoft mailbox gets the provider's page). The field is emptied before `PUT …/credential` leaves, with a new Idempotency-Key per
submission; the password is stored nowhere on the device. The mailbox then says Connecting; when the provider refuses that
password too, the form is back. Without a recent sign-in the backend answers `step_up_required`: **Sign in again** saves the
open composers and starts a sign-in that asks the identity provider to authenticate now (`prompt=login`) without ending the
session, so local work stays, and returns to the form. When a composer cannot be saved it says so and stays on the page.
When the backend refuses that sign-in (`access_denied`; P20.15: also when the provider names no sign-in time), the app says
that the server did not confirm it and whom to tell; disconnect and account deletion say the same beside "sign in again".
`degraded` says that ToWhom keeps trying. Locked by `apps/client/tests/app-connection-state.test.tsx`.

**Connection and sync health in code (P11.09, UX-13):** `SyncHealth.tsx` over the model in `syncHealth.ts`
([client](../architecture/client.md#local-storage-and-offline)), shown when the workspace gets
`health`, which the shipped app passes (P21.02: the session's mail runtimes, also of a mailbox added later, and the
surface's storage status, which is only read; `apps/client/tests/app-health.test.tsx`). P22.03: the foot of the sidebar
says the state in a few words with a dot and opens the details in a dialog; over the list a notice with **Retry now** shows only for a
problem that is not one mailbox's sign-in or an unsent message, which have their own place; a hidden status tells every change
to screen readers. The **state** is, most urgent first: Offline (no response at all), The ToWhom server is not available
(the backend answered 5xx / 429), Sign in again (401/403), A mail provider is having problems (the backend reports a
mailbox `degraded`, or a message waits because the server could not reach its provider, P23.06), Some changes need your attention (a rolled-back change, a mailbox that needs sign-in), Syncing…, or
Up to date — with **Last synced** (the stalest active mailbox; "never on this device" until one run succeeded; kept in
the store across restarts) and how many changes wait to be sent; a plain-words explanation says what still works and
that nothing is lost. **Retry now** renews the session and runs every mailbox's sync, the list of accounts and the waiting changes of folders in one press, and so does the connection coming back (P26.21);
while it runs the button says so and a second press adds nothing. The first sync that gets through again runs the changes too: what waits for a retry goes with it, but not before a pause that the server itself asked for with 429
(P22.34). The state is Offline as soon as the browser says that there is no connection, and while a change waits the foot says
"Changes waiting to be sent: {count}" and not "Up to date" (P22.34). One mailbox that needs a sign-in is named there, "{account}: sign-in needed"; a name without room is cut in its middle,
the words after it never; several are counted, "{count} accounts need a sign-in" (P26.18). **Sync details:** each mailbox with its state and last sync; pending changes (waiting, will be retried,
sent and waiting for the provider to confirm, messages waiting to be sent); each change that was **not made** with its
reason (changed on the server meanwhile, not accepted after several tries, outcome unknown, refused), **Try again**
(back in the queue with a new idempotency key) and **Dismiss**, which the mail list follows; **storage** (what offline mail uses, the quota the
surface reports and, unless storage is persistent, "This device may clear the offline copy … downloads again"); and
**Offline mail** per mailbox (Last 7 / 30 / 90 days, Last year, All mail). Narrowing first says how many messages
(and how much) leave this device and that nothing changes on the server or at the provider; Cancel keeps everything.
Older mail stays listed and searchable by its metadata and opens online; its body is not kept.

**Remote content, links, unsubscribe in code (P11.04):** remote images stay blocked behind a notice until the user
chooses **Load images**; each server placeholder is then fetched by index through the backend image proxy
(`src/reader/remote.ts`; the client never sends or opens the remote URL), and only sniffed PNG/GIF/JPEG/WebP bytes
up to 1 MiB enter the sandboxed frame as `data:` URLs (the frame CSP is unchanged). In the shipped app since P21.04:
every open starts blocked, also in the junk folder; without a connection the notice says so, keeps the images that came
and the same button asks for the rest. Links open only on click and only
http(s)/mailto, through the platform's system-browser path. **One-click unsubscribe** (`src/reader/unsubscribe.ts`)
is offered only for exactly one `List-Unsubscribe` with a safe HTTPS URI, exactly one
`List-Unsubscribe-Post: List-Unsubscribe=One-Click` and a DKIM signature covering both; never for mail in a junk
folder, flagged `phishing_suspected` or with a spoofed display name (a notice says why), and never before the
account's folders are known. It is asked for in the More menu; a dialog names the sender's list and the target host, and what came of it stands in the message (P22.04); the backend makes the POST from the message ID
alone. No mailto unsubscribe (it would send mail, I-08). Since P21.12 the header fields it needs reach the shipped app, also on
a cached open; when the server refuses (`409`), the reader says that this sender offers no verified one-click unsubscribe
(`apps/client/tests/app-unsubscribe.test.tsx`). P8.20 scope: contract + backend; the proxy fetches by message + placeholder index
from the server pass's `remote_images` list (never a client URL) through the P7.04 egress guard, forwards no cookies,
referrer, client IP or user agent, enforces size/time/type limits with sniffing and keeps no cache (I-06); the
unsubscribe POST (`List-Unsubscribe=One-Click`) re-reads and re-checks the headers from the provider (DKIM through the
provider's trusted `Authentication-Results`, never for junk/phishing-flagged mail), goes through the egress guard and
is rate-limited and audited; SSRF and cross-tenant negative tests.

**Image proxy and unsubscribe endpoints (P8.20):** `GET /v1/accounts/{id}/messages/{mid}/remote-images/{n}` and
`POST …/messages/{mid}/unsubscribe` (`backend/crates/service/src/remote.rs`; outbound
`service/src/remote_http.rs`, every hop through the egress guard; client sources `apps/client/src/sync/remoteContent.ts`).
Images: http(s), at most 3 redirects, 1 MiB, 10 s, fixed `User-Agent: ToWhom`, served only as sniffed PNG/GIF/JPEG/WebP
with `nosniff`, sandbox CSP, `Cross-Origin-Resource-Policy: same-origin`; unknown index, refused target or non-image
→ 404, over the limit → 413, remote failure → 503. Unsubscribe needs a `manage` grant; the POST is HTTPS only, follows
no redirect, is limited to 30 per user and 30 per account per hour (engineering defaults) and audited as
`mail.unsubscribe` (succeeded/denied/failed). The "trusted `Authentication-Results`" is the topmost one, and only when
its authserv-id is in the deployment's `trusted_authserv_ids` list; with an empty list nothing qualifies (fail closed),
and a message that does not qualify is 409 `conflict`. `towhom-api --real-providers` wires
the account adapters and takes the list from `TOWHOM_TRUSTED_AUTHSERV_IDS`; without them the endpoints answer 503.

Invariants behind specific rows: UX-10 never mutates the provider (I-07, [ADR-0019](../adr/0019-virtual-boxes-never-mutate-provider.md)); UX-11 keeps no attachment copies on the server (I-06); UX-16 is the human approval point of the draft-only MVP (I-08, [automation](../architecture/automation.md)). Box semantics behind UX-01, UX-02, UX-07, UX-08: [smart boxes](smart-boxes.md).

<sub>Blueprint §3.3</sub>

## Workflows

### Opening messages

- Opening a message renders from local cache; mark-read follows user preference. If the body is not cached: skeleton, then fetch through the backend. Opening never waits for a full sync. (I-03)
- An HTML message looks the same on every opening, online and offline (P21.08). Its embedded images are fetched again, so offline they are missing; remote images are blocked again on each opening. A message too large to keep on the device opens offline as text, with a note that this is a simplified version.
  Basic inbox, reader and plain composer: P6.07 ([client](../architecture/client.md#client-rules)); a body the
  server cannot provide shows "not available" with a retry; a queued send says it stays on the device and is sent
  once when the connection allows.

### Notices

P22.02, `apps/client/src/features/shell/`: one place on every screen says what became of an action and what becomes of a send,
under the sidebar from 1024 px, across the bottom below that. It has a row of its own and covers no row, field or subject.

- **One exception (P26.06):** a move to a folder of the user is told by its [panel](#screens-and-acceptance-criteria) beside the message and not here. What became of its Undo, and a refusal by the server, are told here.
- At most two cards: the newest mail action, snooze or follow-up (P22.17), deleted draft or scheduled message (P22.15), and the [outgoing sends](#screens-and-acceptance-criteria).
  Undo works on every screen.
- A settled notice and "Sent" leave after 10 s; the time stands still while the pointer or the focus is on the card, and a bar
  that is not read out shows the rest. A partial result, a refused undo and the line about unsent messages stay until the user
  acts, and so does the one of a [message that was not sent](#compose) because its composer closed (P22.44). The notice of a deleted draft leaves when its undo really ends, also under the pointer: the store deletes it then.
- **"Notify you about new mail?"** shows there once per device, when the first new message came, nobody chose yet, the
  browser does not forbid notifications and something would announce mail here ([client](../architecture/client.md#notifications)).
  It waits until no other card is there. Only its button asks the browser; a refusal says once where to allow it. Either
  answer, and either notification switch in Settings, is the last word.
- Tests: `apps/client/tests/{app-notices,app-notify}.test.tsx`, `apps/client/e2e/shell.spec.ts`.

### Back

The browser's Back, its gesture and the back key of a shell close what opened last (P22.30). While something is open they never
leave the app.

- **What counts as open:** a message, a box or list other than the first one, the boxes and the drawer, the search, Settings, on a
  phone each page of it, one mailbox in Settings, the custom boxes, a screen of "Add account" with a way back, every menu and dialog,
  the palette, the file preview, the composer, ticked messages, on a phone the question after a move (P26.09), and the form that renews a sign-in over the list (P22.44). Another message, box or page in the same place takes the place of the
  one before; it is not one more step.
- **The composer** becomes a bar beside the list; on a phone it is saved and closed. Back never discards a draft.
- **What cannot be closed now**, such as a dialog whose request runs, stays, and the app stays with it.
- **Forward** opens the message again while the same list still has it; it opens nothing else.
- **The address** stays the same. An entry of the history holds the number of open things, never a subject, an address or an ID.
- **Keys:** a browser has its own. The desktop app has `Alt+Left` / `Alt+Right`, on a Mac `Cmd+[` / `Cmd+]`, and the back
  button of a mouse on Windows and Linux; no command can take these keys.
- Tests: `apps/client/tests/back.test.tsx`, `apps/client/e2e/back.spec.ts` (three engines, 390 and 1440 px),
  `apps/shell-electron/tests/{policy,electron}.test.cjs`. The back key on a real Android phone: NOT RUN.

### Phone

Below 640 px (P22.08; `design/css/narrow.ts`, `MailWorkspace.tsx`):

- **One pane at a time:** boxes → list → message. Back shows the list at the same place with the focus on the row that was
  opened; this holds for a search, for the lists that are not received mail (`EntryList.tsx`) and on the way back from
  Settings. Choosing the box that is shown already also keeps its place; another box starts at its top.
- **The bar under the list** leads to the boxes, the search and a new message. It takes its room from the list, covers no row and
  is one row at 360 px in both languages.
- **Keyboard on the screen** (P22.20): it takes its room from the app, so the lower bar of the composer stands on it. Android's
  browser shrinks the page (`interactive-widget` in `index.html`); for Safari on iOS `src/app/keyboardInset.ts` follows
  `visualViewport`. Seen on a real phone: NOT RUN, in the owner's trial.
- **While somebody writes and the keyboard is open** (P22.46) at least 72 px of the form stay on screen. Up to 448 px of height the notice of
  sends shows only the first one, with its state and Undo, and another notice is one line with its button under it; both are whole again
  without the keyboard or the composer. The notes of the composer itself scroll. A phone turned (up to 320 px) has no format buttons.
- **Heads:** the date of a message stands under its addresses, as it does below 768 px beside the list (P22.37); the server's name in onboarding has a line of its own.
- **Composer:** alone on the screen. Close and Send are in its head, the send times in its bar, so the keyboard hides neither. The
  save state is a check mark there, with its words for screen readers and as a tooltip, so Send never moves (P22.18); with the largest text the title is shortened instead (P22.46). It
  has no smaller or larger size. Close keeps the draft and goes back to where the composer was opened. When a window
  shrinks, a minimized draft is saved and closed, and an open composer fills the screen.
- **Menus and dialogs** are sheets from the lower edge; a press beside one closes it and reaches nothing under it. The palette
  and the file preview fill the screen. Shortcut keys are not shown in menus.
- **Boxes** (P24.08): the head has the name, Search, New message and, last, **Close** (`[data-action="boxes-close"]`). Close, Back and
  `Escape` lead to the list at the same place, with the focus on its heading; the wide New message button is not drawn here. At text size 2 the head may
  wrap. Rows, account rows and the heading that folds are at least 44 px high; the tree is the only thing that scrolls (P22.37), and the
  foot stands under a line. The drawer from 640 px on has no Close: the scrim, `Escape` and choosing a box close it.
- **The strip** (P26.03): one row over the list, 44 px high; the open folder, and one that gets the focus, is scrolled into view.
- **Selecting** (P26.09): a finger or a pen that rests on a row for 500 ms and moves less than 10 px ticks it, at every width; the box in place of the avatar does the same without a gesture. No click, menu or selected text follows, and a finger never drags. While
  rows are ticked, a press on a row ticks or unticks it instead of opening it. The count and Clear stand in place of the list head, and in place of the bar under the list "Move to folder", archive, delete, read / unread and More, each action once; the strip is off (`inert`).
- **Move to folder** (P26.09, `features/folders/MoveSheet.tsx`): from that bar and from the reader the list of the Move menu is a sheet with the messages on a card, the search, the groups and a close button; Archive, Spam and Trash are three buttons in one row. With a finger the focus is on
  the card, so that no keyboard covers the folders; with a mouse it is in the search. When the keyboard or a turned phone leaves up to 448 px, the card gives way. After the move the list is on the screen with the focus on its heading, also when the message stays in it.
- **The question after a move** (P26.09) is a sheet at the lower edge, at most 92 % high, and no dialog: the list over it scrolls, a message opens, and the question goes along. Its button stays at the lower edge while the middle scrolls. It covers the bar there, which is off meanwhile; over
  ticked rows it stands above their bar. Back and the close button end it as "Only this message"; each touch in it starts its 10 s again. A window that becomes wide or narrow keeps the question and the answer as far as it was given. A long press in the web view of a real iPhone (text loupe, preview): NOT RUN (MV-11).
- **A mailbox that needs a sign-in** is named over the list, with the way to sign in, and has its state in Boxes too.
- **Snoozed, Scheduled, Follow-ups:** the button stands under its row, the
  mailbox beside the name, and a time is not broken.
- **Settings** is its list of pages first; a page leads back to it (`data-stage`).
- **Sizes:** a control is 48 px high, everything else a finger can press at least 44 px, a link too: its text keeps its place and the
  area around it takes the press; text in a field is at least 16 px, because iOS
  zooms into smaller text. The edges of the screen keep the insets of the device free.
- **Search filters** (P22.46, at every width): the fields scroll, the Search button under them is always whole on screen.
- Tests: `apps/client/tests/{app-phone,app-phone-move,keyboard-inset}.test.*`, `gestures.test.ts`, the pictures `phone-*` of `design-visual.spec.ts`; `apps/client/e2e/{phone,small-phone,narrow-heads}.spec.ts`; `apps/client/e2e/overflow.spec.ts` measures every screen from 360 to 1440 px, in English and
  Turkish, right to left and at text size 2; `e2e/states.spec.ts` runs axe on every screen at 390 px.

### States

What a pane shows without content (P22.08): an icon, what happened, one sentence, at most one main action
(`design/controls/StateView.tsx`, `features/mail/listStates.tsx`). The boxes, the search and New message work in every state.

| State | What it says | Action |
|---|---|---|
| Empty list | In the words of that list: inbox, folder, Starred, Sent, Archive, Spam, Trash, Drafts, Snoozed, Scheduled, Follow-ups | none |
| First read of a list | Rows without text, as high as rows, after 200 ms; never over rows that are there | none |
| The list cannot be read | The copy on the device failed, the mail is safe on the server. Rows that are there stay, under a notice | Try again |
| Reminders cannot be loaded | They are kept on the server. Scheduled says it of scheduled messages, and that those waiting on this device are shown (P22.36) | Try again |
| Offline | A neutral notice with the last sync and the number of waiting changes; reading and organizing go on. The composer says that Send queues the message | Retry now |
| Sign-in needed | The address of the mailbox; an inbox without rows is then not called empty | Reconnect |
| Reader, no message open | "Select a message to read it." with the keys; while rows are ticked "{count} messages selected" without them (P26.18). An open message stays | none |
| No active mailbox | Connect one. Without any account the app shows onboarding instead | none |
| Search, not started | What is searched | none |
| Search that could not run | The same as a list that cannot be read, never "no result" | Try again (runs the search again) |
| No result | The filters by name; without a filter, to check the spelling | Remove filters (the words stay) |
| Text of a message | Its own sentence for offline, not available and failed; reply and archive stay. A request that got no answer is made once more before that, and a text that is missing comes by itself when the connection or the server is back (P22.34) | Try again; the focus stays with the message |
| File preview | The same three; Save stays | Try again |

Locked by `apps/client/tests/{app-states,app-waiting}.test.tsx`, `apps/client/e2e/{states,waiting}.spec.ts` and the baselines of `e2e/design-visual.spec.ts`.

### Mail actions and undo

- Archive, delete, move, star and read are optimistic; undo cancels the pending action or reverses a sent one, and never claims more than it restored. **Undo Send** is a pre-submission delay (5–30 s, configurable), not a recall after the provider accepted the message.
- **Snooze and follow-up (P22.17)** are told once the server took them: "Snoozed until {time}" or "Waiting for a reply until
  {time}", with Undo. Undo and `Z` end it, or bring back the time it had before; pressed before the server answered, they wait
  for it. One that failed says what did not happen and why ("Not snoozed. This needs a connection."), stays until it is closed or
  the next action comes (P22.34), and leaves nothing for `Z`. Of several messages only those the server took leave the list, and
  the notice counts the rest. An Undo that failed says so and stays.
- **A move to a folder of the user (P26.06)** is no action on the mailbox, but `Z` treats it as one: it takes back the last thing done, whichever kind that was, and nothing older. "Undone. {count} messages are back where they were."
- **Archive and Delete work only where they change something (P22.17):** not Delete in Trash, not Archive for a message
  that is already archived. The buttons keep their place there and are off (P22.32), so a second click on Archive never meets
  Delete. Their keys do nothing, and in a mixed selection only the messages that move are counted. A mailbox without a folder to
  archive to (no Archive, and no All Mail of Gmail) never offers Archive: the server would refuse it (P23.06).
- **Lists tell the truth (P22.32):** a row whose headers are on their way shows two grey lines and says "Loading message…";
  "(unknown sender)" and "(no subject)" are only for mail that has none, or whose headers the server cannot give. The Sent view
  and the provider's Sent and Drafts folders name the recipients ("To: …", else Cc and Bcc, else "No recipient"), also when
  that folder is searched.
- **A draft in the provider's Drafts folder (P22.32)** has no answers, no Report spam and no follow-up. One line says that it is a
  draft and goes on where it was written; when this device has the same draft (mailbox, subject, recipients), "Continue
  writing" opens it in the composer. Several drafts with the same mailbox, subject and recipients are told apart by the beginning
  of their text; where that does not decide, the line says so and offers the Drafts list instead of opening one by a guess. That
  includes a short draft whose whole text is the beginning that the server cut from a longer one (P22.38), and two that differ only in the
  signature or the quoted text, which the server leaves out of the beginning.
- **Which row leaves the list (P24.05)** is decided for each message by the folders it has after the action. An archived message leaves
  Spam, Sent and its own folder at once, because the provider moves it to Archive; on Gmail it keeps its labels, so its row stays in
  them. In a selection over several accounts some rows may leave and others stay; the notice counts them all, and the open message
  moves on only when its own row left (`leavesShown` in `mailActions.ts`, `belongsTo` in `store/importance.ts`).
- **An action on a search result (P22.32)** takes the row away only when the message no longer fits: in one folder as in that
  folder's list, else only when it goes to Trash or Spam and those were not searched.
- Shift with a second checkbox gives the rows between the state that one gets (P22.17).
- Batch actions are split per mailbox, respect provider limits and show partial success. Lists are virtualized with cursor pagination.
- New mail, an action or an undo never empties the list and never moves the row being read; at the very top of the list new mail is visible at once (P21.08). Another selection or search starts at the top.

### Compose

- **Beside the message (P22.05, `features/mail/Composer.tsx`, `design/css/composer.ts`).** Reply and Reply all open under the message, in the
  lower 52 % of the reader; the message scrolls above. Beside any other message the same answer is a window, and it is under its own again
  when that one is open (P22.36). The answer to an older message of the open conversation is a window too, from the start (P22.40).
  A new message and a forward are a window over the lower end of the reader, which fills it below 1280 px. A reply gets the room of a window for its review, and while its rows and notices leave less than
  128 px for the text; then it has its size back. One pane shows the composer alone ([Phone](#phone)).
- **Minimized** the draft is a bar with its subject and is saved; the same text, field and cursor come back. There is one composer
  at a time: a second one saves and closes the first. Close, `Escape` and Delete draft (with Undo) are always there.
- What a key or button does while a composer is open:

  | | It covers the message | Window from 1280 px | Reply | Minimized |
  |---|---|---|---|---|
  | Archive, move, star … without ticked rows | nothing | the open message | the open message | the open message |
  | Reply, Reply all, Forward | off | saves and closes this one first, unless it is that answer | off | the same |
  | The open message leaves the list | it closes, the composer stays | the next one opens | the next one opens, the reply is minimized | the next one opens |
  | `U` | saves and closes the composer | the same | the same | closes the message |
  | Another message or box | the draft is minimized | the same | the same | it stays |

  In one pane, leaving the composer saves and closes it, and Close goes back to where it was opened (P22.08).
- **Rows.** From, To, Cc, Bcc and Subject share one label column. Cc and Bcc open by a link and stay open. In a reply the subject is
  text beside the title, with "Change subject".
- **Recipients are chips.** A comma, a semicolon, `Enter`, `Tab`, a paste or leaving the field finishes one; `Enter` never sends. A chip shows
  the name, else the address; the whole recipient is in its tooltip and accessible name, and a name that looks like another
  address is not shown. Only the bare address is stored and sent; a typed name stays on the chip while the composer is open. Text that is no
  address stays as typed, is a red chip and stops Send; pressed, it is typed on. `Backspace` in the empty input goes to the last chip, a
  second one removes it; the arrow keys walk the chips. In code: `composer/recipients.ts`, `features/mail/RecipientField.tsx`.
- **An answer that was begun goes on (P22.44).** Reply, Reply all and Forward open the newest draft of the same kind for that
  message, if there is one, and not a second, empty one. Closing a composer leaves the message scrolled where it was read.
- **A message that was not sent says so (P22.44).** Minimized, the bar says "Not sent yet: check before sending", or what went wrong. A
  composer that closes in its review, or while Send waits for the original, leaves a draft and a notice with "Open draft":
  also when Settings or another screen closes it, or a minimized one has no place in a window as narrow as a phone. The notice goes once that draft is
  on the screen again.
- **An answer opens before its original is read (P22.15).** What is typed is in it from the first letter; the recipients, the quoted text
  and a forward's files join it. Send waits for them (the text at most 30 s [PROPOSED], then it goes without a quote, as offline) and
  says so after half a second. Pressed before that, it is remembered (P22.44): the fields are read-only, the button says "Sending…", and the
  message goes by itself once they are there, minimized too, with the usual checks and Undo; when the files of a forward
  could not be listed, "Check before sending" says that they are not in it, and nothing leaves until the user sends it anyway; "Back to editing" takes the press back. Closed before that, the draft still gets them; opened again before that, it
  waits for them in the same way and Send with it (P22.22). Only a search result whose headers are not known
  opens its answer once they are: until then the button is busy, and single keys do nothing.
- **Many recipients** (P22.47) scroll in their own field, so the place to write stays on screen.
- **An HTML original keeps its quote levels** (P22.47): in the quoted text each line has one `>` for every quote around it, at most 20, and
  one more for the answer (`quotableText` in `src/composer/reply.ts`).
- **`Enter` in a field never sends;** in Subject it goes on to the text (P22.15).
- **While the message is stored after Send (P22.16)** the button says "Sending…" ("Scheduling…" for a chosen time), and after half a
  second a notice says that the message is saved first and that the time to undo starts after that. The held message then shows
  among the outgoing sends at once, without waiting for the store to read its drafts again.
- **Daily use (P22.18).**
  - Reply all leaves out every address the mailbox sends from, also when the server names them after it opened. Recipients the user
    changed, and a message that is being sent, stay as they are.
  - Those addresses also say which organization the mailbox belongs to, so the review names outside recipients from the first message
    on, not only once sent mail is on this device.
  - An answer keeps its form with its draft: after Undo, or opened from Drafts, it has its title, its subject beside it and the focus in
    its text, and stands under its message when that one is open. Its quoted text is then part of its text. A Reply all that was
    closed and opened again is not previewed as one before it is sent, only for outside recipients and a visible mass list.
  - The head of a forwarded message has the date in the language and form of the reader, as the quoted reply has.
  - A file that is added scrolls into view; the focus stays. A refused Send keeps the focus.
  - Bold, italic and the lists show what is on where the cursor is, the More menu says it of the others; pressed again they are off.
- **Send times** stand in the menu beside Send with their real times. A choice sends nothing: the button becomes "Schedule", and a
  notice says that it is not scheduled yet and which button does it, with "Send now instead". The review says the time too, and its button
  is "Schedule"; offline the notice is about the scheduled message (P22.36).
- **Send in a message nobody wrote** says what is missing and leaves no draft; an unfinished address that was typed is still kept (P22.36).
- **`Ctrl`/`Cmd` with `B`, `I` and `U`** format a plain text too: it becomes rich, as with the buttons (P22.36).
- The review, a send that did not go through (with its reason, or that it may have been sent) and the size warnings stand over the
  action bar; the focus goes to the heading of the review. An address there moves whole to the next line. On a phone the button of a
  notice stands under its text (P22.36).
- Tests: `apps/client/tests/{app-kept-intent,composer-truth,composer-daily,app-composer-daily,app-compose-layout,recipient-chips,composer-schedule}.test.tsx`, `apps/client/e2e/composer.spec.ts`.
- Rich compose: sanitized paste, signature separation, inline images by CID, Unicode, provider-specific size limits, drafts auto-saved to the provider where possible, Reply-All preview, external-domain warning, BCC leak prevention. (Composer library: [ADR-0004](../adr/0004-composer-library.md), gate G-04.)

### Follow-up

- Follow-up: a sent message can be `awaiting_reply`; a matching reply closes it; uncertain thread matches are shown as uncertain. Working hours affect only notification and send timing.

### Unsubscribe

- One-click unsubscribe is offered only when RFC 8058 headers and a safe HTTPS POST target exist; never for suspected spam/phishing. A dialog names the server before anything is sent.

### Remote content and links

- Tracking pixels are blocked by default. Remote content loads only on user action and then through the backend image proxy ([HTML mail rendering](../architecture/client.md)). External links open in the system browser after an explicit action.

### Screener

- Screener: allow/deny is a per-user sender decision stored as a user override ([user overrides](../architecture/decision-engine.md)); it never deletes mail and never changes provider folders (I-07, [ADR-0019](../adr/0019-virtual-boxes-never-mutate-provider.md)).

<sub>Blueprint §3.4</sub>

## Known gaps (P11 phase review)

None open: the P11.12, P11.13 and P11.17 gaps are fixed.
