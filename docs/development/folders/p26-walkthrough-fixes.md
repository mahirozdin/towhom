# P26 — Fixes from the first walkthrough: task specifications

> Last updated: 2026-12-31 — P26.21, P26.20, P26.19, P26.18, P26.17, P26.16, P26.15
> Source: walk through the finished P24–P26 on 2026-12-31 (desktop, phone width, second device, offline), code reading at `9a1a4070`; [folders](../../product/folders.md), [ADR-0037](../../adr/0037-user-folders-and-filters.md) · Owner of: the task specifications P26.12–P26.21 and the measures they change

The walk found no blocker, but words that were not true, a typed value that was lost and a letter that archived a message. These ten tasks close that.
Behaviour and texts are in [folders](../../product/folders.md), which already says what these tasks build; this file does not repeat its text tables. **Built so far: P26.12, P26.13, P26.14, P26.15, P26.16, P26.17, P26.18, P26.19, P26.20, P26.21.**

## How to read a task

- `C/` = `apps/client/src/`, `F/` = `C/features/folders/`, `CSS/` = `C/design/css/`, `T/` = `apps/client/tests/`, `E/` = `apps/client/e2e/`. `MW` = `C/features/mail/MailWorkspace.tsx`. Search by name.
- "(new)" marks a file or name that does not exist and may be renamed with a reason. Every other one was found at `9a1a4070`; an earlier task of this file may have changed it.
- `[PROPOSED]` = a default chosen here. "Decided" = an open detail settled here for the least surprise. **NOT RUN:** nothing here is built or tested; a cause marked "read" comes from the code, not from a run.
- "Real App" = `<App/>` signed in through the fake backend of `T/app-support.tsx`. "Design backend" = `DesignBackend` and `openDesign` of `E/design-support.ts`.

## Shared rules

