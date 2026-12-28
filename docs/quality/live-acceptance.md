# Live acceptance: record of results

> Last updated: 2026-12-28 — P23.06, P23.05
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
| Steps 9–32 | — | — | — | Not run yet (P23.02) |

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

## Findings

| # | Severity | Step, surface | Expected | Seen | Owning code | Task |
|---|---|---|---|---|---|---|
| F1 | Major | 7, W and D | While the mail server is away the app shows that the provider cannot be reached | During an outage of 1 minute the foot of the sidebar says "Up to date, just now", and the outgoing card says "Waiting for the connection", which names no provider. The account becomes `degraded` only at the third failure in a row; with a cut network `selfhost.spec.ts` measured 135 s and 269 s for that | `DEGRADED_AFTER` in `backend/bin/worker/src/process.rs`; `apps/client/src/features/mail/{syncHealth.ts,OutgoingBar.tsx}` | P23.06, closed: the outgoing card and the foot name the provider as soon as the server could not hand the message over, and the account is `degraded` at the second failure in a row (`wiring.rs`, `delta_idle.rs`, `scripted.rs`, `app-send-outcome.test.tsx`). **Limit that stays:** until the server has noticed the outage and no message waits, the foot says "Up to date": 1–6 s after the server stopped, 17–42 s after its network was cut. P23 review r1: on a cut that answers nothing at all it took up to 79 s; now 32 s over IMAP and 44 s over JMAP, and `backend/bin/worker/tests/outage.rs` fails from 60 s |
| F2 | Major | 5, W | Archive is offered only where it can work | In a mailbox without an Archive folder the app says "Archived: 1 message" and the row leaves. The server refuses the action (`unsupported`), "Some changes need your attention" appears, and the message is back in the list after about 30 s. It never moved at the provider | `archive_target` in `backend/crates/provider-imap/src/mutate.rs`; `movedBy` in `apps/client/src/features/mail/mailActions.ts` | P23.06, closed: Archive is off, by button, key and swipe, in a mailbox without a folder to archive to (`mail-actions.test.ts`, `commands-ui.test.tsx`) |
