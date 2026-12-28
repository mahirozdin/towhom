# Live acceptance: record of results

> Last updated: 2026-12-28 — P23.09, P23.06, P23.05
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
| Steps 9–32 on the live account | — | — | — | Not run yet (P23.02) |

Times are single observations.

## Results

| # | W | D | Note |
|---|---|---|---|
| 1 | PASS | — | The refusal was shown after 6 s, with 1 refused login. It stands in step 4 of onboarding, after the form: "Reconnect" there asks for the password only, the server settings are kept |
| 2 | PASS | — | Shown after 64 s; 1 refused login in 3 minutes. Shown to be able to fail: red on a server whose password was not changed. More than 5 minutes after the sign-in to ToWhom the app asks for a new one first; that way was seen in an earlier run |
| 3 | PASS | — |  |
| 4 | NOT RUN | — | The image proxy refuses the private test network by design (`EgressPolicy::official_cloud()` in `backend/bin/api/src/mail.rs`), so the one request to an image host cannot be seen here. What can be seen passed: nothing is asked for before the click; after it the browser asks only the ToWhom server, and the app says that images could not be loaded |
| 5 | PASS | PASS | A new mailbox of the test server has no folder to archive to: Archive is off there (seen on W); with such a folder it works |
| 6 | PASS | — | The word stands far down in the text of the message; its row in the list is on the device |
| 7 | PASS | PASS | Before Send the step now waits 10 s in the outage with no message waiting, and fails when the foot still says "Up to date" after them. The first code of P23.06 failed that (10.3 s). Now the foot last said it after 5.5 s and 3.1 s on W and 0.8 s on D, then named the provider; the message arrived once, 12–16 s after the server was back; no list lost a row |
| 8 | PASS | — | Reason shown: "The server or your provider refused the message." |
| 9 | NOT RUN | — | P23.02: needs the live account (`.env.live`) |
| 10 | — | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 11 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 12 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 13 | NOT RUN | — | P23.02: needs the live account (`.env.live`) |
| 14 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 15 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 16 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 17 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 18 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 19 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 20 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 21 | NOT RUN | — | P23.02: needs the live account (`.env.live`) |
| 22 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 23 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 24 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 25 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 26 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 27 | NOT RUN | — | P23.02: needs the live account (`.env.live`) |
| 28 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 29 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 30 | NOT RUN | — | P23.02: needs the live account (`.env.live`) |
| 31 | NOT RUN | NOT RUN | P23.02: needs the live account (`.env.live`) |
| 32 | NOT RUN | — | P23.02: needs the live account (`.env.live`) |

## Local results of steps 9–32

These prove the steps and the app on the local server only. **They are no result on Gmail:** the cells above stay `NOT RUN` until
P23.02. "Local form" names what the step cannot show here.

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

## Findings

| # | Severity | Step, surface | Expected | Seen | Owning code | Task |
|---|---|---|---|---|---|---|
| F1 | Major | 7, W and D | While the mail server is away the app shows that the provider cannot be reached | During an outage of 1 minute the foot of the sidebar says "Up to date, just now", and the outgoing card says "Waiting for the connection", which names no provider. The account becomes `degraded` only at the third failure in a row; with a cut network `selfhost.spec.ts` measured 135 s and 269 s for that | `DEGRADED_AFTER` in `backend/bin/worker/src/process.rs`; `apps/client/src/features/mail/{syncHealth.ts,OutgoingBar.tsx}` | P23.06, closed: the outgoing card and the foot name the provider as soon as the server could not hand the message over, and the account is `degraded` at the second failure in a row (`wiring.rs`, `delta_idle.rs`, `scripted.rs`, `app-send-outcome.test.tsx`). **Limit that stays:** until the server has noticed the outage and no message waits, the foot says "Up to date": 1–6 s after the server stopped, 17–42 s after its network was cut without a word |
| F2 | Major | 5, W | Archive is offered only where it can work | In a mailbox without an Archive folder the app says "Archived: 1 message" and the row leaves. The server refuses the action (`unsupported`), "Some changes need your attention" appears, and the message is back in the list after about 30 s. It never moved at the provider | `archive_target` in `backend/crates/provider-imap/src/mutate.rs`; `movedBy` in `apps/client/src/features/mail/mailActions.ts` | P23.06, closed: Archive is off, by button, key and swipe, in a mailbox without a folder to archive to (`mail-actions.test.ts`, `commands-ui.test.tsx`) |
| F3 | Blocker | 23 local, D | The mail is sent | A mail with a file never leaves the desktop app. The outgoing card says "Waiting for the connection" without end, although the connection is there. The server did not allow the request headers with the name and type of a file for another origin; the web client has the server's own origin and was not affected, the iOS app has another one too (not tried) | `ALLOW_HEADERS` in `backend/crates/server-api/src/cors.rs` | P23.09, closed in `42bf814f`: every request header of the contract is allowed (`custom_server.rs` reads them from `openapi.yaml`); step 23 passes on D |
| F4 | Minor | 2, W | 1 refused login after a changed password | 2, once: the api met the refusal first and the worker 9 s later. Each process stops after its own first refusal, which ADR-0033 allows; it is no series. Seen when the password changed right after the mailbox was connected. The step now waits until the first mail is there | `backend/bin/worker/src/routing.rs` | Open: P23.03 decides whether a refusal the api meets also stops the worker |
