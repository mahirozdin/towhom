# Security reviews of phase P20

> Last updated: 2026-12-27 — P20.27
> Source: P20 acceptance criterion ([TODO.md](../../TODO.md)), [task specifications](../development/live-mvp/p20-trust.md) · Owner of: the result of the separate security reviews of P20.02a, P20.03a, P20.04 and P20.13b — verdicts, findings with their state, what was not run

**Result: all four parts are accepted. No blocker or major finding is open.** One minor finding outside the four parts
(D-05) and the accepted limits below remain.

## How it was reviewed

| Step | Date | Code | What |
|---|---|---|---|
| 1. Review | 2026-12-24 | `f5a71ca..5043b47` | An AI reviewer that wrote none of the code, read-only, one verdict per part. It rejected A, B and D and accepted C with fixes |
| 2. Check of the findings | 2026-12-24 | `5043b47` | Every finding followed in the code: confirmed, lowered or refuted. The confirmed ones became P20.15 and P20.17 to P20.20 |
| 3. Second reading | 2026-12-26 | `5043b47..48f651c` | The fixes, and every later change to the same code (P20.09 to P20.25, P21, P22 up to P22.12), read again |
| 4. Check against the current code | 2026-12-27 | `48f651c..12784957` | Every later change that touches the four parts (P22.13 to P22.21, P20.26) read; each finding checked again; the tests below run |

These are code reviews by AI agents, not a penetration test; that stays with P17.08. Nothing here was tried
against a real mail account or a real identity provider (P23).

## Verdicts

| Part | Question | First verdict | Now | Why |
|---|---|---|---|---|
| A — P20.02a | Who learns that a session was revoked; may the retry window grow | reject | **accept** | Only the holder of the newest refresh token, or of its rotation with the same key, gets `session_revoked`; that answer issues and writes nothing. A failed wipe is finished at the next start. **The retry window of a live session stays 300 s; 24 h is rejected** |
| B — P20.03a | Is the sealed session record safe | reject | **accept** | The record code is unchanged since step 1: sealed, its key not extractable in the page, no access token in it, nothing kept on a public computer. An unreadable app lock now keeps a restored session locked |
| C — P20.04 | Can a mail go out twice, or its only copy be lost | accept with fixes | **accept** | An ambiguous `DATA` is never sent again. A missing Sent copy is filed later without a submission, only for an `accepted` send whose recorded hashes match. A draft that an accepted or uncertain send holds cannot be deleted through ToWhom |
| D — P20.13b | Can a mailbox password be replaced by the wrong person, or leak | reject | **accept** | `manage` grant, a recent sign-in proven by `auth_time`, never an agent. Refused and failed renewals are audited without the secret. A refused password is not presented again by the same process before it is renewed or a 5-minute pause ends |

## Findings

| Id | Finding | Severity after the check | State at `12784957` |
|---|---|---|---|
| A-01 | A retry after 300 s did not learn that the user had ended the session, so the mail stayed | fix soon | Fixed, P20.17: the only change in the SQL function is the removed time limit of the `revoked` branch |
| A-02 | A failed wipe was forgotten, and the screen said "removed" | fix soon | Fixed, P20.18: marked before the record goes, finished before that profile opens |
| B-01 | The session is bound to the server's address, not to an installation | note | Accepted limit: the address is a TLS origin, and an ID in a public answer can be copied |
| B-02 | A tab takeover cancels a refresh under way | note | Accepted limit: the next tab goes on with the stored key within 300 s; the worst case is one sign-in |
| B-03 | An unreadable app lock counted as no lock | fix soon (low) | Fixed, P20.18. Someone who can delete the record still turns the lock off |
| B-04 | New, from P21.09: while the app lock is on, a new-mail notification still shows sender and subject | note | Accepted limit: only if the user turned on both new-mail notifications and previews. A click on it does not open the lock |
| C-01 | A failed `APPEND` after the accept was never tried again | fix soon | Fixed, P20.20: at most 5 tries, each looks for the `Message-ID` in Sent first |
| C-02 | The `Message-ID` shows when Send was pressed | note | Accepted limit; the operation ID in it opens nothing |
| D-01 | An ID token without `auth_time` counted as a recent sign-in | fix soon | Fixed, P20.15: such a session never passes a step-up |
| D-02 | API and worker do not share the first refusal | note | Accepted, [ADR-0033](../adr/0033-mailbox-credential-renewal.md): at most one extra login per API process in 5 minutes |
| D-03 | The vault commits before the account row | note | Accepted: one transaction would break the vault's own role; a retry heals it, and the failure is audited (P20.19) |
| D-04 | `403`, `409` and `400` left no audit row | fix soon (low) | Fixed, P20.19; a `404` and an agent leave none on purpose |
| D-05 | New, outside the four parts: `DELETE /v1/me` without a recent sign-in writes its `denied` audit row before the quota counts the request, so a signed-in user can add rows without a limit | minor | **Open**, no task yet (`request_account_deletion`, `backend/crates/service/src/privacy.rs`). P20.19 fixed the same order for renewal and disconnect |
| JMAP | A changed JMAP account ID is not compared | note | Accepted limit; only the trusted mail provider could cause it |

