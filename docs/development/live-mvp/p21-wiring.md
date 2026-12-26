# P21 — Wiring: everything that exists works in the shipped app

> Last updated: 2026-12-24 — P20.00
> Source: owner-approved live MVP plan (2026-12-24); [live run against a real Gmail account](../../quality/live-gmail-2026-12-24.md); code reading at `b7cbe69`; ADR-0030, ADR-0032, ADR-0034 · Owner of: the task specifications P21.01–P21.12

P21 connects features that are already built to the real app and closes the gaps that a missing prop does not explain.
It covers **behaviour and minimal markup only**. The visual design (direction B, "airy and warm"), row layout, dates in
rows, toolbar, dialogs and the application shell are P22.

## How to read a task

- `C/` = `apps/client/src/`, `T/` = `apps/client/tests/`, `S/` = `backend/crates/service/src/`,
  `SA/` = `backend/crates/server-api/`. Line numbers are those of `b7cbe69`; P20 moves some of them, so search by
  function name.
- "Real App" means `<App/>` from `C/app/App.tsx`, signed in through the fake backend of `T/app-support.tsx` (P21.01). A
  test that hands a capability prop to `MailWorkspace` itself does not prove wiring.
- Every listed test case is **new** and is written first and seen red. `T/app-*.test.tsx` files are new files; the other
  test files exist today. Only a case marked "stays green" is not expected to be red. **NOT RUN:** this file
  is a specification; no test in it exists or has run yet.
- `[TARGET]` = not measured. `[PROPOSED]` = a default chosen here that the implementer may correct with a stated reason.
- A split `<ID>a/<ID>b` is one atomic, independently mergeable change per letter, in that order, with its own commit. The
  task's checkbox closes with the last letter.
- Every user-visible string goes to `C/i18n/locales/en.json` and `tr.json` in the same commit (I-14, `npm run i18n:check`).

## Shared rules

1. **Stable sources.** Sources are built in the `useMemo` of `MailArea` (`C/app/mailArea.tsx:70-80`) and passed through
   `SignedInMail` (`C/features/mail/SignedInMail.tsx:61-70`). An unstable `actions` object restarts the mark-read timer
   on every render (`MailWorkspace.tsx:531-537`); an unstable `search` object repeats the search (`:255-266`).
2. **Lazy chunk.** New sources belong to the `mailArea` chunk, not to the entry bundle (`npm run bundle:check`).
3. **Live runs.** With `actions` wired, opening an unread message marks it read at the provider, because the default
   preference is `open` (`C/features/mail/mailActions.ts:165`). Any run against a real mailbox sets the preference to
   "Leave it unread" before the first message is opened. No P21 test contacts a real provider.
4. **Minimal markup.** Reuse the existing components and `data-*` hooks. No new colours, icons or layout.
5. **No dead control.** A capability that is not wired shows no button that can only fail.
6. **Accessibility.** Every new control can be reached and used by keyboard and has a name in English and Turkish. Notices
   use a polite live region that does not announce each second of a countdown. Focus never falls to `<body>` when the
   composer closes, a row leaves or a dialog ends. Each new screen gets one axe case (`apps/client/e2e/a11y.spec.ts`, which
   today covers the start page and the mail harness pages only).

## Order and shared files

`App.tsx`, `mailRuntimes.ts`, `mailArea.tsx`, `SignedInMail.tsx` and `MailWorkspace.tsx` (all under `C/`) are touched by
most tasks, so tasks that touch them run one after another. Never in parallel: two contract tasks (`contracts/openapi.yaml`
and generated code) or two client schema migrations (`C/store/migrations.ts`).

| Order | Tasks | Why |
|---|---|---|
| 1 | P21.01 | Registry and shared test harness for all others |
| 2 | P21.02, P21.03a, P21.04 | Mostly existing features; need P20.09, P20.10 and P20.11 (P21.02) |
| 3 | P21.08a, P21.08b, P21.03b | Store and reader; P21.08a owns the client migration |
| 4 | P21.05 → P21.06 → P21.07 | Composer, one writer |
| 5 | P21.09 | Runtime and platform |
| 6 | P21.11 → P21.10 | Views disappear first, then shortcuts are bound to what remains |
| 7 | P21.12, P21.03c | Contract changes, one at a time |

---

### P21.01 — Gate test over the real App

**Why.** The live run found no archive, search, attachment or shortcut in the app although all of them had green tests:
the tests supplied the props themselves. This gate makes that class of defect fail a test.

**Scope**

- `T/app-support.tsx`: move `storeDevice`, `connectivity`, `backend`, `surface`, `settle`, `mount` and `signedIn` out of
  `T/app-signed-in-mail.test.tsx:36-157`. Extend `backend` with a route table a test can add to, a log of method, path,
  headers and JSON body, a `features` list for its capabilities answer (P21.11), and a helper that puts one account, its folders and messages behind the snapshot, changes and
  envelope endpoints. `T/app-signed-in-mail.test.tsx` uses the helper with unchanged assertions.
- `T/app-workspace-capabilities.test.tsx`: a registry with one entry per capability, derived from the prop types so that
  a new prop without an entry fails `typecheck`:

  ```ts
  type Capability = Exclude<keyof MailWorkspaceProps, 'store' | 'refreshKey' | 'width'>;
  type ReaderCapability = Exclude<keyof MessageReaderProps, keyof MailWorkspaceProps | 'message' | 'junkFolders' | 'sanitizer'>;
  type Entry = { probe(app: MountedApp): Promise<void> } | { notWired: string; until: `P${number}.${string}` };
  const REGISTRY: Record<Capability | ReaderCapability, Entry> = { /* … */ };
  ```

  The reader type is needed: `remoteContent` exists only on `MessageReader` (`C/features/mail/MessageReader.tsx:375`), and
  `MailWorkspace` never passes it (`MailWorkspace.tsx:739-740`).
- **A probe acts like the user and checks the effect that leaves the client**, never that a prop is set. An "unavailable"
  fallback source therefore fails.

  | Capability | Probe | Entry at the end of P21.01 |
  |---|---|---|
  | `bodySource` | Open a message → stream grant and body request | probe |
  | `screener`, `actionViews`, `library`, `senders`, `reminders` | Screener switch and Allow; one-action correction; Library entry; From list of a new message; reminders panel → their endpoints | probe |
  | `actions`, `onArchive` | Archive → `POST /v1/actions` | notWired, P21.02 |
  | `health` | Sync health line has a level and Retry causes a sync request | notWired, P21.02 |
  | `search` | Search → `POST /v1/search` for a mailbox with a coverage gap | notWired, P21.03 |
  | `attachmentFiles`, `remoteContent` | Save → grant, attachment, `saveFile`; Load images → `/remote-images/0` | notWired, P21.04 |
  | `drafts` | Type, wait → `POST /v1/drafts` | notWired, P21.05 |
  | `commands` | `Ctrl+K` opens the palette | notWired, P21.10 |
  | `ai` | none | notWired, P13.14 (BYOK provider adapter) |

- `notWired` needs a reason and an **open** task: the test reads `TODO.md` and `docs/todo/open-detail.md` and fails when
  the task is missing or closed. A later task replaces its entry by a probe in the same commit that wires the prop.

**First red tests** (`T/app-workspace-capabilities.test.tsx`)

1. With a probe instead of `notWired` for the seven unwired capabilities, at `b7cbe69` each fails: `actions`, `search`,
   `attachmentFiles`, `remoteContent`, `health`, `commands`, `drafts`. Record that red run in the `RUNLOG.md` row, then set
   the entries to `notWired`.
2. A `notWired` entry that names a closed or unknown task → the test fails and names the capability.
3. Proof by violation: a test double of `MailArea` without `screener` → the `screener` probe fails.

**Acceptance**

- Removing any wired source from `mailArea.tsx` or `SignedInMail.tsx` turns this file red and names the capability.
- Adding an optional prop to `MailWorkspaceProps` without a registry entry fails `typecheck`.
- The suite runs with the normal client tests (K1/K2); no browser, Docker or network.

