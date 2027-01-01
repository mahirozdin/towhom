# ADR-0032: Envelopes arrive in two steps, and the user's work never waits for background sync

- **Status:** Accepted — amends ADR-0028 (bounded fetch, "once per message", filling after a run); amended 2026-12-29 for filters (below)
- **Date:** 2026-12-24
- **Sources:** owner approval 2026-12-24; live run against a real Gmail account 2026-12-24; ADR-0005, ADR-0006,
  ADR-0007, [ADR-0028](0028-message-envelopes-transient-fetch.md)
- **Invariants:** I-03, I-06, I-07, I-08, I-11, I-16

## Context

A run against a real Gmail account (about 1,600 messages) measured (`provider-*` paths are under `backend/crates/`):

- 50 envelopes took 24.8 seconds. `message_envelopes` (`backend/crates/service/src/envelopes.rs`) reads them one by one,
  and `fetch_raw` (`provider-imap/src/fetch.rs`) sends an `EXAMINE` and a whole-message `UID FETCH` for each: 100
  commands for 50 subjects.
- A client run took about 100 seconds, because it fills up to 4 × 50 envelopes before it ends.
- A mail left 1 minute 44 seconds after Send was pressed. The share of each wait below was not measured.
- Gmail reported throttling when the account connected. ToWhom reads whole messages, once per folder copy
  ([ADR-0031](0031-gmail-one-message-one-row.md)); that this caused it is likely, not proven.

User work waits in two queues:

- **Client** (`apps/client/src/sync/runtime.ts`): `runOnce` ends with the envelope fill, `kick()` during a run only asks
  for another run, and `onChange` fires after the last one. A Send or an archive waits for the fill, and synced rows stay
  invisible meanwhile.
- **Worker** (`backend/bin/worker/src/account.rs`, `cycle`): delta, classification, Sent reconciliation, actions,
  backfill, sends, in that order. A failed delta returns before actions and sends, so a failing sync also blocks sending.
  Between cycles nothing wakes the worker for a due send; it waits for a mail notice or up to 30 seconds.

## Decision

### Envelopes in two steps

- **[DECISION] Step 1, headers in one batch.** For up to 50 messages the backend groups by folder and reads each folder
  with one `EXAMINE` and one `UID FETCH` of the address, `Subject` and `Date` header fields with `BODY.PEEK`. Fifty
  messages of one folder cost at most 3 IMAP commands. The client seals the result and shows it at once.
- **[DECISION] Step 2, snippet and attachment descriptors.** The client asks for them afterwards, visible rows first, then
  newest first. The bounded transient fetch of ADR-0028 (whole message up to 4 MiB, else headers) applies here only.
- **[DECISION] The client stores which step a message has.** "Headers only, preview pending" differs from "no preview
  available" (larger than 4 MiB) and from "missing". A pending preview is asked for again; an unknown attachment state is
  never shown as "no attachments". Step 2 re-indexes the message for search and the attachment explorer.
- **[DECISION] The rest of ADR-0028 stands for both steps:** nothing stored, queued, logged or cached on the backend
  (I-06), same grants and agent scope, unreadable messages in `missing`, a provider failure fails the request.
- **[DECISION]** The request names the step it wants (`EnvelopeRequest.parts`: `headers` or `preview`, P20.08); without
  that field the answer is today's full envelope, so the contract change is additive (I-16).
- The provider trait gets a bulk header read whose default reads one message at a time, so JMAP keeps working until it
  has its own bulk call.

**Amendment 2026-12-29 for filters** ([ADR-0037](0037-user-folders-and-filters.md)). The filter fields of the first version need nothing new. Two changes come later:

- **[DECISION] With the field "Newsletter" (P27)** step 1 also reads `List-Id` and `List-Unsubscribe` and answers only whether the message is list mail and its list
  identifier. As with the rest, nothing is stored on the backend. A message whose envelope is older than the field is unknown, never "no newsletter".
- **[DESIGN] Filling order (P25):** visible rows, then senders in the filters of pinned folders, then newest first. The middle step stays only if a live measurement shows a gain.
  **Not built (P25.06, 2026-12-30):** the measurement needs a real mailbox, and `live.sh` is started by a person only. Without a measured gain the app fills visible rows, then newest first.
  The middle step is open until MV-15 of [TODO](../../TODO.md) is run: a gain builds it, no gain strikes it here.