1. **One writer, in the order of the table.** The tasks touch the same files, so each waits for the one before.
2. The [shared rules of P26](p26-primary-strip-drag.md#shared-rules) stay in force: 50 ms, two kinds of move, hooks are a contract, only tokens, untrusted text, `.example` fixtures. Where a measure or text there or in
   [P25](p25-folders-and-filters.md) differs from this file, this file counts.
3. **Test first.** Every row of an acceptance table is a test. "First red" names the one that must be seen red, and how it fails. Rows marked "guard" already hold.
4. **Texts** in `en.json` and `tr.json` in the same commit, from [folders](../../product/folders.md#texts). A text that belongs to another document stands in its task. One word per thing, no long dash. An old text in a test is changed only where the document changed.
5. **Pictures.** `E/design-visual.spec.ts` renews only the pictures a task names, each looked at. The mail in them is invented.
6. **K1 of every task:** `npm run verify:task -- <changed paths>`, `npm run i18n:check`, plus the extra gates of the task.

## Order

| # | Task | Findings of the walk | Size |
|---|---|---|---|
| 1 | [P26.12](#p2612--typing-after--never-acts-on-mail) Typing after "+" never acts on mail | letters lost after "+", no palette command | M |
| 2 | [P26.13](#p2613--the-editor-never-drops-a-typed-value) The editor never drops a typed value | value lost, error hidden, focus on the name | M |
| 3 | [P26.14](#p2614--dragging-names-the-real-target) Dragging names the real target | wrong card, cut row, scrolling, looks | M |
| 4 | [P26.15](#p2615--the-panel-says-where-the-mail-is) The panel says where the mail is | five findings on the panel | L |
| 5 | [P26.16](#p2616--the-filter-line-and-the-names-in-a-row) The filter line and the names in a row | cut sentence, cut names | M |
| 6 | [P26.17](#p2617--the-editor-in-place-has-room) The editor in place has room | broken values, foot, bins, menus | M |
| 7 | [P26.18](#p2618--menus-and-notes-that-explain-themselves) Menus and notes that explain themselves | menu height, wrong targets, hints | M |
| 8 | [P26.19](#p2619--a-pin-keeps-its-place) A pin keeps its place | undo of a deletion, ninth pin | S |
| 9 | [P26.20](#p2620--one-word-per-thing) One word per thing | suggestion, Turkish texts | S |
| 10 | [P26.21](#p2621--nothing-flickers-nothing-waits) Nothing flickers, nothing waits | row that leaves, retry, held move | M |

---

### P26.12 — Typing after "+" never acts on mail

**Today.** A person presses "+" beside "Folders" for the first time after the page loaded and types "Eski". For about 0.3 s no field has the focus. With a message open the "E" archives it, and the name field holds "ski".

**Cause (read).** `FilterEditor` in `F/useOwnFolders.tsx` is `lazy` inside a `Suspense` without a fallback. The chunk is fetched early, but `lazy` still suspends once, and React holds the reveal back for about 300 ms.
Until then no `[aria-modal]` stands on the page, so `useWorkspaceCommands` takes every key. `FolderChanges` opens the same way.

**Expected**
- When the chunk is loaded, the press on "+" draws the editor in the same turn, with the focus in the name field. No `lazy` and no `Suspense` for a part that is there.
- When it is not loaded yet, a dialog of the main chunk stands **at once**: title "New folder" and the name field with the focus. What is typed there, the caret included, goes on in the editor; no letter is lost or typed twice.
- "Edit filter" and "Changes" before their chunk is there: their dialog with its title and "Opening…". In place the same line stands in the slot.
- From the press until the part has the focus, no single key is a command, whatever stands on the screen. `Escape` closes; a late chunk then opens nothing.
- The chunk cannot be loaded: the same dialog says so with "Try again", and the typed name stays.
- Palette and shortcut list have the command "New folder", without a key of its own. It does what "+" does and is absent on a server that keeps no folders.

**Files.** `F/useOwnFolders.tsx` (`loadEditor`, `loadChanges`, `dialog`; new `opening` in `OwnFolders`) · `F/lazyPart.tsx` (new: the loaded component of a chunk, or null) · `F/FilterEditor.tsx` (new prop for the typed name) ·
`MW` (`typingSoon`, `handlers`) · `C/features/commands/shortcuts.ts` (`COMMAND_IDS`, default null, `absentCommands`; ID `folders.new`), `ShortcutSettings.tsx`, `useWorkspaceCommands.tsx` (icon and words).

| # | Input | Expected |
|---|---|---|
| 1 | **Built app**, a message open, "+", then "Eski" typed after 0, 50 and 150 ms | Name "Eski"; no message archived, moved or marked; no action request |
| 2 | Row 1 with the processor slowed 6 times | The same |
| 3 | The chunk of the editor arrives after 2 s; "Eski" typed meanwhile, "ler" after it | Name "Eskiler", the caret at the end, one dialog all the time |
| 4 | The chunk fails, then "Try again" with a connection | The reason, then the editor with the typed name |
| 5 | "+", then `Escape` before the chunk is there | Closed, the focus on "+"; nothing opens later |
| 6 | "Edit filter" and "Changes" with a late chunk; `E`, `#`, `1`, `Enter` pressed | Nothing happens to mail or list |
| 7 | Editor in place with a late chunk, `E` pressed | Nothing is archived |
| 8 | Palette, "yeni kl" (TR) and "new f" (EN), `Enter`, a name | The editor with the focus in the name; after `Escape` the focus is where it was |
| 9 | A server without folders | No such command in palette and list |

**First red.** Row 1 on the **built** app: a new spec `E/new-folder-built.spec.ts` that builds with `buildHarness(…, 'index.html', …)` of `E/electron-support.ts` into a temporary folder, serves it on a loopback port and uses the design backend. It fails with the
name "ski" and an archived message. A test on the development server or in jsdom does not prove this row: there the chunk behaves differently. Rows 3–7 in `T/app-folder-sidebar.test.tsx`, 8 and 9 in `T/app-commands.test.tsx`.
**Extra gates.** `npm run bundle:check` (the editor stays out of the entry and of the mail chunk). `T/accessibility-audit.test.tsx`.
**Docs.** [ux](../../product/ux.md) (shortcut table, UX-06), [client](../../architecture/client.md) (the filter editor). **Pictures.** `folder-new-*` only if a pixel changes.
**Risk.** Two dialogs that take each other's place can lose the focus in between. Row 3 types through the change on purpose.

---

### P26.13 — The editor never drops a typed value

**Today.** In the large form (new folder, "Widen", every phone) a person types `Dogan@ornek` as sender and presses Create. The editor closes without a word and the folder has no filter. In place the same press keeps the editor open with the reason.
On a phone the reason stands behind the foot, and "Edit" on the filter line puts the focus on the folder's name.

**Cause (read).** `submit()` in `F/FilterEditor.tsx` looks only at the field that has the focus. In the dialog the button stands outside the form, where `holdFocus` does not work, so the field has lost the focus before.

**Expected**
- Create and Save first turn what every open value field still holds into values. If one cannot be a value, nothing is saved or made: the editor stays, **every** such field shows its reason, the first one has the focus.
- Text that is not a value yet counts as an unsaved change: Cancel, Close, `Escape`, Back and going to another list ask "Close without saving?".
- After every refusal the field **and** its reason lie whole between the head and the foot, also over the on-screen keyboard (`--keyboard`), at 390 × 844 and 360 × 640 and with text size 2.
- An existing folder opens with the focus on its filter, not on its name: by the filter line and by "Edit filter", in place and in the dialog. The focus goes to the first question, else to the empty value field, else to the first "+ or".
  Decided: on a button the phone's keyboard stays closed; without a filter the empty field takes the focus, because "Add filter" asks to type. The heading "What comes here" is in view.
- A new folder starts in the name, as today. A filter that cannot be edited here starts on the title.

**Files.** `F/FilterEditor.tsx` (`submit`, `refuse`, `leave`, `dirty`, the focus effect; `typed` of `TypedContext` says which rows still hold text: take only rows that are in `draft`, and never the size field, whose text is its value) · `F/ValueInput.tsx` (scroll after a
refusal, also after `Enter`) · `CSS/folders.ts` (`scroll-padding`).

| # | Input | Expected |
|---|---|---|
| 1 | New folder "Yanlış", `Dogan@ornek` in From, Create by mouse | Editor open, reason at the field, focus there, no request |
| 2 | Row 1 with `Enter` in the field first; with `Tab` first | The same |
| 3 | The same in an existing folder: after "Widen", and at 390 px | The same with Save |
| 4 | A wrong value in From, another under Except, Save | Both reasons; the focus in the first |
| 5 | `firma.example` typed without `Enter`, Create | It is in the filter (guard) |
| 6 | `a@firma.example, yanlis@`, Save | The first is a value, `yanlis@` stays with the reason, nothing is saved |
| 7 | Only `Dogan@ornek` typed in an existing folder, then Cancel; `Escape`; another folder pressed | The question; "Keep editing" goes back with the text |
| 8 | A wrong text in a row that is then removed, Save | Saved |
| 9 | Phone, height 500 px left by the keyboard, `Enter` with a wrong value | Field and reason between head and foot |
| 10 | Phone, filter line of a folder with a filter; without one | Focus on "+ or", no keyboard; in the empty value field |
| 11 | "Edit filter" in the sidebar at 1440 | Focus in the filter part |

**First red.** Row 1 in `T/app-filter-editor.test.tsx` (real App): the editor closes and one `POST` goes out without a definition. Rows 2–8 and 11 there, 7 also in `T/app-folder-page.test.tsx`, 9 and 10 in `E/phone.spec.ts` with measured boxes.
**Extra gates.** `E/a11y.spec.ts` for the editor at 390 px (axe, EN and TR); hit areas stay 44 px.
**Docs.** [folders](../../product/folders.md#the-filter) says it already; check it against the result. **Pictures.** `folder-editor-390-*`, `folder-edit-390-*` if the first view changes.
**Risk.** The field of a removed or changed row leaves its text in the shared map. Row 8 guards it.

---

### P26.14 — Dragging names the real target

**Today.** Over Archive, Spam, Trash or a folder of the account the card at the pointer says "Drop in Primary", and letting go archives, deletes or moves the message in the account. The sidebar row under the pointer cuts its sentence before the verb.
The list of folders scrolls away under a pointer that rests on its goal. Faded names are hard to read, and the frames of the strip touch.

**Cause (read).** `targetName` in `MW` knows only the user's folders; everything else is null, and `dropText` in `F/DragCard.tsx` reads null as Primary.

**Expected**
- The card names what the drop does, for every kind of target, with the texts "While dragging" of [folders](../../product/folders.md#moving). A folder of the account says that it is in the account, because a folder of the same name can stand above it.
  Decided: a target nobody can name (it just went away) shows no sentence, never "Primary".
- The row under the pointer shows **only its name**, semibold, with the frame of today. The card has the sentence.
- **Scrolling.** The sidebar scrolls while the pointer is in the 40 px at its upper or lower edge and over **no** target, over one that the edge cuts, or up to 40 px beyond the edge (over its head or foot). It never scrolls while the pointer is over a
  target that is wholly visible. Decided: when nothing of the app lies beyond the edge, the outermost 4 px count as beyond, so every folder can be reached.
- **Look.** No `opacity` on text during a drag. Names and rows that are no target take `--color-text-muted`; their icons may fade to 65 %. The dragged row keeps its dashed frame, its text takes `--color-text-muted`. "New message" keeps its look.
  Every text on the screen during a drag, the reasons included, has at least 4.5:1, light and dark.
- **Strip.** Frames of neighbours are at least 4 px apart, drawn inside the item, so nothing changes its place. The gaps between items are equal: the open item and the one under the pointer keep the weight of the others, so no room for a bold name is held
  back. The open item is told by its line, its icon and `aria-current`.

**Files.** `F/DragCard.tsx` (`dropText`, `DragCard`) · `MW` (`targetName` → a function over all targets with `ownOf`, `VIEW_TITLE`, `tree.groups`) · `F/dropTargets.ts` (the kind of a target) · `C/features/mail/MailboxTree.tsx`, `F/FolderList.tsx`
(row text) · `F/dragStore.ts` (`scrollNear`) · `CSS/drag.ts`, `CSS/strip.ts` (`.strip-name::after`), `F/FolderStrip.tsx` (`data-bold`).

| # | Input | Expected (EN / TR card) |
|---|---|---|
| 1 | Over Archive; Spam; Trash | "Drop in Archive" / "Arşive bırak"; "Drop in Spam" / "Spam'e bırak"; "Drop in Trash" / "Çöp Kutusu'na bırak" |
| 2 | Over the account's folder "Faturalar", and over the user's "Faturalar" | "Drop in Faturalar in your account" / "Hesabınızdaki Faturalar klasörüne bırak"; "Drop in Faturalar" / "Faturalar klasörüne bırak" |
| 3 | Over Primary in the sidebar and in the strip | "Drop in Primary" / "Birincil'e bırak" (guard) |
| 4 | A folder deleted on another device under the pointer | No sentence, the drop does nothing |
| 5 | Every target of rows 1–3, let go | What the card said is what the requests do |
| 6 | Row "Okunacaklar" under the pointer | Its whole name, no sentence |
| 7 | The pointer rests 2 s on a wholly visible folder 20 px above the lower edge | The list does not move; the drop goes there |
| 8 | 200 folders: the pointer on the cut last row; then over the foot of the sidebar | It scrolls until the end; every folder can be reached |
| 9 | Contrast of every text while a row is held, light, dark and more contrast | At least 4.5:1, icons and frames 3:1 |
| 10 | Strip with 4 and 8 folders, each opened in turn | Equal gaps, no item changes its place; frames 4 px apart during a drag |
| 11 | `dir="rtl"`, text size 2 | Card whole on the screen, nothing cut |

**First red.** Row 1 in `T/app-drag.test.tsx`: the card says "Drop in Primary" over Archive. Rows 2–6 there; 7, 8 and 11 in `E/folders-support.ts` with real mouse events (7 moves the list today); 9 with axe while the button is held.
**Extra gates.** The render count of 100 pointer moves and the `@timing` scenario of [P26.08](p26-primary-strip-drag.md#p2608--dragging-rows-with-the-mouse) stay green; `T/app-strip.test.tsx`; the existing scenario "a target far below".
**Docs.** [ux](../../product/ux.md) (dragging, strip). **Pictures.** `dragging-1440-*`, `strip-*`, and every other picture that shows the strip (`move-*-1440-*`, `phone-*-390-*`, `ninth-pin-*`).
**Risk.** Muted text can be taken for "off". Targets keep their frame, which is what tells them apart.

---

### P26.15 — The panel says where the mail is

**Today.** A person moves one message for good into a folder that is not pinned. The panel says "… out of Primary" and "3 messages moved", while two of the three still stand in Primary beside it. That is right, only the words are wrong. After a move from
Primary the first choice says that the next ones keep coming to a folder the message was not in. At 1024 × 768 the main button is cut in half.

**Expected.** The behaviour of the moves does **not** change (scenarios 1–12c). The words do:
- **Before, target not pinned, a lasting choice open.** The note says that earlier **and** new mail also shows in Primary; with "earlier mail" off it speaks of new mail only; with the pin ticked it says that this mail leaves Primary.
- **After it, still not pinned.** The title is "Moved to {target}", never "out of Primary". The result has no "{count} messages moved": it says where mail of the sender goes, and then how many earlier messages also show in Primary and that new mail does.
  With the pin set, and for a target that was pinned, the texts stay as they are.
- **The number** is counted before the answer is sent: messages the target will hold of the chosen senders, without the moved ones, that lie in the provider inbox, are placed nowhere by hand and match no pinned folder except the source and those just ticked "Take it out of there".
  It reads "at least" while headers arrive. Zero has the short sentence.
- Decided: when another **pinned** folder names the sender and keeps it, new mail goes there and not to Primary; then neither the note nor the sentence about Primary stands.
- Decided: when the pin came too late, "… wasn't pinned" already says that the mail also shows in Primary; it stands alone, without the number.
  When another pinned folder keeps the sender too, the decision before this one counts: only "… wasn't pinned: 8 folders are pinned already." stands.
- **"The next ones keep coming to …"** names another folder only when the message came from it, or when that folder is pinned and its **sender list** takes all mail of the sender. A folder that takes only some of it, by a card with more conditions, is not named: the text says Primary.
- **Put into Primary by hand:** such messages of the sender stay there, and the panel says how many, beside the line for other folders.
- **The main button** is whole and in view at every size, also at 1024 × 768 with two folders under "also goes to": it stays at the lower edge while the middle scrolls, as in the phone's sheet.
- **Looks.** Several avatars: 28 px, 2 px ring in the card's ground, 8 px overlap, no letter covered. A line stands over "Also apply to earlier mail" when senders are listed. Dates of the examples are those of the list (`rowDate`: no year in the current one).

**Files.** `F/MoveQuestion.tsx` (`titleOf`) · `F/useFolderMoves.ts` (`outOfPrimary`, `MoveResult` gets the number) · `F/moveChoices.ts` (`choicesOf` → `next` with `lists` instead of `names`; `resultText`, `sumOf`, `alsoIn`) · `F/MoveAnswers.tsx` (notes, `dateOf` → `rowDate`) ·
`C/store/senderMail.ts` (`countSender`, `mailOfSenders`: new `inPrimary`; `placed` minus `elsewhere` is what lies in Primary by hand) · `F/refusals.ts` and `C/features/shell/Notices.tsx` (text of `pinLate`) · `F/MovedCard.tsx` · `CSS/move.ts` (`.move-apply`, `.move-question-faces`).

| # | Input | Expected (EN) |
|---|---|---|
| 1 | One message of S to unpinned B, "Everything from this sender", 2 earlier in the inbox | Note: "B isn't pinned: earlier and new mail also shows in Primary." |
| 2 | Row 1, main button | Title "Moved to B"; "Mail from S now goes to B. 2 earlier messages and new mail also show in Primary."; the two rows are in Primary |
| 3 | Row 1, one of the 2 is archived; then both are | "1 earlier message and new mail also show in Primary."; "New mail also shows in Primary." |
| 4 | Row 1 with the pin ticked | "Once B is pinned, this mail leaves Primary."; after it "3 messages moved. …" and no sentence about Primary |
| 5 | Row 1 with "earlier mail" off | "B isn't pinned: new mail also shows in Primary."; after it "Only new mail goes to B. Earlier mail stayed where it was. New mail also shows in Primary." |
| 6 | From pinned A to unpinned B for good | "Mail from S now goes to B, not A. 2 earlier messages and new mail also show in Primary." |
| 7 | Row 1, pinned C lists S and stays unticked | Nothing about Primary in note and result |
| 8 | Row 1 for three senders and for a domain; headers still arriving | One number over all; "At least 2 earlier messages …" |
| 9 | Only this message, to unpinned B | "Moved to B and out of Primary" (guard) |
| 10 | From Primary; pinned C takes S only with "fatura" in the subject | "The next ones keep coming to Primary" |
| 11 | From Primary; the sender list of pinned C takes S; from A | C is named; A is named (guard) |
| 12 | One message of S was put into Primary by hand, one into D | "1 message was put in Primary by hand and stays there." and the line of today for D |
| 13 | The eighth place was taken meanwhile | "B wasn't pinned: 8 folders are pinned already. Its mail also shows in Primary."; with row 7 as well: only "B wasn't pinned: 8 folders are pinned already." |
| 14 | 1024 × 768, two folders under "also goes to"; 1440 × 600; text size 2; both languages | The button whole and in view; the middle scrolls to its end by keyboard |
| 15 | Undo after rows 2, 4 and 6 | Everything as before (guard) |

**First red.** Row 2 in `T/app-move-question.test.tsx`: the title still says "out of Primary" and the text "3 messages moved". Its present case "2: a target that is not pinned" fixes the old words and changes with this document as the reason. Rows 3 and 12 in `T/sender-mail.test.ts`, 5–8, 10 and 11 in
`T/move-choices.test.ts`, 14 in `E/folders-support.ts` with measured boxes.
**Extra gates.** 50 ms for the move and the time of a count of 5,000 of 20,000 messages are measured again; the query plan reads no envelope it did not read before.
**Docs.** [ux](../../product/ux.md#mail-actions-and-undo), [client](../../architecture/client.md) (the question after a move). **Pictures.** `move-permanent-*`, `move-several-*`, `move-result-*`, `move-public-*`, `phone-question-*`, `phone-permanent-*`, `phone-result-*`.
**Risk.** The number is a forecast, because the scan of a changed filter runs later. The test compares it with Primary after the scan.

---

### P26.16 — The filter line and the names in a row

**Today.** Under the folder's title the filter stops at "or…": the last address is missing and nothing says how many. On a phone the second group and the exception are gone without a sign. In the rows of the folder, "Also in …" shows cut names and a stray letter of the message text.

**Expected**
- The line begins with the field: "From: a@…, b@… or 2 more". Its words are in [folders](../../product/folders.md#folder-page-strip-and-row). The editor keeps the full sentence.
- It has at most three lines at every width and shortens by **whole** values, in this order, until it fits: (1) the values of the condition that names most, one at a time, down to one, always with "or {n} more"; (2) whole groups from the end, with "and {n} more groups";
  (3) the exception down to "Except: {n} conditions"; (4, added when built) the conditions of the first group from the end, "and {n} more conditions"; (5, added when built) only the numbers, "16 groups · Except: 8 conditions", because 72 letters are all that three lines of 360 px hold at text size 2. A further group and an exception are therefore **always** seen in some form. No ellipsis stands in place of a count.
- Decided: only a single value that is wider than the whole line is cut, at its end, with an ellipsis.
- The paused line and the one that waits for an answer shorten the same way, also on a phone. The whole sentence is the tooltip and what a screen reader reads.
- The line is measured again when width, text size, language or filter changes, before the screen is drawn: it never flickers.
- **Rows.** "Also in" names the **first** other folder, up to 16 characters as the tag in Primary, and counts the rest: "Also in A and 2 more". All names are in the tooltip. The text of the message stands beside it only when at least 6rem are left; else it is absent, never one letter.

**Files.** `F/FilterSentence.tsx` (`lineParts` (new), pure, with the step as an argument; `anyOf`, `NAMED`) · `F/FilterLine.tsx` (picks the first step that fits; `Warning`) · `CSS/folderPage.ts` (`.filter-line-sentence`, `.inbox-third`, `.inbox-folders`) · `C/features/mail/InboxRow.tsx` (`InFolders`, `FOLDERS_NAMED`).

| # | Input | Expected |
|---|---|---|
| 1 | 4 senders at 1440 | "From: a, b or 2 more" or more of them, whole addresses, at most 3 lines |
| 2 | 500 senders; 1 sender; an empty filter | "… or 499 more" at the most; the one; "No filter …" (guard) |
| 3 | From 3 and subject 2; or else from 2; except subject 1; 390 px | First condition of the first group, "and 1 more group", "Except: …" all in view |
| 4 | 16 groups with 8 rows, 8 exceptions, 360 px, text size 2 | Three lines, both counts right |
| 5 | An address of 90 characters | Cut once, at its end; the tooltip has it whole |
| 6 | "Has attachment", size, account, a time | "Has attachment"; "Larger than 5 MB"; "Account: …"; "(since 1 Dec)" |
| 7 | Paused at 390 px; waiting for an answer | The same shortening; "Resume" and "Open filter" whole |
| 8 | Width 1440 → 1024 → 390 with the page open | It shortens and grows again; no frame shows a fourth line |
| 9 | Right-to-left value, `<b>` in a word | Plain text, order kept |
| 10 | A row in 3 other folders with long names, 390 px, EN and TR | One name, "and 2 more", no stray letter |
| 11 | A row in one other folder, 1440 | Name and text of the message side by side |

**First red.** Row 1 in `T/filter-sentence.test.ts`: `lineParts` for step 2 gives a sentence with a count and a field in front; today's sentence has neither. Row 3 in `E/folders-support.ts` at 390 px: the exception is not visible. Rows 10 and 11 in `T/app-folder-page.test.tsx` (its case 9 names two folders today and
changes with the document) and with measured boxes in `E/`.
**Extra gates.** `E/overflow.spec.ts` and `E/a11y.spec.ts` for the folder page; `T/action-urgent-render.test.tsx` (a row draws once).
**Docs.** [ux](../../product/ux.md) (folder page, rows). **Pictures.** `folder-1440-*`, `folder-390-*`, `folder-paused-*`.
**Risk.** Measuring in a loop costs layout. The number of steps is bounded by the values shown, and long lists start at the first step that can fit.

---

### P26.17 — The editor in place has room

**Today.** Beside the reader the editor breaks addresses inside a word, "or" stands alone on a line, the foot has two rows, and at 900 px height no matching message is in view. Three equal bins stand under each other, and the lowest deletes the whole group.
In the large form a menu near the lower edge opens behind the foot.

**Expected**
- **Values** stand at full width **under** their field, as on a phone. The field and the bin of the row are the line above.
- **No break inside a word:** a value breaks only after `@`, `.` or `-`, and inside a label only when that label alone is wider than the line. This holds for the values, the sentence and the large form. "or" stays on the line of the value that follows it.
- **Foot in one row:** Cancel and Save. "Pause filter" leaves the foot in place; it stays in the folder's menu and in the large form. Decided: when text size or language leaves no room, the text of the button wraps, not the row.
- **Matches in view.** The conditions take at most 55 % of the pane [PROPOSED] and scroll in themselves; the foot stands under them; the rest shows the number and the matches. At 900 px window height at least three matches are whole in view. Decided: under 700 px everything
  scrolls together, as today. Settled when built: the three matches count more than the 55 %, so the conditions have about 45 % at 900 px. Decided: in place the readable sentence is not drawn, because the rows under it say the same; it stays for screen readers and in the large form.
- **Deleting a group** is a button with a text, "Remove this group", at the lower end of the card. The bin stays for one condition. All bins of the editor stand in one column.
- **Menus open where there is room:** below; above when it does not fit below and there is more room above; never higher than that room, then it scrolls in itself. "Room" ends at the head and foot of the editor and at the window. On a phone menus stay sheets.
  Settled when built: in place, where the conditions scroll in a part of the pane, room is the whole pane, and the menu stands over the foot and the matches; a short filter would else have no room for a menu.
- The dialog itself scrolls neither by hand nor by a script (`overflow: clip`).

**Files.** `CSS/folders.ts` (`.filter-place*`, `.filter-row`, `.value-text`, `.dialog.folder-editor`) · `F/FilterCards.tsx` (`CardOf`, `FieldMenu`, `AccountValues`) · `F/ValueInput.tsx` (`ValueChip`, the word with its value) · `F/FilterSentence.tsx` (break points in `Parts`) · `F/FilterEditor.tsx` (`place`, foot) ·
`C/design/controls/room.ts` (new: side and height for a panel at its button) · `C/design/controls/Menu.tsx` · `F/FolderList.tsx` (`MENU_ROOM` gives way to it).

| # | Input | Expected |
|---|---|---|
| 1 | `priya@nairlighting.example` in place at 1440 and 1024, text size 1 and 1.5 | On one line, or broken after `@`, `.` or `-` |
| 2 | A label of 63 letters | Breaks inside it, nothing sticks out |
| 3 | Four values | "or" never alone on a line |
| 4 | 1440 × 900 and 1024 × 768, 4 senders, EN and TR | Foot in one row; 3 whole matches at 900 px |
| 5 | 3 groups with 3 conditions each | The conditions scroll, foot and matches stay |
| 6 | Height 600 px | One scrolling pane, foot in view |
| 7 | A card with two conditions | "Remove this group" as a text; its press takes the card, the focus goes on (guard) |
| 8 | "+ Except" at the lower end of the large form, 1440 × 900 | The menu opens above, whole, every entry reachable |
| 9 | Window 500 px high, neither side fits | The larger side, scrolling in itself; arrow keys bring each entry into view |
| 10 | Menu of the last folder row in the sidebar, 390 px and 1440 | Whole in view (guard); a sheet on the phone |
| 11 | `scrollTo` on the dialog by script; focus on the last field | The dialog stays; the inner part scrolls |
| 12 | "Widen" and "Shrink" with text in a field | Nothing lost (guard) |

**First red.** Row 1 in `E/folders-support.ts` at 1440: the range of the last characters of the address has another line than the ones before, without a break point between. Row 8 there: the lower edge of the menu lies under the foot. Rows 7 and 12 in `T/app-filter-editor.test.tsx` and `T/app-folder-page.test.tsx`.
**Extra gates.** `E/a11y.spec.ts`, `E/overflow.spec.ts`, `T/controls.test.tsx` and `E/controls-visual.spec.ts` (Menu is shared by the whole app; its pictures must not change).
**Docs.** [ux](../../product/ux.md) (controls, folder page). **Pictures.** `folder-edit-*`, `folder-editor-*`, `folder-new-*`, `folders-1440-*` if the menu moves.
**Risk.** Every menu of the app gets the new rule. Where there is room nothing changes, and the visual controls test proves it.

---

### P26.18 — Menus and notes that explain themselves

**Today.** The Move menu cuts its last row although half the screen is free. It offers Drafts and Sent for mail that was received. "Pause filter" and "Changes" do not say what they do. The foot of the sidebar says "Sign-in needed" without saying where. With three rows ticked the
empty reader still says "Select a message to read it."

**Expected**
- **Move menu** on a wide screen: as high as the room under its button, at most 32rem [PROPOSED], with the helper of P26.17. When it has to scroll, its scroll bar is seen all the time, so that it is clear that more follows.
  Settled when built: Firefox has no way to force that where the system hides scroll bars; there it is as the system has it.
- **Drafts** is a target only when all chosen messages are drafts, **Sent** only when the user wrote all of them (From is an own address or alias and none is a draft). This holds for one and for several mailboxes, for the menu, the sheet and `V`. Decided: a sent message in Trash can so go
  back to Sent; for a mixed selection neither is offered.
  Settled when built: over several mailboxes Sent is an entry like Trash, off when one of them has none; before, it was not in that menu at all. On Gmail neither is a target, as before (P22.32). The aliases are read when the menu opens for the first time; without a connection only the own
  addresses count.
- **Folder menu:** a second line under "Pause filter", "Resume" and "Changes", as "Delete folder" has one.
- **Foot of the sidebar:** one mailbox that needs a sign-in is named, "{account}: sign-in needed" / "{account}: oturum açılması gerekiyor"; with several "{count} accounts need a sign-in" / "{count} hesapta oturum açılması gerekiyor". A long address is cut in its middle part, never the words after it.
- **Reader** with ticked rows and no open message: "{count} messages selected" / "{count} ileti seçili" (one: "1 message selected" / "1 ileti seçili"), without the hint about keys. An open message stays. [P27.04](p27-extras-gmail-tabs.md#p2704--select-all-in-view) replaces this by its summary from two rows on.

**Files.** `CSS/base.ts` (`.menu-search > [role="listbox"]`), `C/design/controls/SearchMenu.tsx` · `C/features/mail/mailActions.ts` (`moveTargets`: a new argument for own addresses; `isDraft`), its callers in `C/features/mail/MailActions.tsx` and `MW` · `F/folderMenu.ts` · `C/features/mail/SyncHealth.tsx` (`SyncFoot`) · `MW` (`mail.reader.none`).

| # | Input | Expected |
|---|---|---|
| 1 | 4 own and 5 provider entries, 1440 × 900 | All in view without scrolling |
| 2 | 200 folders; window 600 px high; text size 2 | Inside the window; arrows bring each entry into view; typing finds all |
| 3 | A received message, IMAP and Gmail; several over two mailboxes | Neither Drafts nor Sent |
| 4 | A draft; a sent message in Trash; both together | Drafts; Sent; neither |
| 5 | A received message in Archive whose From is an alias of the user | Sent is offered |
| 6 | Only Drafts and Sent would be left for a message | No Move button and no `V`, as without targets (guard) |
| 7 | Folder menu, running and paused filter, 390 and 1440, EN and TR | The second lines; at 390 px nothing cut |
| 8 | One of two mailboxes `auth_required`; both; a name of 60 characters at 390 px | The name; the number; the words whole |
| 9 | 3 rows ticked, nothing open; one unticked; all unticked | "3 messages selected"; "2 …"; the text of today |
| 10 | 3 ticked with a message open | The message stays |

**First red.** Row 3 in `T/mail-actions.test.ts`: `moveTargets` returns the folder with the role `drafts`. Rows 7 and 9 in `T/app-folder-sidebar.test.tsx` and `T/app-bulk-bar.test.tsx`, 8 in `T/sync-health-ui.test.tsx`, 1 and 2 in `E/folders-support.ts` with measured boxes.
**Extra gates.** `E/actions-support.ts` and `E/phone.spec.ts` (move sheet) stay green; I-07: no new provider command.
**Docs.** [ux](../../product/ux.md) (Move, UX-13, the empty reader). **Pictures.** `move-menu-*`, `phone-move-*`, `reading-*` (its menu), `boxes-*`, `selection-*`, `folders-*`.
**Risk.** Someone may have used "Move to Sent" for received mail. Dragging never offered Drafts, and no provider needs the move.

---

### P26.19 — A pin keeps its place

**Today.** A pinned folder is deleted and brought back with Undo. It stands at the end of the strip, the keys 2 to 9 mean other folders than before, and nothing says that the Undo worked. The question for the ninth pin does not name the folder that wants a place, and its arrow keys do nothing.

**Cause (read).** `undelete` in `C/store/userFolders.ts` appends the pin, and so does the server (`undo` in `backend/crates/domain/src/folder/operations.rs`: the place is not kept).

**Expected**
- After Undo the folder has its place in the strip again, so every key means what it meant. When places were taken or left meanwhile, it goes to the same number, at most to the end; the others keep their order.
- Decided: the server does not change and no contract field is added. The client applies the place at once and sends, after the undo, the setting `pin_position` that the menu of the strip sends too. Offline both wait in the queue in this order.
- When all 8 places are taken, the folder comes back unpinned and says so. No question opens.
- A short notice says that the folder is back, with the name it has now (it can differ when the name was taken). It leaves like every notice and has no Undo.
- The question for the ninth pin names the folder. In a new folder without a name yet it keeps the text without one. Arrow keys, Home and End move between the pinned folders, `Enter` chooses, `Tab` works as today.

**Files.** `C/store/userFolders.ts` (`undelete`) · `F/useOwnFolders.tsx` (`remove`) · `F/refusals.ts` (`FolderNotice`: a new phase `back`), `C/features/shell/Notices.tsx` · `F/PinSwap.tsx` (new prop `name`), its callers in `F/usePins.tsx` and `F/FilterEditor.tsx`.

| # | Input | Expected |
|---|---|---|
| 1 | A, B, C, D pinned; B deleted; Undo | A, B, C, D here, on the server and after a reload; key 3 is B; "B is back." |
| 2 | Row 1 offline, then online | The same; the requests in order: delete, undo, setting |
| 3 | B deleted, C unpinned, Undo | A, B, D |
| 4 | D deleted, A and B unpinned, Undo | C, D |
| 5 | 8 pinned; one deleted; another pinned; Undo | Back, unpinned: "… is back, but not pinned: 8 folders are pinned already." |
| 6 | An unpinned folder deleted and brought back | Its place in the sidebar (guard); "… is back." |
| 7 | Another folder took the name meanwhile | The notice has the new name |
| 8 | The server refuses the undo | The notice of today: could not be brought back; "is back" goes |
| 9 | Ninth pin from the sidebar for "Kişisel" | "… Which one should make room for Kişisel?" |
| 10 | The question: Arrow down, End, Arrow down, Home, `Enter` | Second, last, first, first; that one gives its place |
| 11 | The box in the editor of a folder without a name; with one | The text without a name; with it |
| 12 | Name `<b>x</b>`, 80 characters, right-to-left | Plain text, whole, order kept |

**First red.** Row 1 in `T/app-pin.test.tsx`: the order is A, C, D, B. Row 10 there: the focus stays on the first. Rows 2–4 in `T/folder-store.test.ts` and `T/folder-queue.test.ts`.
**Extra gates.** A run against the real server: `backend/crates/service/tests/user_folders.rs` gets a case "undo, then `pin_position`" (guard, needs the test database). The files of this task are on no critical path; if `C/sync/` has to change, read
[sync-send](../../../.claude/rules/sync-send.md) and run its gate.
**Docs.** [client](../../architecture/client.md) (pins). **Pictures.** `ninth-pin-*`.
**Risk.** The server's list after the undo has the pin at the end until the setting is through. The local queue keeps the shown order meanwhile; row 1 watches the strip for a jump.

---

### P26.20 — One word per thing

**Today.** A folder called "Kitapçım" finds no suggestion although mail comes from `kitapcim.example`; without accents it does. Turkish texts call a domain an address, call one switch "otomatik sıralama" and "otomatik ayırma", and the filter over the list says "Tüm posta kutuları" beside a section "Hesaplar".

**Expected**
- **Suggestion.** The name is also compared without accents and with every Turkish i form as `i`, on both sides. "Gündem" finds `gundem.example`, "Işık" finds `isik.example`. An exact international domain still counts; with two domains the one with more mail wins, as today. A prefix is still no match.
- **Accounts.** The filter over a list reads "All accounts" / "Tüm hesaplar"; the other texts are in the table. "Mailbox" stays where a mailbox is connected, disconnected or signed in: that is another text task and a question to the owner.
- **Turkish.** The texts in [folders](../../product/folders.md#texts). A domain is "alan adı", a domain under it "alt alan adı". Decided: a condition with senders reads "göndereni {values} olan", which is right for an address, a domain and both together. Every result sentence that can name a
  domain has a form for it. Decided: in the sidebar folders go "yukarı" and "aşağı"; the strip lies on its side, so a pin goes "başa doğru" and "sona doğru".

| Key | English old → new | Turkish old → new |
|---|---|---|
| `mail.unified.allAccounts` | All mailboxes → All accounts | Tüm posta kutuları → Tüm hesaplar |
| `mail.unified.accountFilter` | Mailbox → Account | Posta kutusu → Hesap |
| `commands.cmd.allAccounts` | Show all mailboxes → Show all accounts | Tüm posta kutularını göster → Tüm hesapları göster |
| `settings.allAccounts` | All accounts | Bütün hesaplar → Tüm hesaplar |
| `mail.search.scope` | unchanged | Bütün hesaplarda aranır. … → Tüm hesaplarda aranır. … |
| `settings.sorting.off` | unchanged | … otomatik sıralama kapalı. … → … otomatik ayırma kapalı. … |

**Files.** `F/suggest.ts` (`labelsOf`, `suggestDomain`; `foldText` of `C/store/searchText.ts`) · `C/i18n/locales/{en,tr}.json` · `F/folderMenu.ts` (`order` for the strip) · `F/moveChoices.ts` (`resultText` for a domain) · `F/MoveAnswers.tsx`.

| # | Input | Expected |
|---|---|---|
| 1 | "Kitapçım", "KİTAPÇIM", "kitapcim"; mail from `kitapcim.example` | Suggested each time, with the number |
| 2 | "Işık", "IŞIK", "ışık"; "Gündem", decomposed and composed | `isik.example`; `gundem.example` |
| 3 | "Çınar"; mail from the international domain `çınar.example` | Suggested (guard) |
| 4 | "Kitap" with `kitapcim.example`; "Gmail"; an empty name; only accents | Nothing (guard) |
| 5 | A filter with an address and a domain, TR | "Göndereni a@firma.example veya liman.example olan iletiler." |
| 6 | A lasting move for a domain, TR, from Primary and from A | "{domain} alan adından …" in each result |
| 7 | List head, search, attachments, palette, Settings in EN and TR | "All accounts" / "Tüm hesaplar" everywhere |
| 8 | Menu of a folder and of a pin, TR | "Yukarı taşı", "Aşağı taşı"; "Başa doğru taşı", "Sona doğru taşı" |
| 9 | All texts of both files | No "adres" for a domain, no "otomatik sıralama", no "Tüm posta kutuları" |

**First red.** Row 1 in `T/folder-suggest.test.ts`: null for "Kitapçım". Rows 5 and 6 in `T/filter-sentence.test.ts` and `T/move-choices.test.ts`; 9 as a small test over `tr.json` in `T/i18n.test.tsx`.
**Extra gates.** `npm run i18n:check`. Old words stand in `T/app-account-labels`, `T/app-notify`, `T/app-gmail-lists`, `T/app-shared-boxes`, `T/app-starred`, `T/app-small-truths`, `T/commands`, `T/box-groups`, `T/important-inbox`, `E/inbox-support.ts`, `E/live-support.ts`, `E/a11y.spec.ts` and `E/folders-support.ts`: search for them, change only the words.
**Docs.** [ux](../../product/ux.md) (account filter). **Pictures.** Every Turkish picture with the account filter or a changed text: run the whole visual spec once and renew what differs only in words.
**Risk.** Longer Turkish words in the list head at 1024 px. The heading keeps its room (`E/narrow-heads.spec.ts`).

---

### P26.21 — Nothing flickers, nothing waits

**Today.** Mail for a pinned folder arrives while Primary is open: an empty row stands there for half a second and leaves, and the number goes 3, 4, 3. After a start without a connection the first press on "Retry now" does not sync; a second press or half a minute does.
A move whose panel is open reaches another device after about 10 s, or at the next start when the page was closed.

**Cause (read).** A row without its headers matches no filter yet, so the store counts it to Primary. `retryAll` in `C/features/mail/SyncHealth.tsx` runs the mailboxes, but only an `online` event ends the pause of a failed session refresh (`SessionTokens.onOnline`) and starts the pass
over the accounts (`onOnline` in `C/app/mailRuntimes.ts`). The move is held by design ([P26.05](p26-primary-strip-drag.md#p2605--the-held-move-and-its-undo-in-the-queue)).

**Expected**
- **Hold a new row back.** A message that arrives while Primary is on the screen, whose sender is not known yet, and that a pinned folder with a running filter could still take, is not in the list and not in the number of Primary (sidebar and strip) until its headers are tested, at most
  1 s [PROPOSED] after this screen first saw it. Then it shows **in any case**, also still loading. All Inbox shows it at once.
- Decided: it holds only what comes in above the rows already shown: never the first page, older pages, a new device that fills, or a message put into Primary by hand. Without a pinned filter nothing is held. The headers of held messages are asked for first, as those of rows in view.
- Decided: a filter that must wait for "has attachment" is not waited for; such a row can still leave later.
- **"Retry now" is the same as a connection that came back**, in one press: it ends the pause of the session refresh, except one the server asked for, waits for the new session, and runs the account pass, every mailbox and the queue of folders. While it runs the button says so and a second press adds nothing.
- **A page that is hidden sends the held move** (`visibilitychange` to hidden, `pagehide`), as "only this message". The panel stays: a lasting answer given later is an operation of its own, and one Undo takes back both. This way exists already for a move that was let go (`not_held`). What does not leave in time
  goes at the next start, once.

**Files.** `F/heldRows.ts` (new, pure: rows, what was shown, first seen, clock → held IDs) · `MW` (list, `onVisible`, the counts it hands to tree and strip) · `C/features/mail/SyncHealth.tsx` (`retryAll`), `C/app/mailRuntimes.ts` (new `retryNow`), `C/session/signIn.ts` (`SessionTokens`: end the pause on request) and the way between them in
`C/app/App.tsx`, `C/app/mailArea.tsx` · `F/useFolderMoves.ts` (`source.answer` on hiding, without ending the panel).

| # | Input | Expected |
|---|---|---|
| 1 | Primary open, mail for pinned A; headers after 400 ms | No frame of Primary has the row; its number never changes; A counts it |
| 2 | The same mail from a sender no filter takes | In Primary once the headers are there, with its number |
| 3 | Headers after 5 s, or never | A loading row and the number after 1 s; later it goes to A or stays |
| 4 | No pinned folder, or its filter is paused | The row at once |
| 5 | First page, an older page, a new device that fills, All Inbox | Nothing held |
| 6 | 30 messages at once, 10 for A | 20 rows; the number goes up once per read, never down |
| 7 | Selection and open message while a row is held, `J`, `K`, "Undo" | They skip it; the selection stays |
| 8 | Start offline, connection back **without** an `online` event, one press | Session renewed and every mailbox synced after this press, at the first possible request |
| 9 | Row 8 while the server asks for a pause (`Retry-After`) | It is respected, and the notice stays |
| 10 | Two quick presses; a press while a run is on | One run and at most one more |
| 11 | Move with the panel open, the page hidden after 1 s | The operation is on its way; the panel stands when the page is back |
| 12 | Row 11, then "Everything from this sender", then Undo | A second operation; Undo takes back both |
| 13 | Hidden offline, closed, opened with a connection | Sent once |
| 14 | The panel ended before, or Undo pressed, then hidden | Nothing is sent twice |

**First red.** Row 1 as a table over `heldRows` in `T/held-rows.test.ts` (new) and in `T/app-primary.test.tsx`, which records every state of the list: it has four rows once. Row 8 in `T/app-health.test.tsx`: no request for changes after the first press. Row 11 in `T/app-move-question.test.tsx`: no request
until 10 s are over.
**Extra gates.** Critical path as far as `C/sync/` changes: read [sync-send](../../../.claude/rules/sync-send.md) and run `T/network-boundary.test.ts` and `T/folder-queue.test.ts`. `T/sign-in.test.tsx` (the session rules of P20 stay: a refresh is never sent twice). `list` of `playwright.perf.config.ts` for Primary.
**Docs.** [sync](../../architecture/sync.md) (held move, retry), [client](../../architecture/client.md#notifications) (guard: a notice still follows the place of the message), [ux](../../product/ux.md) (UX-13). **Pictures.** None.
**Risk.** A held row must never be lost. The limit is a timer of its own and does not depend on a further read; row 3 lets the headers never come.

---

## End of these tasks

- K2 and `npm run verify:smoke` with the rest of P26, then the review of the phase.
- The same walk again on the built app: pin 8, ninth pin, `V`, for good into a folder that is not pinned, Undo, drag over every kind of target, edit in place at 1440 and 1024, and the phone at 390 px, in Turkish and in English.
- The pictures for M25 of [TODO](../../../TODO.md) are those after P26.21, not those of P26.09.
- NOT RUN in the first walk, and open: real mail providers, a real phone and its keyboard, Safari, Firefox and Electron by hand, a screen reader, the speed at 100,000 messages.