**Out of scope.** The Rust composition roots (`with_*` calls); their proof is `apps/client/e2e/selfhost.spec.ts` at phase
end. Props of `Composer` that only tests set, such as `messageLimitBytes`.
**Depends on.** P20.01–P20.03 (session behaviour the harness signs in through).
**Critical path rules.** None.
**Docs to update.** [verification.md](../verification.md) gate table; [testing.md](../../quality/testing.md) client tests;
`TODO.md`.

---

### P21.02 — Mail actions, next message, spam, visible failures

**Why.** The user cannot archive, delete, move, star or mark anything in the shipped app, and an opened message stays
unread.

**Size: too large for one change.** Split:

- **P21.02a — actions wired:** archive, delete, move, star, read/unread, bulk, undo, mark read on open.
- **P21.02b — triage flow:** the next message after archive or delete; spam / not spam.
- **P21.02c — sync health line** (`health`), so a refused or waiting action is visible.

**Scope**

- **a.** `startMailRuntimes` (`C/app/mailRuntimes.ts`) returns `kick(accountId?: string)`, which starts the outbox of one
  or all runtimes. `App.tsx` keeps the runtimes beside the open store (`setMailStore`, `:366-370`) and passes them to
  `MailArea`. `mailArea.tsx` builds `actions: { onQueued: () => kick() }`; `SignedInMail` forwards it. Components, batching
  and the optimistic layer exist (`MailActions.tsx`, `runBatch`, `act` in `MailWorkspace.tsx:461-513`). Remove
  `MailWorkspaceProps.onArchive` (superseded by `actions`) and move its one caller, `apps/client/e2e/harness/offline.tsx:79`,
  to `actions`; the `onArchive` of `MessageReader` stays for the older screens.
- **a.** *Unknown preference marks nothing.* `MailWorkspace` starts with `open` and reads the stored setting asynchronously; a
  failed read is swallowed and `open` stays, and the component mounts again on each section switch. A message opened before
  the setting arrives would be marked read although the user chose "Leave it unread". The preference is `null` until it was
  read; while it is `null` nothing is marked, and a failed read counts as `manual`. No stored value still means `open`.
- **a.** *Automatic mark-read runs once per opening.* `act()` replaces the `open` object, the effect (`:530-537`) depends on it,
  and so "Mark as unread" on the open message is undone at once. Mark automatically at most once per opening of a message
  ID, and never after the user marked that message unread.
- **b.** `act()` closes the reader when the row leaves (`MailWorkspace.tsx:478-489`). Instead open the next older row of
  the same list that is not among the targets, else the newer one, else none. In the one-pane layout return to the list.
  This holds for archive, delete, move, spam and snooze. A message opened this way is marked read after
  `MARK_READ_DELAY_MS` (3 s) under preference `open` [PROPOSED], because the user did not choose it. Focus stays inside the
  workspace (P17.07 rule).
- **b.** `ActionBar` shows "Report spam" when all targets belong to one mailbox with a folder of role `junk` and are not in
  it; it sends `move` to that folder. For targets in the junk folder it shows "Not spam", a `move` to the `inbox` folder.
  Without a junk folder there is no button. Result labels are "Moved to Spam" / "Moved to Inbox". No text claims that the
  provider learns from it.
- **c.** Pass `health: { runtimes, storage }`. `MailRuntimes.runtimes` is one array that grows in place
  (`mailRuntimes.ts:99,147`) and the panel subscribes by identity (`SyncHealth.tsx:48-56`): publish a new array when an
  account is added. `requestPersistentStorage` asks the browser for persistence (`C/platform/web.ts:207`); add a
  read-only `storageStatus()` to `PlatformAdapter` and use it here.

**First red tests**

- `T/app-mail-actions.test.tsx`
  1. Archive on the open message → the row is gone in the same interaction, and `POST /v1/actions` with
     `{action: 'archive', message_ids: [id]}` is seen without advancing the 30 s timer.
  2. Delete, move, star and unread each send `trash`, `move` + `target_folder_id`, `set_flagged: true`, `set_read: false`.
  3. Two selected rows → one request with two IDs; rows of two mailboxes → one request per mailbox.
  4. Offline: archive → the row stays gone, no request; back online → exactly one request.
  5. Undo before sending → no request and the row is back. Undo after the action settled → a compensating request
     (`move` to the inbox folder). When the store cannot undo, the notice of P20.09 appears, never "Undone".
  6. Stored preference `manual`: open an unread message, wait 5 s → no request. No stored preference: → one
     `set_read: true`. An already read message → no request.
  7. `getSetting` resolves with `manual` only after the message was opened → no `set_read`. `getSetting` rejects → none.
  8. Preference `open`: open an unread message → one `set_read: true`; "Mark as unread", wait 5 s → exactly one
     `set_read: false` and nothing after it; the row stays unread.
- `T/app-triage-flow.test.tsx`: list A, B, C, with B open → archive opens C; archiving the last opens the newer one; an
  only row leaves an empty reader. Width 390 → the list. An auto-opened unread message sends `set_read` only after 3 s.
  "Report spam" sends `move` with the junk folder's ID; in Spam, "Not spam" sends the inbox folder's ID; without a junk
  folder there is no button.
- `T/app-health.test.tsx`: offline → `.sync-health[data-level="offline"]` with the number of waiting actions; a refused
  action is listed with its reason, Retry and Dismiss; a mailbox added after start appears in the panel; opening the
  details never calls `requestPersistentStorage`.

**Acceptance**

- Every action shows its result at once, online or offline, and leaves when the connection returns; Undo works for at
  least 10 s.
- Several rows are handled in one step; a partial failure names how many did not change.
- With "Leave it unread", opening mail changes nothing at the provider.
- The existing 50 ms feedback check stays green (`T/action-urgent-render.test.tsx`).

**Out of scope.** Permanent delete, empty Trash, a preference for "back to the list", Move by keyboard, visual design.
**Depends on.** P20.09 (Gmail archive, honest undo), P20.10 (a moved message keeps its identity) and P20.11 a and b (undo of a
synced Gmail archive): do not merge a before all three. P20.05 for the immediate outbox start; P20.13 for a true connection state in c; P21.01.
**Critical path rules.** [sync-send.md](../../../.claude/rules/sync-send.md) (desired state, per-account order, I-08).
**Docs to update.** [ux.md](../../product/ux.md) "Mail actions and undo", UX-13;
[client.md](../../architecture/client.md) if the adapter gains `storageStatus`.

---

### P21.03 — Search: device first, then server, and every result opens

**Why.** There is no search field in the shipped app, and a two-year-old message that only the server finds could not be
opened.

**Split:** **P21.03a** wiring · **P21.03b** open a result that is not in the local store · **P21.03c** leave Spam and
Trash out by default (contract change).

**Scope**

- **a.** `mailArea.tsx` adds `search: { server: createServerSearchSource(api, o) }` (`C/sync/search.ts:21`); `SignedInMail`
  forwards it. The form, coverage line and local-first flow exist (`MailSearch.tsx`, `runSearch` in `mailSearch.ts`).
- **b.** `fetchBody` stores the body with `putBody` (`C/store/mailbox.ts:151`), and `LocalStore.putBody` throws "unknown
  message" for an ID it does not hold (`C/store/localStore.ts:402`, `requireRow`), so the reader shows "could not be
  loaded". Change `putBody` to return `false` for an unknown message, as it already does outside the offline scope: the
  body is shown and not kept. Adjust the existing expectation in `T/local-store-host.test.ts:93` to a call that still
  needs a known row.
- **b.** A hit has no participants or attachments. When the opened message is not in the store, read its envelope once
  through `getMessageEnvelopes` and use it for sender, Reply-To notice, attachments and replies
  (`C/features/mail/replyContext.ts` reads participants from the store and would open an empty To field). Hold it in memory
  only.
- **b.** For such a message show no action bar, star, snooze or selection checkbox (the outbox refuses it,
  `C/store/outboxApply.ts:220-224`) but the line "This message is not on this device yet, so it can only be read and
  answered."