### User work first

- **[DECISION] A user action or a due send never waits for background work.** User work is a mail action, a draft save, a
  send and opening a message. Background work is listing, delta, envelope and preview filling, backfill and
  classification.
- **Client:** filling runs in its own single-flight lane that no run awaits. `onChange` fires after the metadata sync and
  after every envelope answer. A queued action and the end of the undo delay start the outbox at once.
- **Worker:** actions and due sends run before the delta and again after each delta page. A provider error in the delta
  does not skip them. A due send or a new action wakes an idle worker within 2 seconds [TARGET].
- **Slices:** background work yields between provider commands, and one command covers at most 500 messages [TARGET].
  User work can wait for the command that is already running, not for the run. Throttling pauses background work first;
  user work follows the provider's retry delay.
- **Order that does not change:** actions stay in per-account order; the draft exists at the provider before its send;
  the pre-submission Sent check runs before every submission; Sent reconciliation follows the delta. A running SMTP
  submission is never cut to make room: that would create an unknown outcome.
- **One lease and one fence** still cover all work of an account (ADR-0007). User work stops when the lease is lost.

## Alternatives

- **Store subjects and senders on the backend.** Rejected again, for the reason in ADR-0028: content-derived personal data
  in the database and every backup.
- **Batch whole messages.** Rejected: fewer commands but the same traffic, and one long command blocks opening a mail.
- **Headers only, preview on open.** Rejected: the list and local search would lose snippets and attachment marks.
- **Only reorder the worker, or only fix the client.** Rejected: the two waits add up.
- **A second IMAP connection for user work.** Deferred: it uses more of Gmail's limited simultaneous connections and
  needs its own amendment of ADR-0007. Reconsider if the targets below are missed.

## Consequences

- Targets, none measured: 50 headers ≤ 2 s [TARGET]; first 50 subjects of a new account ≤ 15 s [TARGET]; opening a mail
  during a fill ≤ 1.5 s [TARGET]; an archive reaches the provider ≤ 5 s [TARGET].
- A message costs two reads instead of one, and a full fill uses six requests per 50 messages against the quota (P20.08:
  one for the headers, five for previews of 10, so the headers of new mail never wait for 50 whole-message reads). Since
  P23.17 they do not wait for the 10 either: on Gmail such a request took 3 to 16 s, so new mail asks for its headers beside it.
  Step 2 moves
  the same bytes as before; one row per Gmail message (ADR-0031) lowers them. Step 2 must be paced.
- A row can show sender and subject for a while without a snippet or attachment mark. The UI must not present that as an
  error or as "no attachments".
- Today the first listing of all folders is one adapter call (`take_snapshot`), made before the first page exists.
  Running user work "after each page" does not reach inside it: P20.06 and P20.07 must also yield between its commands,
  or that case still waits.
- The undo delay stays a deliberate wait. The client waits 10 seconds by default and the server's send engine another 10;
  whether both are needed is a separate decision for P20.06.
- When the tasks land, update [sync](../architecture/sync.md) (message envelopes, worker cycle) and
  [REST](../api/rest.md).

## Enforcement

The P20.05 row exists; the others are tests to be added, red first.

| Rule | Test | Task |
|---|---|---|
| With an envelope request that never answers, rows are visible and a queued send leaves | `apps/client/tests/sync-runtime.test.ts` | P20.05 |
| `changes` fails and a due send exists → it is submitted once; user work is called before the delta; an idle worker wakes | `backend/bin/worker/tests/wiring.rs` | P20.06 |
| No `UID FETCH` asks for more than 500 messages; a listing longer than the lease finishes in one attempt | `provider-imap/tests/delta_idle.rs`, `backend/bin/worker/tests/wiring.rs` | P20.07 |
| 50 headers of one folder ≤ 3 commands; an unreadable message only appears in `missing`; canary scan for I-06 | `provider-imap/tests/scripted.rs`, `backend/crates/server-api/tests/envelopes.rs` | P20.08 |
| The preview arrives in the second step and is searchable; pending is not "none" | `apps/client/tests/envelopes.test.ts` | P20.08 |

`contracts:check` (I-16) and `apps/client/tests/network-boundary.test.ts` (I-03) already run and cover the changed call.
The reordering weakens none of the existing send-chain tests in `wiring.rs`.
