# P27 — Extras and Gmail tabs: task specifications

> Last updated: 2026-12-29 — P24.00
> Source: owner-approved plan and decisions of 2026-12-29 (KR46–KR51, [decisions](../../reference/decisions.md#owner-decisions-after-the-blueprint)); [folders](../../product/folders.md); [ADR-0037](../../adr/0037-user-folders-and-filters.md), [ADR-0038](../../adr/0038-gmail-tabs-as-provider-facts.md), [ADR-0032](../../adr/0032-envelopes-two-steps-and-user-work-first.md); code at `5ab2953c` · Owner of: the task specifications P27.01–P27.09

P27 is the last stage of folders. It adds five small ways to use them, two filter fields (Newsletter, Gmail tab), the ready
folders for Gmail, and the measurement that says whether membership can stay on the client.

On the development machine the static mock-ups are in the working tree under .ceo/design/ (git-ignored); this file is binding where they differ.
They hold known mistakes and older wording, so they are not committed. A task that is done in another checkout works from the measures, states and tables here, which are complete without them.

| Order | Task | Result | Depends on |
|---:|---|---|---|
| 1 | [P27.01](#p2701--move-menu-last-used-folders-and-new-folder) | Last used folders first, a new folder from the menu | ⛓P25, P26 |
| 2 | [P27.02](#p2702--sender-menu) | Everything about one sender behind the name | ⛓P27.01 |
| 3 | [P27.03](#p2703--why-here) | A folder explains each message and corrects itself | ⛓P25, P26 |
| 4 | [P27.04](#p2704--select-all-in-view) | A whole list in two steps | ⛓P27.01 |
| 5 | [P27.05](#p2705--notifications-per-folder) | Primary rings, folders are silent until asked | ⛓P26 |
| 6 | [P27.06](#p2706--newsletter-condition) | Filter field "Newsletter" | ⛓P25 |
| 7 | [P27.07](#p2707--gmail-tabs-on-the-server) | The tab of a Gmail message reaches the client | ⛓P25 |
| 8 | [P27.08](#p2708--gmail-tab-condition-and-the-offer) | Filter field "Gmail tab"; a first step for people without a folder | ⛓P27.05, P27.07 |
| 9 | [P27.09](#p2709--measurement-at-100000-messages-and-on-phones) | Numbers against the thresholds, rows for the phones | ⛓all |

No task starts before the owner has approved the pictures of P26 (M25 of [TODO](../../../TODO.md)).

If the live run of P27.07 fails, P27.08 keeps only the offer of senders; no other task needs the tab.

## How to read a task

- `C/` = `apps/client/src/`, `T/` = `apps/client/tests/`, `E/` = `apps/client/e2e/`, `B/` = `backend/crates/`. Names of functions are
  those of `5ab2953c`; P24–P26 move some of them, so search by name. What P24–P26 create is named by what it does: the evaluator, folder
  operations, their queue, folder page and editor are [P25](p25-folders-and-filters.md), the held move, Move menu, question panel, strip and phone sheets are [P26](p26-primary-strip-drag.md), moves over several accounts are [P24](p24-shared-boxes.md). Their code does not exist yet.
- "Real App" means `<App/>` mounted by `T/app-support.tsx`. "Real browser" means a Playwright spec; layout, focus and contrast are not proven in jsdom.
- Every case is new and seen red first; "guard" marks a case that already holds and must stay green. **NOT RUN:** no test of this file exists yet.
- `[TARGET]` = not measured. `[PROPOSED]` = a default chosen here that the implementer may correct with a stated reason.
- A split `a/b` is one independently mergeable change per letter, about a day each, in that order.
- `extras#tasi` is the state `tasi` of the mock-up `extras`.

## Shared rules

1. The meaning of moves, counts and conditions is in [folders](../../product/folders.md) and is not repeated here. A case that cites `4a` means that row of its
   [scenarios](../../product/folders.md#scenarios). If a result differs from that table, the code is wrong.
2. Every change to a folder goes through the operations of ADR-0037: one gesture, one operation, one Undo (a list over the limit of one operation: P27.04b). No task here writes a filter or a placement another way.
3. Only tokens in CSS, logical properties only, bars and rows that hold text use `min-block-size`. Names, addresses and subjects are plain text with `dir="auto"`.
4. Texts exist in `C/i18n/locales/en.json` and `tr.json` in the same commit (I-14). Those of [folders](../../product/folders.md#texts) are taken as they are; [New texts](#new-texts) has the
   rest. The task that builds a text moves it to folders.md.
5. Fixtures use `.example` domains and invented names. No test contacts a real provider, except the live steps of P27.09.
6. An action gives feedback within 50 ms: counts, history and network never hold back a menu, a row or a tick.
7. Client gate of every task that touches the client: K1, `T/accessibility-audit.test.tsx` for each new menu, dialog and state in both languages, `npm run i18n:check`, `npm run bundle:check`.
   Client code that calls the server also runs `T/network-boundary.test.ts` (I-03).

## Measures and colours

Lengths in rem at 16 px. A coarse pointer raises controls to 3rem, as today.

| Part | Value |
|---|---|
| Menu | Radius 0.75rem, padding 0.375rem, border 1px `--color-border`, background `--color-surface-raised`, `--shadow-pop`; at least 15rem wide |
| Menu item | Height 2.25rem (Move menu 2.125rem), padding 0.25rem 0.625rem, radius 0.5rem, gap 0.75rem, icon 1.125rem; active: `--color-current` |
| Group heading in a menu | `--font-size-xs`, weight 600, `--color-text-muted`; padding 0.5rem 0.625rem 0.125rem, after the line 0.25rem at the top |
| Line in a menu | 1px `--color-border`, margin 0.375rem |
| Sheet (under 40rem) | From the lower edge, radius 1.25rem at the top, padding 0.75rem, at most 85dvh, items 3rem, scrim `--color-scrim` |
| Reader and folder column | As P26 leaves them; nothing here changes the layout |

| Token | Light | Dark | Used here for |
|---|---|---|---|
| `--color-surface-raised` | `#FFFFFF` | `#2A2926` | Menus, sheets |
| `--color-surface` | `#F6F6F4` | `#262522` | "Why here?" box, line over the list |
| `--color-current` | `#EAE9E4` | `#35332F` | Active item, pressed button |
| `--color-selected` | `#DFEFE7` | `#203A30` | Ticked row |
| `--color-border` / `-strong` | `#E4E3DF` / `#807D75` | `#383631` / `#8F8B82` | Lines / fields and chips |
| `--color-text` / `-muted` | `#1F1E1B` / `#5F5C55` | `#EEECE7` / `#B4AFA5` | Text / second line |
| `--color-accent-text` | `#1D6B52` | `#86D1B3` | Links, "New folder", bell that is on |
| `--account-1` … `-6` | `#2F66AC` `#B4552D` `#7A4FB5` `#8A6A12` `#A33D6B` `#2B7A78` | `#7FAEE6` `#E08A62` `#B18CE6` `#D3AE52` `#E58BB3` `#6FC2BF` | Folder icon, by the folder's colour |

---

### P27.01 — Move menu: last used folders and new folder

**Why.** The menu of P26.06 lists the folders in sidebar order. Filing into the same folder ten times a day should take two keys, and a folder that is missing should not end the
gesture. Without any folder the menu holds only the moves in the account, so `V` and `Enter` archives.

**Look.** `extras#tasi`; on a phone `phone#tasi`. The measures of the menu and the sheet are those of [P26.06](p26-primary-strip-drag.md#p2606--move-to-a-folder-once-by-keyboard-and-button) and P26.09. New: "New folder" in
`--color-accent-text`, weight 600, with a folder-and-plus icon. On a phone the last used folders are chips: height 2.75rem, radius 1.375rem, border 1px `--color-border-strong`, gap 0.5rem, wrapping.

**Scope**

- `C/features/mail/MoveMenu.tsx` (`MoveMenu`, `FolderList`): after "Primary", where P26 offers it, the last used folders (at most 3 [PROPOSED]), then the other folders, "New folder", line, "Moves in your account".
  A folder stands in **one** group only. Without a last used folder that heading is absent and the others are headed "Folders" as before.
- `C/design/controls/SearchMenu.tsx` has group headings since P26. New: one entry that typing does not filter away ("New folder"). The existing callers do not change.
- Last used: IDs of folders only, in a device setting through `setSetting`, newest first. Written when the user moved mail to that folder by `V`, menu, drag, sheet or sender menu, not
  by a filter, an undo or another device.
- "New folder" opens the create form of P25.08 with the typed text as name. After "Create" the messages of the gesture move into the new folder and the question panel follows as after any move.
  Two operations: `Z` takes back the move, the folder stays [PROPOSED]. "Cancel" creates nothing and moves nothing.
- With an empty search the active entry is the first last used folder, else the first folder, else "New folder"; never "Primary" and never an entry under "Moves in your account".

**Out of scope.** Dropping dragged rows on "New folder" (the menu does the same without a new target); a list of last used folders on the server; suggesting a folder by sender; new provider folders.

| # | Input | Expected |
|---|---|---|
| 1 | Moves to A, B, A, C; menu opens | C, A, B first; none of them again under "Other folders" |
| 2 | No move yet, folders exist; `V`, `Enter` | First folder in the user's order; never Archive |
| 3 | No folder at all; `V`, `Enter` | Create form; nothing moved |
| 4 | "FATU", "fatu", "fâtu" typed; folder "Faturalar" | Found by all three |
| 5 | "ısı" typed; folders "ISI" and "İşi" | Both found, as `filterByText` folds today (guard) |
| 6 | "Vergi" typed, no match; "New folder" | Form with "Vergi"; after Create the message is in Vergi, the panel asks about the next ones |
| 7 | The same with only spaces typed | Form with an empty name |
| 8 | The name exists in other case | The text for a name in use; nothing moved until another name is given |
| 9 | Cancel in the form | Message, ticks and focus as before `V` |
| 10 | A last used folder was deleted on another device | Not in the menu; the fourth last used does not appear in its place unless it is among the stored ones |
| 11 | Deleted between opening the menu and `Enter` | 10d: message back, reason shown |
| 12 | Offline: create, then move | Both at once on this device; sent in that order; if the create is refused, the move is taken back with it and one notice says why |
| 13 | A second device after case 1 | Its own last used folders |
| 14 | The message already lies in A by hand | A is not offered as a target |
| 15 | 200 folders, one with an 80-character name | The list scrolls, the name is cut with its tooltip, the first letter typed filters within 50 ms |
| 16 | 390 px | Sheet with a close button; chips of 44 px; everything reachable with the screen keyboard open |

**Tests, first red.** `T/app-move-menu.test.tsx` (new, real App): case 1 is red because the folders stand in sidebar order, case 3 because `Enter` archives. `T/controls.test.tsx` for the entry
that typing keeps. Case 16 in `E/folders.spec.ts` (P25.08).
**Gates.** Client gate. Visual baseline: the open menu at 1440 and 390, light and dark, in `E/design-visual.spec.ts`.
**Docs.** [ux.md](../../product/ux.md) "Mail actions and undo"; [folders](../../product/folders.md).
**Risk.** An order that changes by itself makes blind typing unsafe. That is why only three entries move, and why a mistake costs one `Z`.

---

### P27.02 — Sender menu

**Why.** The name in the reader is the natural handle for "what else came from them" and "always put it there". Today it is plain text, and unsubscribing hides in another menu. It also gives phones and keyboards what dragging gives a mouse.

**Look.** `extras#gonderici`. The name (weight 600) and a chevron of 1rem become one button: padding 0.125rem 0.25rem 0.125rem 0.375rem, start margin −0.375rem so that the name keeps its place, radius 0.5rem; hover and
open `--color-current`. The menu stands under it. The chevron is there in **every** list, not only in folders. The address beside the name stays selectable text.

**Scope**

- `C/features/mail/MessageReader.tsx`, `.reader-from`: a button with the existing `Menu`, also for each opened message of a conversation. Facts come from `senderFacts`; the address counts, never the name.
- **All messages from this sender:** a list in the list pane, titled with the address, newest first, over all accounts, without Spam and Trash. It is the list a filter with this one address would hold, so number and list
  come from one read next to `contactHistory` (`C/store/localStore.ts`), role `from` only. Not the word search: that also finds addresses that merely contain these words. Back returns to the list, row and scroll position
  before. The count is read after the menu is open and says "at least" while mail is scanned.
- **Always put in…** opens the Move menu of P27.01 with folders and "New folder" only, then the question panel (P26.07, choices from its pure rules) with "Everything from this sender" chosen. **Nothing has moved yet:** the button does the whole thing as one
  operation (Place, Add, and Close on the folder that is open); closing the panel changes nothing [PROPOSED].
- **Copy address** through `PlatformAdapter.copyText`; if that fails, the address is selected.
- **Unsubscribe** only when `unsubscribeOffer` says `one-click`; it opens the existing confirmation. Its second line says that it asks first. It stays in the More menu too.

**Out of scope.** Block, mute, clean up a sender; a list of subscriptions; `mailto:` unsubscribe (I-08); a menu on the name in a list row.

| # | Input | Expected |
|---|---|---|
| 1 | Sender with 47 messages in two accounts, 2 more in Spam | "47 messages", the list has 47, this one included |
| 2 | Headers still arriving, 42 found | "at least 42 messages"; the list says that mail is still scanned |
| 3 | Always put in B, from Primary | As 1b, one operation; `Z` returns message, earlier mail and filter |
| 4 | The same while folder A is open and lists S | As 4a: S leaves A, the panel says it before the button |
| 5 | The same from All Inbox; C also takes S | "Also goes to C" with a box; without a tick S shows in both |
| 6 | Folder chosen, panel closed with `Esc` | Nothing moved, no filter changed, nothing in "Changes" |
| 7 | B's filter already takes S | No permanent choice; the message can still be moved once |
| 8 | From is empty, or is "Kargo Bildirimi" without an address | "(unknown sender)" or the name as plain text; no button |
| 9 | `"destek@banka.example" <x@liste.example>` | Every entry works on `x@liste.example`; the existing warning stays; no unsubscribe |
| 10 | `Ayşe@FİRMA.example` and `ayşe@firma.example` | What the P25 example file says about these two values; the menu adds no rule of its own |
| 11 | A sender at `gmail.com` | The address can be chosen, the whole domain cannot, with the reason |
| 12 | Own address, in Sent | "All messages" and "Copy address" only |
| 13 | The message is in Trash | "Always put in…" is dim with "Move it out of Trash first." |
| 14 | Offline | List and copy work; Always put in is applied and queued; unsubscribe says that it needs a connection |
| 15 | The clipboard is refused | "Couldn't copy…", the address is selected |
| 16 | Name of 120 characters or right-to-left | Cut before the chevron; address and date keep their places at 390 px and at text size 2× |

**Tests, first red.** `T/app-sender-menu.test.tsx` (new, real App): red because `.reader-from` has no button. Store cases 1, 2, 9, 10 in `T/local-store.test.ts`: red because the read does not exist. Guards: `T/app-unsubscribe.test.tsx`,
`T/reader-ux.test.tsx`.
**Gates.** Client gate. [mime-reader.md](../../../.claude/rules/mime-reader.md) is read for untrusted header text; `C/reader/` itself does not change, so its corpus gate is not run. Every reader baseline of `E/design-visual.spec.ts` gets a chevron
and is renewed once, here.
**Docs.** [ux.md](../../product/ux.md) UX-03 and "Unsubscribe"; [folders](../../product/folders.md) (cases 6 and 13).
**Risk.** The user expects that choosing a folder is enough. The panel must therefore stand open with its button in view; watch it in the walk of the screens.

---

### P27.03 — Why here?

**Why.** A folder that files mail by itself needs an answer when it is wrong, at the message that is wrong.

**Look.** `folder#neden`. A line under the subject, above the head of the message: folder icon 1rem in the folder's colour, "In {folder}", then the question in `--color-accent-text`, weight 600, with a chevron; height 2rem (2.75rem on a phone),
`--font-size-sm`. Open: a box, radius 0.75rem, padding 0.875rem 1rem 0.5rem, `--color-surface`; the sentence; two links with a gap of 1.25rem and a height of 2rem.

**Scope**

- The evaluator of P25 already names the entry that decided. It now answers what the sentence needs. Order: placement, address in the sender list, domain in the sender list, then the first matching card with **every** row of it. The same pure function; a
  second implementation could contradict the first.
- The line stands in the reader when the message was opened from a list of a ToWhom folder. Sentences: [folders](../../product/folders.md#texts). The domain sentence names the **value of the filter** (`firma.example`), not the longer host of the sender.
- "Edit filter" opens the editor in place with the matching value in focus. On a phone it opens the editor's screen.
- "Don't put this sender here anymore" = Close(folder, sender) with earlier mail, one operation without a Place; result sentence and Undo as 5b. The message leaves the list and the next one opens. For a message moved by hand it is offered only when the filter takes
  the sender; otherwise "Move" is the answer [PROPOSED].

**Out of scope.** Why a message is **not** in a folder; the line in Primary, All Inbox and search; "Why important?".

| # | Input | Expected |
|---|---|---|
| 1 | Filter `firma.example`; from `no-reply@mail.firma.example` | "The sender's address ends with firma.example." |
| 2 | Address and domain both listed | The address sentence |
| 3 | Card: from `limanenerji.example` and subject "fatura"; "FATURANIZ HAZIR" | Both rows are named, the word as the user typed it |
| 4 | Two cards match | The first in the user's order |
| 5 | Moved by hand, the filter matches too | "Moved by hand" |
| 6 | Moved by hand, the filter does not take the sender | "Moved by hand"; "Edit filter" only |
| 7 | Case 1, "Don't put this sender here anymore" | "Except" the address; others of the domain stay; earlier mail of the sender leaves; `Z` returns all |
| 8 | Case 7, another pinned folder takes the sender | The mail is there, not in Primary |
| 9 | Case 7 on an archived message | It leaves the folder and is not in Primary |
| 10 | The filter was changed on another device while the box is open | The sentence follows; if nothing matches anymore, the message leaves the list and stays open until the user goes on |
| 11 | The filter is paused | The sentence still says what matched; the line for the pause stays on the page |
| 12 | A field this version does not know | The known part is explained; "Edit filter" is absent |
| 13 | Subject with `<b>` or a right-to-left mark; typed word with quotes | Plain text, the sentence stays in order |
| 14 | Offline, then refused | Applied at once; back with the reason |

**Tests, first red.** `T/folder-filter.test.ts` (P25) for 1–5 and 12: red because the answer names one entry, not every row of the card, and knows no placement. `T/app-why-here.test.tsx` (new, real App) for the rest: red because there is no line.
**Gates.** Client gate; the example file of `folder-definition.v1` stays green on both sides. One new visual baseline.
**Docs.** [folders](../../product/folders.md) (case 6); [ux.md](../../product/ux.md) UX-03.
**Risk.** Explaining costs more than testing; it runs for one open message only, never in a scan.

---

### P27.04 — Select all in view

**Why.** Rows are ticked one by one, and only loaded rows can be ticked (50 per page). The first full folder asks for more.

**Look.** `extras#tumu`; on a phone `phone#secim`. Bar with clear, count and five icons. Under it, once every shown row is ticked, a line over the list (the summary comes earlier, from two rows on): `--color-surface`, padding 0.625rem 0.75rem, lower border, `--font-size-sm`, centred, sentence
and link under each other. In the reader pane a summary, width min(26rem, 100% − 3rem), centred: heading `--font-size-2xl`, unread and accounts in `--color-text-muted`, then "Most frequent senders", at most three rows of 3.75rem with avatar.

**Split:** **P27.04a** all shown rows, the bar, the summary · **P27.04b** the whole list, progress, confirmation.

**Scope**

- **a.** "Select all" is the first entry of the bar's More menu, a text button in the head of a phone's selection (built in P26.09), a palette command, and `Mod+A` while the focus is in the list (never in a field; `C/features/commands/shortcuts.ts` reserves that chord,
  so it is handled by the list, not made a binding). It ticks every loaded row. The line appears only then: a line at the first tick would push the rows away under the pointer.
- **a.** With **two or more** ticked rows, the reader pane beside a list holds the summary **instead of** the open message and its bar, so the same icons never act on several messages in one place and on one in the other. It comes in a transition, after the tick. With one or no tick the
  message is back, at its place. Meanwhile a press on a row, or `Enter`, ticks or unticks it, as on the phone (P26.09) [PROPOSED]: opening it would show nothing. An open composer stays.
  The senders are text, not buttons, and look like it.
- **a.** Every icon of the bar has a name and a tooltip (guard; closed in P24.04, for the phone's bar in P26.09).
- **b.** The link selects the whole list as it is **at that moment**: one store read returns the IDs with the query of the open list, account filter included. Mail that comes later is not part of it. Rows loaded by scrolling show their tick from that set.
- **b.** To a ToWhom folder: placements in folder operations of at most the number the contract of P25 allows, under one gesture; one Undo takes all of them back. To the provider: `runBatch` over parts of 500 read from the store, each split by `splitBatch` as today.
  The notice counts up; "Stop" ends before the next part; what was done is said and can be undone.
- **b.** Archive, Spam and Trash for a whole list ask once, with the number (I-08). Moving to a ToWhom folder does not ask: nothing changes at the provider and Undo is complete.
- No whole-list step in search results (more can be on the server) and in lists that are not received mail.

**Out of scope.** Ranges with Shift; "all except"; deleting for good; one server call for a whole folder.

| # | Input | Expected |
|---|---|---|
| 1 | 312 messages, 50 loaded; Select all | "All 50 shown messages are selected." and "Select all 312 messages in {folder}" |
| 2 | 100 loaded by scrolling | The sentence says 100 |
| 3 | All 7 messages of a folder are loaded | No link; the whole list is selected |
| 4 | Whole list, then 3 new messages come | 312 stay selected; the new rows have no tick |
| 5 | A folder still scanned, 120 found | The link says "at least 120"; after the click exactly the number that was taken |
| 6 | Whole list to folder B, then `Z` | As 11a: each message back to its own place, by hand or by filter |
| 7 | The list holds a message of two folders | Counted once |
| 8 | Trash for 312 over three accounts, one needs a sign-in | Asked once; two accounts done, the notice names the number that was not done and why |
| 9 | Stop after 200 of 312 | 200 done, 112 untouched and still ticked; Undo for the 200 |
| 10 | The provider asks for patience during case 8 | The queue waits as today; nothing is lost and nothing is reported as failed |
| 11 | Offline | Selection and moves work; the parts are sent in order later |
| 12 | 12 of the 312 were moved on another device before the action | Applied to what is still there; for one message the last placement wins (10c) |
| 13 | One tick removed after "whole list" | Back to a selection of the shown rows without that one; the line says so |
| 14 | Unticking, changing the list, `Esc` | Selection gone, as today |
| 15 | `Mod+A` in the search field | The text is selected, no row is |
| 16 | 50,000 messages, whole list | The click answers within 50 ms, the number follows; scrolling stays inside `frame` of the bench |
| 17 | 390 px | "Select all" 44 px high; the bar for a selection stays under the thumb |
| 18 | Senders missing in part of the list | The summary counts known senders only and leaves the block out when none is known |
| 19 | 5 of 50 rows: tick one, then two more; press a fourth row; clear them. 1440 and 1024 px | Message and its bar stay at one; from two on the summary, no bar of a single message, no line over the list; the fourth is ticked; the message is back at the same scroll place |

**Tests, first red.** `T/app-select-all.test.tsx` (new, real App): red because `Mod+A` ticks nothing. `T/mail-actions.test.ts` for parts and Stop. `T/action-urgent-render.test.tsx` and `T/markread-keeps-selection.test.tsx` stay green. Focus and size in `E/folders.spec.ts`.
**Gates.** Client gate; `list` and `frame` of the performance benches must not get slower ([gate](../../benchmarks/client-perf.md#gate)). Visual baselines: selection at 1440 and 390, light and dark.
**Docs.** [ux.md](../../product/ux.md) "Mail actions and undo" and shortcuts; [folders](../../product/folders.md).
**Risk.** Hundreds of real moves in one click. Hence the question with the number, the snapshot and Stop. A provider may take minutes; the notice says so instead of "done".

---

### P27.05 — Notifications per folder

**Why.** P26.02 already decides by the place of a message: Primary rings, a folder rings when its switch is on. Nobody can turn that switch yet, and with the two new fields of this phase the place of a message is known later.

**Look.** `folder` (default state): a bell of the size of the pin button in the head of the folder. Off: outline in `--color-text-muted`. On: filled in `--color-accent-text`. The state is never shown by colour alone: fill, `aria-pressed`, name and tooltip say it too.

**Scope**

- The switch is stored since P25 (off for a new folder; a plain setting, the last write wins). This task shows it in the head of the folder's page and in the folder's menu (sidebar, page, phone), and sends it.
- **Undecided messages.** The question of P26.02 "where is this message" gets a third answer: *not known yet*. It is given while a **silent pinned** folder could still take the message, because its sender, list fact or Gmail tab is missing. `C/app/newMail.ts` then waits
  for the next change of the store, inside the 5 s that exist. After that what is known counts: unknown is Primary, so it rings. Losing an announcement is worse than one too many.
- The device switch (`NEW_MAIL_SETTING`) and the permission stay as they are. Pressing the bell while this device's switch is off sets the folder and offers "Turn on"; only that click asks for the permission.
- On a server with a decision model the rule of [ADR-0030](../../adr/0030-start-view-without-decision-model.md) holds and the bell is not shown: a switch without effect is a lie.

**Out of scope.** Sound, quiet hours, notifications per sender, a badge; anything while the app is closed. A wish for that last one is the reason to ask the owner about [option B](../../adr/0037-user-folders-and-filters.md#option-b-the-server-computes-membership).

| # | Input (no decision model, device switch on) | Expected |
|---|---|---|
| 1 | Bell of pinned A pressed, then new mail for A | 1; the click opens it |
| 2 | Bell of A off again | 0 |
| 3 | A (off) and C (on), both pinned, both match | 1 |
| 4 | Unpinned B, bell off / on | 1 / 1: it is in Primary too, never 2 |
| 5 | Pinned A (off) takes newsletters; the list fact is missing (older envelope step), then "yes" after 2 s | 0 |
| 6 | Pinned Promotions (off, filter on the Gmail tab); the tab comes after 3 s / not within 5 s | 0 / 1 |
| 7 | The same mail from an account that is not Gmail | 1 at once: its tab is never coming, so nothing is waited for |
| 8 | From is empty, a silent folder filters by sender | 1 after the envelope, without waiting longer |
| 9 | The tab arrives after the announcement | No second one; the message changes its place |
| 10 | Bell set on device 1; both devices change it at the same time | Device 2 follows with its next sync; the last write wins on both |
| 11 | Bell pressed offline; then the folder turns out to be deleted elsewhere | Shown at once; taken back with the reason |
| 12 | Device switch off, bell on | 0, and the head says how to turn it on |
| 13 | The browser blocks notifications | The existing text for a blocked permission; the folder's switch is kept |
| 14 | A changed filter or a backfill brings mail into A (on); the first fill of a device | 0: it is not new (guard) |
| 15 | Folder "Işık & Gölge" with 80 characters | The name in tooltip and accessible name is whole; the head does not grow |
| 16 | Server with the `classification` flag | No bell; nothing from this path |
| 17 | Cases 5–12 of P26.02 | Unchanged (guard) |

**Tests, first red.** `T/app-folder-notify.test.tsx` (new, real App): 1–4, 10–13, 15, 16; red because no bell exists. `T/app-notify.test.tsx`: 5–9, 14; case 5 is red because an unknown value counts as Primary at once.
Case 6 is planted through the store here; the real tab comes with P27.07.
**Gates.** Client gate; axe for the head with the bell in both states. One visual baseline (head of a folder, light and dark).
**Docs.** [client.md](../../architecture/client.md#notifications); [folders](../../product/folders.md#notifications) (undecided messages, no bell with a model); [ux.md](../../product/ux.md) UX-12.
**Risk.** A slow provider makes "known only after 5 s" frequent for people with many silent folders. P27.09 measures how long the sender and the tab take on a live account.

---

### P27.06 — Newsletter condition

**Why.** "All newsletters" is the most useful filter that no sender list can express. The two headers that say it are not in the envelope today.

**Look.** The editor of P25, one more field; no new screen.

**Scope**

- **Contract first** (I-16): `MessageEnvelope` in `contracts/openapi.yaml` gets the optional `list_mail` (boolean) and `list_id` (string). Absent = the server is older = unknown. Both steps (`headers`, `preview`) answer them. `folder-definition.v1` gets the field
  Newsletter, yes or no, with cases in its example file.
- **Meaning:** `list_mail` is true when the message has a `List-Id` or a `List-Unsubscribe` header that is not empty, else false. One mechanical fact, no score and no guess (I-05). `mailto:` or a missing one-click pair does not matter here; that is only for
  [unsubscribing](../../product/ux.md).
- `B/provider-imap/src/fetch.rs`: `ENVELOPE_ITEMS` also asks for `LIST-ID LIST-UNSUBSCRIBE`; still one `UID FETCH` for the batch. JMAP reads the whole header block already. `B/mime/src/lib.rs`: `Headers` gets the unsubscribe fact beside `list_id`.
  `B/service/src/envelopes.rs`: `Envelope`, `build`. Nothing is stored, queued or logged (I-06); `Debug` shows neither value.
- Client: `envelopeFromWire` (`C/sync/envelopes.ts`); the yes or no as a column of `messages` beside `has_attachments`, the identifier inside the sealed envelope. Client schema migration.
- **Mail that was read before this version** is unknown. It is asked for again, headers only, newest first, after visible rows and missing envelopes, and **only while a filter of the user (or the open editor) uses the field**: 20,000 needless header reads for
  everybody else would be the price. `putEnvelope` ignores a headers answer for a message that has its preview, so the facts need a write of their own that touches nothing else.
- Membership of a message is tested again when its value arrives. The page of the folder says how much was looked at, as for any unfinished scan.

**Out of scope.** A condition on the list identifier; a ready "Newsletters" folder; a list of subscriptions; reading `Precedence` or `Auto-Submitted`.

| # | Header of the message | Newsletter |
|---|---|---|
| 1 | `List-Id: Haftalık Bülten <bulten.magaza.example>` | yes, identifier `bulten.magaza.example` |
| 2 | Only `List-Unsubscribe: <mailto:cik@magaza.example>` | yes, no identifier |
| 3 | `List-Id:` folded over three lines, name encoded in UTF-8 | yes |
| 4 | `List-Id:` and `List-Unsubscribe:` both present and empty | no |
| 5 | Two `List-Id` headers | yes; the identifier is the one `mime` picks today |
| 6 | "bülten" in subject and sender, no list header | no: the field is a fact, not a guess |
| 7 | The header names appear in the body only | no |
| 8 | A message over 4 MiB, or without From | By its headers, like any other |
| 9 | Header block that does not parse, or gone at the provider | unknown |

| # | Situation | Expected |
|---|---|---|
| 10 | "Newsletter: no", value unknown | No match; the message stays in Primary |
| 11 | "Except newsletter", value unknown | Out of the folder until it is known |
| 12 | Card: newsletter **and** from `magaza.example`; receipt without list headers | Not in |
| 13 | Older server, newer app | Nothing breaks; `newsletter` is not in the `fields` of `GET /v1/user-folders` ([P25](p25-folders-and-filters.md#shared-rules), rule 3), so the editor does not offer it and no save can be refused for it |
| 14 | Newer filter, older app on the second device | The filter stays whole, editing is off there, the folder holds what the known part finds |
| 15 | A mailbox with 1,700 stored envelopes; the field is used for the first time | Asked again newest first; subject, preview, attachments and search are unchanged; new mail is not held back |
| 16 | The app is closed after 600 of them | Goes on with the rest |
| 17 | The filter is deleted meanwhile | No further request |

**Tests, first red.** `B/provider-imap/tests/scripted.rs` (the item list), `B/server-api/tests/envelopes.rs` for 1–9 (no field in the answer), the example file on both sides for 10–12, `T/envelopes.test.ts` for 13, 15–17 (a headers answer for a finished envelope is
dropped today). `B/server-api/tests/no_body.rs` gets the identifier as a canary: it must not be found in the database, the logs or the jobs.
**Gates.** [contracts.md](../../../.claude/rules/contracts.md) (`contracts:check`), [sync-send.md](../../../.claude/rules/sync-send.md) (Stalwart suites, `chaos.rs`), [mime-reader.md](../../../.claude/rules/mime-reader.md) for `B/mime` (fuzz bounds). Client gate and the migration
test `T/local-store-migrations.test.ts`. No visual baseline.
**Docs.** [rest.md](../../api/rest.md); [ADR-0032](../../adr/0032-envelopes-two-steps-and-user-work-first.md) (status of the amendment); [sync.md](../../architecture/sync.md); [folders](../../product/folders.md#fields-first-version).
**Risk.** Notifications of code hosts and shops carry list headers too. The hint under the field says what counts, and the preview shows it before saving.

---

### P27.07 — Gmail tabs on the server

**Why.** Gmail has already sorted these mailboxes; its result fills folders on the first day. Decision, measurement and round rules: [ADR-0038](../../adr/0038-gmail-tabs-as-provider-facts.md). This task adds only what the code needs beyond them.

**Split:** **P27.07a** the reader in `provider-imap` · **P27.07b** worker step, storage, change, contract.

**Scope, a**

- New `B/provider-imap/src/gmail_tabs.rs`: one round over INBOX for a date range answers a tab per canonical message key, or an error. `SearchQuery::And([Since, Before, GmailRaw])` exists in `search.rs`.
- **Primary is asked first, then promotions, social, updates, forums.** A message that arrives between two searches would otherwise be found in primary only and filed there wrongly.
- Each search is a `with_session` of its own with its own `EXAMINE`: the connection is shared, and a waiting user command goes between two searches. `UIDVALIDITY` must be the same in all five. `limit` is at least the size of the mailbox at the first `EXAMINE`; `truncated()`
  is an error.
- UID → `X-GM-MSGID` through `KnownCopies`, then `copies` for the canonical key (ADR-0031). A UID the adapter does not know is left out, not guessed. Before the first snapshot of this process nothing is known, so no search runs.
- `MailboxAdapter` (`backend/bin/worker/src/connector.rs`) gets the method with a default "has no tabs", so JMAP and other servers send nothing. `AnyAdapter` (`backend/bin/worker/src/adapters.rs`) must delegate it: without that the code compiles and silently sends no round (case 26).

**Scope, b**

- Step in `AccountWorker::cycle` (`backend/bin/worker/src/account.rs`) after the backfill, through `alongside`, with `keep_lease` before every search. Triggers, bounds and slices as in the [table of rounds](../../adr/0038-gmail-tabs-as-provider-facts.md#rounds); "the app is open" is `jobs::watched`. What must survive a restart (how
  far back the history was read, last check) is stored with the account's sync state.
- "Oldest message without a tab" looks only at mail that came after the last round over the whole inbox. Otherwise one old message that Gmail never names makes every new mail search years.
- **Storage: a table `message_gmail_tabs`, not a column of `messages`.** The row trigger raises `messages.revision` on every update, and `CANDIDATES` in `backend/bin/worker/src/decide.rs` classifies a message again when its revision grew: the first round would send the whole
  mailbox to the model, which ADR-0038 excludes. One row per message with `organization_id`, account, message and code (check on the five codes); no row = unknown; composite foreign keys, RLS, gone with the message or the mailbox.
- Written through `PgSyncStore` (`B/provider-sync/src/pg.rs`) behind the lease fence, 500 messages per transaction, only values that changed.
- **Change:** a kind of its own, `tab.updated`, with the code in the payload and the message's unchanged revision. A `message.updated` with an unchanged revision would be ignored by `applyMessageChange`; an unknown kind is ignored by older clients, as the contract says. No webhook event, no
  MCP field: the filter is the only consumer.
- Contract: `MessageMeta.gmail_tab` (optional) for the snapshot; the kind named in `Change`. Client: `writeMessage` and `applyChange` (`C/store/syncApply.ts`) store it beside the message, plus a schema migration. An absent field says nothing and keeps the value.

**Out of scope.** Writing a tab at Gmail; All Mail; Gmail's other categories; a tab for JMAP; reacting to `MODSEQ` before it is proven.

| # | Input, scripted server | Expected |
|---|---|---|
| 1 | In primary and updates | updates |
| 2 | In promotions and updates | promotions |
| 3 | In primary only | primary, after all five answered |
| 4 | In none | unknown; nothing written |
| 5 | The fourth search answers `NO`, or the connection drops | Nothing of the round written, old values stay, the next round starts anew |
| 6 | An answer cut by the limit | As 5 |
| 7 | `UIDVALIDITY` changes between two searches | As 5 |
| 8 | INBOX UID 41 and All Mail UID 9007 are one message | The row of the All Mail key gets the tab |
| 9 | A promotion arrives after the promotions search | Unknown in this round, promotions in the next; never primary |
| 10 | Oldest new message received 2026-12-28 21:30 UTC | `SINCE 27-Dec-2026` |
| 11 | 170,000 messages | Three slices without a gap or an overlap at their edges; no answer over 1 MiB |
| 12 | Empty inbox; a server without `X-GM-EXT-1`; JMAP | No search is sent |
| 13 | All commands of all cases | Only `EXAMINE` and `UID SEARCH`; every search but the reconcile's has `SINCE` |

| # | Input, worker | Expected |
|---|---|---|
| 14 | Delta without new inbox mail | No round |
| 15 | App open for 31 minutes without new mail / nobody has it open | Two rounds of 30 days / none |
| 16 | The user archives while a round runs | The action runs before the next search |
| 17 | Restart in the middle of the history | Goes on where it stopped; no slice is lost |
| 18 | The lease is lost between two searches; the provider throttles | Nothing written; the round waits as other background work does |
| 19 | The same round twice | No second change in the feed |
| 20 | A tab arrives on a server **with** a decision model | `messages.revision`, classification, importance and provider flags unchanged; the message is no candidate again |
| 21 | Archive, then undo | The tab stays with the message |
| 22 | Another member without a grant; another organization | Neither the row nor the change |
| 23 | The mailbox is disconnected; the account is deleted | Rows gone |
| 24 | Client: the change comes twice, or for a message deleted meanwhile | One value; ignored without a resync |
| 25 | Client: a tab, then a flag change and a snapshot of an older server | The tab stays |
| 26 | A round through `AnyAdapter` around the IMAP adapter; around the JMAP adapter | The five searches reach the scripted server; none |

**Tests, first red.** The files named in [ADR-0038](../../adr/0038-gmail-tabs-as-provider-facts.md#enforcement): `B/provider-imap/tests/gmail_tabs.rs` (1–13), `backend/bin/worker/tests/wiring.rs` (14–19, 26; 26 is red while the delegation is missing), `B/service/tests/gmail_tabs.rs` (20, 22, 23); plus `B/provider-sync/tests/pg_store.rs` (8, 19, 21) and
`T/sync-engine.test.ts` (24, 25). Case 1 is red because the function is missing; 20 is seen red once with the value planted as an update of `messages`. `B/service/tests/provider_immutability.rs` gets a round as one more step (E09).
**Gates.** [sync-send.md](../../../.claude/rules/sync-send.md) (Stalwart IMAP and JMAP, `chaos.rs`), [tenancy.md](../../../.claude/rules/tenancy.md) (E17, migration fresh and upgrade), [contracts.md](../../../.claude/rules/contracts.md), `T/network-boundary.test.ts`.
**Docs.** [providers](../../architecture/providers.md), [data model](../../architecture/data-model.md), [sync](../../architecture/sync.md), [rest.md](../../api/rest.md), [privacy](../../security/privacy-compliance.md).
**Risk.** One account was measured. Five more searches per new mail (about 1.1 s there) go to a provider that throttles without telling its limit; the round yields and pauses, and the cost is watched in P27.09. The first round writes one change per message: small transactions, or the feed lock
holds up the user.

---

### P27.08 — Gmail tab condition and the offer

**Why.** Without a folder, Primary equals All Inbox. For a Gmail user one click makes the difference on the first day; for everybody else a first folder is one click away.

**Look.** `strip-1#ilk`: a block between the head and the first row of the list, not inside the scrolled list. Margin 0 0.5rem 0.25rem, padding 0.5rem 0.75rem, lines of 1px `--color-border` above and below, `--font-size-sm`; buttons 2rem high (2.75rem on a phone), radius 0.5rem,
"Add" with a border `--color-border-strong`, "Not now" without. Not in the mock-up: one row per tab with a box, its name and count, and the usual pin box; rows 2.25rem (3rem on a phone).

**Split:** **P27.08a** the field in contract, evaluator and editor · **P27.08b** the offer.

**Scope**

- **a.** Field "Gmail tab" in the evaluator, in `folder-definition.v1` with its examples, and in the editor: any of Primary, Promotions, Social, Updates, Forums. The editor offers it only when the user has a Gmail mailbox or the filter already uses it.
  Unknown is no match, also under "Except". Membership is tested again when a tab arrives.
- **b.** The offer stands in Primary while the user has **no folder at all** (P26 leaves this to this task). With mail in Promotions, Social or Updates on this device it is the Gmail offer; only tabs with mail are listed, with their counts, boxes on. "Add" creates the ticked folders, named in the language of the app, in **one** operation: `POST /v1/folder-operations` accepts the change `create` from this task on, so one Undo removes all of them.
- **b. Always there:** the form for a new folder (P25.07, P25.08, also "New folder" of the Move menu when nothing waits to be moved) has a group "From Gmail" with one button for each of Promotions, Social and Updates that has mail and no folder whose filter is just that tab. **One press creates
  the folder** through `POST /v1/user-folders`, pinned while a place is free, and opens it. Other folders, "Not now" and another device do not hide it.
- **b. Older server:** the field needs `gmail_tab` in `fields`, the first offer also `create` in `changes` ([P25](p25-folders-and-filters.md#shared-rules), rule 3). What is missing is not shown; the offer of senders needs neither.
- **b.** Otherwise, once at least 200 envelopes are scanned [PROPOSED], it is the sender offer: up to three addresses that write most, by count over all inbox mail, own addresses left out. A press opens the create form of P25 with that suggestion; nothing is created before "Create".
- **b.** The Gmail folders are pinned by default [PROPOSED], with the box in view: an unpinned folder leaves its mail in Primary, so the click would seem to do nothing. With fewer free pins than ticked folders the box is off and says why. The ninth-pin question of P26 keeps its visible way to close.
- **b.** "Not now" ends both offers on this device [PROPOSED]. After the first folder the offer in Primary is gone everywhere; the group in the form stays.
- **b.** The page of such a folder shows the text "Gmail folder" under its filter. "Why here?" uses "It matches: {condition}."

**Out of scope.** Copying Gmail labels or filters; folders made without a click; guessing tabs for other providers; asking Gmail to change a tab.

| # | Input | Expected |
|---|---|---|
| 1 | Promotions 30, Social 12, Updates 480, Forums 0; no folder | Three rows with these numbers; no Forums |
| 2 | Tabs still arriving | "at least 30 messages" |
| 3 | Add with all three | Three pinned folders; Primary holds the messages of tab primary and of no tab; All Inbox is unchanged |
| 4 | Updates unticked | Two folders; updates stay in Primary |
| 5 | Pin box off | Folders exist; their mail also shows in Primary with the folder's name |
| 6 | Not now, restart | No offer on this device; the field still works in the editor |
| 7 | No Gmail mailbox / all special tabs empty | The sender offer / the sender offer; when a tab gets its first mail the Gmail offer may appear, if nothing was answered |
| 8 | Add at the same moment on two devices | One folder of each name; the second operation is refused whole for the name, and that device shows the folders without an error |
| 9 | The app is Turkish, then changed to English | The names stay as created: they are the user's |
| 10 | New promotion, its tab is known 3 s later | In Primary, then in Promotions; one announcement at most, none when Promotions is pinned, silent and known within 5 s |
| 11 | "Gmail tab is Promotions" **and** account is a non-Gmail one | Can be saved; stays empty; the page says that only Gmail fills it |
| 12 | "Except Gmail tab Social", tab unknown | Not in the folder |
| 13 | A message of Promotions is moved to Primary by hand | Stays in Primary (5a); its tab at Gmail does not change and nothing says it does |
| 14 | The tab changes at Gmail | The message changes folder after the next round; one moved by hand does not |
| 15 | The Gmail mailbox is removed | The folder stays, empty, and says why |
| 16 | No Gmail; senders with 40, 31 and 9 messages, the user's own address with 35, one mail without From | Three rows: 40, 31, 9; the count is said, nothing else about the sender |
| 17 | Fewer than 200 envelopes, or every sender wrote once | No offer |
| 18 | Offline | The offer shows what is known; Add is applied and sent later; a refusal takes all folders back |
| 19 | One folder exists, "Not now" was pressed, Promotions has 30 messages; "+", then "Add Promotions" | One press, one request: the folder with the filter "Gmail tab is Promotions", pinned, open. The button is gone, Updates still has its own |
| 20 | The same with 8 pinned folders; with a folder that is called "Promotions" but has another filter | Created unpinned, with the text of a full strip; the create form opens with the name and the text for a name in use |
| 21 | A server of P25/P26: no `gmail_tab`, no `create` | No Gmail offer, no group, no field in the editor; the offer of senders as in 16; no request is refused |

**Tests, first red.** `T/app-folder-offer.test.tsx` (named in ADR-0038): 1–10, 13–21; red because Primary has no offer; 18 also because `create` is refused there. `T/folder-filter.test.ts` and `B/domain/tests/folder_definition.rs` through the example file for 11, 12. `T/app-notify.test.tsx` for 10.
**Gates.** Client gate; [contracts.md](../../../.claude/rules/contracts.md); `T/app-list-stability.test.tsx` stays green (the block must not break row positions). Visual baselines: the offer at 1440 and 390, light and dark. A person looks at the walk of the screens before the phase closes: the judges put the extras below the threshold of 8.
**Docs.** [folders](../../product/folders.md) (offer with boxes, pinned by default, "Not now" per device); [ux.md](../../product/ux.md) (first start).
**Risk.** Gmail files invoices and sign-in alerts under Updates; pinned, they leave Primary. The count beside each box, the strip with its unread number and one Undo are the answer. Whether Updates should start unticked is an open question for the owner.

---

### P27.09 — Measurement at 100,000 messages and on phones

**Why.** Membership stays on the client only under the [thresholds of ADR-0037](../../adr/0037-user-folders-and-filters.md#option-b-the-server-computes-membership). They were set on a development machine with trial tables, before the product code existed.

**Scope**

- `E/harness/perf.tsx` and `E/perf-support.ts`: the corpus of [client benches](../../benchmarks/client-perf.md) plus 20 folders, 8 of them pinned, one with 50,000 messages, one with 0.1 % of the mail, one empty, one filter with 500 senders, tabs and list facts on half of the mail, 1 % of the dates in one second. Shares of pinned mail: 70 % and 99 %.
- Metrics; those with a gate get a baseline in `E/perf-baseline.json` in the same change, reviewed:

| Metric | What is timed | Limit | Gate |
|---|---|---:|---|
| `list` (Primary, folder of 50,000, sparse folder, empty folder) | Click → rows in the DOM | 50 ms p95 | regression, and the limit with a verdict as in [P25.06](p25-folders-and-filters.md#p2506--membership-scan-counts) |
| `listDuringScan` | The same while a filter is tested on all mail | 100 ms p95 | the same |
| `selectAll` | "Select all 50,000" → number and ticks | feedback 50 ms; complete: recorded | recorded |
| `senderMenu` | Click on the name → menu / count | 50 ms / recorded | recorded |
| `whyHere` | Click → sentence | 50 ms | recorded |
| `refilter` | One filter tested again on 100,000 | 20 s | recorded |
| `counts` | All numbers of sidebar and strip | 300 ms, or step by step | recorded |

- Surfaces: Chromium, Firefox, WebKit, Electron as today; and once each on a store **on disk** (OPFS), because the bench runs in memory. What cannot run is recorded as `NOT RUN` with the reason.
- **Live steps**, with the kit and the [privacy rules](../../quality/live-gmail-2026-12-24.md#privacy-rules-of-live-runs) of live runs, counts and times only: fill of an empty device with 0 and with 8 pinned folders; time until a new message has its sender and its tab; time of a first round and of a daily one; the counts step of P24.08 (Archive) again; whether the
  sixth measure (senders of pinned folders first) still gains anything at this size, if P25.06 kept it; without a gain it goes.
- The rows of the manual verification queue in [TODO](../../../TODO.md): their steps are below, their state is there.

| Row | Steps | Passes when |
|---|---|---|
| MV-09: mid-range Android phone, Chrome and the installed app. **Ready after P25.06** | A test mailbox of 20,000 messages on an empty device: time until 90 days and until all are scanned; first page of a folder; open during the fill; lock for 10 minutes and return | The limits of ADR-0037, left column; nothing is lost on return |
| MV-10: older iPhone, Safari and the installed web app. **Ready after P25.06** | The same, plus return after more than 7 days without use | The same; after a deletion by the system the app says that folders are scanned again |
| MV-14: both phones. Ready after P27.08 | First page of Primary and of a pinned folder; Move sheet, sender menu, Why here, Select all, bell, Gmail offer by touch only | The same limits; every target can be hit |
| MV-13: Archive on a real Gmail account. Ready after P24.08 | The counts step of [P24.08](p24-shared-boxes.md), case 9 | Both numbers are equal |
| MV-12: a changed Gmail tab | A person drags one read message to another tab in Gmail, with the app open | The time until ToWhom shows it, and whether `MODSEQ` reported it. This settles the open row of ADR-0038 |
| MV-04: screen readers | The menus and the summary of P27.01–P27.05, added to the scripts of MV-04 | Names, states and counts are read; the focus never falls to the page |

**Out of scope.** Building option B; tuning beyond a failed gate (a finding becomes a task); 1,000,000 messages.

| # | Result | What follows |
|---|---|---|
| 1 | Within the left column of ADR-0037 | Recorded; option A stays |
| 2 | Between the columns | Recorded as a finding; option A stays |
| 3 | In the right column on a real phone or a live account | The owner is asked about option B, with the numbers |
| 4 | Only an emulator, a slowed desktop or a synthetic fill exists | Recorded as that; the row of the phone stays open and the phase says so. Never reported as a phone |
| 5 | A regression over the gate | Second run by the existing rule, then the phase is red |
| 6 | The live account answers with throttling or the run is cut | `NOT RUN` or partial, with the count reached; no estimate in the results table |
| 7 | A synthetic corpus with empty senders, duplicates and Turkish subjects | Part of the seed, or the scan is measured on mail that does not exist |

**Tests, first red.** `T/perf-gate.test.ts`: red because a metric without a baseline must fail; then the baseline is recorded. The benches themselves are measurements, not tests.
**Gates.** `playwright.perf.config.ts` on all surfaces, `npm run perf:check`. Phase end: K2, `verify:smoke`, review.
**Docs.** [client-perf.md](../../benchmarks/client-perf.md) with device, build, corpus and load; [ADR-0037](../../adr/0037-user-folders-and-filters.md) (sixth measure, thresholds met or not) and [ADR-0038](../../adr/0038-gmail-tabs-as-provider-facts.md) (`MODSEQ`); [live acceptance](../../quality/live-acceptance.md); [accessibility audit](../../quality/accessibility-audit.md).
**Risk.** No phone may be at hand when the phase ends. Then the claim "works on phones" is not made anywhere, and the rows block the release, not the merge.

---

## New texts

Not yet in [folders](../../product/folders.md#texts). A count of one gets its own English form.

| Task | Where | English | Turkish |
|---|---|---|---|
| .02 | Name of the button | Actions for {sender} | {sender} için işlemler |
| .02 | Under "All messages" | {count} messages · all accounts, all mail | {count} ileti · bütün hesaplar, bütün geçmiş |
| .02 | Under "Unsubscribe" | Asks before anything is sent | Bir şey göndermeden önce sorar |
| .02 | After copying | Address copied | Adres kopyalandı |
| .02 | Copy failed | Couldn't copy. The address is selected; copy it yourself. | Kopyalanamadı. Adres seçildi, kendiniz kopyalayın. |
| .03 | Line under the subject | In {folder} | {folder} klasöründe |
| .04 | Button, command | Select all | Tümünü seç |
| .04 | Link, a list that is no ToWhom folder | Select all {total} messages in this list | Bu listedeki {total} iletinin tümünü seç |
| .04 | Whole list | All {count} messages in this list are selected. · Clear selection | Bu listedeki {count} iletinin tümü seçili. · Seçimi temizle |
| .04 | Summary | {count} messages selected · {unread} unread, from {accounts} accounts · Most frequent senders | {count} ileti seçili · {unread} okunmamış, {accounts} hesaptan · En çok yazanlar |
| .04 | Question, Archive | Archive {count} messages? They are archived in your accounts. | {count} ileti arşivlensin mi? İletiler hesaplarınızda arşivlenir. |
| .04 | Question, Spam | Move {count} messages to Spam? They are moved in your accounts. | {count} ileti Spam'e taşınsın mı? İletiler hesaplarınızda taşınır. |
| .04 | Question, Trash | Move {count} messages to Trash? They are moved in your accounts. | {count} ileti Çöp Kutusu'na taşınsın mı? İletiler hesaplarınızda taşınır. |
| .04 | Progress | {done} of {total} messages · Stop | {total} iletinin {done} tanesi · Durdur |
| .04 | Ended early | {done} messages done, {left} not. | {done} ileti tamamlandı, {left} ileti kaldı. |
| .05 | Tooltip of the bell | New message notifications are on · New message notifications are off | Yeni ileti bildirimi açık · Yeni ileti bildirimi kapalı |
| .05 | Device switch off | Notifications are off on this device. · Turn on | Bu cihazda bildirimler kapalı. · Aç |
| .06 | Field, values | Newsletter · yes · no | Bülten · evet · hayır |
| .06 | Hint | Mail that says it was sent to a list. Some notifications of shops and services do so too. | Bir listeye gönderildiğini belirten iletiler. Bazı mağaza ve hizmet bildirimleri de böyledir. |
| .08 | Field, values | Gmail tab · Primary · Promotions · Social · Updates · Forums | Gmail sekmesi · Birincil · Tanıtımlar · Sosyal · Güncellemeler · Forumlar |
| .08 | Row of the offer | {tab} · {count} messages | {tab} · {count} ileti |
| .08 | Under the Gmail question | Pinned folders stand above Primary. | Sabit klasörler Birincil'in üstünde durur. |
| .08 | No free pin | {free} of 8 places are free, so these folders aren't pinned. | 8 yerin {free} tanesi boş, bu yüzden bu klasörler sabitlenmez. |

## Findings of the design review carried here

| Finding | Where it is accepted |
|---|---|
| Bell, pin and bulk icons have a name and a tooltip | P27.05 "Look" and case 15; P27.04a (guard); pin: P26.04 |
| Counts say their scope and "at least" while mail arrives | P27.02 cases 1, 2; P27.04 case 5; P27.08 case 2 |
| With a selection the reader pane holds only a summary, and text does not look like a button | P27.04a, case 19 |
| The ninth-pin question can be closed in view | P26.04; used again in P27.08 |
| The chevron at the sender's name stands on every reading screen | P27.02 "Look" |
| Unsubscribe does not say that it asks first | P27.02 text |
| A folder stands twice in the Move menu; what moves in the account is not set apart | P27.01 cases 1, 2 |
| The state after "select the whole list", its question and its Undo were not drawn | P27.04b; drawn in the walk of the screens |