- **c.** Default scope: all mailboxes, without mail whose folders are all of role `junk` or `trash`. Local: a condition
  in `searchWhere` (`C/store/search.ts:166`), unless a folder is chosen or `includeJunkTrash` is set. Server: additive
  `SearchRequest.exclude_junk_trash` [PROPOSED name]; absent = today's behaviour. Under the results: "Search Spam and Trash
  too".

**First red tests**

- `T/app-search.test.tsx`
  1. Submit a word: the local match is listed while `/v1/search` is still pending; the server hit is added after the answer
     and marked as from the server.
  2. A hit whose ID is not in the store: click → `/body` is requested and the reader is `ready` with the text; no store
     error; no action bar. Reply → To holds the sender.
  3. The same message arrives by sync afterwards and is opened again → action bar present, body cached.
  4. Server search answers `503 provider_unavailable` → local results stay and the coverage line says so.
  5. A match in Trash is absent by default and present after "Search Spam and Trash too"; the request carries the flag.
  6. Turkish: "İstanbul" finds "istanbul", "ışık" finds "IŞIK".
- `T/local-store.test.ts`: `putBody` for an unknown ID resolves to `false` and writes nothing.
- `SA/tests/search.rs`: `exclude_junk_trash` leaves out a hit that is only in the junk folder and keeps one that is also in
  the inbox; without the field both are returned.

**Acceptance**

- Typing a word shows device results first and completes them from the server; an empty result says which mailbox was only
  partly searched.
- Every listed result opens and can be answered. Offline, a server-only result says it needs a connection and offers a
  retry.

**Out of scope.** Search operators, ranking, saved searches, AI search.
**Depends on.** P21.01; P20.11 (one hit per Gmail message). b after P21.08a if both are open (same functions).
**Critical path rules.** [sync-send.md](../../../.claude/rules/sync-send.md) for `C/sync`;
[contracts.md](../../../.claude/rules/contracts.md) and [tenancy.md](../../../.claude/rules/tenancy.md) are read for c.
**Docs to update.** [ux.md](../../product/ux.md) UX-05; [sync.md](../../architecture/sync.md) "Local full-text search";
[rest.md](../../api/rest.md) "Provider search" (c).

---

### P21.04 — Attachments and remote images

**Why.** Saving a file fails with "not available from the server", and "Load images" can never work in the app.

**Scope**

- `mailArea.tsx` builds `attachmentFiles: { source: createAttachmentSource(api, o), save }` (`C/sync/streams.ts:84`) and
  `remoteContent: { images: createRemoteImageSource(api, o), unsubscribe: createUnsubscribeSource(api, o) }`
  (`C/sync/remoteContent.ts`). `save` calls `adapter.saveFile(name, blob)` with type `application/octet-stream`. The area's
  adapter types (`mailArea.tsx:44,59`) lack `saveFile`: pass one `surface` prop from `App.tsx` instead of widening both.
- Add `MailWorkspaceProps.remoteContent?: RemoteContentSources`; `MailWorkspace.tsx:739-740` passes it to the reader.
- `AttachmentSaver` (`C/features/mail/attachmentFiles.ts`) returns the platform's `SaveOutcome`. In `Attachments.tsx`
  (`doSave`) `cancelled` returns to the idle state without a message, `unsupported` is an error, `saved` and `downloaded`
  are success.
- `saveFile` on the web (`C/platform/web.ts:158`) opens the save dialog after the bytes arrived. A browser may refuse the
  dialog when the click is too old: on any refusal that is not the user's cancel, fall back to the download link. Revoke
  the object URL after a delay, as `downloadSaver` does (30 s), not in the same turn.

**First red tests**

- `T/app-attachments.test.tsx`: a message with a PDF part → Save → a grant request with `target=attachment`, then the part,
  then `saveFile` receives the same bytes and the file name. PNG → Preview shows an image frame. A dismissed dialog
  (`AbortError`) → no alert, Save available again. An `.exe` part → nothing is fetched before the confirmation.
- `T/app-remote-content.test.tsx`: a body with `data-towhom-remote="0"` → no image request on open; click "Load images" →
  exactly one request to `/remote-images/0` on the session's server and none to another origin. In the junk folder the
  images stay blocked until the click as well.
- `T/platform-web.test.ts` (existing file): `showSaveFilePicker` rejecting with `SecurityError` → the download link is
  used and the outcome is `downloaded`.

**Acceptance**

- A PDF is saved and opens in another program; a PNG is previewed; an executable asks first; cancel shows no error.
- Remote images are blocked on every open, load only after a click, and only through the backend.
- Offline: Save and Load images say they need a connection; the message text stays.

**Out of scope.** "Always show images from this sender" (needs an ADR-0003 amendment); an "Attachments" explorer in the
Library; caching attachment bytes; offering unsubscribe (P21.12d).
**Depends on.** P21.01.
**Critical path rules.** [mime-reader.md](../../../.claude/rules/mime-reader.md) (remote content, no auto-open).
**Docs to update.** [ux.md](../../product/ux.md) "Remote content and links", UX-11.

---

### P21.05 — Drafts: nothing typed is lost

**Why.** Clicking another message while writing deletes the text, and no screen lists drafts.

**Split:** **P21.05a** autosave and the last save on leaving · **P21.05b** Drafts view, reopen · **P21.05c** delete a draft
including its provider copy (contract change).

**Scope**

- **a.** `mailArea.tsx` passes `drafts: { api, organizationId }` to `MailWorkspace` (prop exists, `:105-106`), which hands
  it to the composer as `autosave` (`C/features/mail/Composer.tsx:521`).
- **a.** `openMessage` and `select` unmount the composer (`MailWorkspace.tsx:354-364,417-421`), and the autosave timer is
  cancelled on unmount (`Composer.tsx:821-882`). Save the local draft at once when the composer goes away with unsaved
  edits: unmount, a section switch, `pagehide`, `visibilitychange` to hidden, a takeover by another tab (P20.03b, before the
  store closes), and before the sign-out or disconnect count is taken (P20.02b, b).
- **a.** *Provider save without a composer.* The only provider save is `autosaveProviderDraft` inside `Composer`; the runtime
  sends only `pending_send` rows. A draft that was left, or written offline and closed, would stay on this device. `runOnce`
  therefore saves local rows of status `draft` whose content is newer than their last provider save, with the stored provider
  revision and the same conflict rules (below), and never while a composer owns the draft.
- **a.** *Public computer.* Its store is in memory only, so a reload or a closed tab loses text. While unsaved text, a held send
  or waiting work exists, register a `beforeunload` warning, and say once in the composer that drafts are not kept on this
  computer (EN + TR).
- **a.** `checkDraft` refuses a half-typed address (`C/store/drafts.ts`, `bad_address`), and the autosave then saves
  nothing. A local save must accept it: keep the raw text of the recipient fields in the draft (`rawTo`, `rawCc`, `rawBcc`
  [PROPOSED]) and check addresses only for the provider copy and in `queueSend`.
- **a.** A composer the user never edited creates no draft (`dirty`), also when a reply or signature filled it.
- **a.** Keep the provider revision with the local draft. Today it is only a ref (`providerRevision`), so a reopened draft
  adopts whatever revision the backend has and writes over an edit from another device. With a stored revision a moved draft
  is a `conflict`, and both copies stay. `LocalDraft` is sealed JSON, so no schema migration is needed; `saveDraft` rebuilds
  the row from `checkDraft` and must carry the field over.
- **b.** `LIBRARY_ENTRIES` (`C/features/mail/MailboxTree.tsx:41`) gains `drafts`, with a count. The view lists
  `listDrafts()` rows with status `draft`: recipients or "No recipient", subject or "No subject", mailbox, last change. A
  click opens the composer with `draft` (state `compose` in `MailWorkspace.tsx:197` gains the field). Queued sends are not
  listed here (P21.06).
- **b.** *Disconnecting a mailbox.* `purgeAccount` (`C/store/localStore.ts:1282`) deletes the account row, and `local_drafts`
  goes with it (`ON DELETE CASCADE`). `settings.mailboxes.confirm` names scheduled sends and the device copy, not drafts.
  Before a disconnect count that mailbox's drafts and queued, failed and unknown sends and name the counts in the dialog
  (EN + TR). Cancel changes nothing.
