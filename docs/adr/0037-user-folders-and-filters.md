# ADR-0037: A folder is a definition plus a filter that lives in ToWhom

- **Status:** Accepted
- **Date:** 2026-12-29
- **Sources:** owner decisions 2026-12-29 (KR46–KR51, [decisions](../reference/decisions.md#owner-decisions-after-the-blueprint)); blueprint §1.3,
  §4.1, §4.4; ADR-0005, ADR-0008, ADR-0010, ADR-0011, ADR-0019, ADR-0028, ADR-0030, ADR-0032
- **Invariants:** I-01, I-02, I-05, I-06, I-07, I-08, I-09, I-11, I-14, I-16, I-17

## Context

- The owner wants own folders, filters with "and" and "or", a start list that holds only what was not sorted away, and one
  gesture that moves a message and, if wanted, everything from its sender. It must work for every account and without a decision model.
- Today a user can create neither a folder nor a filter. A custom box needs a model (`semantic` is required in
  [`box-definition.v1`](../../contracts/box-schema/box-definition.v1.schema.json)), and no model is selected (ADR-0030).
- **The server does not know the sender or the subject of a message.** Production writes neither (ADR-0028 rejects storing them); the
  client has both in its sealed envelopes.
- A provider folder belongs to one account; the owner's folder covers all of them.

## Decision

What the user sees, the scenarios and the texts: [folders](../product/folders.md). This record owns where things live and why.

### What a folder is

- **[DECISION] A folder is a name plus an optional filter, and it is a view of ToWhom.** It covers every active mailbox of the user in
  the organization. Creating, filling, editing or deleting it sends no command to a provider (I-07). It needs no `classification` flag.
- **[DECISION] A filter is not classification.** The user writes every condition. A filter gives a message no importance, category or
  score, writes nothing to the decision tables and lives outside `decision-engine` (I-05). It never sends, deletes, archives or moves
  mail at the provider (I-08).
- **[DECISION] There is no order between folders.** A message shows in every folder whose filter it matches.

### What is stored, and where

| Data | Where | Protection |
|---|---|---|
| Folder: name, icon and colour, filter, paused since, position, pin position, notification switch, `revision` | Server, `user_folders` | Name and filter field-encrypted, because they hold addresses and words of the user |
| Placement: the one place a user gave a message | Server, `folder_placements`, one row per user and message; the value is a folder or Primary | IDs only |
| History: the operations, in order | Server, `folder_operations` | Payload field-encrypted: it holds sender addresses |
| Repeats of a plain setting | Server, `folder_requests`, one row per user and idempotency key | Two hashes, no content |
| Membership: which message matches which filter | Client only, computed | Stays on the device; the definition is sealed there like other content |

- All four server tables carry `organization_id` and `user_id`, with RLS and an explicit owner check (I-09). In a shared mailbox a folder
  stays personal: no other member sees it or its effect.
- A placement belongs to its message row. It stays through a move made by ToWhom, and through every move on Gmail (ADR-0031), because the row stays. A message
  that is gone keeps its row with `deleted_at` set; its placement then counts nowhere and is removed later. A mailbox takes its placements with it.
- The tables are part of the user's export (`folder_requests` holds nothing to export) and of account deletion.
- **[DESIGN]** The client makes the ID of a new folder (a UUID), so an offline device can already name it in the next operation. An ID is unique per user, not
  globally: an ID that somebody else uses is neither refused nor told.
- A filter holds what the user typed. That is not the sender of a message, so ADR-0028 stands: the server still stores no sender or
  subject of any mail.

### Where membership is computed

- **[DECISION] The client computes membership (option A).** The server stores the definition; every device applies it to its own copy of
  the envelopes. Same definition and same mail give the same result. No model runs, so I-02 stands.
- **[DECISION] What is not known yet does not match.** A message without its envelope is in no folder by filter, also not through a missing
  "Except" value. It stays in Primary: the price is a message that changes its place after a moment, never a hidden one.
- **[DECISION] Six measures belong to option A.** The first five ship with the first folder; the sixth is tried live and dropped if it gains nothing.
  1. The folder list walks the `(folder, message)` index newest first and stops at the page size. No `id IN (…)`, no `EXISTS`.
  2. A scan works in chunks of 500 and gives the store free after each one (`setTimeout(0)`).
  3. The screen says what was scanned; an unfinished count reads "at least", and a folder without a hit yet reads "still scanning".
  4. Fifty envelopes are written in one transaction with one clean-up; counts are read at most every 2 s during a fill.
  5. The app asks the browser for persistent storage; on a public computer it says that folders are scanned again in this session.
  6. The senders in the filters of pinned folders are fetched first, through the existing search endpoint.

**Measured on 2026-12-29:** 100,000 synthetic messages in two accounts, the client's store code with trial membership tables, SQLite on
OPFS, HeadlessChrome 156 on a Xeon W-2295 development machine, no painting. "Slowed" is the same process at about a quarter of its speed; it is no phone.

| What | p95 | Slowed, p95 |
|---|---:|---:|
| Primary, first page (70 % / 99 % of the mail in pinned folders) | 6.7 / 11.4 ms | 36 / 54 ms |
| Folder of 50,000 messages, index walk (measure 1) | 6.7 ms | 35 ms |
| The same folder with `id IN (…)` | 125 ms | 586 ms |
| List request while 100,000 envelopes are scanned, with measure 2 / without | 24 ms / 2,992 ms | 101 ms / 14,849 ms |

**The price is a new device.** Its folders fill as the envelopes arrive. Estimated, not measured, for one account: 2–5 minutes at 5,000
messages, 8–20 at 20,000, 43–105 at 100,000. A public computer pays it at every sign-in. Real phones, Safari and Firefox: NOT RUN.

### Placement and operations

- **[DECISION] One placement per user and message.** Where a user put a message, only there it is; a filter never pulls it back. Without a
  placement the filters decide.
- **[DECISION] Everything is built from three changes**, sent as one operation, never as a whole new definition:

  | Change | Meaning |
  |---|---|
  | **Place** (messages, place) | Writes the placement. The place is a folder or Primary |
  | **Add** (folder, sender) | The address or domain joins the sender list of the filter, as one more "or", and the same value leaves "Except". It never goes into a card |
  | **Close** (folder, sender) | The value leaves the sender list; for a domain, every address and subdomain under it too. If something left in the filter can still match the sender, the value joins "Except". The inside of a card is never changed: removing its only sender would open it to everybody |

- **Earlier mail placed by hand.** When a sender is closed with earlier mail included, the operation also removes the placements of that sender's messages in
  the source folder, and in no other. The server does not know the senders, so the client names these messages. What a device has not scanned yet it cannot
  name; such a message stays where the user put it.
- **Creating and deleting a folder, saving the filter editor and pausing** are operations of the same history. Name, icon, order, the pin button and the
  notification switch are plain settings: the last write wins and they are not in the history.
- **[DECISION] Within one folder an exact address beats its domain:** an address in the sender list is in although "Except" names the domain.
- **[DECISION] A permanent move is one transaction:** Place, Add on the target, Close on the folder it came from and on no other, and the pin if
  chosen in the same panel. The server applies the changes of a user one after the other to the current state. No half result exists.
- **[DESIGN] The pin inside an operation never refuses it.** If another device took the eighth place meanwhile, the move counts, the folder stays unpinned and the
  answer says so. A lost place above Primary is no reason to send a message and its filter back.
- **[DECISION] Dates belong to a condition, not to a folder.** "Only new mail" gives the new entry a start and the closed one an end at the
  same moment T, compared with `received_at`: from T on, and before T. T is the moment of the move; the server replaces a time in its future by its own.
- **Repeats and conflicts.** Every operation has an idempotency key. Different entries added on two devices both stay. For one message the
  placement that reached the server last wins. The filter editor saves with `If-Match`; a stale `revision` gets `409`. An operation on a
  deleted folder is refused as a whole.
- **[DESIGN] A message that is gone does not stop the others.** Messages that were deleted, or that the user can no longer read, are skipped and listed in the
  answer, without a reason, so nobody learns whether a foreign message exists. Only an operation with nothing left to do is refused.
- **[DESIGN] A filter saved offline is a change, not a copy.** The queue keeps what the user started from. If the server moved on, the client merges by entry
  and sends again; a real conflict waits for the user's answer and is never dropped.
- **Offline** the client applies an operation at once, keeps it in a queue of its own and takes it back if the server refuses.
  The provider action queue is not used.

### Undo

- **[DECISION] The state is the start plus every operation that was not undone, applied in order.** Undo takes one operation out of that
  list, whatever came after it. An implementation may do it another way if the result is the same. It never goes back to an old `revision`, which
  would erase later changes.
- One gesture is one operation: the undo of a permanent move returns the message, the earlier mail, both filters and the pin set with it. Undoing twice changes nothing more.
  Only a gesture over more messages than one operation may hold becomes several; its Undo takes all of them back.
- An entry the user edited in the filter editor is the user's new entry; undoing the first operation keeps it.
- **[PROPOSED]** The history keeps 90 days, configurable. Older operations become part of the start and can no longer be undone.

### Primary, pins and limits

- **[DECISION] Primary** = in the provider inbox **and** (placed in Primary **or** (without a placement **and** matching no pinned folder)). The
  Screener and a live snooze take mail out of it as they do for All Inbox. List and count come from the same query.
- **[DECISION] Primary is the start view on every server.** This amends [ADR-0030](0030-start-view-without-decision-model.md) and deviates from blueprint
  §1.3 and §4.1 (Important as default landing view). Important stays a view where a model exists; All Inbox stays everywhere.
- **[DECISION] Spam and Trash are in no folder,** by filter or by hand. Mail that is only in Sent or Drafts is in none either.
- **[DECISION] At most 8 pinned folders per user,** enforced by the server also when two devices pin at once.
- **[PROPOSED]** 200 folders per user, 80 characters per name, 500 senders, 16 cards, 8 rows per card, 50 values per row and 64 KiB per filter.
  The numbers live in the contract. A folder is not a custom box and does not count against a plan's box limit.
- **Agents.** Folder endpoints accept the user's own session only. No agent scope, MCP tool or webhook names a folder or a placement,
  because the server cannot answer what is in one.

### Contract

- **[DECISION] `folder-definition.v1` is a contract of its own** under `contracts/`, with separate parts for senders, cards and "Except", and with a file
  of examples (definition, message, expected result) made from the [scenarios](../product/folders.md#scenarios). The client and the server run the same
  file. A field a client does not know counts as unknown: it keeps the definition whole and turns editing off.

### Option B: the server computes membership

Option B is not built. A worker would read the headers of new mail once and store only (user, folder, message). It is possible without breaking I-06 or
ADR-0028; a changed filter would read the headers again. The contract and its examples are the same, so changing over moves no user data.
**The owner is asked** when one of these happens. The left column is the goal of option A; the numbers are **[PROPOSED]**, p95, on a store of
100,000 messages and a mid-range Android phone, with the measures above in place.

| What | Option A stays | The owner is asked about option B |
|---|---|---|
| A wish A cannot serve: folder notifications with the app closed, agents reading folders, complete folders on a public computer | — | At once, without a measurement |
| All 20,000 messages of an account on a new device | ≤ 10 min | > 20 min |
| The last 90 days on a new device | ≤ 60 s | > 3 min |
| First page of the pinned folders on a new device | ≤ 30 s | > 2 min |
| First page of Primary or a folder | ≤ 50 ms | > 100 ms |
| A list request during a scan | ≤ 100 ms | > 250 ms |
| Testing one filter again on 100,000 messages, in the background | ≤ 20 s | > 60 s |
| All counts | ≤ 300 ms, or counted step by step | > 300 ms although counted step by step |
| Sessions that open with an empty store (opt-in measurement, accounts over 5,000 messages) | ≤ 5 % | > 15 % |

Between the two columns the finding is written down and A stays.

## Alternatives

- **Real folders or labels at the provider** — rejected: one account each, thousands of moves for one filter and again for its undo, a conflict
  with I-07, and in a shared mailbox one person's filter would move everybody's mail. An optional copy to the provider would be a later decision.
- **Reuse `smart_boxes`** — rejected: a semantic label is required, every edit starts a scoring job, the preview stops at 2,000 messages, and names and
  definitions are not encrypted.
- **Every message in one folder, the first match wins** — rejected: reordering the list would move mail, and order is what users of other
  products report as confusing.
- **Store senders and subjects on the server** — rejected again for the reason in ADR-0028 and ADR-0032.
- **In and out marks per folder instead of one placement** — rejected: a message moved from A to B would stay in C, and one moved to Primary would
  be pulled away again by the next pinned folder.
- **No placement when the new filter matches anyway** — rejected: a message moved to an unpinned folder would stay in Primary, and with "only new mail" it
  would not be in the folder at all.
- **Undo by restoring the definition before the operation** — rejected: it also erases what another device added since.
- **The client copies its membership to the server** — not now: personal data derived from content; it needs its own ADR.

## Consequences

- **Folders are not visible at the provider** or in another mail program. The screen that creates a folder says so.
- **Agents, REST and MCP cannot read membership** or folder counts.
- **Filters run only while the app is open.** Mail that came meanwhile is sorted after the start. No folder notification exists with the app closed; ADR-0030
  already has that gap for all new mail.
- Two devices can differ for a while when one of them lacks envelopes. "Has attachment" is known last, because it needs the second envelope step.
- **A move in another mail program can lose a placement.** On an IMAP account without Gmail's message ID such a move gives a new row
  ([sync](../architecture/sync.md)), as does a move of ToWhom for which the server names no new key. The filters then decide again; on Gmail nothing is lost.
- A message cannot be put into two folders by hand. Later replies do not follow a message that was moved; the list is per message.
- A sender address can be forged, so a filter is no trust decision; this is one reason why Spam never enters a folder.
- When the tasks land, update [data model](../architecture/data-model.md), [sync](../architecture/sync.md), [client](../architecture/client.md),
  [REST](../api/rest.md) and [privacy](../security/privacy-compliance.md).

## Enforcement

All rows are tests to be added, red first; none exists yet. E09 and E17 are extended ([acceptance matrix](../quality/acceptance-matrix.md)).

| Rule | Test | Phase |
|---|---|---|
| Every scenario gives the same result on both sides; unknown never matches, also under "Except" | Example file of `folder-definition.v1`, run by `backend/crates/domain/tests/folder_definition.rs` and `apps/client/tests/folder-filter.test.ts` | P25 |
| Limits, unknown keys and accounts without a grant are refused | `backend/crates/domain/tests/folder_definition.rs` | P25 |
| Another user, also in the same mailbox, and another tenant get `404`; no agent scope reaches a folder (E17) | `backend/crates/server-api/tests/user_folders.rs` | P25 |
| Name, filter and history are not readable in the database; export has them, account deletion removes them | `backend/crates/service/tests/user_folders_privacy.rs` | P25 |
| The ninth pin is refused, also from two devices at once; a stale `revision` gets `409`; the same key twice is one operation | `backend/crates/service/tests/user_folders.rs` | P25 |
| A permanent move is whole or absent; undo after later operations, in any order, gives the state without it | `backend/crates/service/tests/folder_operations.rs` | P25 |
| No folder operation sends a provider command or writes a decision (E09, I-05, I-07) | `backend/crates/service/tests/folder_operations.rs`; `arch:check` ARCH-DECISION | P25 |
| A list request is answered during a scan; a scan that was cut ends after a restart; a partial count says "at least" | `apps/client/tests/folder-scan.test.ts` | P25 |
| First page of Primary and of a 50,000-message folder at 100,000 messages within the list budget | `list` gate of the [client benchmark](../benchmarks/client-perf.md) | P25, P26 |
| Primary and its count agree; an unpinned folder keeps filtered mail in Primary and takes out a placed message; start view on both kinds of server | `apps/client/tests/primary-view.test.ts`, `apps/client/tests/app-primary.test.tsx` | P26 |
| Move, question and undo by keyboard and on a phone, without dragging; an offline move that is refused returns the message | `apps/client/tests/app-move-question.test.tsx`, `apps/client/e2e/folders.spec.ts` | P26 |
