# ADR-0031: Gmail — one message is one row, archive is a move out of INBOX, a sent mail has its own Message-ID

- **Status:** Accepted
- **Date:** 2026-12-24
- **Sources:** owner approval 2026-12-24; live run against a real Gmail account 2026-12-24; blueprint §7.5, §8.6;
  extends ADR-0006, corrects the Gmail archive map in [providers](../architecture/providers.md); ADR-0009
- **Invariants:** I-04, I-06, I-07, I-08

## Context

Gmail shows every label as an IMAP folder, so one message has one UID per label. The adapter was built and tested
without a live Gmail account. A run against a real Gmail account (about 1,600 messages) showed four wrong assumptions
(`provider-*` paths are under `backend/crates/`):

- **One row per folder copy.** The stored key starts with folder, UIDVALIDITY and UID (`provider-sync/src/key.rs`), and
  the IMAP adapter reports exactly one location per message (`remote` in `provider-imap/src/adapter.rs`). About 1,600 messages
  became about 3,350 rows. The client's thread view and local search do not merge copies, so one mail appears two or three
  times in a conversation.
- **Archive does nothing.** `UID STORE … -X-GM-LABELS (\Inbox)` in INBOX (`ArchiveTarget::RemoveInboxLabel`) was answered
  `OK`, and the message was still in INBOX three seconds later. The adapter treats
  that `OK` as an applied archive.
- **A moved message loses its identity.** `run_batch` (`provider-sync/src/batch.rs`) keeps only whether a command was
  applied and drops the `new_key` the adapter returns. The next delta deletes the old row and creates another one, so
  undo finds no message. `undoBatch` (`apps/client/src/features/mail/mailActions.ts`) still counts it as undone. This
  affects every IMAP provider, not only Gmail.
- **The sent mail left no Sent copy.** The adapter submits the draft's own bytes, so draft and mail share a Message-ID.

What Gmail did, observed on messages created for the test (single observations, checked 2–8 seconds after each command):

| Step | Result |
|---|---|
| `UID MOVE` INBOX → `\All` | gone from INBOX, not in Trash; same All Mail UID; `COPYUID` returned; star kept |
| `UID COPY` `\All` → INBOX | back in INBOX, All Mail copy kept |
| `UID MOVE` INBOX → `\Trash` | found in Trash only, gone from every other folder |
| `UID MOVE` `\Trash` → INBOX | star and labels came back; the All Mail UID **changed** |
| flag set in INBOX | visible on the All Mail copy |
| draft and submitted mail with the same Message-ID | Sent 0; after the draft was deleted no copy was left in the account |
| draft and submitted mail with different Message-IDs | Sent 1; the draft was deleted cleanly |

## Decision

- **[DECISION] One Gmail message is one row; its folders are its locations.** On a server with `X-GM-EXT-1` the adapter
  groups the copies of one account by `X-GM-MSGID` and emits one message whose `locations` are all folders that hold it.
  The key names one canonical copy: the Drafts copy, else `\All`, else Trash or Spam, else the first of a fixed order
  (INBOX, Sent, other labels by folder ID). The Drafts copy comes first because the send engine tracks a draft by that
  key. Server search reports the same key.
- **[DECISION] A copy that leaves one folder is a location change.** The adapter emits an update without that folder, not
  a deletion. A message is deleted only when no synced folder holds it.
- **[DECISION] Archive is `UID MOVE` INBOX → `\All`; its undo is `UID COPY` `\All` → INBOX.** The target is found by
  special use, never by name; a folder the user chose still wins. The adapter resolves the INBOX copy from its own state,
  else with `UID SEARCH X-GM-MSGID`. A message that is not in INBOX is "already in state", not an error. Without a visible
  `\All` folder or without `MOVE`, archive is unavailable; it is never reported as done.
- **[DECISION] Archive on Gmail never uses `\Deleted` + `EXPUNGE`,** not even as the generic fallback for a server without
  `MOVE`. Its effect depends on an account setting that can include permanent deletion (community sources; not tested
  live). Removing the previous copy of ToWhom's own draft keeps `UID EXPUNGE` of exactly that UID; live, three draft
  versions left one draft and nothing in Trash.
- **[DECISION] A move keeps the row (all IMAP providers).** `new_key` reaches the worker, which rewrites the row's
  provider key and location in the transaction that settles the action, behind the lease fence. On Gmail the adapter
  returns the canonical key after the move; it looks it up again after a return from Trash, because the All Mail UID
  changes. If the new key already belongs to a live row, or the server returned no mapping, nothing is rewritten.
  On Gmail a move by another program keeps the row too, when one delta page names the old and the new key of one `X-GM-MSGID` (P25.04).
- **[DECISION] The UI says "undone" only for messages that were restored or cancelled.** Others are listed as not undone,
  with the folder they are in.
