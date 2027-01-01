# Live acceptance: record of results

> Last updated: 2026-12-29 — P24.08, P23.03, P23.02, P23.17, P23.18, P23.19, P23.09, P23.06, P23.05
> Source: [checklist of P23.02](../development/live-mvp/p23-live-acceptance.md#checklist) · Owner of: the result of every checklist step per surface, and the findings F1… of the acceptance

What a step does and what it expects stands in the checklist only. A cell is `PASS`, `FAIL` with its findings, or `NOT RUN`
with the reason; `—` means that the step is not for that surface. Step 32 has no surface; its result stands under W.
`infra/scripts/test_live_kit.py` is red while a step has no result here.

## Runs

| Part | Date | Product code | Client version | Where |
|---|---|---|---|---|
| Steps 1–8 | 2026-12-27 | `eba093d0`; the commit of P23.05 changes no product code | 0.0.0 | `live.sh up --local` and `walk --local`, on one fresh stack; Chromium and the Linux desktop shell |
| Steps 1–8 on W, 5 and 7 on D, again | 2026-12-28 | the commit of P23.06 | 0.0.0 | The same way, on a new stack. After the first walk step 7 on D was repeated once, see its note |
| Step 7 on W (twice) and D, again | 2026-12-28 | the correction of P23.06 | 0.0.0 | The same way, on a new stack, with the stricter step (see its note) |
| All steps on the local server, twice in a row on one stack | 2026-12-28 | `42bf814f` (P23.09, with the fix of F3) | 0.0.0 | `walk --local`: web, desktop, step 32; about 37 minutes each; steps 1–8 as above, 4 NOT RUN |
| All steps on the local server with the new sidebar, step 33 new | 2026-12-29 | the commit of P24.08 | 0.0.0 | `walk --local` web, desktop and step 32 on a new stack; all PASS, 4 NOT RUN as above |
| Step 5 again, W without and with a folder to archive to, D with one | 2026-12-29 | the fix of P24.08 | 0.0.0 | `walk --local` on a new stack; PASS. Shown to be able to fail: red when the page offered Archive although the server had no such folder |
| Steps 9–32 on the live account | 2026-12-29 | `a6a40ea9` | 0.0.0 | `live.sh up`, `walk web`, `walk desktop`; a Gmail mailbox of 1,655 messages in daily use, connected with an app password; Chromium and the Linux desktop shell. A second person's mailbox was the peer: what arrived there was looked at after a minute, too |
| The steps with a finding, again: 9, 22, 23, 25, 28 on W, 22, 23, 25, 28, 31 on D, and 32 | 2026-12-29 | `1437253f` (P23.17, P23.18, P23.19) | 0.0.0 | The same way, on a new stack and an empty device |

Times are single observations.

## Results

| # | W | D | Note |
|---|---|---|---|
| 1 | PASS | — | The refusal was shown after 6 s, with 1 refused login. It stands in step 4 of onboarding, after the form: "Reconnect" there asks for the password only, the server settings are kept |
| 2 | PASS | — | Shown after 64 s; 1 refused login in 3 minutes. Shown to be able to fail: red on a server whose password was not changed. More than 5 minutes after the sign-in to ToWhom the app asks for a new one first; that way was seen in an earlier run |
| 3 | PASS | — |  |
| 4 | NOT RUN | — | The image proxy refuses the private test network by design (`EgressPolicy::official_cloud()` in `backend/bin/api/src/mail.rs`), so the one request to an image host cannot be seen here. What can be seen passed: nothing is asked for before the click; after it the browser asks only the ToWhom server, and the app says that images could not be loaded |
| 5 | PASS | PASS | A new mailbox of the test server has no folder to archive to: Archive is off there (seen on W); with such a folder it works. Since the fix of P24.08 the step asks the mail server whether there is such a folder, and fails when Archive is offered without one |
| 6 | PASS | — | The word stands far down in the text of the message; its row in the list is on the device |
| 7 | PASS | PASS | Before Send the step now waits 10 s in the outage with no message waiting, and fails when the foot still says "Up to date" after them. The first code of P23.06 failed that (10.3 s). Now the foot last said it after 5.5 s and 3.1 s on W and 0.8 s on D, then named the provider; the message arrived once, 12–16 s after the server was back; no list lost a row |
| 8 | PASS | — | Reason shown: "The server or your provider refused the message." |
| 9 | PASS | — | First row 14.6 s after the password was sent, 22.1 s in the second run |
| 10 | — | PASS | The system browser is played by the test |
| 11 | PASS | PASS |  |
| 12 | PASS | PASS |  |
| 13 | PASS | — | 1,704 messages in both, 1,639 in the inbox. Last sender name after 53.9 s, last preview of the rows on screen after 119.8 s; 1 request to each of the three paths in two minutes |
| 14 | PASS | PASS |  |
| 15 | PASS | PASS | The desktop's save dialog is answered by the test |
| 16 | PASS | PASS |  |
| 17 | PASS | PASS |  |
| 18 | PASS | PASS |  |
| 19 | PASS | PASS |  |
| 20 | PASS | PASS |  |
| 21 | PASS | — | The keys are sent to the page as a Turkish Q keyboard sends them; no such keyboard was used |
| 22 | PASS | PASS |  |
| 23 | PASS | PASS | Exactly one copy at the peer, sender name, list and file right. D failed first (F6) |
| 24 | PASS | PASS | Exactly one answer, in the same conversation at the peer |
| 25 | PASS | PASS | D failed first (F7) |
| 26 | PASS | PASS | Exactly one copy at the peer |
| 27 | PASS | — | Up to date 3.3 s after the server was started |
| 28 | PASS | PASS | W failed first: the second mail took 83.8 s (F5). Second run, six mails: 6.2, 11.7, 10.9, 11.3, 11.5 and 10.6 s after Gmail took them. D: 12.1 s, then 14.1 s. Notifications are recorded in the page, not shown by the system |
| 29 | PASS | PASS |  |
| 30 | PASS | — |  |
| 31 | PASS | PASS | D failed first because of what step 25 had left: the step counted drafts that the provider has already, the app counts only those that would be lost. On D the mailbox was removed, the server kept no credential, and no untagged mail had changed |
| 32 | PASS | — | Nothing changed: 1,654 messages in All Mail, 1,426 of them unread, as before; our own mails are in Trash only. The stack was removed by `live.sh down` afterwards |
| 33 | NOT RUN | — | P24.08 wrote the step after the run on Gmail; no live account was set up on this machine (`.env.live` is missing). It waits as MV-13 in [TODO](../../TODO.md) |

## Local results of steps 9–33

These prove the steps and the app on the local server only. **They are no result on Gmail:** that stands above. "Local form" names what the step cannot show here.

| # | W | D | Note |
|---|---|---|---|
| 9 local | PASS | — | Local form: connected as "Other" (IMAP and SMTP); the Gmail screens were not opened. First row 2.4 s after the password was sent |
| 10 local | — | PASS | The system browser is played by the test, as in the self-host e2e |
| 11 local | PASS | PASS |  |
| 12 local | PASS | PASS | No folder of this server is called "[Gmail]/…", so that part is not proven here |
| 13 local | PASS | — | Local form: every message of every folder, not Gmail's All Mail with labels; 1 request to each of the three paths in two minutes; a small mailbox, so its times say nothing about 1,600 messages |
| 14 local | PASS | PASS |  |
| 15 local | PASS | PASS | The system's save dialog is answered by the test; name and SHA-256 are those the app hands to it |
| 16 local | PASS | PASS |  |
| 17 local | PASS | PASS |  |
| 18 local | PASS | PASS | Local form: an Archive folder, not All Mail |
| 19 local | PASS | PASS | Local form: an Archive folder, not All Mail |
| 20 local | PASS | PASS |  |
| 21 local | PASS | — | Local form as in 18. The keys are sent to the page as a Turkish Q keyboard sends them; no such keyboard was used |
| 22 local | PASS | PASS |  |
| 23 local | PASS | PASS | Local form: ToWhom files the Sent copy itself, Gmail does it on its own. D failed first (F3) |
| 24 local | PASS | PASS | Local form as in 23 |
| 25 local | PASS | PASS |  |
| 26 local | PASS | PASS | Local form as in 18. While the desktop app starts again, ToWhom's proxy is stopped too |
| 27 local | PASS | — |  |
| 28 local | PASS | PASS | On the screen about 0.3 s after sending. Notifications are recorded in the page, not shown by the system, and the page is told that it has no focus |
| 29 local | PASS | PASS |  |
| 30 local | PASS | — |  |
| 31 local | PASS | PASS | The removal asked for a new sign-in, because the last one was more than 5 minutes old |
| 32 local | PASS | — | Local form: `local_audit.py`, which knows a message by its `Message-ID`. `down` ran by hand afterwards |
| 33 local | PASS | — | Local form: the Archive folder, one message; the labels of Gmail are proven on synthetic answers only (`test_live_kit.py`) |

## Findings

| # | Severity | Step, surface | Expected | Seen | Owning code | Task |
|---|---|---|---|---|---|---|
| F1 | Major | 7, W and D | While the mail server is away the app shows that the provider cannot be reached | During an outage of 1 minute the foot of the sidebar says "Up to date, just now", and the outgoing card says "Waiting for the connection", which names no provider. The account becomes `degraded` only at the third failure in a row; with a cut network `selfhost.spec.ts` measured 135 s and 269 s for that | `DEGRADED_AFTER` in `backend/bin/worker/src/process.rs`; `apps/client/src/features/mail/{syncHealth.ts,OutgoingBar.tsx}` | P23.06, closed: the outgoing card and the foot name the provider as soon as the server could not hand the message over, and the account is `degraded` at the second failure in a row (`wiring.rs`, `delta_idle.rs`, `scripted.rs`, `app-send-outcome.test.tsx`). **Limit that stays:** until the server has noticed the outage and no message waits, the foot says "Up to date": 1–6 s after the server stopped, 17–42 s after its network was cut without a word |
| F2 | Major | 5, W | Archive is offered only where it can work | In a mailbox without an Archive folder the app says "Archived: 1 message" and the row leaves. The server refuses the action (`unsupported`), "Some changes need your attention" appears, and the message is back in the list after about 30 s. It never moved at the provider | `archive_target` in `backend/crates/provider-imap/src/mutate.rs`; `movedBy` in `apps/client/src/features/mail/mailActions.ts` | P23.06, closed: Archive is off, by button, key and swipe, in a mailbox without a folder to archive to (`mail-actions.test.ts`, `commands-ui.test.tsx`) |
| F3 | Blocker | 23 local, D | The mail is sent | A mail with a file never leaves the desktop app. The outgoing card says "Waiting for the connection" without end, although the connection is there. The server did not allow the request headers with the name and type of a file for another origin; the web client has the server's own origin and was not affected, the iOS app has another one too (not tried) | `ALLOW_HEADERS` in `backend/crates/server-api/src/cors.rs` | P23.09, closed in `42bf814f`: every request header of the contract is allowed (`custom_server.rs` reads them from `openapi.yaml`); step 23 passes on D |
| F4 | Minor | 2, W | 1 refused login after a changed password | 2, once: the api met the refusal first and the worker 9 s later. Each process stops after its own first refusal, which ADR-0033 allows; it is no series. Seen when the password changed right after the mailbox was connected. The step now waits until the first mail is there | `backend/bin/worker/src/routing.rs` | Closed by decision, P23.03: one refusal per process is what ADR-0033 allows, and a second process that learns of it earlier would need a new write path for one refusal less |
| F5 | Major | 28, W | A new mail is on the screen at most 15 s after the provider took it | 17.2 s, and once 83.8 s: 30 s to the server, then 53 s until sender and subject showed. A request of the API had no answer from Gmail for about 50 s without an error, and everything behind it on the one connection waited. Which command it was is not known: the log did not say. In normal minutes new mail also waited 2 to 4 s behind the previews of others | `apps/client/src/sync/{envelopes,runtime}.ts`, `backend/bin/worker/src/routing.rs` | P23.17, closed: new mail asks for its headers beside a running preview request; a header read or sign-in without an answer for 8 s is tried once more on a new connection; slow commands are logged by name. Six mails 6.2–11.7 s |
| F6 | Major | 23, D | The mail is sent once and its draft is gone | Sent once, but its first draft stayed in Gmail's Drafts. The app had been closed while the draft with its file was being saved; after the start it took its own copy for another device's and sent the text as a new draft | `apps/client/src/composer/autosave.ts`, `create_draft` in `backend/crates/service/src/drafts.rs` | P23.18 and P23.20, closed: the client notes a save before it goes out and settles it after the next start; the server finishes a first save whose caller is gone. Step 23 passes on D |
| F7 | Major | 25, D | An open draft is in the provider's Drafts within three minutes | It was only on the device until the app was started again. Its first save was cut, most likely by a network change (the second run shows how often the browser cancels requests then: Docker on the test machine), and an open composer tried again only after the next edit | `apps/client/src/features/mail/Composer.tsx` | P23.19, closed: it tries again by itself after 10 s, then less often, and at once when the device is online. Step 25 passes on D |

## The defects of the first live run

What became of L1–L20 of [2026-12-24](live-gmail-2026-12-24.md#defects). Each state was checked against the code and the named
tests by one reader and challenged by a second one on 2026-12-29.

| # | State | Test that fails if it comes back | Seen on Gmail in step |
|---|---|---|---|
| L1 | Closed, P20.03 | `session-record.test.tsx`, `session.spec.ts` | 11, 26 |
| L2 | Closed, P20.05 | `sync-runtime.test.ts`, `app-signed-in-mail.test.tsx` | 9 |
| L3 | Closed, P20.13 | `wiring.rs`: `a_successful_sync_says_connected_once_and_user_work_alone_says_nothing` | 9, 10, 12 |
| L4 | Closed, P20.11 | `gmail_dedupe.rs`, `pg_store.rs` | 13: equal totals; 24 |
| L5 | Closed, P21.11 | `app-without-model.test.tsx` | 12. There is still no decision model, so Important and Needs review are hidden |
| L6 | Closed, P21.04 | `app-attachments.test.tsx` | 15 |
| L7 | Closed, P21.08 | `app-html-reopen.test.tsx` | 14 |
| L8, L8b | Closed, P20.04–P20.08, P21.06 | `submit_sent_copy.rs`, `wiring.rs`, `scripted.rs` | 23 |
| L9 | Closed, P21.06 | `app-send-outcome.test.tsx` | 22, 23 |
| L10 | Closed, P21.02 | `app-mail-actions.test.tsx` | 3 on the local server; on Gmail the run opens mail without marking it, by its own rules |
| L11 | Closed, P20.09, P20.10 | `gmail_actions.rs` | 18, 19 |
| L12 | Closed, P21.01–P21.03, P21.10 | `app-workspace-capabilities.test.tsx` | 16–21; bulk actions and a move to a chosen folder only in 5, on the local server |
| L13 | Closed, P21.12 | `app-account-labels.test.tsx` | 12 |
| L14 | Closed, P22.03, P22.32 | `inbox-row.test.tsx` | 12 |
| L15 | Closed, P22.01–P22.07 | `app-shell-screens.test.tsx` | 9, 10, 29; how it looks is for people to judge |
| L16 | Closed, P22.02, P22.05, P22.08 | `app-phone.test.tsx`, `overflow.spec.ts` | 30 |
| L17 | Closed for reminders, P21.18 and P22.02; open for `byok-keys`: P23.23 | `app-signed-in-mail.test.tsx`: 0 requests without a mailbox, then 1 each | 13 |
| L18 | Closed, P20.05, P21.09, P21.17, P23.17 | `app-live.test.tsx`, `delta_idle.rs`, `envelopes.test.ts` | 28 |
| L19 | Closed as far as it can be shown, P20.08, P20.11: 50 headers are one read, each message is read once | `envelopes.rs`, `gmail_dedupe.rs` | `gmail_audit.py` looks for `THROTTLED` in every answer and never saw it in either run. ToWhom's own connections did not log it then; since P23.03 they do (`provider.throttled`) |
| L20 | Closed, P21.07 | `sender_aliases.rs` | 22, 23 |