- **c.** Add `DELETE /v1/drafts/{draft_id}` (first-party human action, scope `mail:draft`): the provider copy moves to
  Trash, or is `not_found` when it is gone; a draft held by a send is `409 conflict`. The client removes the local row,
  offers Undo for 10 s and sends the request after it; offline the request waits.

**First red tests**

- `T/app-drafts.test.tsx`
  1. Type a body and at once open another message → Drafts lists it; reopen → the same text, recipients, attachments and
     format.
  2. The same with `half@` in To → listed, reopened with `half@`; no provider request; Send reports the bad address.
  3. Unmount the App 100 ms after the last key and mount it again on the same store → the draft is there.
  4. Type, wait 2 s online → `POST /v1/drafts`; offline → none, and one after reconnecting. Both again with the composer
     closed: type, open another message within 100 ms, advance one run → one `POST /v1/drafts` with the full text.
  5. Open Reply and leave without typing → no draft.
  6. The backend holds revision 5, the draft was last saved at 3 → reopen and edit → no `PATCH` from revision 5, the
     conflict text is shown and the local text is kept.
  7. Delete → the row is gone; Undo → it is back and no request was made; without Undo → one `DELETE`.
  8. Sign out 100 ms after the last key → the app asks first.
  9. Disconnect a mailbox with one draft → the dialog names it; Cancel keeps it.
  10. Public computer with unsaved text → `beforeunload` is cancelled; without any → it is not.
  11. The Drafts view by keyboard alone: open, continue, delete, Undo; each control has a name; focus stays in the view.
- `SA/tests/drafts.rs`: delete by the owner → the copy is in Trash and a second delete is `not_found`; another
  organization → `not_found`; held → `409`; an agent caller → refused.

**Acceptance**

- Text survives another message, another section, a reload and a closed tab. On a public computer the last two warn first
  instead (ADR-0029).
- "Drafts" lists what is unfinished; a click continues where the user stopped.
- The Gmail Drafts folder holds one current copy per draft, not one per save.

**Out of scope.** Editing a draft that was written in another client: the backend returns no draft content (`getDraft`), so
such a draft opens read-only from the provider's Drafts folder.
**Depends on.** P20.03 (the store survives a reload), P20.05, P21.01.
**Critical path rules.** [sync-send.md](../../../.claude/rules/sync-send.md) (never silently overwrite a draft);
[contracts.md](../../../.claude/rules/contracts.md) (c).
**Docs to update.** [sync.md](../../architecture/sync.md) "Drafts"; [ux.md](../../product/ux.md) "Compose", UX-04;
[rest.md](../../api/rest.md) "Drafts and send" (c).

---

### P21.06 — Send outcome

**Why.** After Send the composer stays open at "Queued", the undo button disappears with it, and a send that the provider
refused is never reported: the user believes the mail went out.

**Split:** **P21.06a** the outcome is stored and followed · **P21.06b** the notice and list in the mail area · **P21.06c** the
size limit of the mailbox is known before Send.

**Scope**

- **a.** `finishSend` deletes the local draft as soon as the backend accepts the request (`C/sync/drafts.ts:156`,
  `C/store/localStore.ts`), and the returned `operation` is kept nowhere. Keep the draft instead with status `sending` and
  its `operationId`. In each run, after the outbox, read `getOperation` for unfinished sends (`send_state`, `result_code`
  exist, `C/generated/api.ts:42-53`):

  | Answer | Local state | What the user reads |
  |---|---|---|
  | dispatch refused (`outcome: 'failed'`) | `failed` + code, no automatic retry | Not sent, with the reason; Edit and send again |
  | no connection, `429`, `5xx` | queued | Waiting for the connection |
  | `scheduled` | `sending`, shown only in the Scheduled tab | Scheduled for its time |
  | `pending_undo`, `submitting`, `retry_wait` | `sending` | Sending |
  | `accepted`, `sent_reconciled` | row removed | Sent. Your provider accepted the message |
  | `permanent` | `failed` + code | Not sent, with the reason; Edit and send again |
  | `unknown_outcome` | `unknown` + code | This message may have been sent. Check Sent before sending it again |
  | `provider_draft` | `failed` + code | Not sent: the draft was changed elsewhere |
  | `cancelled` by the server (`plan_downgraded`, `credentials_revoked`, `account_disconnected`) | `failed` + code | Not sent, with the reason |
  | `cancelled` with any other or no code: the user did it | editable `draft` again | Nothing; it is listed in Drafts |

- **a.** A refused dispatch today stays queued and is tried again in silence every run (`drafts.ts:158-166`); it becomes
  `failed`. `unknown` is never sent again automatically. Editing a failed or unknown send starts a **new** draft with a new
  ID and send key and the same text and files.
- **a.** Give every consumer of `listDrafts` the new states: `dispatchPendingSends` (only `pending_send`),
  `C/features/reminders/Reminders.tsx:83`, `C/features/mail/SyncHealth.tsx:79`, the Drafts view, and the confirmations before
  sign-out, server switch (P20.02b) and disconnect (P21.05b), where `sending`, `failed` and `unknown` count as unsent work:
  their text may exist only on this device. A send scheduled for later
  is polled only from its time on; until then the Scheduled tab owns it.
- **b.** An `OutgoingBar` in `SignedInMail`, above the sections, so it survives leaving the editor and switching to
  Settings. It reads the store, counts the hold down, offers Undo, and calls `kick(accountId)` when the hold ends. Today only
  the open composer does that (`Composer.tsx:701-715`), so without this the send would wait for the next run.
- **b.** After a successful `queueSend` (no send time) the composer closes and the previous view returns. Undo calls
  `cancelSend` and reopens the draft. While something is held or leaving, the bar says that this tab must stay open.
- **b.** Failed and unknown sends stay listed until the user acts, also after a reload. "Dismiss" asks first, because it
  discards the text.

- **c.** `Composer.messageLimitBytes` is never set by the app (`C/features/mail/Composer.tsx:510`), so the size warning never
  appears; the server accepts more than the mailbox does (`S/draft_parts.rs`), and a provider's refusal of a too large draft
  comes back as a retryable failure and is tried forever (`S/drafts.rs`, provider error mapping). Give the composer the limit
  of the chosen account (the preset's documented message limit, 25 MB for Gmail; the server's announced SMTP `SIZE` when it is
  smaller) through data the account summary or an existing endpoint already carries, contract first if a field is missing. The
  encoded size counts (base64 adds about a third). A size refusal by the provider is permanent with its own code.

**First red tests**

- `T/app-send-outcome.test.tsx`
  1. Send → composer closed, notice with countdown; open Settings → the notice is still there; Undo within 10 s → the
     composer is back with the same text and no `/send` request was made.
  2. After the hold → one `/send`, without advancing the 30 s timer.
  3. Accepted, then `permanent` with a `result_code` → "Not sent" with a readable reason; Edit → a composer with the same
     recipients, text and files; sending it uses a new `Idempotency-Key`.
  4. `unknown_outcome` → its own text, and zero further `/send` requests over three runs.
  5. Send refused with `400` → listed as failed; no repeat in the next run.
  6. Offline → "waiting"; online → exactly one `/send`.
  7. Reload while failed → still listed with its text.
  8. The words "delivered" / "teslim edildi" appear in no state.
  9. A scheduled send → only in the Scheduled tab. The user cancels it there → an editable draft, not a failed send.
     Cancelled with `credentials_revoked` → failed, with the reason.
  10. Sign out with one failed send → the app asks first; Cancel keeps it.
  11. The `OutgoingBar` by keyboard: Undo is reachable, the countdown is not announced each second, and after the composer
      closed the focus is in the mail list, not on `<body>`.
  12. (c) A Gmail account and files over the limit → the size is shown, Send is disabled with the reason, zero requests;
      switching From to an account with a larger limit enables it. Exactly at the limit is allowed.
- (c) `backend/crates/service/tests/` with the fake provider: a draft refused for its size → a permanent error with a size
  code, not `503`; the worker and the client do not retry it.