The accepted limits are also listed in the [threat model](threat-model.md#product-login-implementation).

## Later changes read in step 3

- **A, B:** the takeover between tabs (P20.16, P20.22) adds one message, `held`, which carries only the random tab ID. A session taken back starts behind the app lock again. Every signed-in screen of P22, the notices and the
  open question included, is inside the lock gate.
- **B:** the live channel (P21.09) sends the access token as a WebSocket subprotocol, not in the URL, and stops with the session.
- **C:** a save and a send of the same draft take turns in one API process (P21.16), a refused second copy goes to Trash, and a
  refusal for size counts only when the server names it (P21.06). A send that may have left is `unknown`: only its Sent copy
  settles it, and only the user can write it anew, as a new draft.
- **D:** the size limit of a server is asked without a sign-in at the submission server (P21.06). The IMAP
  connections of one adapter present a refused password once between them.

## Changes read in step 4

- **A, D (backend), the record and the tabs:** no change in the code of the four parts, apart from the form below.
- **B:** a browser page whose content policy does not name the chosen server now says so and sends nothing (P22.19).
- **C:** the Undo Send window starts once the message is stored (P22.16). A send interrupted before that keeps its one send
  key, cannot be claimed until its window has run, and can still be taken back; so it cannot go out twice. The end of
  the window is a plain time in a table of its own, which the sign-out wipe covers. An answer closed before its original
  arrived is completed only while it is still an untouched draft, never once it is queued (P22.15).
- **D:** the form for a new password can show what is typed (P22.19). It is emptied on sending, and nothing of it is stored.
- **Outside the four parts:** the undo of a move names further folders (P20.26). The service refuses a folder that is not of the
  same account, and the worker reads only live folders of that account.

## Tests run on 2026-12-27, on `12784957`

| Area | Suites | Result |
|---|---|---|
| A, B, D: client | `session-record`, `session-tabs`, `session-tabs-late-typing`, `app-mail-runtimes`, `device-security`, `sign-in`, `product-sign-in`, `token-endpoint`, `app-connection-state`, `custom-server`, `desktop-server-admission` | PASS |
| C: client | `drafts-dispatch`, `draft-saves`, `app-send-outcome`, `local-store-migrations` | PASS (344 client cases in all) |
| A, D: backend | `auth` sessions, oidc; `service` accounts; `server-api` account_credential, sessions, sign_in; `storage` vault, log_scan | PASS |
| C: backend | `provider-imap` submit_sent_copy, smtp_submission; `provider-sync` send; `storage` send_reconcile_migration; `worker` wiring | PASS (154 backend cases in all) |

B-04 was seen on 2026-12-26, on `48f651c`, with a temporary test that is not committed: app locked, new mail arrives, sender
and subject are shown, the click left the app locked. It was not repeated; the code that shows a notification is unchanged since.

**NOT RUN:** a wipe in a real browser with OPFS; a real identity provider; a real Gmail, iCloud, Yahoo or Outlook account;
a penetration test.
