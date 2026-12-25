# Live run against a real Gmail account, 2026-12-24

> Last updated: 2026-12-24 — live MVP round (P20–P23 planning)
> Source: live run on `main` b7cbe69, production compose and web client · Owner of: the evidence of this run — what worked, defects L1…L20 with their owning tasks, the Gmail behaviour proven live, what was not run, and the privacy rules of live runs

This was the first end-to-end run of the shipped web client and the production backend against a real Gmail account.
**Result: the mail engine works; the product is not ready for daily use.** The defects are open until their task in
[TODO.md](../../TODO.md) closes them. This is a record of one run, not a pass of [E01 or E02](acceptance-matrix.md).

Most timings are single observations, not percentiles. No number here is a benchmark. Code references are to `b7cbe69`.

## Setup

| Item | Value |
|---|---|
| Backend | [Production compose](../../infra/compose/compose.yaml) on the development host, loopback only, plus the [test identity provider](../../infra/compose/e2e/idp.mjs). No mail double: `towhom-api --real-providers` and the worker reached Gmail |
| Client | Web client in Chromium at 1440×900 and 390×844, light and dark |
| Account | A real Gmail account (about 1,600 messages), connected through onboarding with an app password |
| Peer | A second mailbox under the owner's control, used only to receive test mail and to reply |
| Evidence | Screenshots, browser request log, PostgreSQL row counts, direct IMAP queries on tagged messages. Raw material holds private mail and stays outside the repository |

## What worked

| Behaviour | Result |
|---|---|
| Gmail connection steps | Correct route and clear app-password instructions |
| First sync on the server | All folders on the server 42 s after connecting. The record does not say whether every message was listed by then |
| Opening a message | 0.85 s |
| Content on the first opening | Turkish characters, emoji, the ₺ sign, HTML table and list correct |
| Sync leaves the mailbox alone | Reading and syncing did not set `\Seen` |
| Reply | Conversation headers (`In-Reply-To`) and the Turkish subject correct |
| Sent mail | Delivered with intact content; SPF, DKIM and DMARC passed |
| Replacing a draft | `APPEND` + `UID EXPUNGE` is clean: after three versions Drafts 1, Trash 0, All Mail 1 |
| Memory in use | api 7 MB, worker 6 MB, PostgreSQL 102 MB |

## Defects

"Cause" is given only where the code confirms it. P22 is the visual design phase.