- `T/drafts-dispatch.test.ts` (existing): the lost-answer and pinned-revision tests stay green unchanged. "sends it … then
  drops the local copy" now expects the copy to go once the operation is `accepted`, because the requirement changed; record
  that in the task row.

**Acceptance**

- The user always knows whether a message is waiting, sent, not sent or uncertain, and never loses the text of one that was
  not sent.
- A bounce that the recipient's server sends later is ordinary incoming mail and is not part of this state.

**Out of scope.** Recall after acceptance; delivery or read receipts; a server event for operations (polling is enough).
**Depends on.** P20.04 (own Message-ID, Sent copy, true reconciliation), P20.05, P20.06, P21.02a (`kick`), P21.05b
(reopening).
**Critical path rules.** [sync-send.md](../../../.claude/rules/sync-send.md) (no blind retry, `accepted` ≠ delivered);
security review of the send chain at task end.
**Docs to update.** [sync.md](../../architecture/sync.md) "Send state chain" (client side); [ux.md](../../product/ux.md)
"Mail actions and undo", UX-04.

---

### P21.07 — The right sender

**Why.** A new message starts from the first mailbox in the list, the composer hides which address it uses, and the
recipient sees a bare address without a name.

**Split:** **P21.07a** visible, switchable sender (client) · **P21.07b** display name per account (contract, migration).

**Scope**

- **a.** `sendFrom` (`MailWorkspace.tsx:351`) is: the selected folder's mailbox, else the account filter, else the first
  account. Extend it: folder's mailbox → account filter → mailbox of the open message → mailbox of the last sent message →
  first account [PROPOSED order]. Replies keep the original's mailbox.
- **a.** The composer always shows From. Today it appears only with more than one address of one account
  (`Composer.tsx:384-402`). It lists the usable addresses (`fromChoices`) of **all** active mailboxes, grouped by mailbox. A
  failed load still shows the mailbox's own address.
- **a.** A shared module `C/sync/accountIdentity.ts` reads `listSenderAddresses` once per account and keeps the account's
  own address sealed in the local settings, so From (and P21.12a) works offline.
- **a.** Changing the mailbox moves the draft: `saveDraft` refuses another account for the same draft ID
  (`C/store/localStore.ts`, `saveDraft`), so create a draft with a new ID in the new mailbox and discard the old one with its
  provider copy (P21.05c). Reload signature and own addresses; a signature the user did not edit is replaced, an edited one
  stays. A forward that keeps original attachments cannot change mailbox [PROPOSED]; the reason is shown.
- **b.** Contract first: `PUT /v1/accounts/{account_id}/sender-name` with `{ name: string | null }` [PROPOSED shape], scope
  `accounts:manage`, first-party, `manage` grant, audited without the value. Store it field-encrypted beside `email_enc` in
  `mailbox_accounts` (new nullable `sender_name_enc`). `SenderAddress.name` is then also set for `source: account`; correct
  its description.
- **b.** `compose_with_parts` writes `From: {from}` and `compose_from` takes the Message-ID domain from that same string
  (`S/drafts.rs:469,569`). Pass the name separately and format it as RFC 5322 quoted-string or RFC 2047 encoded words. Refuse
  CR, LF and control characters; limit 256 characters. The agent approval path (`compose_for`) uses the same code. JMAP
  identities and declared aliases keep their own name; an alias without one uses the account's.
- **b.** Settings → Sender addresses: one field "Name shown to recipients" per mailbox, empty by default, with a preview.
  Nothing is guessed from the address.

**First red tests**

- `T/app-compose-sender.test.tsx`: two mailboxes; in the second one's folder New message → From shows the second address and
  the draft request carries its `account_id`. In All Inbox with the filter on the second → the same. Switch From to the other
  mailbox after typing → text kept, one draft in the new mailbox, the old one discarded, the send uses the new account.
  `listSenderAddresses` fails → the address known from the last load is shown and Send works. One mailbox → From is still
  visible.
- `SA/tests/sender_aliases.rs`: set, read and clear the name; a member without `manage` → refused; another organization →
  `not_found`; the raw name is in no database column in plain form and in no log.
- `S/drafts.rs` unit tests: `Ayşe Yılmaz` → an encoded word that decodes to the same text; `Doe, "J"` → correctly quoted;
  a name with `\r\nBcc:` and an address in it → refused; the Message-ID domain equals the address domain with and without a name.
- `SA/tests/drafts.rs`: a draft of a named account has `From: name <address>`, and the envelope sender stays the bare address.

**Acceptance**

- Before sending, the user sees which mailbox and address the message leaves from, and can change it.
- Recipients see the chosen name; without one, the bare address as today.

**Out of scope.** New aliases (exist in Settings), a default mailbox setting, signatures per alias.
**Depends on.** P21.05 (a needs c), P20.04 (same compose code).
**Critical path rules.** [contracts.md](../../../.claude/rules/contracts.md), [tenancy.md](../../../.claude/rules/tenancy.md)
(migration, RLS, encrypted column), [sync-send.md](../../../.claude/rules/sync-send.md).
**Docs to update.** [rest.md](../../api/rest.md) "Sender addresses"; [data-model.md](../../architecture/data-model.md);
[ADR-0027](../../adr/0027-from-aliases-store-and-verification.md) note on the account's name;
[ux.md](../../product/ux.md) UX-04, UX-12.

---

### P21.08 — HTML looks the same again; the list stays in place

**Why.** The second time a newsletter opens its table has fallen apart, and each sync throws the list back to the top.

**Split:** **P21.08a** HTML cache ([ADR-0034](../../adr/0034-client-caches-sanitized-html.md)) · **P21.08b** list position.

**Scope**

- **a.** `cachedBody` always answers `kind: 'text'`, and `fetchBody` stores only simplified text
  (`C/store/mailbox.ts:136-153`). Add an additive migration (next free version in `C/store/migrations.ts`; `body_cache` has
  no kind today) with the body kind and a separately sealed HTML field. `putBody` and `getBody` carry text, kind, HTML and
  inline part descriptors. The text stays the only source for search and reply quoting.
- **a.** The rules are those of the ADR: store exactly the backend's output; run the client pass and the sandboxed frame on
  every render; never store proxied images or `cid:` bytes; request `cid:` parts again when online; a row of unknown kind
  shows text and is refetched once online; HTML above the storage limit is not kept and the reader says that this is the
  simplified version.
- **a.** Storage limit: measure the HTML sizes of the fixture corpus (`tests/html-corpus/`), choose a value of at most 2 MiB
  and record measurement and value in `client.md`. No number is fixed here.
