# P26 — Primary, pinned strip, moving mail: task specifications

> Last updated: 2026-12-30 — P26.01, P25.07, P24.00
> Source: owner decisions 2026-12-29 (KR46–KR51), [ADR-0037](../../adr/0037-user-folders-and-filters.md), [folders](../../product/folders.md); code reading at `5ab2953c` · Owner of: the task specifications P26.01–P26.09 and the measures of the strip, the move question, the drag and the phone sheets

P26 makes Primary the start view, puts the pinned folders above it and lets the user move mail into a folder by keyboard, mouse and finger, once or for good.
What everything means, every scenario and every text is in [folders](../../product/folders.md); this file does not repeat them. **Built so far: P26.01.** No test of the later tasks exists yet.

On the development machine the static mock-ups are in the working tree under .ceo/design/ (git-ignored); this file is binding where they differ.
They hold known mistakes and older wording, so they are not committed. A task that is done in another checkout works from the measures, states and tables here, which are complete without them.

## How to read a task

- `C/` = `apps/client/src/`, `T/` = `apps/client/tests/`, `E/` = `apps/client/e2e/`. `MW` = `C/features/mail/MailWorkspace.tsx`. Line numbers are those of `5ab2953c`; P24 and P25 move them, so search by name.
- "(new)" marks a file or name that does not exist yet and may be renamed with a reason. Every other path was checked.
- `[PROPOSED]` = a default chosen here. `[TARGET]` = not measured. S, M, 1a … 12c = the scenarios and letters of [folders](../../product/folders.md#scenarios).
- "Real App" = `<App/>` signed in through the fake backend of `T/app-support.tsx`. A test that hands `MailWorkspace` a prop does not prove wiring.
- Every listed case is new, written first and seen red. "First red" says what the failure looks like before the code; an import error alone does not count.

## Shared rules

1. **One writer, strictly in order.** Eight of the nine tasks touch `MailWorkspace.tsx`, and most touch both locale files. No two run in parallel. New logic goes into files of its own.
2. **50 ms.** Moving a message changes only its rows in the urgent render, as `act` does. Panel, counts, strip and the next open message follow in `startTransition`. No new
   prop may break the `memo` of a row or of `Tree`; `T/action-urgent-render.test.tsx` stays green.
3. **Two kinds of move, never mixed.** A folder of ToWhom takes a *folder operation* (own queue, no provider command, I-07). Archive, Spam, Trash and provider folders take `act` / `runBatch` as today.
4. **Hooks are a contract** (rule 2 of [P22](../live-mvp/p22-design.md#shared-rules)). A changed hook changes in the same commit as its tests, with the reason. An expected value is never changed only to turn a test green.
5. **Look.** Only tokens and logical properties, `min-block-size` for what holds text, motion 100–200 ms and none with reduced motion. Selected, joined, dim and counted are never shown by colour alone.
6. **Texts** come from [folders](../../product/folders.md#texts), in `en.json` and `tr.json` in the same commit. What is missing there is in [New texts](#new-texts). The mock-ups hold older wording; the document wins.
7. **Untrusted text.** Senders, subjects and folder names are drawn as text with `dir="auto"`, also in the drag card. The address decides, never the display name.
8. **Bundle.** Everything here belongs to the lazy `mailArea` chunk; only texts reach the entry (`npm run bundle:check`).
9. **Fixtures** use `.example` domains and invented names, except the public mail domains that a case is about. No test contacts a real provider.

**K1 of every task:** `npm run verify:task -- <changed paths>`, plus the extra gates named in the task.

## What P24 and P25 must have delivered

P26 starts when these exist. The task uses their real names; the names below only say what is meant.

| Needed | From |
|---|---|
| Combined Archive, Spam and Trash and merged provider folders in the sidebar; Move and Spam for messages of several accounts | [P24](p24-shared-boxes.md) |
| The user's folders in the sidebar with unread counts; the folder page; the editor; `folder-definition.v1` with its example file and the list of public mail domains | P25 |
| The store tables for folders, placements and membership, the folder list by index walk, the scan with "scanned / total" | P25 |
| Two pure client functions: `evaluate` ("does this definition take this message") and `takesSender` ("can it take this address") | P25.02 |
| `POST /v1/folder-operations` (Place, Add, Close and the pin in one transaction, with an idempotency key) and its undo; `PATCH /v1/user-folders/{folder_id}` for pin, order and notification switch; refusal of the ninth pin | P25.03, P25.04 |
| The one queue for folder operations and settings, `pending_folder_ops`, with its dispatcher, retry and refusal | P25.05 |

If one is missing, stop and report it. P26 adds **no** endpoint and no contract field.

## Order

| # | Task | Size | ⛓ |
|---|---|---|---|
| 1 | [P26.01](#p2601--primary-one-condition-for-list-and-count) Primary: one condition for list and count | M | P25 |
| 2 | [P26.02](#p2602--start-view-fallback-back-and-notifications) Start view, fallback, Back, notifications | M | .01 |
| 3 | [P26.03](#p2603--the-strip-overflow-and-the-keys-19) The strip, overflow, keys 1–9, palette | M | .02 |
| 4 | [P26.04](#p2604--pin-button-ninth-pin-order) Pin button, ninth pin, order | M | .03 |
| 5 | [P26.05](#p2605--the-held-move-and-its-undo-in-the-queue) The held move and its undo in the queue | M | P25; after .04 |
| 6 | [P26.06](#p2606--move-to-a-folder-once-by-keyboard-and-button) Move to a folder once: menu, keys, first form of the panel | M | .05, P24 |
| 7 | [P26.07](#p2607--make-it-permanent-in-the-same-panel) Make it permanent in the same panel | L | .06 |
| 8 | [P26.08](#p2608--dragging-rows-with-the-mouse) a, b Dragging rows with the mouse, sorting folders | L | .07 |
| 9 | [P26.09](#p2609--phone-long-press-move-sheet-the-same-question) Phone: long press, move sheet, the same question | M | .08 |

After each task the app is whole: .06 without .07 moves once and offers no permanent choice, and says nothing about one.

## Colours and measures used by several tasks

Colours are the tokens of `C/design/tokens.ts`; the hex values are for checking a picture, never for the code.

| Role | Token | Light | Dark |
|---|---|---|---|
| Ground of strip, list, reader | `bg` | `#FFFFFF` | `#1F1E1C` |
| Panel, sheet, menu, drag card | `surface-raised` | `#FFFFFF` | `#2A2926` |
| Message card, pin note | `surface` | `#F6F6F4` | `#262522` |
| Chosen option, target under the pointer | `selected` | `#DFEFE7` | `#203A30` |
| Line under the current strip item, Undo, mark on a target | `accent-text` | `#1D6B52` | `#86D1B3` |
| Main button | `accent` / `on-accent` | `#1D6B52` / `#FFFFFF` | `#2E8064` / `#FFFFFF` |
| Dividing line / edge of a target | `border` / `border-strong` | `#E4E3DF` / `#807D75` | `#383631` / `#8F8B82` |
| Secondary text | `text-muted` | `#5F5C55` | `#B4AFA5` |

- A folder's colour paints **only its icon** (`--account-1` … `--account-6`); its name always stands beside it.
- New icons in `C/design/icons/mail.ts`: `pin`, `undo2` (Lucide, as the others; `funnel` exists since P25.07; `T/icon-attribution.test.ts`).

## Open defects of the mock-ups and who closes them

| Defect | Closed by |
|---|---|
| The ninth-pin question has no visible close button | P26.04, case 5 |
| Pin icon without a name and tooltip | P26.04, case 1 |
| Counts do not say their scope ("this one included", "at least 42") | P26.07, cases 1, 12 and 13 |
| What can be pressed does not look like a button | P26.07, case 20 (senders and example lines); the summary beside a selection is P27 |
| The Boxes screen of the phone has no visible close button | [P24.08](p24-shared-boxes.md); guard with the strip on screen: P26.09, case 9 |
| An account that waits for a sign-in is not visible on the phone's start screen | P24.08; guard with the strip on screen: P26.09, case 10 |
| Icons of the selection bar without a name and tooltip | [P24.04](p24-shared-boxes.md), case 12; for the phone's new bar P26.09, case 3 |

The defects of the filter editor and the folder page belong to P25; the bell of a folder and "select all" belong to P27.

---

### P26.01 — Primary: one condition for list and count

**Why.** The start list shows everything, and pinned folders would show the same mail twice. If the list and its number came from two conditions, they would disagree.

**Scope**
- `C/store/importance.ts`: `InboxView` gets `primary`; a new constant `IN_PRIMARY` beside `IN_SENT` holds the condition of [ADR-0037](../../adr/0037-user-folders-and-filters.md#primary-pins-and-limits).
  `inboxWhere` adds it to `ACTIVE_ACCOUNT` and `IN_PROVIDER_INBOX`, so the Screener, the account filter, `since` and paging work as for `all`. No `id IN (…)`.
  The live snoozes go into list and count as the argument of [P25.06](p25-folders-and-filters.md#p2506--membership-scan-counts); a filter after loading, as All Inbox has, would leave them in the number.
- `C/store/localStore.ts`: `listInbox` needs no change of its own; `boxCounts` also returns `primaryUnread`, from the **same constant**. A folder's unread number stays the one of P25.
- A placement whose folder is gone counts as no placement. Pending moves count through `message_overlay`, as in the other views.
- `C/features/mail/MailboxTree.tsx`: the row Primary (`data-view="primary"`, icon `inbox`) first, All Inbox (icon `mail`) second. Zero is not written; above 99 it is "99+".
- `InboxRow.tsx` in Primary: the name of an **unpinned** folder that also holds the message, in `.inbox-meta` before the paperclip: folder icon 16 px in its colour, gap 4 px, name `text-muted`
  at 12 px, cut after 16 characters. The accessible name says "Folder: {folder}". Several such folders: the first in sidebar order and "+1" [PROPOSED]. The name comes with the page of rows, not with a call per row.
- `E/harness/perf.tsx`: 8 pinned folders that hold 70 % of the mail; `list` also measures Primary.

**Out of scope.** The start view (.02), the strip (.03), the offer to someone without folders (P27).

**Look.** `strip-1` (default), rows of "Çamlık İlkokulu".

| # | Input | Expected |
|---|---|---|
| 1 | Inbox mail x, y, z; pinned A takes x; unpinned B takes y | Primary = y, z. y's row names B. x is only in A |
| 2 | x placed in unpinned B (2a) | x is not in Primary |
| 3 | x placed in Primary, pinned A takes its sender (5a) | x is in Primary and not in A |
| 4 | x matches pinned A and pinned B (6) | In A and B, not in Primary; once in All Inbox |
| 5 | The pin of A is removed: 3 messages by filter, 1 by hand | The 3 are back in Primary, the 1 is not |
| 6 | Archived mail; mail only in Sent; in Spam; in Trash; a sent message that is also in the inbox | Only the last one is in Primary |
| 7 | A message without its envelope whose sender a pinned filter takes | In Primary until the envelope is there, then in the folder |
| 8 | No sender at all; an empty subject; a sender without `@` | In Primary; nothing throws |
| 9 | Subject filter "fatura" in pinned A; subject "FATURANIZ HAZIR" with İ and I in both forms | In A, not in Primary |
| 10 | Two messages with the same `received_at` at the end of a page of 50 | Neither is shown twice or lost |
| 11 | A placement in a folder that no longer exists | The filters decide; without one, Primary |
| 12 | For each case above, 3 of the messages unread, then one archived but not yet sent | `primaryUnread` = the unread rows of the whole list, before and after |
| 13 | Account filter on one of two accounts | The list narrows; the numbers in the sidebar do not change |
| 14 | Screener on, an unknown sender | Not in Primary, as in All Inbox |
| 15 | An unread message in Primary is snoozed, then its thread; the snooze ends; Undo | Not in the list and not in `primaryUnread`; back in both |

**Tests.** `T/primary-view.test.ts` (new) through `T/store-support.ts`: 1–12, 14 and 15. First red: `listInbox({ view: 'primary' })` answers with the whole inbox, because an unknown view adds no condition (case 1).
`T/app-tree.test.tsx`: order and "99+". `T/inbox-row.test.tsx`: the folder name in the accessible name. `T/box-groups.test.tsx`: 13.
**Extra gates.** `playwright.perf.config.ts`: `list` for Primary ≤ 50 ms p95 at 100,000 messages [TARGET], with a verdict as in [P25.06](p25-folders-and-filters.md#p2506--membership-scan-counts): over it the task stays open until it is fixed or the owner accepts the number; the seed changes the corpus, so `E/perf-baseline.json` is recorded again with that reason.
`boxCounts` is recorded, without a verdict; over 300 ms p95 on the reference phone is a row of ADR-0037's table.
**Docs.** [smart boxes](../../product/smart-boxes.md) (views and counts), [client performance](../../benchmarks/client-perf.md) (seed, numbers).
**Risk.** With 99 % of the mail in pinned folders the walk reads many rows for one page (54 ms p95 on the slowed machine). Over budget: improve the index, do not hide the finding.

---

### P26.02 — Start view, fallback, Back and notifications

**Why.** The owner wants Primary on every server. Six places know the start view by name, and one of them silences notifications while the user looks at the inbox.

**Scope**
- `MW`: `start` (`:353`) is a constant `PRIMARY` with and without `classification`. Through it follow `modelGone`, `smartGone`, `screenerGone` and an account that went away (`:500-508`), Back
  (`useBack`, `:1524`), "Continue to your inbox" (`takeInbox`) and `switchAccount`. Go through every other test of `current.view === 'all'` one by one: `inInbox`, `signedOut`, `emptyIcon`, `showImportance`.
- `VIEW_TITLE.primary`; the list head shows the scan line of P25 while a scan runs. Primary's own number is written plainly during a scan ([counts](../../product/folders.md#counts)).
- **Watching.** `inboxShown` (`:1131`), `arrivals.showing`, `RuntimeKick.showingInbox` and `watching` (`C/app/App.tsx:243, 737`) say today "all or one account". They say **which list and which account
  filter** instead. A message is watched when the window has the focus and that list holds it.
- **Announcing** (`C/app/newMail.ts`, only without `classification`). `NewMailHost.watching` gets the message, not the account. After the headers are there, or after the existing 5 s, a new store
  question (new) says where the message is: Primary → announce; only in folders → when the switch of one of them is on; not known in time → Primary. Once per message. More than three in one run stay one notice.
- The click on a single notice opens its message. The click on "{count} new messages" opens Primary.
- Commands: `nav.primary` (new) in `COMMAND_IDS`, default key `1`; `nav.all` keeps none. `COMMAND_LABEL`: "Go to Primary".
- Onboarding and the line in Settings about sorting name Primary as the start ([New texts](#new-texts)).

**Out of scope.** The bell of a folder (P27; the switch is read here, its default is off). Notifications while the app is closed. Any change on a server with `classification`, where the rule of ADR-0030 stays.

| # | Input | Expected |
|---|---|---|
| 1 | Sign in; server without, then with `classification` | `data-selection="view:primary"` both times; All Inbox is in the sidebar |
| 2 | In Spam, press Back; in Primary, press Back | Primary with the focus on its heading; the app is not left by the first |
| 3 | A folder is open and is deleted on another device | Primary |
| 4 | The app lock comes and goes while a folder is open (`stood`) | The same folder; if it is gone meanwhile, Primary |
| 5 | Focus on Primary, new mail that lands in Primary | No notification |
| 6 | Focus on Primary, new mail for pinned A, switch on / off | One / none |
| 7 | Focus on All Inbox; the same mail | None: the list on screen holds it |
| 8 | New mail that matches A and B, both switches on | One |
| 9 | New mail in unpinned B, switch off | One: it is in Primary too |
| 10 | Headers never arrive | One after at most 5 s, with the text that names nobody |
| 11 | Primary is filtered to account 1, mail comes to account 2 | One |
| 12 | Four new messages in one run, two of them for a silent folder | Two notices of their own; the silent ones are not counted |
| 13 | Every account waits for a sign-in | The empty Primary says so, as All Inbox does today |
| 14 | A user with a stored shortcut on `1` | The user's stays; Primary has no key |

**Tests.** `T/app-primary.test.tsx` (new, real App): 1–4, 13. First red: `data-selection` is `view:all`. `T/app-notify.test.tsx`: 5–12; first red: case 6 with the switch off gives one.
`T/commands.test.ts`: 14. `T/app-without-model.test.tsx`, `T/important-inbox.test.tsx` and `E/first-sign-in.spec.ts` expect the old start view: they change because the decision changed, and the commit says so.
**Extra gates.** [sync-send.md](../../../.claude/rules/sync-send.md) if a file under `C/sync` changes. Images of `E/design-visual.spec.ts` that show the head or the sidebar: once, in this task, by `--update-snapshots` for the named file.
**Docs.** [client](../../architecture/client.md#notifications), [ux](../../product/ux.md) (start view, UX-12, key table), [smart boxes](../../product/smart-boxes.md).
**Risk.** Waiting for the place of a message delays its notice by up to 5 s. A message is never dropped because the question failed: an error counts as Primary.

---

### P26.03 — The strip, overflow and the keys 1–9

**Why.** Pinned folders take mail out of Primary, so new mail in them must be visible above it and one press away.

**Scope**
- `C/features/folders/FolderStrip.tsx` (new): `nav.strip` with the label "Primary and pinned folders", a list of buttons `[data-strip]` = `primary` or the folder ID, `aria-current="page"` on the
  open one. No `tablist`: the arrow keys do nothing special. It stands in the DOM before the list and is `inert` under the drawer.
- It is a grid item over **list and reader**, not inside `.mail-list`: a sibling above the scrolled box, so the virtual list keeps counting from its own top. `C/design/css/workspace.ts` gets one more row
  (`auto minmax(0,1fr) auto`) for `.workspace` **and** `.signed-in-mail` (subgrid); panes move to row 2, `.shell-notices` to row 3. Sidebar: rows 1–2 as before.
- Shown from 640 px over every list, so nothing jumps when another box is opened. Below 640 px only with the list pane, not in the search. Without a pinned folder there is no strip and no empty row.
- Overflow from 640 px: a `ResizeObserver` hides items from the end until the rest fits, then shows "{n} more" with a chevron at the end. The menu (`Menu.tsx`) lists the hidden folders with icon and
  unread number. A dot on the button when one of them has unread mail; its accessible name says so. "{n}" is written before or after the word as in the texts, never as a bare number like an unread count.
- The open folder is always in view: if it would be hidden it stands last before "{n} more", for as long as it is open. The stored order does not change.
- A name is cut after 16 characters (by grapheme) with "…"; the whole name is in `title` and in the accessible name.
- Commands `nav.pinned2` … `nav.pinned9` (new), default keys `2` … `9`: the first to the eighth pinned folder. A handler exists only when the folder does. The palette shows "Go to {folder}" for
  **every** folder, built as the entries of `accounts` in `useWorkspaceCommands`, not nine rows with a number. The shortcut list names them "Pinned folder 1" … "8".
- While a scan runs a folder's number reads "at least 42", by eye and for a screen reader ([counts](../../product/folders.md#counts)); it takes part in the overflow like any other width.

**Look.** `strip-1`: default, `#sekiz`, and the 1024 px picture; `strip-2` was not chosen.

| Part | Measure |
|---|---|
| Strip | 44 px high (`min-block-size: 2.75rem`), 1 px `border` below, ground `bg`; it takes the 16 px corner radius at the top from list and reader; `padding-inline` 13 px / 8 px (9 px at the start below 1280) |
| Item | 32 px high, hit area 44 px, `padding-inline` 7 px, radius 8 px, gap 6 px, icon 16 px, text 13 px medium; hover ground `current` |
| Current item | Semibold, icon and a 2 px line in `accent-text`; the line lies on the lower edge, inset 7 px on each side; number in `text` |
| Number | 12 px, tabular, `text-muted` |
| "{n} more" | At the far end; chevron 14 px, dot 6 px `accent-text`; menu at least 224 px wide |
| Phone | Items 44 px high, one row that scrolls sideways without a scrollbar; Primary stands still at the start, 20 px inset, with a 1 px line after it; no "{n} more"; the open folder is scrolled into view |

**Out of scope.** Pinning (.04), dropping on it and sorting by dragging (.08).

| # | Input | Expected |
|---|---|---|
| 1 | No pinned folder | No strip, no gap; `1` opens Primary, `2` does nothing |
| 2 | 8 folders at 1440, 1280, 1024, 640 px, English and Turkish, text size 2, `dir="rtl"` | No horizontal overflow of the page; hidden ones are in the menu, each folder exactly once |
| 3 | 8 folders at 390 and 360 px | One row that scrolls; the page does not |
| 4 | The hidden eighth folder is opened with `9` | It stands in the strip as the current one; the stored order is unchanged after opening Primary |
| 5 | Name "Çok uzun bir müşteri klasörü adı"; a name of one emoji; a name with `<b>` | 16 characters and "…"; the emoji whole; the text `<b>` |
| 6 | Unread 0, 7, 100 | Nothing, "7", "99+"; the accessible name says "unread messages: 7" |
| 7 | The last unread message of a folder is read | The row changes at once, the number may follow; the strip has no new width jump of another item over the pointer |
| 8 | Digit typed in the search, in the composer, while a menu is open | Text there; no box changes |
| 9 | Two folders with the same first 16 characters | Both are told apart by `title` and accessible name |
| 10 | A pinned folder is deleted or unpinned on another device while it is open | Primary opens or the folder stays open as an unpinned one; the strip loses one item, the focus does not fall to `<body>` |
| 11 | Keyboard: Tab through the strip | Every item once, then the list; visible focus ring inside the item |

**Tests.** `T/app-strip.test.tsx` (new, real App): 1, 4–10. First red: no `nav.strip`. `T/commands.test.ts`: the digits, a user's own digit wins. `E/overflow.spec.ts`: 2, 3 (jsdom has no widths).
`E/a11y.spec.ts`: 11, axe with and without the open menu, light and dark, EN and TR. `T/accessibility-audit.test.tsx` reaches the new component.
**Extra gates.** `E/design-visual.spec.ts`: strip with 4 folders at 1440 (light, dark), 1024 (light) and 390 (light, dark), with 8 folders at 1280. `playwright.perf.config.ts`: no metric worse than its limit.
**Docs.** [ux](../../product/ux.md) (layout, key table), [folders](../../product/folders.md) ("Pinned folder {n}").
**Risk.** The extra grid row moves the notices and both panes. `E/shell.spec.ts`, `E/narrow-heads.spec.ts` and `E/small-phone.spec.ts` must stay green without a changed expectation.

---

### P26.04 — Pin button, ninth pin, order

**Why.** The user decides what stands above Primary, next to the folder's name, and is asked instead of refused when eight are taken.

**Scope**
- `MailboxTree.tsx`: a button `[data-action="pin"]` beside each folder of the user, `aria-pressed`, name and tooltip "Pin {folder}" / "Unpin {folder}". It is a sibling of the row's button, not inside it.
- Pin, unpin, replace and order go to the server through the P25 source; the screen changes at once and goes back with a notice when the server refuses. They are plain settings: the last write
  wins, no undo, not in the history. Offline the queue of P25.05 keeps the last wish per folder and sends it later (one value, no list of steps).
- `C/features/folders/PinSwap.tsx` (new): the question for the ninth pin, beside the pin. Its head has the text and a close button. It lists the eight; a press replaces that one **in its place**.
  Escape, the close button, Back or a press outside changes nothing. The focus starts on the first folder and returns to the pin.
- After unpinning, one notice: "{folder} is no longer pinned. {count} messages show in Primary again." The count holds only mail that came by filter.
- "Move earlier" and "Move later" in the menu of a strip item, for the pin order. The same commands for the order in the sidebar exist since P25.07.
- The filter editor (P25.08) gets the box "Pin above Primary · {used} of 8 used", on create and on edit, off for a new folder. With 8 pins in use, ticking it opens the same question; the pin is sent with the save.

**Look.** `strip-1#dokuz`. Pin: 32 × 32 px at the end of the row (row name keeps 38 px free), icon 15 px; pinned = filled in `text`, not pinned = outline in `text-muted`. Phone: 44 px high.
Question: 272 px wide, to the right of the pin and never outside the window, radius 12 px, `shadow-pop`, title 13 px semibold on two lines, rows 36 px, close button 32 × 32 px at the top end. Phone: a sheet.

**Out of scope.** Sorting by dragging (.08); pinning a provider folder.

| # | Input | Expected |
|---|---|---|
| 1 | Pin a folder with the mouse, with `Enter`, with a screen reader | Pinned; the name of the button is now "Unpin {folder}"; the focus stays on it; the folder is last in the strip |
| 2 | Unpin a folder with 3 messages by filter and 1 by hand | The 3 are in Primary; the notice says 3 |
| 3 | Unpin an empty folder | No false "0 messages": the notice has only its first sentence |
| 4 | Pin the ninth, choose the second one | It stands on place 2; the other 7 keep theirs |
| 5 | Pin the ninth, then the close button / Escape / Back / outside | Nothing changed, the focus is on the pin. The close button is visible and has a name |
| 6 | 7 pinned here; another device pins the eighth; now pin here | The server refuses, the pin goes back and the question opens with the current eight |
| 7 | Two quick presses on the same pin | One final state, the one on screen; no error |
| 8 | Offline: pin A, unpin A, pin B; then online | Only B is pinned |
| 9 | Pin a folder that was deleted on another device | The folder leaves the sidebar, a notice says it was deleted |
| 10 | "Move earlier" on the first, "Move later" on the last | Not offered; elsewhere the order changes in sidebar or strip and stays after a reload |
| 11 | First pin of all (no strip before) | The strip appears; the open list keeps its place and its focus |
| 12 | New folder with the box ticked, 3 pins in use; the same with 8 | Pinned on place 4, one save; the question, and without an answer the folder is created unpinned |

**Tests.** `T/app-pin.test.tsx` (new, real App): all rows. First red: no `[data-action="pin"]`. `E/a11y.spec.ts`: axe with the question open; `E/back.spec.ts`: Back closes it.
**Extra gates.** Image of the open question at 1440 light in `E/design-visual.spec.ts`.
**Docs.** [folders](../../product/folders.md) only if a text changes.
**Risk.** Unpinning a folder with thousands of messages changes the start list at once. The notice says the number; nothing is moved.

---

### P26.05 — The held move and its undo in the queue

**Why.** A move and the answer to the question after it are **one** operation, but the answer comes seconds later, maybe without a connection. The queue of [P25.05](p25-folders-and-filters.md#p2505--folders-in-the-local-store)
carries operations; it does not yet know one that waits for an answer, nor its undo.

**Scope**
- `pending_folder_ops` gets a state in the next migration of `C/store/migrations.ts`: `held` → `queued` → `sending` → done. `FolderOpDispatcher` (`C/sync/userFolders.ts`) skips `held`. Order, idempotency key,
  retry, refusal and "server state plus queue" stay as P25.05 built them; there is no second table and no second dispatcher. Membership is tested again in the chunks of P25.06.
- **Held** [PROPOSED]: while the question of .06 is open the move stands on this device but is not sent, so the answer makes **one** operation of it. It is released when the panel ends in any way,
  when another folder operation begins, and at the next start of the app; released without an answer it is "only this message".
- **Undo:** the undo of a deletion is in the queue since P25.07 (`undelete`); a move gets the same way here. Held or queued → the operation leaves the queue and nothing is sent. Sending or done → the P25 undo endpoint, queued like the rest. The local result equals the state without that operation.
- **Refusal:** the message is back where it was, with the text of the reason. Operations behind it that need it (an undo of it) go with it; others stay.
- No provider command and no row in the provider outbox is ever written (I-07).

**Out of scope.** Everything on screen except the notice of a refusal. Saving the filter editor, also offline (P25.05, P25.08).

| # | Input | Expected |
|---|---|---|
| 1 | Offline: place x in A | x is in A at once; no request; online → exactly one |
| 2 | Offline: permanent move A → B, restart of the app, online | One request with Place, Add and Close; both filters and x were right all the time |
| 3 | The answer is lost after the server took it; the app sends again | The same key; one operation on the server |
| 4 | 10d: x offline to B, B is deleted elsewhere | Refused whole; x is back where it was; "{target} was deleted on another device. …" |
| 5 | 10c: x to B here, to C on another device, C reaches the server last | x only in C after the next sync |
| 6 | 10a: two devices add different senders to B | Both senders are in B on both devices |
| 7 | Undo while held; while queued; while the request is on its way; after the answer | 0 requests; 0; the undo follows; the undo is sent. The state is the same each time |
| 8 | Permanent move, then a later move of one message, then undo of the first (9) | Only the first is taken back; the later message stays |
| 9 | 4 messages of 3 senders from 3 different places, undone (11a) | Each is back in its **own** place |
| 10 | The device clock is 3 hours ahead, "only new mail" | T of the server's answer replaces T on the device |
| 11 | The same message twice in one selection | One placement |
| 12 | One of several messages, then the only one, was deleted by sync before the operation is sent | The rest of the operation counts (`skipped`, P25.04); nothing is left (`messages_not_found`): the operation goes. No error notice for a message that is gone |
| 13 | The filter reached 500 senders on another device | Refused whole, with the text "This filter is full …"; the message is back |
| 14 | Session ended (401) with 2 waiting; sign in again | Both are sent once |
| 15 | A definition of a newer app version comes from the server while two operations wait | Kept whole, the operations are applied on top; editing off, moves still work |
| 16 | A held or offline permanent move with the pin; another device takes the eighth place first | Applied without the pin; the folder is unpinned here too, and the text "Pin came too late" says it. The message, the filter and the earlier mail stay moved |

**Tests.** `T/folder-queue.test.ts` (new, store and dispatcher with a fake API): all rows; expected places come from the example file of the contract, not from the code. Rows 1–6 and 10–14 also guard P25.05. First red: case 7, because a held move is sent at once.
Cases 7–9 run as a small property test: random operations and undos in any order equal the state without the undone ones.
**Extra gates.** [sync-send.md](../../../.claude/rules/sync-send.md): `T/network-boundary.test.ts` (I-03), the provider contract suites and `chaos.rs`, as its extra gate names them. `T/local-store-migrations.test.ts`.
`arch:check` ARCH-FEATURE. A canary test: no address in a log line or an error text.
**Docs.** [sync](../../architecture/sync.md) ("Offline commands": the held state), [data model](../../architecture/data-model.md#client-sqlite-schema) (client table).
**Risk.** While an operation is held, another device does not see the move. That is the price of one operation. A public computer closed within these seconds loses the move, as it loses every unsent action.

---

### P26.06 — Move to a folder once, by keyboard and button

**Why.** Everything dragging will do must first work without it (WCAG 2.5.7). This task proves the way from a key to a moved message, with one undo.

**Scope**
- `C/features/mail/MoveMenu.tsx`: `V`, the Move button and the More menu open one list: Primary (only from a folder or for a message that lies in one), "Folders" with the user's folders in
  sidebar order, a line, "Moves in your account" with what P24 offers. `SearchMenu.tsx` gets group headings; a disabled option with its reason exists since P24.04. The search finds all groups at once with
  `filterByText`; a folder of ToWhom stands before a provider folder of the same name, and the hint names the account.
- `C/features/folders/folderMoves.ts` (new), pure: `placeOf`, `movable(messages, target)` with the reason, and `leavesPlace(list, message, target)`. Primary or folder A as the list: the row leaves unless the
  target is that list. All Inbox, search, Starred, provider lists: the row stays.
- `MW`: `moveToFolder(target, messages)` (new) beside `act`: the row leaves in the urgent update through the same `layer`, `leave()` opens the next message, then .05 applies the operation (held).
- `C/features/shell/useMailNotices.ts`: a third kind of `Undoable`, the folder operation, with `takeBack()` as `ReminderRequest` has. So `Z`, the panel and the order of saves share one `last`. No second notice at the lower left.
- `C/features/folders/MoveQuestion.tsx` (new), first form: title, the moved message with Undo, close button. `role="group"` with its title, the title in a polite live region. **It does not take the
  focus, is not `aria-modal` and has no `data-menu-open`**, so every shortcut goes on. Escape inside it closes it. It ends after 10 s with `useLeaveAfter`, or with the next move.
- Focus after the move: the row that follows; without one the list heading. Never `<body>`, also when the focus was on a button of the bulk bar or in the panel that goes.
- Place: the last element of the reader pane. While a composer covers the pane or lies as a window in it, the panel stands at the lower end of the list pane instead [PROPOSED].
  Leaving for Settings ends it as "only this message"; `Z` still works.

**Look.** `extras#tasi` (menu, without "Recently used" and "New folder": P27) and the head of `panel-1`.

| Part | Measure |
|---|---|
| Menu | 320 px wide, search field 40 px, group heading 12 px semibold `text-muted`, rows 34 px, icon 18 px in the folder's colour, 1 px line before "Moves in your account"; list at most 18 rem high, then it scrolls |
| Dim option | `text-muted`, `aria-disabled="true"`, the reason under it in 12 px; `Enter` and a press do nothing |
| Panel | 400 px wide, at most the pane minus 32 px; 16 px from the end, 16 px above the reply bar; padding 12 / 16 / 16 px, gap 12 px; 1 px `border`, radius 16 px, `surface-raised`, `shadow-pop`; at most as high as the pane minus 96 px, then its middle scrolls |
| Title row | Check icon in `success`, title 14 px semibold, close button 32 × 32 px |
| Message card | At least 56 px, radius 12 px, ground `surface`; avatar 36 px, name semibold, subject 13 px `text-muted` in one line; Undo with icon in `accent-text`, 36 px high |

| # | Input | Expected |
|---|---|---|
| 1 | Primary, `V`, "fat", `Enter` with folder "Faturalar" (1a) | The row leaves within 50 ms; the title names the folder; the next row is open; no provider action, no `POST /v1/actions` |
| 2 | The target is not pinned (2a) | The row leaves; the title also says "and out of Primary" |
| 3 | From A to B (3); from A to Primary (5a) | Gone from A; the texts of these rows |
| 4 | From All Inbox to B; from a search result to B | The row stays; the folder has it |
| 5 | Search "GUNLUK", "günlük", "ışık" for folders "Günlük" and "IŞIK" | Both are found in every spelling |
| 6 | A message in Spam or Trash (12b); a search with one of three in Spam | Every folder is dim with its reason, for the whole selection |
| 7 | An archived message | Folders are offered; Primary is dim with "Move to inbox", which is a real move with the usual notice |
| 8 | A draft, a message only in Sent, a result that is not on this device | No folder is offered; the other entries as today |
| 9 | x is already only in A; target A | Not offered |
| 9b | x matches A and C by filter, is seen in A and moved to B | Only in B; the panel adds "Also removed from C" |
| 10 | 4 messages of 3 senders and 2 accounts, `X` and `V` (11a) | One operation, "4 messages moved to …"; `Z` brings each back to its own place |
| 11 | `Z` during the first second, after the panel left, twice | Taken back; taken back; the second does nothing more |
| 12 | Move x, archive y, then `Z` twice | The first takes back y, the second nothing; x stays moved |
| 13 | A second move while the panel stands | The first is "only this message" and is sent; one panel, the newest |
| 14 | Pointer or focus on the panel for 30 s | It stays; the time goes on after leaving |
| 15 | The panel stands, press `J`, `E`, `/` | They work on the list as without a panel |
| 16 | Offline | The same; no sentence about a failure |
| 17 | No folder of the user exists | The menu has only "Moves in your account", as before P26 |
| 18 | A message without a sender or subject | The card says "No sender" / "No subject" with the existing texts |
| 19 | The panel stands at 1024 × 600 with a long subject and text size 2 | Nothing is cut off; title and Undo are visible, the middle scrolls |

**Tests.** `T/app-move-question.test.tsx` (new, real App, keyboard only): 1–4, 6–18. First red: `V` lists no user folder. `T/folder-moves.test.ts` (new): the pure rules, 5, 6, 9. `E/folders.spec.ts` (P25.08): 1, 15, 19 in a browser.
`E/actions-support.ts`: a `@timing` scenario "move to a folder by `V` + `Enter`" under 50 ms. `T/action-urgent-render.test.tsx`: neither the sidebar nor the reader renders in the urgent update.
**Extra gates.** `playwright.surfaces.config.ts` (four engines). Axe with the menu and the panel open. Image: menu open, panel standing, 1440 light.
**Docs.** [ux](../../product/ux.md) ("Notices": this panel is the one exception to their place; "Mail actions and undo").
**Risk.** Two undo worlds. One `last` in `useMailNotices` is the guard; case 12 proves it.

---

### P26.07 — Make it permanent, in the same panel

**Why.** One gesture must be able to become a lasting filter without opening Settings or a second window. Users of other products complain most about adding a sender to a filter that exists.

**Scope**
- `C/features/folders/moveChoices.ts` (new), pure: from the moved messages, source, target, definitions, own addresses and the public list it says which choices exist, with which counts, notes and
  result text. The rules are those of [Moving a message](../../product/folders.md#moving-a-message); the panel only draws them.
- `MoveQuestion.tsx`: the question as a `fieldset` of radio buttons, "Only this message" chosen, button "Done". Choosing a permanent option **widens the same panel** and ends its time for good, also when the
  user goes back to the first option. Under the options: number of messages, the last three subjects with their dates, "Also apply to earlier mail" (on), the notes, one button.
- The button completes the held operation (.05): Place, Add on the target, Close on the source, the pin if ticked. Earlier mail that lies by hand in the source goes along by message IDs, only what this device has scanned.
- "Everyone at this domain" offers `registrableDomain` (P25.02) of the part after the last `@`: `posta.firma.example` gives `firma.example`, so the next mail from another host of the same company comes along. The line under it names the domain and its subdomains. No
  offer when that domain is a public one or only a shared ending.
- Own addresses: the mailbox addresses and sender aliases the workspace already has (`addresses`, `senders`).
- Counts come from the store after the panel is drawn. Until then the line shows only the address; the button has no number. While mail is being scanned: "at least {count}", also in the button.
- Result in the same panel: the sentence for the case, "Open filter" (the P25 editor of the target), Undo, and the line that Undo takes back both. It leaves after 10 s.
- `folders.makePermanent` (new command, no default key): "Make this move permanent" puts the focus on the chosen radio button. Offered only while the panel stands and has a permanent choice.

**Look.** `panel-1`: default, `#kalici`, `#sonuc`, `#sabitdegil`, `#sabitdegil-tek`, `#coklu-tek`, `#coklu`, `#ortak`. `panel-2` was not chosen.

| Part | Measure |
|---|---|
| Question | 14 px semibold; 8 px to the first option |
| Option | At least 50 px, `padding` 6 / 8 px, hangs 8 px over both sides, radius 8 px; radio 20 px; label 13 px medium, under it 12 px `text-muted`; chosen: ground `selected`, label semibold |
| Widened part | 1 px line above, 14 px space; checkbox 20 px; example lines 12 px, 22 px high, indented 32 px, date at the end, **plain text without hover** |
| Pin note | Ground `surface`, radius 12 px, padding 12 px, pin icon 20 px, checkbox row semibold |
| Public domain | A line with an info icon in place of the third option, 13 px `text-muted`; it is no radio button |
| Sender row | 44 px, the whole row is the label of its checkbox, hover ground `hover`; name medium, address 13 px, number 12 px tabular at the end; not ticked: `text-muted` and an empty box |
| Button | 40 px, at the end; the panel grows upwards, so the options do not move under the pointer |

The mock-up's separate line "This message left Primary" is not drawn: the title says it.

| # | Input | Expected |
|---|---|---|
| 1 | 1b: Primary → pinned B, "Everything from this sender", 47 messages | Line "{sender} · 47 messages, this one included"; three examples without the moved one; button with 47; afterwards all 47 only in B and new mail of S in B |
| 2 | 2b: B not pinned, box not ticked / ticked | Earlier mail in B and Primary / only in B and B is in the strip. Undo also takes back that pin |
| 3 | 2b with 8 folders pinned; with 7, and another device pins the eighth before the button is pressed | The note stays, the box is not there; the move counts, the result has the text "Pin came too late" |
| 4 | 4a, 4b, 4b′, 4c, 4d | Places as in the scenarios; the result sentence of that row |
| 5 | 5b: A → Primary | The only permanent choice is "Don't put this sender in {source} anymore"; not offered when A's filter does not take S |
| 6 | 7: domain, C lists M; box not ticked / ticked | M in B and C / only in C |
| 7 | From All Inbox; C takes S | Nothing is closed by itself; "This sender also goes to {folder}" with a box |
| 8 | 8b: earlier mail off; the answer is given 40 s after the move | Only mail from the moment of the **move** on; a message that came in between is in B |
| 9 | 3 earlier messages lie by hand in C | "3 messages were put in another folder by hand and stay there."; they stay |
| 10 | Sender at `gmail.com`, `GMAIL.COM`, `hotmail.com`, and at a subdomain of one | No domain option; the line that says why |
| 11 | Sender empty; without `@`; the user's own address; B already takes S | Title, card and Undo; no question and no button |
| 12 | The scan has done 6,400 of 20,000 | "at least 42 messages" in the option and in the button |
| 13 | One message, the moved one | "1 message, this one included" in its own form; the button names no plural |
| 14 | 11b: 3 senders, one unticked | Sum, label and button follow; that sender's earlier mail stays, its moved message stays in B |
| 15 | All senders unticked | The button is disabled and says so to a screen reader; "Only these …" still works |
| 16 | Several senders of one private domain, two of them at different subdomains; of one public domain; one message without a sender among them | The domain is offered; not offered; that message is moved and is not in the list of senders |
| 17 | Display name `"Bank" <x@evil.example>`; `"ceo@bank.example" <x@evil.example>` | The address is what is shown and written into the filter |
| 18 | `İLETİŞİM@Firma.example` and `iletisim@firma.example`; an international domain in both forms | No case of the domain matters; the address follows the contract's comparison, the same as on the server |
| 19 | A permanent option is chosen, 5 minutes pass; then "Only this message" and Done | The panel is still there; sent as once |
| 20 | Pointer over an example line; over a sender row | The line looks and acts like text; the row changes its ground, its pointer and its box |
| 21 | Another device removes B while the panel is open; press the button | Refused whole: "{target} was deleted on another device. …"; the message is back |
| 22 | Undo from the result; `Z` later; Undo while offline | Everything together, once: "Undone. {count} messages are back where they were." |
| 23 | A message of S moved to C meanwhile, then Undo of the first | "Filter change undone. 1 message you moved later stays where it is." in its own form |
| 24 | Keyboard: palette → arrows → Space → Enter | The whole question without a mouse; afterwards the focus is on the list, not on `<body>` |
| 25 | Sender `a@mail.firma.example`, the domain option; later mail from `b@firma.example` and `c@posta.firma.example`; the same at `mail.firma.com.tr` | The option says "firma.example and its subdomains", the count holds all hosts; the later mail is in B too; `firma.com.tr`, never `com.tr` |

**Tests.** `T/move-choices.test.ts` (new): 3–18 and 25 as a table, expected values from the scenarios. First red: only "once" exists. `T/app-move-question.test.tsx`: 1, 2, 4, 8, 12, 15, 19, 21–24 through the
real App with the request body checked. `T/texts.test.ts`: singular forms. `E/folders.spec.ts`: 1 and 20, both languages.
**Extra gates.** Axe with the question, the widened panel and the result; `E/overflow.spec.ts` for the widened panel at 1024 and 640 px, text size 2. Images: once, permanent, several senders, public domain, at 1440 light; permanent in dark.
**Docs.** [folders](../../product/folders.md) (status line; a text only if it changed), [ux](../../product/ux.md).
**Risk.** A wrong lasting choice moves many messages. Guards: the number and examples before the button, one Undo, "Changes" on the folder page. Counting must not delay the panel; it is one queued read and may be cancelled.

---

### P26.08 — Dragging rows with the mouse

**Why.** The owner asked for it: take a message, drop it on a folder, answer once.

**Split:** **a** dragging messages · **b** sorting folders and pins. Every point without a letter is a.

**Scope**
- **One recogniser.** `C/features/commands/gestures.ts` becomes the only place that decides what a pointer does on a row: click, swipe (touch, pen), drag (mouse), and long press (.09). The handlers of
  `useWorkspaceCommands.tsx` (`:146-180`) stay on the `mail-list` section; `onPointerMove` and the lost capture join them. No HTML5 `draggable`, no library.
- **Start:** main button, mouse, 6 px [PROPOSED]. Below that it is the click of today. `setPointerCapture` on the **section**, so the reader's frame cannot swallow the pointer and a row that leaves the
  virtual list does not end the drag. The IDs are fixed at the start. The click after a drag is swallowed (`onClickCapture`, as for a swipe).
- **What is taken:** all ticked rows when the dragged one is ticked, else only that row, and the selection stays. A row with `remoteOnly` cannot be dragged. A press on the checkbox area ticks, it does not drag.
- **State:** `C/features/folders/dragStore.ts` (new), read with `useSyncExternalStore` by the targets only. The pointer's place is a ref written in `requestAnimationFrame`. `MailWorkspace` does not render while the pointer moves.
- **Targets** `[data-drop-target]`: folders of the user in the sidebar and the strip, Primary in both when the message is not only there, and Archive, Spam, Trash and provider folders in the
  sidebar (`act`, with their usual notice and no question). Found with `elementFromPoint`. Starred, Sent, Drafts, Snoozed, Scheduled, All Inbox, accounts and the open list are none.
- A target that would change nothing or is not allowed is dim; its reason stands in the drag card. Dropping there, or outside any target, changes nothing and says nothing.
- "{n} more" opens after 500 ms [PROPOSED] of rest on it; its folders are targets. The sidebar scrolls by itself within 40 px [PROPOSED] of its upper and lower edge. Sidebar closed or a drawer: the strip is the way.
- **Cancel:** `Escape`, `pointercancel`, lost capture, the window losing the focus, a dialog opening. Escape is taken in the capture phase, so the selection stays (its own Escape listener is in `MW:1372-1383`).
- **Drop:** exactly `moveToFolder` or `act`. The result is said by the panel's live region. The focus stays in the list.
- **b.** A folder in the sidebar and an item of the strip can be dragged among their own kind with the same recogniser; a 2 px line in `accent-text` shows the new place. Primary stays first. The drop sends the same change as
  "Move earlier" and "Move later"; `Escape` or letting go elsewhere changes nothing. Dragging a folder neither opens, pins nor unpins it.

**Out of scope.** Dragging by touch or pen, pinning by dragging a folder onto the strip, dropping on "New folder" (P27), dragging out of the app, dragging an attachment.

**Look.** `panel-1#surukle`.

| Part | Measure |
|---|---|
| Dragged rows | Stay in place, 65 % opacity, 2 px dashed `border-strong`, 4 px inside |
| Targets | Ground `bg`, 1 px `border-strong` inside, radius 10 px (strip 8 px); 30 px high with 2 px above and below, so **no row changes its place**; pins are hidden meanwhile |
| Target under the pointer | Ground `selected`, 2 px `accent-text` inside, name semibold in `accent-text`; the text says "Drop in {target}" |
| Everything else in the sidebar | 65 % opacity |
| Drag card | At the pointer, 12 px beside it, `pointer-events: none`; at least 44 px, radius 12 px, `surface-raised`, 1 px `border`, `shadow-pop`; avatar 28 px and subject 13 px semibold, at most 280 px wide; several: "{count} messages" |

| # | Input | Expected |
|---|---|---|
| 1 | Drag one unticked row to B while 2 others are ticked | Only that row moves; the 2 stay ticked |
| 2 | 4 ticked rows, drag one of them | Card "4 messages"; one operation; one Undo |
| 3 | Pointer moves 3 px and is released | The message opens, as today |
| 4 | Release after a drag | The message under the pointer does not open |
| 5 | Escape during the drag with 3 ticked | Drag cancelled, 3 still ticked; the next Escape clears them |
| 6 | Alt-Tab away; release outside the window; the right button during a drag | Cancelled; no card stays on screen |
| 7 | Over the HTML frame of the reader, then to the strip | The drag goes on; the drop counts |
| 8 | New mail arrives and the list grows; the source row scrolls out of the virtual list | The same messages are moved |
| 9 | A dragged message is deleted on another device meanwhile | The rest is moved, no error for the one that is gone |
| 10 | From Spam over B (12b); archived over Primary | Dim, with its reason; the drop does nothing |
| 11 | Drop on the open folder; on Primary from Primary; between two rows; on the reader | Nothing, no notice |
| 12 | Drop on Trash and on Archive, three accounts | Real moves with their usual notice and Undo; no question |
| 13 | 8 folders, 200 folders in the sidebar, the target is below | The sidebar scrolls near its edge and stops when the pointer leaves it |
| 14 | Subject `<img src=x>`, empty subject, 300 characters, right-to-left text | Plain text, "No subject", cut in one line, correct direction |
| 15 | `dir="rtl"`, reduced motion, text size 2 | Card and highlight are in the right place, without movement effects |
| 16 | Touch or pen on a row | Swipe as today; no drag begins |
| 17 | The folder disappears under the pointer | No target; the drop does nothing |
| 18 | b: the third folder dragged above the first; the last strip item onto place 2; reload | The new order here and on another device; the other order is unchanged |
| 19 | b: Escape; dropped in the list, on Primary, or where it was; moved 3 px | Nothing changes; 3 px is the click of today |
| 20 | b: a folder is dragged while a message lands or another device changes the order | The dragged folder goes to the shown place; no folder is lost |

**Tests.** `T/gestures.test.ts` (new): the recogniser as a table of pointer events (3, 4, 6, 16). First red: a mouse move of 40 px gives no drag. `T/app-drag.test.tsx` (new, real App): 1, 2, 5, 9–12, 14, 17–20.
`E/folders.spec.ts` with real mouse events in Chromium, Firefox and WebKit, and in Electron: 7, 8, 13, 15. `T/commands-ui.test.tsx` (swipes) stays green unchanged.
**Extra gates.** `@timing` scenario in `E/actions-support.ts`: release → the row is gone, under 50 ms. A render count: 100 pointer moves cause no render of a row, of `Tree` as a whole or of the reader.
Frame time while dragging over 100,000 messages is recorded [TARGET] 16.7 ms. `T/accessibility-audit.test.tsx`: no element that only a mouse can use. Images: dragging over a folder, 1440 light and dark.
**Docs.** [ux](../../product/ux.md) (gestures), the head comment of `gestures.ts`.
**Risk.** Selecting text by dragging over a list row is no longer possible; the rows are buttons and the reader is unchanged. Shells need no change; `navigateOnDragDrop` stays off.

---

### P26.09 — Phone: long press, move sheet, the same question

**Why.** On a phone list and folders are never on screen together, so nothing can be dragged. Today Move is hidden in a menu there.

**Scope**
- **Long press** in the recogniser of .08: touch or pen, 500 ms [PROPOSED], less than 10 px of movement [PROPOSED]. It ticks the row and starts the selection; the swipe is forgotten, the click and the context menu
  after it are swallowed. Rows get `-webkit-touch-callout: none` and `user-select: none` for coarse pointers. The way without it stays: the box in place of the avatar.
- While rows are ticked on one pane, a press on a row ticks or unticks it instead of opening it [PROPOSED].
- `BulkBar` on one pane: head with clear and "Selected: n"; at the lower edge, in place of `.list-bar`, "Move to folder" as the main button, archive, delete, read, more. Every action exactly once. The strip above is `inert`.
- **Move sheet:** the list of .06 as a `Dialog` sheet with the title "Move to folder", the message or the count on a card, the search, the groups and a close button. In the reader the Move button opens the same sheet.
- **Question sheet:** `MoveQuestion` at the lower edge over the full width. It is **not** a modal dialog and has no dimmed ground (the mock-up shows one): it does not take the focus and the list above it can be
  used. Back and the close button end it as "only this message". Each touch inside it starts the 10 s again [PROPOSED], because a finger does not rest on it as a pointer does.
- After the move the list is on screen, the focus on its heading, and the title is announced.
- Two things of P24.08 must survive the strip: the close button of the Boxes screen, and the sign-in notice (`ReconnectNotices`), which stands between the strip and the first row.

**Out of scope.** Dragging on touch screens, tablets included; "Select all" and "Recently used" (P27); a setting for swipes.

**Look.** `phone`: default, `#secim`, `#tasi`, `#soru`, `#soru-kalici`, `#sonuc`.

| Part | Measure |
|---|---|
| Selection head / bar | 60 px, clear button 44 px, count 17 px semibold / 60 px, main button 48 px, icons 48 × 48 px with names |
| Sheet | Full width, radius 20 px at the top, padding 12 px and the safe area below, at most 92 % of the height; title 17 px semibold; close button 44 px |
| Move sheet | Search 48 px; folder rows 48 px, 15 px text; Archive, Spam and Trash as three equal buttons of 48 px in one row (two rows when the text does not fit) |
| Question | Options at least 60 px, radius 12 px, label 15 px, under it 13 px; example lines 24 px; button 48 px over the full width, always visible at the lower edge while the middle scrolls |
| Result | "Undo" and "Open filter" side by side, 48 px, then "Done" |

| # | Input | Expected |
|---|---|---|
| 1 | Long press on a row | Ticked, not opened; no context menu, no selected text |
| 2 | Press, move 30 px to the side after 300 ms; press and scroll | Swipe or nothing as today; scrolling; no tick |
| 3 | Screen reader over the selection bar | Every icon has its name; with a mouse a tooltip as well |
| 4 | Tick 3 rows by their boxes, "Move to folder", search "fat", press it | Moved; the question for these 3 stands at the lower edge |
| 5 | The same from the reader | Moved; back at the list |
| 6 | "Everything from this sender" at 390 × 844 and at 360 × 640, text size 2, both languages | Button visible, middle scrolls, nothing is cut off |
| 7 | Question open, scroll the list, open another message | Works; the question ends when the next move begins or its time is over |
| 8 | Back while the move sheet / the question / the selection is open | Each closes alone, the last one opened first; the app is not left |
| 9 | Boxes opened from a pinned folder, then closed (guard) | Back in that folder at the same place; the strip shows it as current and in view |
| 10 | One of two accounts waits for a sign-in, 390 px, 4 pinned folders (guard) | The notice is visible on the start screen without scrolling |
| 11 | The on-screen keyboard is open in the search of the sheet; the phone is turned (320 px high) | Search and at least one result are visible |
| 12 | Flight mode, permanent choice, app closed, opened with a connection | Sent once; everything where it was shown |
| 13 | Dragging a row with a finger to the strip | Nothing is moved; it scrolls or swipes |
| 14 | A window narrowed from 1200 to 390 px while the question stands | The same question, the same choice, now as a sheet |

**Tests.** `T/app-phone-move.test.tsx` (new, real App at 390 px): 1, 3–5, 7–10, 12, 14. First red: a press of 600 ms opens the message. `T/gestures.test.ts`: 1, 2, 13. `E/phone.spec.ts` with real touch events
(Chromium): 1, 2, 6, 13. `E/back.spec.ts`: 8. `E/small-phone.spec.ts` and `E/overflow.spec.ts`: 6, 11.
**Extra gates.** `E/a11y.spec.ts` and `E/states.spec.ts` at 390 px. Images at 390 × 844: selection, move sheet, question, permanent, result (light); question in dark. As the last task of the phase it hands over the pictures for M25 ([End of the phase](#end-of-the-phase)). Hit areas ≥ 44 px measured in `E/phone.spec.ts`.
**Docs.** [ux](../../product/ux.md#phone), [folders](../../product/folders.md) (status line: P26 built).
**Risk.** The long press of a real iOS web view (text loupe, preview) cannot be tested here. It is MV-11 of [TODO](../../../TODO.md): **NOT RUN** until a person has done it.

---

## New texts

Not in [folders](../../product/folders.md#texts) yet; the task that uses one adds it there. All are [PROPOSED].

| Task | English | Turkish |
|---|---|---|
| .02 | Go to Primary | Birincil'e git |
| .02, onboarding | Primary · You start here: new mail that is in none of your pinned folders. All Inbox always shows everything. | Birincil · Buradan başlarsınız: sabit klasörlerinize düşmeyen yeni iletiler. Tüm Gelen Kutusu her zaman hepsini gösterir. |
| .02, settings | Automatic sorting is off on this server. New mail is in Primary and in your folders. | Bu sunucuda otomatik sıralama kapalı. Yeni iletiler Birincil'de ve klasörlerinizde. |
| .03 | Pinned folder {n} | {n}. sabit klasör |
| .03 | {n} more, with unread messages | Diğer {n}, okunmamış ileti var |
| .04 | {folder} is no longer pinned. | {folder} artık sabit değil. |
| .04 | {folder} was deleted on another device. | {folder} klasörü başka bir cihazda silinmiş. |
| .07 | Everything from {count} chosen senders | Seçilen {count} göndericiden gelenlerin hepsi |
| .07 | Choose at least one sender. | En az bir gönderici seçin. |

## End of the phase

- K2 and `npm run verify:smoke`, with the performance and surface runs of the tasks above; review.
- **The owner approves the new screens (M25 of [TODO](../../../TODO.md)); P27 does not start before.** P26.09 hands over the pictures of the finished app with their full paths in the phase report: Primary with the strip at 1440 (light, dark) and 1024, the
  ninth pin, the panel once, permanent and with its result, dragging, and the phone's list, move sheet and question at 390. The mail in them is invented. A remark becomes a task of P26.
- Walk through by hand on the web and in Electron: pin 8 → ninth pin → `V` → permanent → Undo → drag 3 rows → Undo → the same at 390 px, in Turkish and in English.
- Report as measured or as `NOT RUN`, each on its own: real phone, Safari, Firefox on Android, a new device with 20,000 messages. A value beyond the right column of the table in
  [ADR-0037](../../adr/0037-user-folders-and-filters.md#option-b-the-server-computes-membership) is a question to the owner, not a local change.