| # | Seen live | Cause or evidence | Task |
|---|---|---|---|
| L1 | Reloading the page signs the user out | The session starts as `null` and lives only in memory (`apps/client/src/app/App.tsx:177`) | P20.03 |
| L2 | "Your mailbox is connected" stands beside "No active mailbox yet". The mailbox did not appear in over 60 s; switching the section showed it | After a run, `onChange` fires only once the envelope fill has ended (`apps/client/src/sync/runtime.ts:198`). Link to this symptom inferred, not measured | P20.05 |
| L3 | The account says "Connecting" forever and onboarding stays at "Your server is signing in to the mailbox…" although mail has arrived | No sync code writes `connection_state`; the one production update sets it back to `pending` (`backend/crates/service/src/mailbox_oauth.rs:510`) | P20.13 |
| L4 | About 1,600 messages became about 3,350 rows; one message shows two or three times in its conversation | The stored key contains folder and UID, so each Gmail label gives a row (`backend/crates/provider-sync/src/key.rs:22-25`) | P20.11 |
| L5 | The start screen "Important" is empty, nearly all inbox mail sits under "Needs review", and rows say "Not classified yet" | No decision model is available | P21.11 |
| L6 | Saving an attachment fails: "This file is not available from the server right now." | The app does not pass `attachmentFiles` to the workspace (`apps/client/src/features/mail/SignedInMail.tsx:61-70`) | P21.04 |
| L7 | An HTML mail opens as plain text the second time; its table falls apart | Only simplified text is cached (`apps/client/src/store/mailbox.ts:136-138,150-151`) | P21.08 |
| L8 | The sent mail has no copy in Gmail's Sent, the draft stays, and the app says "Queued" for more than 10 minutes. The mail had left 1 min 44 s after Send | Draft and submitted mail carry the same `Message-ID` ([proof](#sent-copy-and-message-id)). The draft is removed only after a Sent copy is found (`backend/crates/provider-imap/src/adapter.rs:1165-1192`) | P20.04; outcome shown: P21.06 |
| L8b | The envelope fill takes 24.8 s for 50 messages, about 100 s for a run; sending and the screen refresh wait behind it | Messages are read one by one, each with its own `EXAMINE` (`backend/crates/service/src/envelopes.rs:226`, `backend/crates/provider-imap/src/fetch.rs:58`). In the worker, actions and sends come after the delta (`backend/bin/worker/src/account.rs:414-440`) | P20.05, P20.06, P20.08 |
| L9 | The composer does not close after sending; it stays at "Queued to send" | `apps/client/src/features/mail/Composer.tsx:480` | P21.06 |
| L10 | Opening a message does not mark it read; Gmail has no `\Seen` | Mark-on-open needs `actions`, which the app does not pass (`apps/client/src/features/mail/MailWorkspace.tsx:532`) | P21.02 |
| L11 | The Gmail archive command is answered `OK`, but the message stays in INBOX | `UID STORE -X-GM-LABELS (\Inbox)` (`backend/crates/provider-imap/src/mutate.rs:391-403`); see [archive](#archive-trash-and-labels) | P20.09; undo after a sync: P20.10 |
| L12 | No archive, delete, move, star, read/unread, search or shortcuts | The features exist but are not passed to the workspace (`SignedInMail.tsx:61-70`) | P21.02, P21.03, P21.10; gate test P21.01 |
| L13 | Raw folder names ("[Gmail]/…" with "Provider folder"); the account is called "gmail" | Seen on screen | P21.12 |
| L14 | A list row has no date and shows the sender as raw `"Name" <address>` | The row prints the envelope's sender as is and has no date (`apps/client/src/features/mail/InboxRow.tsx:34,49`) | P22 |
| L15 | Sign-in, onboarding, composer and settings have no styling; mail sits in the middle of the page, approvals and devices below it | One page stacks all of them (`apps/client/src/features/signin/SignedInView.tsx:46-64`) | P22 |
| L16 | On a phone width the mail area is below large headings, and the message field is a 180 px box | Seen at 390×844 | P22 |
| L17 | The browser console shows 404/503 answers for reminders (before a mailbox exists) and for `byok-keys` | The api never configures BYOK (no `with_byok` call in `backend/bin/api`) | P21.11 (BYOK); P23.03 (reminders) |
| L18 | New mail reached Gmail within 14 s and the server 34 s after sending, but was not on screen after more than 103 s | The client polls every 30 s (`apps/client/src/app/mailRuntimes.ts:89`); nothing calls the live socket opener (`apps/client/src/sync/network.ts:150`). The refresh also waits as in L8b | P20.05, P21.09 |
| L19 | Gmail reported `THROTTLED` on the connection | The client's envelope fill downloads every message, and each copy of it, in full up to a size limit. Likely cause, not isolated | P20.08; fewer copies: P20.11 |
| L20 | Outgoing mail has no display name; `From` is the bare address | `From` is composed from the account address (`backend/crates/service/src/drafts.rs:434`) | P21.07 |

Correction to L8: the first reading was that the mail had not left for minutes. The peer's headers show it was accepted
1 min 44 s after Send. The fault is the missing Sent copy and the wrong status, plus the wait.

P20.01, P20.02, P20.07 and P20.12 come from reading the code after this run. They were not observed live.

## Gmail behaviour proven live

Direct IMAP commands on tagged messages only. Each behaviour was tried once or twice, with a wait of 2 to 8 s before
reading the result.

### Sent copy and Message-ID

| Case | After sending | After removing the draft |
|---|---|---|
| Draft and mail share one `Message-ID` | Sent 0; the draft stays | No trace of the mail in the sender's account |
| Draft and mail have different `Message-ID`s | Sent 1; the draft stays until removed | Sent 1; the draft is gone |

So with a shared id, removing the draft would destroy the sender's only copy. P20.04 separates the ids. The check that
prevents a second send after an ambiguous submission must follow the submitted id.

### Archive, trash and labels

| Action | Observed |
|---|---|
| `UID STORE -X-GM-LABELS (\Inbox)` from INBOX | Answered `OK`; the message stays in INBOX |
| `UID MOVE` INBOX → `\All` | Archives. The All Mail UID does not change, the star stays, `COPYUID` is returned, nothing goes to Trash |
| `UID COPY` `\All` → INBOX | Undoes the archive; the All Mail UID still does not change |
| `UID MOVE` INBOX → `\Trash` | The message leaves every other folder; one copy remains, in Trash |
| `UID MOVE` `\Trash` → INBOX | Star and labels come back; the All Mail UID **changes** |
| Setting `\Flagged` in INBOX | Visible in every folder that holds the message |
| Changing a label | Raises `MODSEQ` in All Mail |

Consequences for P20.09–P20.11: archive is a move to `\All`, never a label store. An All Mail UID is a stable key only
until the message goes to Trash. Syncing only All Mail, Trash and Junk and reading labels from there is possible;
it is an option, not the decision.

Limits: `\Seen` was not tested separately from `\Flagged`; no user-created label was set for the Trash round trip; the
move to Trash was started from INBOX only.

## Not run

| Check | Status |
|---|---|
| Wrong password on the real account | **NOT RUN**: Google could lock the account. Runs on the local Stalwart only (P20.13, P23.02) |
| Archive, delete, move, star and undo through the ToWhom UI | **NOT RUN**: not wired (L12). Only the IMAP commands were tested |
| Search, saved drafts view, notifications | **NOT RUN**: not wired |
| Desktop (Electron), Android, iOS; Firefox and WebKit | **NOT RUN**: Chromium only. Web and desktop are in P23.02 |
| Tens of thousands of messages | **NOT RUN**: the account is small. Behaviour of a long first listing (P20.07) is known from code only |
| Broken connection, Gmail's temporary `NO` answers | **NOT RUN**: must not be provoked on a live account; use a scripted server (P20.12) |
| Other providers | **NOT RUN**: Gmail only |

## Privacy rules of live runs

These bind every later live run, including the kit of P23.01 and the acceptance run of P23.02.

1. **Consent.** Only accounts whose owner agreed, and only for the agreed run. Test mail goes only between them.
2. **Only our own messages.** A script may change a message only if its decoded subject starts with `[ToWhom test]`.
   It checks the subject again right before each command. No bulk command on unchecked UIDs, no plain `EXPUNGE`.
3. **Credentials.** They are read from the git-ignored `.env.live` and never printed, logged or committed. A live script
   refuses to run without the file.
4. **No mail content in evidence.** Records hold counts, times, UIDs, flags and error kinds. No address, name, subject
   or text of real mail. Screenshots hide every other message and stay outside the repository unless checked.
5. **No side effects on real mail.** Mark-on-open is set to manual. Folder counts are compared before and after.
6. **Protect the account.** No wrong-password attempt. Stop at the first login, quota or "too many connections" error;
   do not retry. The next live run waits for P20.08 because of L19.
7. **Clean up.** Tagged messages are moved to Trash; the stack, its volumes and the browser profile are removed.
8. **Never automatic.** Live runs are not part of `verify:batch`, `verify:smoke` or CI.

After this run the tagged messages were in Trash, and the stack, database and browser profile had been deleted.
The raw screenshots of this run show real mail, so none is published.

## Second run, 2026-12-25 (code at `c33a74d`)

After P20 and P21, same mailbox, same rules, web client.

| Measure | First run | Second run |
|---|---|---|
| A newly connected mailbox appears by itself | no | after 18 s |
| Rows for about 1,630 messages | 3,353 | 1,645 |
| Opening a message; HTML on the second opening | 0.85 s; plain text | 0.34 s; 0.1 s, layout kept |
| Send to provider, 10 s undo included; copy in Sent, drafts left | 104 s; 0, 1 | 18 s; 1, 0 |
| New mail on the screen | over 100 s | 11 to 70 s (P21.17) |
| Reload | signed out | session, mail and draft are there |

Also correct at the provider: archive, delete, star, archive by key and undo after 62 s; two attachments saved byte for byte; a draft survived another message being opened and a reload; search answered in 125 ms.
Open after this run: P21.17, P21.18 and four small points taken into P22 (offline state shown late, "1 messages", sender name never asked for, onboarding returns after a reload until it is finished).