- **[DECISION] A folder that could not be read is not an empty folder.** Its rows survive the snapshot sweep and its
  cursor is reset. A grouped message that was seen in another folder keeps its stored location there: a folder that was not
  read proves nothing about a message. A mailbox list without INBOX is a transient failure. A known folder is deleted only after a second
  `LIST` in the same run also lacks it. If `\All` cannot be read, the whole Gmail run fails as transient, so keys do not
  flip.
- **[DECISION] A draft and the submitted mail carry different Message-IDs (IMAP/SMTP).** The outgoing ID is fixed per send
  operation, before the pre-submission Sent check, and is the same on every retry. The Sent check, the ambiguous-outcome
  lookup, the client-appended Sent copy and the stored keyed hash all use the outgoing ID; the ID itself is never stored
  or logged (I-06). `In-Reply-To` and `References` are unchanged. **[PROPOSED]** Derive it from the operation ID, so the
  check and the submission compute the same value without storing it. JMAP submits the draft object itself and keeps its
  ID.
- **[DECISION] The draft goes only after a Sent copy is confirmed.** If the copy is not visible yet, the draft stays, and
  its removal is tried again when the send is reconciled. An unknown outcome is still never submitted again.

## Alternatives

- **Hide duplicates in the client.** Rejected: downloads, actions and undo still work on copies, and size plus time is not
  an identity.
- **Sync only `\All`, Trash and Spam and derive folders from `X-GM-LABELS`.** Deferred, not rejected: it is the least
  traffic, and one live label change did raise the message's MODSEQ in `\All`. Decide after grouping is measured.
- **Keep one row per copy and let undo search for the message.** Rejected: snooze, corrections and classification stay
  attached to a row that disappears.
- **Append the Sent copy ourselves on Gmail with the shared ID.** Rejected: with separate IDs Gmail files the copy itself;
  a client append could leave two.
- **Delete the draft before the submission.** Rejected: a failed submission would lose the only copy.

## Consequences

- No schema migration. A new worker process takes a snapshot, and its sweep removes the extra rows. State attached only
  to a removed copy (snooze, correction, classification, cached body) is lost, and each removal emits
  `message.deleted`. An installation with data to keep must re-point that state first. The live test database was
  disposable.
- Expected result for the test account: one row per message (about 1,600) [TARGET], and fewer envelope downloads.
- A send recorded before the change stays reconcilable: its stored hash matches the ID it was submitted with.
- Undo has one target folder. Archive keeps the other labels, so nothing else needs restoring. The undo of a move to a label
  also takes that label away, with `UID MOVE` from the label to `\All` (P22.33).
- Not measured live: archive with a user label, trashing a message that is only in `\All`, a permanent `NO` on a
  folder, and grouping cost on very large mailboxes. Those Gmail cases belong to the live acceptance run (P23.02).
- When the tasks land, update [providers](../architecture/providers.md) (archive map, identity, submission),
  [sync](../architecture/sync.md) (undo, reconciliation) and `.claude/rules/sync-send.md` (identity).

## Enforcement

The first five rows are tests to be added, red first; those of P20.04 and P20.09 to P20.12 exist.

| Rule | Test | Task |
|---|---|---|
| Archive = `UID MOVE` INBOX → `\All`; no label store, `\Deleted` or `EXPUNGE`; honest undo count | `provider-imap/tests/mutations.rs` (its `archive_map_and_gmail_archive` expects the refuted command and changes for that reason), `apps/client/tests/mail-actions.test.ts` | P20.09 |
| A moved message keeps its row; undo reaches the provider before and after the next delta | `backend/bin/worker/tests/wiring.rs`, `provider-imap/tests/stalwart_contract.rs` | P20.10 |
| Four copies → one message with four locations; leaving INBOX is an update; one hit in thread and search | `provider-imap/tests/gmail_dedupe.rs`, `gmail_search.rs`, `provider-sync/tests/pg_store.rs`, `backend/bin/worker/tests/wiring.rs`, `apps/client/tests/outbox.test.ts` | P20.11 |
| One refused open or one incomplete `LIST` deletes nothing | `provider-sync/tests/chaos.rs`, `provider-sync/tests/pg_store.rs`, `provider-imap/tests/scripted.rs`, `backend/bin/worker/tests/wiring.rs` | P20.12 |
| Draft ID ≠ outgoing ID; same outgoing ID on retry; Sent 1, Drafts 0 | `provider-imap/tests/submit_sent_copy.rs`, `backend/bin/worker/tests/wiring.rs` | P20.04 |
| No automatic duplicate send (exists, stays unchanged) | `property_no_automatic_duplicate_send` in `provider-sync/tests/send.rs` | — |

P21.02 connects the mail actions to the shipped app only after P20.09, P20.10 and P20.11: before P20.11, undo of an
archived Gmail message fails once a sync has run.
