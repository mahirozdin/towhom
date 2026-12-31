# P24 — Shared boxes and the sidebar: task specifications

> Last updated: 2026-12-31 — P25.12, P24.08, P24.07, P24.06, P24.05, P24.00
> Source: owner decisions of 2026-12-29 ([KR46–KR51](../../reference/decisions.md#owner-decisions-after-the-blueprint)); [folders](../../product/folders.md); [ADR-0019](../../adr/0019-virtual-boxes-never-mutate-provider.md), [ADR-0031](../../adr/0031-gmail-one-message-one-row.md), [ADR-0037](../../adr/0037-user-folders-and-filters.md); code reading at `5ab2953c` · Owner of: the task specifications P24.01–P24.08, the meaning of shared Archive, Spam and Trash, the merge key of provider folders, the order of the sidebar in P24

After P24 the user no longer walks through accounts: Archive, Spam and Trash are one row each, provider folders of the same name are one
row, Move and Report spam work on a selection over several accounts, and an account in the sidebar only says how it is connected. Folders of the user, filters (P25), Primary, pins and dragging (P26) are not in this phase.

On the development machine the static mock-ups are in the working tree under .ceo/design/ (git-ignored); this file is binding where they differ.
They hold known mistakes and older wording, so they are not committed. A task that is done in another checkout works from the measures, states and tables here, which are complete without them.

**Server change: one, and only for the folder path.** P24.02 adds one optional field, `FolderMeta.path`. It is needed because the client cannot learn it otherwise:
for JMAP the server drops the parent (`İş/Fatura` and `Kişisel/Fatura` both arrive as `Fatura`), and for IMAP it drops the separator (`İş/Fatura`, `İş.Fatura` and
`INBOX.Fatura` cannot be compared). Every other task is client code. No endpoint, scope, provider command or stored message field is added.

## How to read a task

- `C/` = `apps/client/src/`, `T/` = `apps/client/tests/`, `E/` = `apps/client/e2e/`, `B/` = `backend/crates/`, `M/` = `C/features/mail/`. Line numbers are those of `5ab2953c`; search by function name.
- "Real App" is `<App/>` mounted by `openApp` of `T/app-support.tsx`; "real browser" is a Playwright spec.
- Every case is new or changed and is seen red first, except one marked **guard**: it holds already and must stay green. **NOT RUN:** this file is a specification; no test in it exists or has run.
- `[PROPOSED]` = a default the implementer may correct with a stated reason. `[TARGET]` = not measured.
- The [shared rules of P22](../live-mvp/p22-design.md#shared-rules) stay in force (hooks are a contract, only tokens, text can grow, keyboard, 50 ms, no private data, no real provider), except its rule 4: P24.02 is the one new field.
- **Test accounts:** A = `deniz@kuzeyatolye.example` (IMAP with an Archive folder), G = `deniz.aksoy@posta.example` (Gmail: labels, All Mail, no Archive), J = `iletisim@kiyidernegi.example` (JMAP).

## Order

One writer, in this order: `MailWorkspace.tsx`, `MailboxTree.tsx` and `mailActions.ts` are touched by most tasks. Each task can be merged alone and leaves the app working.

| Order | Task | ⛓ Depends on | The user sees it |
|---|---|---|---|
| 1 | P24.01 Shared Archive, Spam, Trash in the store | — | no |
| 2 | P24.02 The path of a provider folder | — | JMAP folders show their parent |
| 3 | P24.03 Merge key and merged list | ⛓P24.02 | no |
| 4 | P24.04 Move, Spam and Undo over several accounts | ⛓P24.03 | yes |
| 5 | P24.05 Which row leaves the list | ⛓P24.01, P24.03, P24.04 | yes |
| 6 | P24.06 The three shared rows in the app | ⛓P24.01, P24.05 | yes |
| 7 | P24.07 The new sidebar | ⛓P24.03, P24.06 | yes |
| 8 | P24.08 Boxes on the phone, baselines, live kit | ⛓P24.07 | yes |

## Decisions

| # | Decision |
|---|---|
| S1 | **Spam** and **Trash** = every folder of role `junk` / `trash` of the active accounts, pending moves included |
| S2 | **Archive** has one rule per account. With a folder of role `archive`: what is in it. Without one and with labels (`foldersAreLabels`, `C/store/outboxApply.ts`): what is in All Mail and in **no** folder of role `inbox`, `junk`, `trash`, `sent` or `drafts`. Any other account: nothing |
| S3 | A Gmail message with a label but without the inbox is archived, so it is in Archive **and** in its label row. Mail sent to oneself and then archived still has Sent and is therefore not in Archive: accepted, because All Mail and Sent show it |
| S4 | The Screener does not filter the three boxes: it is about new mail in the inbox |
| S5 | A role comes only from the provider. A folder that is merely **called** "Spam" is an ordinary folder and never joins the shared row |
| S6 | The three rows are always there, also when they are empty or no account has such a folder |
| S7 | Counts are **unread** messages ([counts](../../product/folders.md#counts)), above 99 "99+", nothing at 0, over all active accounts whatever the account filter says |
| S8 | There is no "Empty Trash": no permanent delete exists (I-08) |
| S9 | A merged row is a set of provider folders, not a folder of ToWhom. It is marked "Provider folder" for screen readers, and a user folder of the same name (P25) is never merged with it |

## Merge key

`folderKey(folder)` in the new `C/store/folderGroups.ts` is a pure function. **First the role, then the whole path; never the last part alone.**

1. **Role.** Rows for `drafts`, `important` and `all` have the key `role:<role>`. `inbox`, `flagged`, `sent`, `archive`, `junk` and `trash` have no row here: All Inbox, Starred, Sent and the shared boxes show them.
2. **Path.** For a folder without a role: every part of `path` is folded, and the key is `path:` plus the JSON array of the parts. A leading part `[Gmail]` or `[Google Mail]` is dropped. A leading `INBOX` is dropped only when
   **every** folder of that account except INBOX itself stands under it: then it is the server's prefix and not a folder the user made.
3. **Folding a part:** Unicode NFC, then `İ`, `I`, `ı` → `i`, lower case, white space to one blank, trimmed. U+0085 is no white space here, unlike in the names of the user's own folders (P25.12). **Accents stay.** Neither existing `foldText` (`C/i18n/match.ts`, `C/store/searchText.ts`) is used: both remove accents.
4. **No path** (older server, first listing not done, a broken parent chain): the folder has the key `id:<folder_id>` and stands alone. A missing merge is harmless, a wrong one hides where mail is.
5. **Two folders of one account with the same key** are not merged: both get `id:` keys and keep their provider names. Folders of other accounts with that key still merge with each other. So one row holds at most one folder per account, and a message is counted once.

| Folders | Result |
|---|---|
| `Faturalar` (A), `FATURALAR` (G) | One row |
| `İŞ`, `iş`, `Iş`, `ış` in different accounts | One row |
| `Ödeme`, `Odeme` | Two rows |
| `ödeme` in NFC and in NFD | One row |
| `Kır`, `Kir` | One row: the price of the Turkish rule. The tooltip names the accounts |
| `Eski` (A), `Eski` followed by U+0085 (G) | Two rows; they read the same, so the addresses are appended |
| `İş/Fatura` (A), `Kişisel/Fatura` (J) | Two rows |
| `İş/Fatura` (A, `/`), `İş.Fatura` (another server, `.`), `Fatura` under `İş` (J) | One row |
| `Fatura` (A), `Fatura` under `İş` (J) | Two rows |
| `INBOX.Faturalar` where every folder is under INBOX | Merges with `Faturalar` |
| `INBOX/Projeler` beside `Sent` and `Trash` at the top | Path `INBOX / Projeler`, does not merge with `Projeler` |
| `Projeler` twice in A, differing only in case; `Projeler` in G and J | Two rows for A, one row for G and J |
| "Arşiv" without a role in A | Its own row "Arşiv"; not part of the shared Archive |
| A folder without a readable name | The provider ID as name, alone |

**The name of a row** is that of its first member in account order, with the parts joined by `/`. When two rows of the section would read the same, or a row reads like a shared box, the account addresses are appended: `Arşiv · deniz@kuzeyatolye.example`.

## Sidebar

Reference states: `strip-1` (1440 light and dark), `strip-1` at 1024, `phone#kutular`. They also show Primary, the strip, "Folders" with pins and "+": **not built here**, no placeholder and no disabled control stands for them.

| # | `data-section` | Heading | Entries in order |
|---|---|---|---|
| 1 | `views` | hidden, "Views" | Not sent (while there is one), All Inbox, Starred, Snoozed, Drafts, Sent, Scheduled, Follow-ups (while there is one), **Archive, Spam, Trash**, Screener and Screened out (while on) |
| 2 | `focus`, `smart`, `library` | as today | as today |
| 3 | — | — | Room for "Folders" of P25; nothing in P24 |
| 4 | `provider-folders` | "Folders in your accounts", a button that folds the list | Drafts in your accounts, Important, All Mail, then the merged rows by name |
| 5 | `accounts` | "Accounts" | One row per active account: dot, address, state |

The mock-ups do not draw section 4. It exists because labels and the provider's Drafts, Important and All Mail would otherwise be out of reach. It is open at the start [PROPOSED]; the choice is kept in the device setting `tree.provider_folders`. Without an entry the section is absent.

**Measures.** `rem` at text size 1; colours are the existing tokens of `C/design/tokens.ts`, light / dark. No literal goes into the CSS.

| Part | Measure and colour |
|---|---|
| Sidebar | 16.5 rem (264 px) wide from 1280 px, 14 rem (224 px) from 640 to 1279 px in three panes; ground `--color-app` `#EFEFEC` / `#161513`; side padding of the tree 0.75 rem, below 1280 px 0.5 rem |
| Row (`.tree-item`) | at least 2.125 rem (34 px) high, padding 0 0.75 rem, gap 0.75 rem, radius 0.625 rem; text `--font-size-base` (14 px) `--color-text` `#1F1E1B` / `#EEECE7`; icon 18 px `--color-text-muted` `#5F5C55` / `#B4AFA5` |
| Row under the pointer | 6 % of `--color-text` over the ground |
| Chosen row | ground `--color-bg` `#FFFFFF` / `#1F1E1C`, weight semibold, icon `--color-accent-text` `#1D6B52` / `#86D1B3`, `aria-current="page"` |
| Count | `--font-size-xs` (12 px), tabular figures, `--color-text-muted`; in the chosen row `--color-text`, semibold |
| Icons | Archive `archive`, Spam `octagonAlert`, Trash `trash2`, merged row `folder`, Important as today, Drafts `filePen` |
| Heading | 12 px semibold `--color-text-muted`, line 1.75 rem, padding 0 0.75 rem, 1 rem above it (0.5 rem above "Accounts") |
| Account row | at least 1.75 rem (28 px) high, padding 0 0.6875 rem 0 0.75 rem, gap 0.5 rem, radius 0.625 rem, `--font-size-sm` (13 px); below 1280 px 12 px and gap 0.375 rem |
| Account dot | 0.5 rem square, radius 0.1875 rem, `--account-1` … `-6`; margin 0.3125 rem before and 0.4375 rem after |
| Account with a state | at least 2.625 rem (42 px) high, block padding 0.125 rem; second line 12 px semibold, `--color-warning` `#8A5300` / `#E7AF4C`, with a 0.875 rem `triangleAlert`, gap 0.3125 rem. "Connecting" is `--color-text-muted`, regular, without the icon |
| Lower edge of the scroll area | while something is below: a line of 1 px `--color-border` `#E4E3DF` / `#383631` and a shade of 0.875 rem, 13 % of `rgb(40 38 33)` / 60 % black, as a new token `--shade-scroll`; gone at the end. CSS only |
| Focus | the existing ring, offset −2 px inside rows |

Contrast, computed from these values: muted text on the ground 5.8:1 light and 8.4:1 dark; warning 5.5:1 and 9.2:1.

## New texts

Existing keys are reused: `mail.folder.role.{archive,junk,trash,important,all}`, `mail.tree.accounts`, `mail.tree.state.*`, `mail.health.showDetails`.

| Key | English | Turkish | Task |
|---|---|---|---|
| `mail.actions.notIn` | Not in {accounts} | Şu hesapta yok: {accounts} | .04 |
| `mail.empty.archive` | No archived messages. | Arşivlenmiş ileti yok. | .06 |
| `mail.empty.archive.body` | What you archive shows up here. | Arşivledikleriniz burada görünür. | .06 |
| `mail.empty.junk` | No spam. | Spam yok. | .06 |
| `mail.empty.junk.body` | Messages reported as spam show up here. | Spam olarak bildirilen iletiler burada görünür. | .06 |
| `mail.empty.trash` | Trash is empty. | Çöp Kutusu boş. | .06 |
| `mail.empty.trash.body` | Deleted messages stay here until your provider removes them. | Sildiğiniz iletiler, sağlayıcınız kaldırana kadar burada kalır. | .06 |
| `mail.tree.providerFolders` | Folders in your accounts | Hesaplarınızdaki klasörler | .07 |
| `mail.tree.providerDrafts` | Drafts in your accounts | Hesaplarınızdaki taslaklar | .07 |
| `mail.tree.folderIn` | In {accounts} | Bulunduğu hesaplar: {accounts} | .07 |
| `mail.tree.state.connected` | Connected | Bağlı | .07 |
| `mail.bar.closeBoxes` | Close boxes | Kutuları kapat | .08 |

## Defects of the mock-ups that P24 closes

The design review left open defects. Those of this phase stand as cases in the named task; the others belong to the phase that builds their screen.

| Defect | Where |
|---|---|
| The Boxes screen of the phone needs a visible close button | P24.08, case 1 |
| An account that needs a sign-in must also be seen on the main screen of the phone | P24.08, case 3 |
| Icons of the bulk bar need a name and a tooltip | P24.04, case 12 |
| What can be pressed looks like a button; what cannot does not | P24.07, case 7 |
| Numbers say their scope | P24.07, case 5 (scope of a merged row); the message counts of editor and panel are P25 and P26, with "at least" while a scan runs |
| Summary instead of a message beside a bulk selection | P27, with "Select all" |
| Ninth pin; names of pin and bell; "Don't let in"; delete buttons of the phone editor; suggestion by name; "Add filter" in a folder that is not empty | P25–P27 |

---

### P24.01 — Shared Archive, Spam and Trash in the store

**Why.** Starred and Sent already read over all accounts; Archive, Spam and Trash only per account. Merging Gmail's All Mail into Archive by role would show the whole inbox there.

**Scope**

- `C/store/importance.ts`: `InboxView` gains `archive`, `junk`, `trash`. `inboxWhere` builds them like `IN_SENT`: the set of message IDs is read once, then the row is checked on the optimistic folders (`o.has_locations`). S2 is one clause per kind of
  account. The IDs of the label accounts come in as an argument, as `screenerSince` does; SQL does not guess them.
- `C/store/localStore.ts`: `listInbox` and `boxCounts` find the label accounts with `foldersAreLabels`. `BoxCounts` gains `archiveUnread`, `junkUnread`, `trashUnread`. All three come from **one** statement with the same clauses as the lists, in the same serialized step as the other counts. Today's inner query covers
  only the inbox, so this is a second statement of that step; the views of the model keep their scope.
- `C/features/mail/MailboxTree.tsx`: `WITHOUT_MODEL` and `VIEW_TITLE` know the three (the type forces it); no row yet.

**Out of scope.** Any row or text on the screen; a "which folder is my Spam?" setting for servers that report no role; a client migration.

**Acceptance.** Newest first, paged without a double or a gap.

| # | Input | Expected |
|---|---|---|
| 1 | G: a message in INBOX and All Mail | Not in Archive |
| 2 | G: a message only in All Mail; one in All Mail and the label `Faturalar` | Both in Archive |
| 3 | G: sent mail, a draft, mail in Trash or Spam | None in Archive; the last two in their own box |
| 4 | G: mail to oneself, archived (All Mail and Sent) | Not in Archive (S3); in Sent |
| 5 | A: a message in Archive; a server with both Archive and All Mail but no labels | Archive holds only what is in the folder of role `archive` |
| 6 | An account with neither Archive nor All Mail; Gmail with All Mail hidden from IMAP | Nothing of it in Archive, no error; Spam and Trash work |
| 7 | A has two folders of role `trash` | Mail of both in Trash |
| 8 | A folder called "Spam" without a role | Its mail is not in Spam (S5) |
| 9 | Pending archive in A and in G; pending delete; its undo | The message changes its box at once and comes back; list and count agree after each step |
| 10 | A disabled account; an account filter on G | Its mail and unread are not there; only G in the list, the counts unchanged (S7) |
| 11 | Equal dates in A and G, page size 1, 2 and 3 | Each message once |
| 12 | A message without an envelope yet, without a sender or with an empty subject | It is in its box; membership needs no header |
| 13 | Screener on, archived mail of an unknown sender | In Archive (S4) |
| 14 | Empty store; an account without any folder yet | Empty lists, counts 0 |

**Red first.** `T/unified-views.test.ts`, a third account `g` (Gmail preset, `all`, `sent`, `drafts`, a label) in its `fixture()`. Case 1 is red because `listInbox({ view: 'archive' })` today falls through to the inbox clause. Counts in `T/box-groups.test.tsx`.

**Extra gates.** Performance: `E/perf-support.ts` records `archive` and `gmailArchive` like `starred` (100 archived among 100,000, the worst case for S2). [TARGET] p95 ≤ 50 ms for the first page. If it is missed, one partial index is allowed as a
client migration, with the two measurements in the commit. `boxCounts` is measured before and after.

**Docs.** [client](../../architecture/client.md) (views of the store), [client-perf](../../benchmarks/client-perf.md) (the two records).

**Risk.** A wrong Gmail rule shows everything or nothing; cases 1–4 are the lock. `NOT IN` over All Mail can be slow; the bench decides, not the look of the query.

---

### P24.02 — The path of a provider folder

**Why.** Without the parents two different "Fatura" folders cannot be told apart, and merging by name would mix them. This is the only server change of the phase.

**Scope**

- `contracts/openapi.yaml`, `FolderMeta`: optional `path`, an array of 1–64 strings, from the root to the folder's own name; absent = not known. Regenerate both clients.
- `B/provider-imap/src/adapter.rs` `list_folders`: also gives the `LIST` delimiter (`Mailbox::delimiter`), so that the raw name is split first and each part is decoded. No delimiter → one part. `B/provider-jmap/src/adapter.rs` `list_folders`: walks `parent_id` (`JmapMailbox`, read today and dropped).
  A missing parent, a cycle or more than 64 levels → no path.
- `B/provider-sync/src/folders.rs` `RemoteFolder.path`; `backend/bin/worker/src/adapters.rs` maps both; `B/provider-sync/src/pg.rs` `sync_folders` stores it and compares it, so a move under another parent is a `folder.updated`. For JMAP this includes the children of a renamed parent.
- `backend/migrations/`: nullable `folders.path text[]` with a length check, no backfill: the next folder listing fills it.
- `B/service/src/sync.rs` and `mail_read.rs` (`FolderMeta`), `B/server-api/src/http.rs` `folder_meta`: the field goes out in the snapshot and in `GET /v1/accounts/{account_id}/folders`. Never in a change event, like the name.
- Client: `C/store/migrations.ts` version 24, a nullable **sealed** `path` in `folders`; `writeFolder` (`C/store/syncApply.ts`), `upsertFolders` and `listMailboxFolders` (`C/store/localStore.ts`), `MailboxFolder.path` (`C/store/mailboxes.ts`).
- `M/folderNames.ts` `displayFolders`: a folder without a role shows its path joined by `/`, without the prefixes of [Merge key](#merge-key), point 2.

**Out of scope.** A tree with levels, creating or renaming folders at the provider, IMAP `NAMESPACE`.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | IMAP `İş/Fatura` with `/`, and `İş.Fatura` with `.` | `["İş","Fatura"]` both |
| 2 | IMAP without a delimiter, name `a/b` | `["a/b"]` |
| 3 | mUTF-7 name with a Turkish letter in both parts | Decoded parts |
| 4 | JMAP `Fatura` under `İş` and under `Kişisel` | Two different paths; the app shows `İş/Fatura` and `Kişisel/Fatura` |
| 5 | JMAP parent missing from the list; A → B → A; an empty name | No path; the folder and its mail stay; the listing does not fail |
| 6 | The JMAP parent `İş` is renamed `Work` | `folder.updated` for both; the client shows the new path after its next sync |
| 7 | The same list twice | The second run changes nothing and sends no event |
| 8 | Rows from before the migration | `path` absent; after one listing it is there, one resync per account, no message row is lost, envelopes and cached texts stay |
| 9 | New client with an old server, old client with a new server | Folder shown by its name, alone; the unknown field is ignored |
| 10 | Offline start after the client migration | Folders readable, no path yet |
| 11 | Another tenant, another user without a grant | `404` as today, for the same endpoint with the new field (E17) |

**Red first.** `B/provider-sync/tests/pg_store.rs` (cases 6–8), `B/server-api/tests/mail_read.rs` (4, 11), unit tests beside the two adapters (1–3, 5), `T/local-store-migrations.test.ts` and `T/sync-engine.test.ts` (8–10), `T/app-account-labels.test.tsx` (names). First red: case 4 shows two rows named "Fatura".

**Extra gates.** [contracts](../../../.claude/rules/contracts.md): `contracts:check`. [sync-send](../../../.claude/rules/sync-send.md): both Stalwart contract suites and the chaos suite. [tenancy](../../../.claude/rules/tenancy.md): cross-tenant negative tests, fresh and upgrade migration.

**Docs.** [REST](../../api/rest.md), [data model](../../architecture/data-model.md) (row `folders`), [sync](../../architecture/sync.md) (folder map), [providers](../../architecture/providers.md), [UX](../../product/ux.md) "Names of mailboxes and folders".

**Risk.** Every existing folder gets a new revision once, so each device reads one new snapshot per account; case 8 proves that nothing is fetched again for unchanged messages. A folder path is content: it stays out of logs and events.

---

### P24.03 — Merge key and merged list

**Why.** The owner wants "Faturalar" once, not once per account. The rule must be one function, because the sidebar, the Move menu and the actions use it.

**Scope**

- New `C/store/folderGroups.ts`: `folderKey` and `groupFolders(folders, accounts)` → `{ key, name, role, members: { accountId, folderId }[], unread }[]`, as [Merge key](#merge-key) says; roles first, then by name with the collator of `sortFolders`. `unread` is the sum of the members, exact because there is at most one per account.
- `C/store/localStore.ts` `listMessages`: takes `folders: { accountId, folderId }[]` beside today's single folder; optimistic locations, `ORDER BY received_at DESC, message_id DESC`, one row per message. With one member it keeps today's statement. `MessagePager` (`C/store/mailbox.ts`) takes the same query.
- Nothing on the screen.

**Out of scope.** Merging with folders of ToWhom, a "separate these" command, renaming.

**Acceptance.** Every row of the table in [Merge key](#merge-key) is one case, by its two or more folders. In addition:

| # | Input | Expected |
|---|---|---|
| 1 | `Faturalar` in A, G and J, mixed dates, page size 2 | One list, newest first, no double, no gap |
| 2 | G: a message with the labels `Faturalar` and `Vergi` | Once in each row, once in the count of each |
| 3 | The order of the accounts or folders changes | Same keys, same members |
| 4 | A folder is deleted or renamed at the provider while its row exists | The row keeps the other members; without members it goes |
| 5 | Account G is disabled or removed | Its member goes; no count of it remains |
| 6 | A pending move into the group and one out of it | Both show at once |
| 7 | Names with an emoji, right-to-left text, 300 characters, a line break | A stable key, no exception; drawn as plain text |
| 8 | No folder at all; a group with an empty member list | No rows; an empty page, not every message of the account |

**Red first.** New `T/folder-groups.test.ts` (pure, the table) and `T/unified-views.test.ts` (lists). Before the code the module is missing; then `Ödeme`/`Odeme` is seen red with `foldText` in place of the new folding, as proof that the case catches it.

**Extra gates.** `list` of the performance bench does not get worse; a group of three accounts at 100,000 messages is recorded.

**Docs.** [client](../../architecture/client.md).

**Risk.** A wrong merge hides which account mail is in. Therefore unknown paths never merge.

---

### P24.04 — Move, Spam and Undo over several accounts

**Why.** `moveTargets` answers with nothing as soon as two accounts are selected, and `spamRequest` too, so the buttons vanish without a word. The request carries one target folder; `runBatch` refuses every other account.

**Reference.** `extras#tasi` for the menu (search field, rows, muted captions); its groups "Folders" and "Moves in your account" are P26.06, "Recently used" and "New folder" P27.01.

**Scope**

- `M/mailActions.ts`: `ActionRequest.targetFolderId` and `targetAccountId` become `targets: Readonly<Record<accountId, folderId>>`. All readers change in the same commit: `runBatch`, `undoBatch`, `destinationFolder`, `leavesList`, `leavesSearch`, `leavesView`, `movedBy`, `optimisticState`, and `ActionNoticeBar` in `M/MailActions.tsx`. The store and
  the wire format do not change: every chunk still names one account and one folder.
- `moveTargets(targets, folders)` → `{ key, name, role, targets, missing: accountId[] }[]` over `groupFolders`, plus one row each for Inbox, Archive, Spam and Trash, by role. **With one account** the menu is as today. **With several** an entry is on when every selected account has the folder and at least one message
  would change; an entry that is missing in some account stays in the list, off, with "Not in {accounts}". So a move never works for half of what was selected by design.
- `spamRequest`: one target per account. All outside Spam → "Report spam"; all in Spam → "Not spam"; mixed, or a draft among them → neither. If an account has no Spam folder, the item is off with "Not in {accounts}".
- `C/design/controls/SearchMenu.tsx`: options can be `disabled` (skipped by arrows and `Enter`, `aria-disabled`, still found by typing). `C/design/controls/Menu.tsx`: a disabled item shows its detail.
- `M/MailActions.tsx` `BulkBar` and `M/MailWorkspace.tsx`: the button, `V` and the palette command follow the new result.

**Out of scope.** Creating a missing folder at the provider, folders of ToWhom as targets, the question after a move (P26), Select all (P27).

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | Three messages of A, G, J → `Faturalar` | Three provider actions, each in its own account and folder; the notice counts 3 |
| 2 | Undo of case 1 before anything was sent; after everything was sent | All three back where each was; the second way says that they are being moved back |
| 3 | As 1, Undo, and G has All Mail hidden | A and J are back; the notice says that the label stays, and stays itself |
| 4 | `Vergi` exists only in A; A and G selected | "Vergi" is there, off, "Not in deniz.aksoy@posta.example"; `Enter` on it does nothing |
| 5 | Two messages of A, one of G, one of the three already in `Faturalar` | Only two move and are counted |
| 6 | Report spam on A and G; then Not spam in the shared Spam box | Each to the Spam folder, then to the inbox, of its own account |
| 7 | One selected message is in Spam, one is not | Neither "Report spam" nor "Not spam" |
| 8 | 250 messages of three accounts | Chunks of at most 100 per account, one notice, one Undo |
| 9 | The same message twice in the selection; a message sync removed meanwhile | Once; the other is counted as "no longer in the mailbox", the rest move |
| 10 | Offline: move, close, start again, connect | The rows left at once and stay away; each action is sent once |
| 11 | Two devices move the same message: to `Faturalar` here, to Trash there | After sync both show the place the server applied last; no row twice |
| 12 | Bulk bar at 1440, 1024 and 390, by pointer and keyboard | Every icon has a name and a tooltip on hover **and** focus; Move is reachable exactly once |
| 13 | The target folder was deleted at the provider a moment ago | The messages of that account fail with a reason; those of the others moved; Undo works for them |
| 14 | Type "FATURA" and "fatura", then "ISIK" | Finds `Faturalar` both times, then `Işık` |

**Red first.** `T/mail-actions.test.ts` (1, 3–9, 13), `T/app-mail-actions.test.tsx` and `T/app-bulk-bar.test.tsx` in the real App (2, 10, 12, 14), `T/outbox.test.ts` (11). First red: case 1, where `moveTargets` returns `[]`. The existing test "a move only applies to the mailbox that owns the folder" keeps its meaning with a target map without that account.

**Extra gates.** `E/actions.spec.ts`: 50 ms from the press to the rows leaving, with a selection over three accounts. No critical path: `C/sync/**` is not touched.

**Docs.** [UX](../../product/ux.md) "Mail actions in code" and "Report spam".

**Risk.** A reader of the old fields that was missed would send a message to a folder of another account. The type is replaced, not widened, so `typecheck` finds each one; the store refuses a foreign folder as well.

---

### P24.05 — Which row leaves the list

**Why.** `leavesList` answers for the whole action and one folder; with `null` it says that archive always takes the row away. In a merged row a Gmail message keeps its label after Archive, an IMAP message does not. A wrong answer makes a row vanish and come back.

A second defect shows here. **Found by reading, not run:** `applyIntent` (`C/store/outboxApply.ts`) keeps the other folders of an archived message in accounts without labels, but the provider moves it out of them (`archive` in `B/provider-imap/src/adapter.rs`, `ProviderAction::Archive` in `B/provider-jmap/src/adapter.rs`). So a
message archived from Spam or `Faturalar` would stay there until the next sync.

**Scope**

- `M/mailActions.ts`: one function `leavesShown(request, list, message, folders)` for `archive`, `junk`, `trash`, `starred`, `sent`, a merged row and the inbox views. It asks `applyIntent` for the folders of **this** message and tests the list's own rule. It replaces `leavesList` and `leavesView`; `leavesSearch` stays. The rule of Archive is
  written once in TypeScript beside its SQL, and a test compares the two.
- `C/store/outboxApply.ts` `applyIntent`, accounts without labels: archive → only the Archive folder. A message that is in Archive already and in no inbox, Trash or Spam does not change, so other JMAP folders are not lost. The oracle in `T/outbox.test.ts` changes with it, for the reason above.
- `M/MailWorkspace.tsx` `act`: uses the one function per message.

**Acceptance.** Does the row leave?

| # | List | Action | A (IMAP) | G (labels) | J (JMAP) |
|---|---|---|---|---|---|
| 1 | `Faturalar` | Archive, message also in the inbox | — (one folder) | stays | leaves |
| 2 | `Faturalar` | Archive, message only there | leaves | nothing to do, not offered | leaves |
| 3 | `Faturalar` | Move to `Vergi` | leaves | stays | leaves |
| 4 | `Faturalar` | Move to `Faturalar` | not offered | not offered; stays when it is also in the inbox | not offered; stays when it is also in another folder |
| 5 | `Faturalar`, Archive | Delete, Report spam | leaves | leaves | leaves |
| 6 | Archive | Move to Inbox | leaves | leaves | leaves |
| 7 | Archive | Move to `Faturalar` | leaves | stays (S3) | leaves |
| 8 | Spam | Not spam | leaves | leaves | leaves |
| 9 | Spam | Archive | leaves, then in Archive | not offered | leaves, then in Archive |
| 10 | Trash | Delete | not offered | not offered | not offered |
| 10a | Spam | Delete | leaves | leaves | leaves |
| 11 | Trash | Move to Inbox | leaves | leaves | leaves |
| 12 | Any | Star, read, unread | stays | stays | stays |
| 13 | Starred, Sent | as in [P22.03](../live-mvp/p22-design.md#p2203--list-and-sidebar), except Archive in Sent | guard; Archive in Sent: leaves | guard | guard; Archive in Sent: leaves |

And: (14) a selection of A and G in `Faturalar`, archived together: A's row leaves, G's stays, both are counted in one notice, and the open message moves on only if its own row left. (15) After the store answered and after the next sync no row comes back and none is missing. (16) Undo puts each row at its old place. (17) Offline
the same. (18) A message without folders does not throw. (19) `applyIntent` and the SQL of P24.01 agree for every combination of inbox, archive, all, sent, drafts, junk, trash and a label, for each kind of account.

**Archive in Sent.** P22.03 kept the row in every account. In A and J the provider moves the message out of Sent, so the row left after the sync; with the corrected projection it leaves at once.

**Red first.** `T/mail-actions.test.ts` (table), `T/outbox.test.ts` (9: today the message is in Spam **and** Archive), `T/unified-views.test.ts` (19), `T/action-urgent-render.test.tsx` as a guard.

**Extra gates.** `E/actions.spec.ts` 50 ms; `npm run verify:task -- apps/client/src/store/outboxApply.ts`.

**Docs.** [UX](../../product/ux.md) "Mail actions and undo"; [sync](../../architecture/sync.md) where the projection of archive is described.

**Risk.** A changed projection touches every action in flight. The undo of a JMAP message still names all folders it had (P20.26): guard.

---

### P24.06 — The three shared rows in the app

**Why.** The owner clicks Spam and wants the spam of all accounts.

**Reference.** `strip-1`: rows Archive, Spam, Trash under Scheduled. The accounts below stay as they are until P24.07.

**Scope**

- `M/MailboxTree.tsx`: the three entries of section 1 with `data-view="archive|junk|trash"`, their icons and counts from `boxCounts`; the 99+ rule for every count of the tree, with the exact number in the hidden text.
- `M/MailWorkspace.tsx`: title, empty texts and icons; the account filter (already there for views); the row names its account when there are several; `data-selection="view:junk"`; Back, `Stood` and a restored list as with Starred. None of the three counts as the inbox for notifications (`inboxShown`).
- The rows of Archive, Spam and Trash under an account stay until P24.07: both ways lead to the same mail.

**Out of scope.** Emptying Trash; remote images or links in Spam (reader rules stay as they are).

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | Two accounts and Gmail, press Spam | Spam of all, newest first, each row with dot and account name |
| 2 | Account filter on G, then "All mailboxes" | Only G; then all again, in the same box; the count of the row did not change |
| 3 | A message in Trash moved to the inbox; Undo | Gone from Trash and in All Inbox at once; back |
| 4 | 0, 1, 99, 100 unread in Spam | No number; "1", "99", "99+"; hidden text "100 unread" |
| 5 | No account has a Spam folder; every box is empty | The row is there; "No spam." with its sentence |
| 6 | Offline start | Lists from the device; nothing waits for the network |
| 7 | An account needs a sign-in | Its mail on this device stays in the lists; the notice over the list names the account |
| 8 | The app was closed in Spam; an account is removed while Trash is open | Reopens as Starred does; the list stays, without that account |
| 9 | A message without a sender and subject, a sender `"İpek Şahin" <ipek@firma.example>` | "(unknown sender)", "(no subject)"; the name with its letters |
| 10 | New mail arrives while Archive is open | A notification comes, as in any list that is not the inbox |
| 11 | English and Turkish, keyboard only, screen reader | Spam, Çöp Kutusu, Arşiv; reachable in order; name, "View", number |
| 12 | Deleted on another device while Archive is open | The row leaves after the sync, no other row moves |

**Red first.** New `T/app-shared-boxes.test.tsx` in the real App; `T/app-tree.test.tsx` (order and counts); `T/app-notify.test.tsx` (10). First red: `[data-view="junk"]` does not exist.

**Extra gates.** `i18n:check`; axe on each box (`E/a11y.spec.ts`); overflow 360–1440 px in both languages (`E/overflow.spec.ts`).

**Docs.** [UX](../../product/ux.md) UX-02 paragraph and the state table; [smart boxes](../../product/smart-boxes.md) (System group).

**Risk.** For the time of one task the same mail has two ways in the sidebar; P24.07 follows directly and both are released together.

---

### P24.07 — The new sidebar

**Why.** Accounts open and close as folder lists although the work is no longer done per account. The owner wants them at the bottom, with their state only.

**Reference.** `strip-1` light and dark at 1440, and at 1024; measures in [Sidebar](#sidebar).

**Scope**

- `M/MailboxTree.tsx`: sections 4 and 5 replace the account sections. `MailboxSelection` becomes `view` or `{ kind: 'group'; key: string }`; `folder` goes. `buildMailboxTree` gives `groups` and `accounts`.
- `M/MailWorkspace.tsx`: every place that asks for `kind === 'folder'` is decided: fallback when the group is gone, pager, title, `pane-kind`, empty text, account filter (now also in a merged row; choosing an account no longer leaves the list), sender of a new message (the filtered account, else as today), `listed` / `outgoing` (To instead of From in
  "Drafts in your accounts"), `data-selection="group:<key>"`. The setting `tree.open_accounts` and its code go; the old value stays unread in the store.
- An account row is a button that opens the existing sync details (`openDetails`, `M/SyncHealth.tsx`), with the same name as the foot. Without `health` it is plain text without hover. The form for a refused sign-in stays over the list (`ReconnectNotices`).
- `C/design/css/sidebar.ts`, `narrow.ts`, `C/design/tokens.ts`: the measures; rules of `.tree-mailbox` that nothing uses any more go.
- `M/MailSearch.tsx` keeps mailbox and folder as two fields.

**Hooks**

| Today | New |
|---|---|
| `[data-section="mailbox"][data-account][data-state]` | `[data-section="accounts"] [data-account][data-state]`, one per row |
| `.tree-mailbox`, `aria-expanded` per account | `.account-row`; the name stays `.tree-mailbox-name` |
| `[data-kind="folder"][data-folder-id]` | `[data-kind="group"][data-folder-key]`; `data-folder-id` stays while the row has one member |
| `[data-role]` | stays; `inbox`, `flagged`, `sent`, `archive`, `junk`, `trash` have no provider row: `[data-view]` |
| Accessible name `… Provider folder` | stays |

Files that use them: `T/{app-tree,mail-workspace,app-account-labels,app-connection-state,app-compose-sender,app-workspace-capabilities,app-gmail-lists,app-last-action,app-list-head,app-list-stability,app-notify,app-remote-content,app-states,app-triage-flow,app-unsubscribe,live-support}.test.tsx`, `T/app-support.tsx`,
`E/{workspace-support,actions-support,perf-support,design-support,gmail-lists.spec,selfhost.spec,workspace-visual.spec}.ts`. The live kit is P24.08.

**Out of scope.** Folders of ToWhom, "+", pins, Primary, reordering, a number per account.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | A, G, J; no model; then a model | Sections `views`, `provider-folders`, `accounts`; with the model `focus`, `smart`, `library` between them. Archive, Spam and Trash after Scheduled |
| 2 | `Faturalar` (A), `FATURALAR` (G) | One row "Faturalar", its number the sum; pressed, mail of both |
| 3 | "Arşiv" without a role in A | Row "Arşiv · deniz@kuzeyatolye.example" in section 4, beside the shared Archive |
| 4 | One account without labels or own folders | Section 4 is absent when it has no entry; Accounts has one row |
| 5 | Pointer or focus on a merged row; screen reader | "In deniz@kuzeyatolye.example, deniz.aksoy@posta.example"; name, "Provider folder", number |
| 6 | Connected; connecting; sync problems; sign-in needed | Address only, hidden "Connected"; second line as measured. The state is text, never colour alone |
| 7 | Press an account that is fine and one that needs a sign-in | The details open and the focus returns on closing; every row that can be pressed shows hover, focus and pointer, a heading that folds shows a chevron |
| 8 | Fold section 4 by keyboard, reload; a damaged stored value | Stays folded; open |
| 9 | A merged row is open; its folder is renamed or deleted on another device; its account is removed | Other members stay in view; without members All Inbox opens with a title, no empty shell |
| 10 | 40 labels and 3 accounts, 1440 × 900 | The whole tree scrolls as one, the shade shows while something is below; Accounts reachable; no second scrollbar |
| 11 | Two accounts whose addresses are not known yet | "gmail 1", "gmail 2", as today |
| 12 | The provider's Drafts through its row | Recipients instead of the sender; "Continue writing" still works (guard) |
| 13 | A folder name with `<b>`, right-to-left text or 300 characters; text size 2 | Plain text, one line with the whole name in the tooltip; nothing is cut in height |
| 14 | Offline start; a mailbox that has no folder yet | The tree from the device; no spinner that stays |
| 15 | Compose from a merged row, no filter, then filter G | The usual sender; G |

**Red first.** `T/app-tree.test.tsx` is rewritten: its cases about open accounts go, because the owner's decision removes the behaviour; the refused sign-in, counts, order and "Not sent" stay and are seen red on the new hooks. `T/mail-workspace.test.tsx` (9, 12), `E/workspace-support.ts` in all engines (10, 13).

**Extra gates.** Axe in light and dark, EN and TR; `T/accessibility-audit.test.tsx`; `E/overflow.spec.ts`; `bundle:check` (English texts are in the entry chunk). Performance: the list bench clicks `[data-view="archive"]` and `[data-view="all"]` instead of the two folder rows; the baseline is recorded
again with that reason only if the change of target moves it. Baselines of pictures: P24.08.

**Docs.** [UX](../../product/ux.md) UX-02, "Names of mailboxes and folders"; [smart boxes](../../product/smart-boxes.md); [client](../../architecture/client.md); [P22](../live-mvp/p22-design.md) gets one line that P24 replaces its section table.

**Risk.** Many tests hold the old hooks. They change in this commit, by the table above and never by loosening a check. If the diff grows too large, the two sections may land as P24.07a (merged rows) and P24.07b (accounts).

---

### P24.08 — Boxes on the phone, baselines, live kit

**Why.** On a phone the Boxes screen has no visible way out, and its large button pushes the boxes down. The pictures and the live kit still describe the old sidebar.

**Reference.** `phone#kutular`, `phone` (list with the lower bar).

**Scope**

- `M/MailWorkspace.tsx`, layout `one`, stage `nav`: the head has the word mark, Search, New message as an accent icon button (3 × 2.75 rem) and, last, **Close** (`x`, 2.75 rem, `[data-action="boxes-close"]`), which does what Back does (`go('list')`). The wide New message button is not drawn there. The mock-up has no close button; this file wins.
- `C/design/css/narrow.ts`: rows, account rows and headings that can be pressed are at least 2.75 rem (44 px) high; row text 15 px, account text 14 px; the foot has a 1 px line above it and does not scroll.
- Baselines: `E/design-visual.spec.ts` (the 1440 px pictures that show the sidebar, light and dark) and `E/workspace-visual.spec.ts` (three panes). A new picture `boxes-390` light and dark. Updated only for the named files, with the reason in the commit, after each was looked at beside the mock-up.
- Live kit: `MAILBOX` and `openFolder` in `E/live-local.ts`, `folderOf`, `folderId` and the steps that use them in `E/live.spec.ts`, `E/live-support.ts`; shared boxes by `data-view`.
- One new live step (number 33, run right after step 13), read-only and with counts only: on a Gmail account the number of messages in ToWhom's Archive against All Mail without the messages that Gmail also labels Inbox, Sent, Draft, Spam or Trash. No subject, address or ID is printed. It is the only step
  of this task that contacts a provider, and it runs under the [privacy rules of live runs](../../quality/live-gmail-2026-12-24.md#privacy-rules-of-live-runs).

**Out of scope.** Long press, sheets for moving, the strip (P26); a run against a real account.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | 390 px, Boxes, Close; Back of the device; `Escape` with a keyboard | The list at the same place, the focus on the heading or the row it was on |
| 2 | 360 and 390 px, EN and TR, text size 1 and 2, right to left | Nothing is cut or overlaps; four parts of the head in one row, or wrapped at text size 2 |
| 3 | 390 px, G needs a sign-in, the list is open | The notice with the address and the way to sign in stands over the list, without opening Boxes; the same state is in Boxes (guard, plus its picture) |
| 4 | Every control of the screen | At least 44 px high and wide; axe clean at 390 px |
| 5 | Choose Spam, open a message, Back, Back | Message → Spam at the same place → the start list |
| 6 | Drawer at 800 px | No Close button is added: scrim, `Escape` and choosing a box close it (guard) |
| 7 | Bulk selection of two accounts at 390 px | Move is the first item of More and opens the same list with the entries that are off |
| 8 | The live kit against the local server | Steps that open Archive, Spam, Trash and a folder find them; the kit still refuses to print a name |
| 9 | The counts step on a real Gmail account, after the first sync is complete and without new mail in between | Both numbers are equal. A difference is a defect of P24.01, not a tolerance. Without a usable account: `NOT RUN` with the reason, and MV-13 of [TODO](../../../TODO.md) stays open |

**Red first.** `T/app-phone.test.tsx` (1, 5, 6), `E/phone.spec.ts` and `E/small-phone.spec.ts` (2, 4), `T/live-support.test.tsx` (8), `E/states.spec.ts` (3).

**Extra gates.** The whole K2 and `verify:smoke` once, as the end of the phase. A walk of every new screen in light and dark at 1440, 1024 and 390, in Turkish. Case 9 is run at the end of the phase if the account of the live kit can be used. Real phones: **NOT RUN** in this phase; they belong to the owner's trial.

**Docs.** [UX](../../product/ux.md) "Phone"; [client-perf](../../benchmarks/client-perf.md) if a baseline changed; the live run table in [P23](../live-mvp/p23-live-acceptance.md) where it names folder rows.

**Risk.** Updated pictures can hide a mistake; therefore each is compared with the mock-up and the reason is written.

## Phase acceptance

1. In the real App with A, G and J every row of the [Sidebar](#sidebar) table is reachable by pointer, keyboard and on a phone.
2. A selection over three accounts can be archived, deleted, moved, reported as spam and undone, and each message ends in its own account.
3. No action of this phase sends a command that did not exist before; opening, folding and filtering send none (E09).
4. `list` stays within its gate with the three boxes and a merged row at 100,000 messages.
5. What changes on an installed server: one migration and one resync per account. Moving the trial address to this version is a step of its own and needs the owner's word.