- **a.** `body_cache.bytes` counts text and HTML, so the offline scope figures stay true (`listOfflineScopes`, `outOfScope`).
- **b.** `MessagePager.refresh` empties the list and reloads 50 rows (`C/store/mailbox.ts:117-122`). Keep the old rows,
  read as many rows as were loaded (in pages of at most 500, the store's limit) and replace them in one step. `generation`
  still drops a stale answer; an error keeps the old rows and sets `error`.
- **b.** `InboxList` keeps the first visible row at the same place when rows arrive above it: anchor by `messageId`, adjust
  `scrollTop` before paint. A list at the very top stays at the top. Selection, focus and open message are unchanged. A new
  selection or search starts at the top, as today.

**First red tests**

- `T/app-html-reopen.test.tsx`: open HTML with a table, open another message, go back → the frame document contains the table
  and no second `/body` request was made; the same offline and after a new App on the same store. A body with one remote image
  → still blocked after reopening. A `cid:` image → requested again online, missing offline while the rest renders.
- `T/local-store-migrations.test.ts`: a store of the previous version opens, its text is readable, and the kind is unknown
  → one refetch online.
- `T/local-store.test.ts`: the database file contains no word of the HTML in plain form; narrowing the scope removes text and
  HTML; over the limit only the text is kept.
- `T/reader.test.tsx` (existing file): a cached body with a script, an event handler and a remote URL renders without any of
  them.
- `T/app-list-stability.test.tsx`: 300 rows loaded, `refresh()` → no published state has fewer than 300 rows; the row that was
  first visible stays first visible after two new messages; at `scrollTop` 0 the new mail is visible. One browser case in
  `apps/client/e2e/workspace.spec.ts` for real scrolling.

**Acceptance**

- The same message looks the same on every opening, online and offline.
- New mail, an action or an undo never moves the row the user is reading and never empties the list.

**Out of scope.** Offline storage of images; prefetching bodies; headers in the cache (P21.12c); row height and density (P22);
conversation grouping in the message list (P19.08).
**Depends on.** P21.01. b with P20.05 (more frequent refreshes make it visible).
**Critical path rules.** [mime-reader.md](../../../.claude/rules/mime-reader.md) for a.
**Docs to update.** [client.md](../../architecture/client.md) "Local storage and offline", "HTML mail rendering";
[ux.md](../../product/ux.md) "Opening messages".

---

### P21.09 — New mail arrives live and is announced

**Why.** New mail that had already reached the server was still not on screen 103 seconds later, and nothing announces it.

**Split:** **P21.09a** live channel client · **P21.09b** local notification while the app is open.

**Scope**

- **a.** New `C/sync/live.ts` over `openBackendSocket` (`C/sync/network.ts:150`, no caller today), path
  `/v1/live?organization_id=…`, subprotocols `towhom.v1` and `towhom.bearer.<token>`; protocol:
  [live channel](../../architecture/sync.md#live-channel). One socket per session, `subscribe {account_id, cursor}` per
  account with the cursor of the last applied page.
  - `changed` → `kick(accountId)`; the client reads `/changes` itself. The frame is a hint: duplicate, late or lost frames
    are normal.
  - `reset_required` or `error cursor_expired` → `SyncEngine.reset` through a new `MailRuntime.reset()`, then subscribe
    again with the new cursor. `not_found` → drop that account. A frame that does not parse is ignored.
  - Token from `SessionTokens.accessToken()` for each connection; never in the URL or a log.
  - Reconnect after 1 s, doubling to 60 s, with jitter [PROPOSED]; at once on `online` or when the page becomes visible.
    `ping` every 30 s [PROPOSED]; a missing `pong` closes the socket.
  - The 30 s poll stays as fallback and is not slowed down in this task.
  - `App.tsx` gets a `webSocket` test seam like its `fetch` prop. Sign-out, server switch and unmount close the socket.
- **b.** Rules of [ADR-0030](../../adr/0030-start-view-without-decision-model.md). `applyChangePageTx`
  (`C/store/syncApply.ts`) also returns the messages that a **change** (never a snapshot page) inserted and that are unread
  and in the inbox folder. A history backfill inserts old messages the same way, so keep a point in time per account: set it
  when the first snapshot completes, and announce only messages received after it. A resync or reset announces nothing and
  keeps the point.
  - At most one notification per message (`tag` = message ID); more than three in one pass become one "{count} new
    messages" [PROPOSED].
  - No notification while the window has focus and shows that inbox [PROPOSED].
  - Text "New mail". Sender and subject only when `NotificationPreviewSource.get()` says so; then wait for the envelope at
    most 5 s [PROPOSED] and fall back to the opaque text.
  - A device switch "Notify me about new mail while ToWhom is open" in Settings and onboarding; its click asks for the
    permission. `notify` asks by itself when the permission is undecided (`C/platform/web.ts:144`): add a way that never
    asks from the background. Add `onClick` to `NotifyOptions`: focus the window and open the message.
  - With the `classification` flag this local path is off, and the `important` rule applies.

**First red tests**

- `T/app-live.test.tsx` with a fake socket: `changed` → a `/changes` request without advancing time, then the row is visible.
  Socket closed → polling still delivers; the reconnect subscribes with the newest cursor. `reset_required` → snapshot, then
  a new `subscribe`. Sign-out → socket closed and no reconnect. The token appears only in the subprotocol. Two `changed`
  frames during one run → one follow-up run.
- `T/app-notify.test.tsx`: first snapshot with 50 unread → 0; backfilled message from last year → 0; new unread inbox message
  → 1; the same change twice → 1; already read → 0; other folder → 0; reset → 0; switch off → 0; previews not allowed → the
  text contains neither sender nor subject; click → that message is open; permission undecided → no prompt and 0; with the
  `classification` flag → 0 from this path.

**Acceptance**

- New mail appears without a reload at most 5 s after the server has it [TARGET]; measure it in P23.02.
- Without the socket (proxy, old server) mail still arrives by polling, and no error is shown.
- Exactly one notification per new message while the app is open; none during the first sync. The text says that nothing is
  announced while the app is closed.

**Out of scope.** Push while the app is closed; a counter in the tab title or badge; sound; server latency (P20.06).
**Depends on.** P20.05, P20.03, P21.02a (`kick`). b after a.
**Critical path rules.** [sync-send.md](../../../.claude/rules/sync-send.md) (hints, I-03; run
`T/network-boundary.test.ts`).
**Docs to update.** [sync.md](../../architecture/sync.md) "Client sync engine" ("not built yet" goes);
[client.md](../../architecture/client.md) "Notifications"; [ux.md](../../product/ux.md) UX-12, onboarding step 4.

---

### P21.10 — Gmail-compatible shortcuts and the command palette

**Why.** The app has no keyboard control. The prepared keys clash with Gmail's, and `/` does not work on a Turkish keyboard.

**Scope**

- Pass `commands: { device: surface.devicePlatform() }` from `mailArea.tsx` as a stable object. Palette, shortcut dialog and
  key handling exist (`C/features/commands/`).
- **Bindings.** No user has had shortcuts, so the defaults (`DEFAULT_BINDINGS`, `shortcuts.ts:34`) can change without a
  migration:

  | Command | Key | Today |
  |---|---|---|
  | New message / search | `C` / `/` | same |
  | Next / previous | `J` / `K` | same |
  | Open the current row | `O` (Enter is the button's own key) | none |
  | Back to the list | `U` | read/unread |
  | Archive / delete | `E` / `#` (also Delete) | `E` / none |
  | Reply / reply all / forward | `R` / `A` / `F` | none |
  | Star / select | `S` / `X` | none |
  | Undo the last action | `Z` | none |
  | Mark read / unread | `Shift+I` / `Shift+U` | `Shift+I` = Important |
  | Snooze | `B` | `H` |
  | Send in the composer | `Mod+Enter` | none |
  | Command palette / shortcut list | `Mod+K` / `?` | same / none |
  | Go to All Inbox | none, in the palette | `Shift+A` |

  `mail.toggleRead` stays for the swipe and the palette. `T/commands.test.ts` requires a default key for every gesture
  command: map the gesture to the read/unread pair and state the new rule in the test.
- **Layouts.** `keyName` takes digits from the physical key (`shortcuts.ts:67-82`), so Turkish Q `/` (Shift+7) becomes
  `Shift+7`. New rule: letters stay physical. When the pressed character is a symbol (no letter, digit or space), the chord
  is that character, without Shift and without AltGr (`Ctrl`+`Alt` on Windows, Option on macOS). Turkish Q types `#` with
  AltGr+3. With Mod held (Cmd; Ctrl without Alt) nothing changes, so the reserved chords still match. The existing expectation "Shift+Digit1 with key `1` → `Shift+1`" stays.
- A second default key per command (Delete beside `#`) needs a list in the binding model; keep one remappable key and treat
  Delete as a fixed alias [PROPOSED].
- `Z` undoes the last action also after its notice closed, once, while the P20.09 result is still known.
- `Mod+K` never fires while the rich editor handles that key itself; single keys stay off in text fields, during IME input
  and while a dialog is open (as today). A shortcut of a missing command does nothing.
- `Mod+Enter` in the composer runs the normal Send, including review and undo.

**First red tests**

- `T/commands.test.ts` (existing file): `{key: '/', code: 'Digit7', shiftKey: true}` → `/`; `{key: '#', code: 'Digit3',
  ctrlKey: true, altKey: true}` → `#`; `{key: '?', code: 'Minus', shiftKey: true}` → `?`; `{key: 'ı', code: 'KeyI'}` → `I`;
  Ctrl+K → `Mod+K`. All defaults unique and free on every surface.
- `T/app-commands.test.tsx` in the real App: `Ctrl+K` → palette; `e` → `archive`; `#` → `trash`; `r` → composer with the
  sender; `u` → list, no request; `Shift+u` → `set_read: false`; `z` → undone; `/` → focus in the search field; `?` → the
  shortcut list; `e` typed in the search field → text, no request; `Ctrl+Enter` in the composer → send notice.
- Turkish UI: "arsiv" finds "Arşivle" (existing palette rule, now in the App).

**Acceptance**

- A Gmail user can triage with the usual keys; on a Turkish Q keyboard `/`, `#` and `?` work.
- `?` lists every shortcut and lets the user change it; a taken or reserved key is refused with the reason.
- Every command has a visible control.

**Out of scope.** Key sequences (`g` then `i`), Move by key (`v`), bulk "select all", other layouts than those tested.
**Depends on.** P21.02, P21.03a, P21.11 (no command for a hidden view).
**Critical path rules.** None.
**Docs to update.** [ux.md](../../product/ux.md) UX-06 (key table, layout rule).

---

### P21.11 — No decision model, no AI provider

**Why.** The app opens on an empty "Important" that claims nothing is important, lists the whole inbox under "Needs review"
and offers an AI key form that always fails.

**Scope.** The element-by-element decision is [ADR-0030](../../adr/0030-start-view-without-decision-model.md).

- **Server.** `InstanceConfig.features` (`SA/src/http.rs:176`) is always empty, because
  `backend/bin/api/src/root.rs:743-751` never sets it. Derive `classification` and `ai` from the wired configuration in one
  function next to that code. Today neither is configured, so both are absent. Never set a flag from an environment variable
  alone.
- **Client.** The handshake already keeps `features` (`C/session/handshake.ts:117`). `App.tsx` passes
  `signedIn.server.features` to `MailArea`; `SignedInMail`, `MailWorkspace`, `Settings` and `Onboarding` get two booleans.
  Missing flag = off.
- **Without `classification`:**
  - Start and fallback view is `all`: replace the constant `IMPORTANT` (`MailWorkspace.tsx:172,189,231,582`).
  - `buildMailboxTree` leaves out Important, Needs review and the action views; the handlers `nav.important` and `nav.review`
    are not registered (`:574-575`); no row label (`showImportance`) and no "Why important?". Do not pass `actionViews`. In
    the registry of P21.01 its probe now runs with `features: ['classification']`, and a second assertion proves that the
    prop is absent without the flag.
  - Custom boxes: no creation; the entry and the section appear only when boxes exist, and they can be removed.
  - The Screener, folders, search and reminders stay.
- **Without `ai`:** no AI panel (`ai` stays unpassed), no AI step in onboarding, no model list and no key form. Do not call
  `/v1/ai/*` (consent, models, `byok-keys`) for display, except once to find an existing consent or key that the user must be able to
  withdraw.
- **Onboarding** (`C/features/onboarding/Onboarding.tsx`): `ONBOARDING_STEPS`, `InboxIntro` and `AiSetup` depend on the
  flags. "Step n of m" counts the steps that are shown.
- **Texts** (EN / TR; no date, no "coming soon"):

  | Place | English | Turkish |
  |---|---|---|
  | `onboarding.first.body` | Your newest mail appears first. Older mail arrives while you work. | En yeni postanız önce görünür. Eski postalar siz çalışırken gelir. |
  | Onboarding notification | Get notified about new mail while ToWhom is open. | ToWhom açıkken yeni posta için bildirim alın. |
  | Onboarding introduction | All Inbox shows every message. ToWhom moves nothing at your provider unless you do. | Tüm Gelen Kutusu bütün iletileri gösterir. Siz istemedikçe ToWhom sağlayıcınızda hiçbir şeyi taşımaz. |
  | Settings, classification off | Automatic sorting is off on this server. All your mail is in All Inbox. | Bu sunucuda otomatik ayırma kapalı. Bütün postanız Tüm Gelen Kutusu'nda. |
  | Settings, AI off | existing `settings.ai.unavailable` | existing |

**First red tests**

- `T/app-without-model.test.tsx`, `features: []`: after sign-in the list title is "All Inbox" and an inbox message is visible;
  with no provider folder of that name, the document contains none of "Important", "Needs review", "Action Required", "Awaiting Reply", "Possibly missed", "Not
  classified yet", "AI key"; the Settings line is present; no request to `/v1/ai/…` beyond the one check for an existing consent or key; a
  provider folder of role `important` appears only as a provider folder.
- The same file, `features: ['classification', 'ai']`: start view Important, all views present, onboarding with the
  introduction and the AI step.
- `features` missing from the answer or holding an unknown value → treated as off, no crash.
- `T/onboarding-ui.test.tsx` (existing): keep today's journeys with the flags on; add the short journey and its step count.
- `backend/bin/api/tests/root.rs`: today's full configuration reports neither flag.
- Existing tests that expect Important first keep running with the flag on. None is deleted.

**Acceptance**

- The first screen after sign-in shows the user's mail.
- Nothing on screen promises sorting, categories, VIP or AI that this server does not have; Settings says so once.
- A server that turns a flag on brings the views back without a new client.

**Out of scope.** Choosing or loading a model (M15); a BYOK provider adapter; Unread and Starred filters; deleting stored
corrections.
**Depends on.** P21.01; P21.09b for the notification sentence (merge b first, or leave that one sentence to it).
**Critical path rules.** Read [decision-engine.md](../../../.claude/rules/decision-engine.md) (I-05, never silently hidden)
and [ai-agents.md](../../../.claude/rules/ai-agents.md); no code in their paths changes.
**Docs to update.** [ux.md](../../product/ux.md) onboarding, UX-01, UX-07, UX-08, UX-12;
[smart-boxes.md](../../product/smart-boxes.md) "Box groups"; [rest.md](../../api/rest.md) `GET /v1/capabilities`.

---

### P21.12 — Readable mailboxes, recipients, message details, unsubscribe

**Why.** The mailbox is called "gmail", folders read "[Gmail]/…", addresses must be typed in full, and "Headers" and
"Unsubscribe" never work.

**Size: too large for one change.** Split:

- **P21.12a — names:** mailboxes by address, system folders by localized names.
- **P21.12b — recipient suggestions.**
- **P21.12c — message details:** header fields and source (contract change).
- **P21.12d — unsubscribe** in the reader, and the Gmail setting documented.

**Scope**

- **a.** `mailboxLabels` (`C/features/mail/ImportantInbox.tsx:22`) returns the provider preset, numbered. Use the account's own
  address from `C/sync/accountIdentity.ts` (P21.07a); fall back to the preset only while it is unknown. Pass the same labels to
  `Settings` (`labels` exists, `Settings.tsx`, but is not set).
- **a.** A folder with a role shows a localized name (`mail.folder.role.*`: Inbox, Sent, Drafts, Trash, Spam, Archive, All
  Mail, Starred, Important). For Gmail, "All Mail" stays the name of the `all` folder. When two folders of one mailbox have the
  same role, both keep the provider's name. A folder without a role shows the provider's name without a leading `[Gmail]/` or
  `[Google Mail]/`. Apply it wherever a folder name is shown: tree, list title, Move menu, search filter, undo notice. The
  stored name does not change.
- **b.** The To, Cc and Bcc fields (`Composer.tsx:403-411`) become an ARIA combobox. The part after the last comma or
  semicolon is looked up with `listContacts` (`C/store/localStore.ts:632`), at most 8 rows [PROPOSED]: people the user has
  written to first, then the most recent contact. Arrow keys and Enter or Tab insert the address, Escape closes. Never insert
  without a key or click. Display only; no address is sent anywhere.
- **c.** Contract first: `MessageBodyContent.headers?: [{ name, value }]`, additive, at most 200 fields of at most 8 KiB each
  (the client's bounds, `MessageReader.tsx:57-59`) and 64 KiB in total [PROPOSED]; order kept, longer input cut and marked. The
  backend has the reader for it (`open_header_fields`, `S/streams.rs`). For the source add stream target `raw` and
  `GET /v1/accounts/{account_id}/messages/{message_id}/source` with the existing grant and size limits, requested only on the
  click. Nothing is stored or logged (I-06). `createBodySource` (`C/sync/streams.ts:52`) maps the headers.
- **c.** "Details" shows From, To, Cc, Reply-To, date and `Authentication-Results` as text, then all fields, then "Show
  source".
- **c.** A cached open has no headers, so the unsubscribe offer would vanish. Seal the bounded header fields in the same
  cache row with the same lifetime as the HTML ([ADR-0034](../../adr/0034-client-caches-sanitized-html.md) allows it as
  [PROPOSED]).
- **d.** The offer (`unsubscribeOffer`, `C/reader/unsubscribe.ts`) needs only the headers of c; the source is wired in P21.04.
  The backend checks everything again and refuses when its `TOWHOM_TRUSTED_AUTHSERV_IDS` is empty (`S/remote.rs:21-24`).
  Document the variable for Gmail in `deployment.md` and `.env.example`. The value is expected to be `mx.google.com`
  [PROPOSED]; confirm it on the topmost `Authentication-Results` of a real message (P23) before it is documented as fact. Keep
  the default empty.
- **d.** When the server refuses (`409`), say that this sender offers no verified one-click unsubscribe, not that the server
  "cannot send requests yet".

**First red tests**

- `T/app-account-labels.test.tsx`: two Gmail mailboxes → two different addresses in tree, filter, rows and Settings; offline
  after one load → the same; endpoint fails on first use → "gmail 1/2". Folder `[Gmail]/Gönderilmiş Postalar` with role `sent`
  → "Sent" in English and "Gönderilmiş" in Turkish; the text `[Gmail]` occurs nowhere; two folders with role `sent` → provider
  names.
- `T/app-recipient-suggestions.test.tsx`: type `ay` → a past correspondent "Ayşe" is offered; ArrowDown and Enter →
  `address, ` in the field and focus kept; a second recipient after the comma is looked up alone; Escape closes; no request
  leaves the client; `AYŞE` and `ayşe` match.
- `T/app-message-details.test.tsx`: Details shows the header fields of the answer as text (a value with `<img onerror>` stays
  text); "Show source" makes one request, and none was made before the click; a server without the field → "not available".
- `SA/tests/streams.rs`: headers in order, bounded; `raw` needs its own grant and honours the size limit; another
  organization → `not_found`; the canary scan finds no header text in the database (I-06).
- `T/app-unsubscribe.test.tsx`: a qualifying newsletter → offered, confirmed, one `POST`; without a click → none; in Spam →
  withheld; after reopening from the cache → still offered; `409` → the refusal text.
- `SA/tests/remote_content.rs` (existing file): with the trusted authserv-id set, the message qualifies; with an empty list it
  is refused.

**Acceptance**

- Mailboxes are named by address, and system folders in the user's language, everywhere.
- Two letters are enough to reach a past correspondent, by keyboard alone.
- Details and source show real data; an eligible newsletter can be left with one confirmation.
- Unsubscribe is never tried on a real mailbox in tests; a fake provider is used.

**Out of scope.** A contacts screen, address book sync, contact editing, `mailto:` unsubscribe, blocking a sender.
**Depends on.** a: P21.07a. b: P21.05. c: P21.08a (cache row). d: c and P21.04.
**Critical path rules.** c and d: [contracts.md](../../../.claude/rules/contracts.md),
[mime-reader.md](../../../.claude/rules/mime-reader.md), [sync-send.md](../../../.claude/rules/sync-send.md) for `C/sync`.
**Docs to update.** [rest.md](../../api/rest.md) "Body and attachment streams"; [ux.md](../../product/ux.md) UX-02, UX-03,
UX-04, "Unsubscribe"; [deployment.md](../../self-hosting/deployment.md) API process configuration;
[ADR-0034](../../adr/0034-client-caches-sanitized-html.md) (c).

---

### P21.17 — New mail is found within seconds while the app is open

**Why.** In the second live run (2026-12-25) a new mail was on the screen after 11 to 70 seconds. From the server's row to the screen it took one second, so the live channel works. The wait is at the provider: Gmail pushed `EXISTS` to an idling connection
28 s after the mail was sent, while a `NOOP` on an open connection saw the mail after 7.7 s and `STATUS` after 9.4 s (one measurement each).

**Scope**

- While at least one live subscription for the account is open (`/v1/live`), the worker's wait on the idle connection is split into short rounds: `IDLE` for a few seconds, `DONE`, one `NOOP`, again (about 5 s [TARGET], one constant). Without a subscriber the present wait
  stays. `backend/crates/provider-imap/src/{adapter,idle}.rs` (`wait_for_change`), `backend/bin/worker/src/{account,process}.rs`.
- The API process knows the subscribers, the worker does not. Use a signal that both already share (the database, as for waking a due send, P20.06), with a lifetime, so that a crashed API process does not keep the short rounds forever. No new provider connection.
- A changed count ends the wait and starts the delta, as `EXISTS` does today. The delta after such a wake-up reads INBOX first.
- The provider's patience is respected: a throttling answer (`[THROTTLED]`, `Throttled`) puts the account back on the long wait for some minutes.

**First red tests**

- `backend/crates/provider-imap/tests/delta_idle.rs`: a scripted server that never pushes `EXISTS` but reports it on `NOOP` → with short rounds `wait_for_change` returns "changed" within two rounds; today it runs into the timeout. No `NOOP` without the short mode. A throttled answer ends the
  short mode.
- `backend/bin/worker/tests/wiring.rs`: subscriber → short rounds; the subscriber leaves or its lifetime ends → long wait; two subscribers, one leaves → still short.

**Acceptance.** Live: five tagged mails, sent at least 20 s apart, are on the screen within 15 s each [TARGET]; not run yet, carried forward to [P23.02](p23-live-acceptance.md#p2302--the-acceptance-checklist-and-its-run-on-web-and-desktop) step 28. One IDLE connection per account, as today. No body or subject in the signal (I-06).
**Out of scope.** Folders other than INBOX; mobile push. **Depends on.** P21.09, P20.06. **Critical path rules.** sync-send. **Docs to update.** `docs/architecture/sync.md`, `docs/architecture/providers.md`.

### P21.18 — The open app asks only for what changed

**Why.** With the app open and the first fill running, reminders, scheduled sends and working hours were each requested 33 times in 88 seconds, and the envelope fill was still running after eight minutes. Two of its answers were `503` with nothing in the log.

**Scope**

- `apps/client/src/features/reminders/Reminders.tsx` (`useReminders`) reloads on every `refreshKey`. It loads once, then only after its own changes, a change that concerns it, the return of the connection, and at most once per few minutes otherwise. A fill batch is not such a change.
- One batch of envelopes causes at most one list refresh; several within a short time are merged.
- Envelope fill: measure where the time goes for about 1,600 messages (headers, previews, waiting), write the numbers into the task row, then remove the largest avoidable part. Previews of rows far from the screen may wait; headers may not.
- A provider failure behind a `503` is logged once with its kind (never address, subject or body), so that the next run can name it.

**First red tests**

- `apps/client/tests/` over the real App: ten fill batches → reminders, scheduled sends and working hours are requested once each, today ten times; a snooze made in the app shows at once; an account added later loads them.
- `apps/client/tests/envelopes.test.ts`: batches in quick succession → one refresh of the list.
- `backend/crates/server-api/tests/envelopes.rs`: a throttled provider → `503` and one log event with the kind and no content.

**Acceptance.** Live: in the first two minutes with a mailbox of about 1,600 messages at most 5 requests to each of the three endpoints. The first screen of rows is not slower than before (P20.05, P20.08 stay green).
**Out of scope.** New endpoints. **Depends on.** P21.17 (same worker files are touched first). **Critical path rules.** sync-send. **Docs to update.** `docs/architecture/client.md`, `docs/architecture/sync.md`.
