# P20 — Trust: task specifications

> Last updated: 2026-12-26 — P20.27
> Source: owner-approved live MVP plan and decisions of 2026-12-24; [live run of 2026-12-24](../../quality/live-gmail-2026-12-24.md); [ADR-0029](../../adr/0029-product-session-persists-sealed.md), [ADR-0031](../../adr/0031-gmail-one-message-one-row.md), [ADR-0032](../../adr/0032-envelopes-two-steps-and-user-work-first.md), [ADR-0033](../../adr/0033-mailbox-credential-renewal.md); code at `b7cbe69` · Owner of: the scope, first red tests and acceptance of P20.01–P20.13

P20 has one goal: nothing the user wrote or received is lost, and the screen tells the truth. It adds no feature.

## How to use this file

Read this section, your task, the ADR it names and its rule file. Line numbers are those of `b7cbe69`; function names
are the stable reference. If the code contradicts a statement here, trust the code and report it.

| Prefix | Path |
|---|---|
| `C/`, `CT/` | `apps/client/src/`, `apps/client/tests/` |
| `W/`, `WT/` | `backend/bin/worker/src/`, `backend/bin/worker/tests/` |
| `PI/`, `PIT/` | `backend/crates/provider-imap/src/`, `backend/crates/provider-imap/tests/` |
| `PS/`, `PST/` | `backend/crates/provider-sync/src/`, `backend/crates/provider-sync/tests/` |
| `PC/` | `backend/crates/provider-core/src/` |

Rules for every task:

- Write the named tests first and see them fail for the stated reason. Expected values come from this file and the ADRs.
- A test that expects the old, refuted behaviour may change. Name it and give the reason in the RUNLOG row.
- Never contact a real provider. Use the scripted server (`PIT/support/mod.rs`), `FakeProvider` (`PC/fake.rs`) or the
  local Stalwart. Never put a real address in a test.
- Do not wait in real time: move the injected clock.
- Critical path: read the rule file first and run its extra gate in K1.
- Every task updates its docs in the same commit ([doc protocol](../doc-protocol.md)), its TODO checkbox and RUNLOG.

## Order

| Task | Result | Size | Split |
|---|---|---|---|
| [P20.01](#p2001--a-failed-token-refresh-never-ends-the-session) | A network problem never signs out | one change | — |
| [P20.02](#p2002--a-revoked-session-differs-from-an-expired-one) | Only the user's decision wipes local work | too large | a, b |
| [P20.03](#p2003--the-session-persists-sealed-on-the-device) | A reload keeps the session; works offline | too large | a, b |
| [P20.04](#p2004--the-sent-mail-stays-in-gmails-sent) | Sent 1, Drafts 0 | too large | a, b |
| [P20.05](#p2005--client-user-work-never-waits-for-the-envelope-fill) | Rows and sends do not wait for envelopes | too large | a, b |
| [P20.06](#p2006--worker-user-work-first) | A send leaves although sync is failing or running | too large | a, b, c |
| [P20.07](#p2007--the-first-sync-survives) | A long first listing ends in one attempt | too large | a, b, c |
| [P20.08](#p2008--envelopes-in-one-batch-per-folder) | 50 subjects in at most 3 commands | too large | a, b, c, d |
| [P20.09](#p2009--gmail-archive-and-an-honest-undo) | Archive archives; undo never lies | too large | a, b |
| [P20.10](#p2010--a-moved-message-keeps-its-identity) | Undo works after a sync | one change | — |
| [P20.11](#p2011--one-gmail-message-is-one-row) | 1 mail = 1 row | too large | a, b |
| [P20.12](#p2012--a-temporary-error-never-empties-or-drops-a-folder) | A single `NO` deletes nothing | too large | a, b |
| [P20.13](#p2013--connection-state-and-password-renewal) | A refused password is shown and replaceable | too large | a, b, c, d |

- Chains: 01 → 02a → 02b → 03a → 03b · 04a → 04b · 05a → 05b · 07b → 06a → 06b → 10 · 07a → 06b · 09a → 10 → 11a → 11b → 12a ·
  06a → 13a → 13b → 13c → 13d.
- **One writer at a time** for `PI/adapter.rs` (04, 07, 08, 09, 11, 12), `W/account.rs` (04, 06, 07, 10, 12, 13),
  `contracts/openapi.yaml` (02a, 06c, 08c, 13b), `C/store/migrations.ts` (08d; also P21) and `C/app/App.tsx` (02b, 03, 05, 13c).
- 12 follows 11, because "All Mail could not be read" needs the grouping of 11.
- P21.02 connects the mail actions to the app only after 09, 10 **and 11**: before 11, undo of a Gmail archive after a
  sync still fails (see P20.10).

---

### P20.01 — A failed token refresh never ends the session

**Why.** Today one lost connection, `429` or `503` at the moment of a refresh signs the user out and deletes drafts and
unsent mail. The access token lives 10 minutes, so this moment comes about every 10 minutes.

**Scope** (client only, ADR-0029; one atomic change)

- `C/session/signIn.ts`, `SessionTokens.refreshNow()` (its error branch calls `signOut()` for every error):
  - *Definite refusal* = `ApiError` with status 400 or 401. It ends the session exactly as today, wipe included; P20.02
    changes that rule together with the new error code.
  - *Transient* = everything else: no answer, timeout, any other status (403, 404, 408, 409, 429, 5xx), an unparseable answer,
    `TokenResponseError`. Session, tokens and store stay. Retry with growing pauses, 1 s doubling to 60 s with jitter [PROPOSED], never earlier than `Retry-After`.
    An `online` event retries at once.
  - One key belongs to one presented refresh token: create it before the first attempt, keep it beside the token, reuse
    it for every retry, replace it only after success. Another key on a rotated token is reuse and revokes the session
    (`RETRY_WINDOW_S`, `backend/crates/auth/src/session.rs:322`). Expose key and token so that P20.03 can store them.
  - Time limit per attempt 15 s [PROPOSED], through the `signal` option of the generated `requestToken`.
  - While the access token is still valid (refresh starts 30 s early), callers get it, although the refresh failed.
- `C/session/tokenEndpoint.ts`: `refresh(token, { idempotencyKey, signal })`. The code exchange keeps its own key.
- `C/sync/network.ts`, `withSessionToken` (deletes the `Authorization` header and sends anyway):
  - No token → do not call `fetch`; reject with a new `SessionUnavailableError` (not an `ApiError`).
  - A `401 unauthorized` from a resource means the token may have been rotated meanwhile: refresh once, replay the same
    request once with the same headers and `Idempotency-Key`. A second 401 is returned. `step_up_required` is never replayed.
- `C/sync/outbox.ts` and `claimNextActions`: a send that got no HTTP answer, `SessionUnavailableError`, or `429`, `502`, `503`
  or `504` does not count against `maxAttempts` (8). Only an answer that proves the backend handled the action counts. Behind
  the production proxy a stopped `api` answers `502`; with counting, a waiting archive would be `FAILED` and rolled back after
  a few minutes. Return the action to `RETRY_WAIT` without the attempt, backoff and `Retry-After` as today. Per-account order
  and the same key stay.
- `classifySyncError` in `C/sync/runtime.ts` reports `offline` for `SessionUnavailableError`, not `signed_out`.

**First red tests**

| File | Scenario | Expected |
|---|---|---|
| `CT/sign-in.test.tsx` | Refresh fails once with: rejected fetch, 403, 404, 409, 429, 500, 502 with HTML, 503, malformed 200 | `signedIn` true, `onSignedOut` 0 calls, next refresh succeeds |
| same | The answer is lost twice, the third arrives | 3 requests, same refresh token, **same** `Idempotency-Key`; the next rotation has a new key |
| same | A refresh never answers | rejected after 15 s of fake time; other callers are released; a retry follows |
| same | Failure 20 s before expiry | `accessToken()` returns the valid token |
| `CT/network-boundary.test.ts` | No token available | the inner `fetch` is not called; `SessionUnavailableError` |
| same | Resource answers 401 once, then 200 | one refresh, one replay, same `Idempotency-Key` |
| `CT/outbox.test.ts` | 20 flushes without any answer, then a connection | action never `FAILED`, applied exactly once |
| same | 20 flushes answered `502`, then `200` | the same |
| `CT/app-mail-runtimes.test.tsx` | Real `App`: draft, queued send and pending action; refresh gets 503, later 200 | nothing deleted (`signOut` not in the store log); one `POST …/send` |

Tests that change: "signs out when the refresh is refused" (`CT/sign-in.test.tsx:341`) models a 401 as `new Error('401')`,
which is now a network error: use a real `ApiError(401, 'unauthorized')`. "a fresh key per call"
(`CT/token-endpoint.test.ts:72`): the caller now owns the key. "exhausted retries" (`CT/outbox.test.ts:375`) stays: check that it
uses an error that still counts (`500`), else give it one.

**Acceptance.** With the server stopped for 15 minutes the app stays signed in, shows "offline" or "server unavailable" (behind the
proxy), and keeps every draft, queued mail and waiting action; when the server returns, a queued mail leaves once. Failure case: a real 401 still ends at the sign-in screen.

**Out of scope.** Storing anything (03), wipe rules and the new code (02), refresh across tabs (03b).
**Depends on.** Nothing. **Do this task first.**
**Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md) (`apps/client/src/sync/**`).
**Docs to update.** `docs/architecture/client.md` (`SessionTokens`), `docs/architecture/sync.md` (client outbox: attempts), `docs/security/threat-model.md` ("Client leg").

---

### P20.02 — A revoked session differs from an expired one

**Why.** "Your session expired" must keep unsent work; "this device was signed out remotely" must remove it. Today both
are the same `401 unauthorized`, so the client can only guess. ADR-0029 fixes the rules.

#### P20.02a — Backend and contract: `session_revoked`

**Scope**

- `contracts/openapi.yaml` first: add `session_revoked` (401, additive) to `ErrorCode`, its `x-status` and the text of
  `requestToken`; regenerate both clients.
- New migration pair that replaces `towhom_auth_rotate_refresh` (last defined in
  `backend/migrations/20261209000014_token_retry.up.sql`): new outcome `revoked` when the session has `revoked_at` set,
  `revoke_reason` is `sign_out`, `session`, `device` or `all_sessions`, **and** the caller presents the session's newest
  refresh token, or retries its rotation with the same key within the window. It wins over expiry. Everything else keeps
  its outcome; lock order (session, then token) stays. Keep owner, `REVOKE` and `GRANT` as in the old file.
- `backend/crates/auth/src/session.rs`: `SessionError::SessionRevoked` → the new `ApiErrorCode`; `refresh_with_key` maps it.
- **[PROPOSED], separate commit:** the same-key retry window for *refresh* grows from 300 s to 24 h (two SQL places, the
  constant, the contract text). Merge it only if the security review of this task accepts it in writing; otherwise 300 s
  stays. The code-redemption window never changes.

**First red tests** (`backend/crates/auth/tests/sessions.rs`)

| Scenario | Expected |
|---|---|
| Session ended with each of the four reasons, newest refresh token presented | `SessionRevoked` |
| Expired session; unknown token; inactive user without an ended session | `Unauthenticated` |
| `refresh_reuse` / `code_reuse` as reason; an old rotated token of a session the user ended | not `SessionRevoked` |
| Only with the longer window: same key after 6 minutes / after 25 hours / another key | rotated / session revoked / session revoked |

Plus the HTTP mapping (401 + `session_revoked`) in `backend/crates/server-api/tests/sign_in.rs`, and the fresh and upgrade
migration tests (`backend/crates/storage/tests/migrations.rs`).

**Acceptance.** `npm run contracts:check` is green; a client that does not know the code still treats it as a 401.

#### P20.02b — Client: wipe rules and confirmation

**Scope**

- `C/session/signIn.ts` / `C/session/productSession.ts`: `onSignedOut(reason)` with `expired`, `revoked`, `user`, `lockout`,
  `replaced`, `account_deleted`. `C/app/App.tsx` maps it to the end of the runtimes instead of the single `sessionEnded` flag:

| Reason | Local store, drafts, outbox |
|---|---|
| `expired` (401 `unauthorized`, 400) | kept: `stop('close')` |
| `lockout` (five wrong app-lock codes; `onLockout` in `C/features/signin/SignedInView.tsx`) | kept: `stop('close')`; the backend session is revoked |
| `revoked` (401 `session_revoked`) | wiped: `stop('signOut')` |
| `user` (Sign out, switch server, ending this device in the device list) | wiped after confirmation |
| `replaced` (a new sign-in finished while signed in) | kept: `stop('close')`, never a wipe; the same user's profile opens again |
| `account_deleted` | wiped, no question |

  `replaced` is needed where the page stays alive (Electron, mobile deep links). There the auth callback calls
  `session.current?.tokens.signOut()` while the old session is still current (`App.tsx:292`), its `onSignedOut` sets
  `sessionEnded`, and the effect cleanup wipes the store. P20.13c sends users through exactly this path.

- Confirmation: before a `user` sign-out count drafts, queued sends and unsettled actions of all accounts
  (`listDrafts`, `listActions`). Zero → no question. Else a dialog names the counts; Cancel changes nothing (no revoke,
  no push unsubscribe). If the count cannot be read, ask anyway without a number. P21.06a adds the states `sending`, `failed`
  and `unknown` and P21.05a the open composer to this count.
- Sign-in screen: say why ("Your session ended. Your drafts are still on this device."). Offer "Remove data from this
  device" with a confirmation when a persistent profile exists (`MailRuntimeStore.wipeProfiles`, `knownProfiles`).
- A kept store must survive somebody else's sign-in: today the wipe of a session that never learned its organization
  deletes **every** profile recorded for the server (`C/app/mailRuntimes.ts`, `stop`, P8.35/P8.36). Keep that rule for an explicit
  sign-out (KR45); it must not run for `expired`, `lockout` or `revoked`.
- Texts in English and Turkish (I-14).

**First red tests**

| File | Scenario | Expected |
|---|---|---|
| `CT/app-mail-runtimes.test.tsx` | Refresh gets 401 `unauthorized`; same user signs in again | sign-in screen; files and keys kept; draft and queued send are back; the send leaves once |
| same | Refresh gets 401 `session_revoked` | rows, keys and file gone |
| same | Another user signs in after `expired` | the first user's profile is not opened, not deleted |
| same | Sign out with 1 draft and 1 queued send, then Cancel / Confirm | nothing changed, no `DELETE /v1/sessions/current` / wiped |
| same | Signed in with a draft and a queued send; a second auth callback arrives without unmounting | `signOut` not in the store log; the draft is there; the send leaves once |
| `CT/device-security.test.tsx` | Five wrong codes | session ended, store kept |

**Acceptance.** Ending a phone's session from the web wipes the phone when it next reaches the server. An expired session
loses nothing. **Depends on.** P20.01; 02b on 02a (merge both before a release: the remote sign-out must never lose its wipe).

**Out of scope (both).** DPoP, automatic deletion of a kept store after some time (no decision exists).
**Critical path rules.** [credentials](../../../.claude/rules/credentials.md), [tenancy](../../../.claude/rules/tenancy.md) (migration), [contracts](../../../.claude/rules/contracts.md).
**Docs to update.** `docs/api/rest.md` (status mapping, product sign-in), `docs/architecture/data-model.md` (auth sessions), `docs/security/threat-model.md`, `docs/product/ux.md` (sign-in, sign-out), `docs/architecture/client.md`.

---

### P20.03 — The session persists sealed on the device

**Why.** Reloading the page or restarting the app signs the user out (seen live, L1). Afterwards cached mail is on the
disk but cannot be read, not even offline.

#### P20.03a — Sealed record and start

**Scope** (ADR-0029)

- New `C/session/sessionRecord.ts` [PROPOSED name]: IndexedDB database `towhom-session`, one record per `instanceId`. Sealed
  with `sealJson` (`C/store/crypto.ts`): refresh token, its expiry, pending `Idempotency-Key`, `ServerIdentity`,
  organization ID. **Never the access token.**
- Key from `PlatformAdapter.keyStore()` under its own name: `p-` + the first 32 hex digits of SHA-256 over
  `session|<length>:<instanceId>`. This form passes the Electron check (`PROFILE_RE`, `apps/shell-electron/src/ipc.cjs:11`),
  so no shell code changes. When `capabilities.secureKeyStorage` is false, or the sign-in chose "public computer", create
  neither record nor key.
- Write order: key into the record → request → new token into the record → use it. If a write fails, continue in memory.
- Start in `C/app/App.tsx` (`signedIn` starts as `null`, line 177):
  1. A sign-in callback in the address is tried first. If it gives a session, that session is used and replaces the record,
     only after the code exchange succeeded. If it does not (`denied`, `no_pending`, `expired`, failed exchange), the stored
     record is read and restored, and the sign-in error is a notice. Cancelling "Sign in again" (P20.13c) must not end a
     good session: on the web that route leaves the page (`location.assign`).
  2. Read only the record of the **configured** server. A record of server A is never sent to server B (I-12).
  3. Set the session and open the store with the organization from the record, without waiting for the network. Today
     `startMailRuntimes` needs `GET /v1/me` first: accept an optional `organizationId`, verify it later in the background;
     if the server names another one, close and open that profile.
  4. Handshake and refresh follow in the background.
  5. **App lock.** When an app lock record exists for the server, a restored session starts **locked**, and no mail content is
     mounted before the right passcode. Today `AppLockGate` (`C/features/security/DeviceSecurity.tsx:204-211`) keeps `locked`, the
     wrong-code count and the last activity in React state, so a reload on the lock screen would open the mailbox and reset
     the five attempts. Keep the wrong-code count beside the lock record; the right code or a new sign-in clears it. A
     sign-in just completed starts unlocked.
- Unreadable record, lost key or blocked IndexedDB → sign-in screen, no crash, mail store untouched. A *temporary* key
  store error → "Try again", record kept.
- Delete the record in every case where ADR-0029 deletes it (each reason of P20.02b).
- While the start is undecided show a neutral screen, not the sign-in form.

**First red tests** (new `CT/session-record.test.tsx`, plus the named file)

| Scenario | Expected |
|---|---|
| Sign in, unmount, mount `App` again | mail list, no sign-in form |
| Same with every request failing | cached mail readable, state "offline" |
| Crash between request and answer | the next start retries with the stored key |
| Public computer | no record, no key in any store; reload → sign-in form |
| Scan IndexedDB, `localStorage`, `sessionStorage` for `twr_` / `twa_` | no plaintext; the key has `extractable: false` |
| Record of server A, address set to B | no request to B carries A's token (E03) |
| Damaged record; missing key; IndexedDB throws | sign-in form; mail profile still opens after sign-in |
| Valid record and a `denied` callback / a callback without a pending login | mail list and a notice with the error |
| Real `App`, lock on, idle until the lock screen, remount | lock screen again; no mail in the DOM |
| Three wrong codes, remount, two more | lockout |
| `apps/shell-electron/tests/keyVault.test.cjs` | the session key name is accepted |

Extend `apps/client/e2e/offline.spec.ts`: it uses a fixed test session today and must use the real sign-in, then reload.

#### P20.03b — One active tab

**Why.** A refresh invalidates the previous access token and the local store admits one tab (`C/store/opfsPool.ts`), so two
live tabs break each other.

**Scope.** Before reading the record, `App` takes an exclusive Web Lock (new capability of the platform adapter, one lock
name per origin) and holds it for the life of the page. A second tab shows "ToWhom is open in another tab" and "Use here".
That button asks the first tab over a `BroadcastChannel` to stop. The first tab, in this order: saves the open composer to the
local store, finishes the running store write, closes the store, releases the lock, shows the same screen. Until P21.05a the
composer save is the plain local `saveDraft`; P21.05a then lists the takeover among its triggers. If the first tab does not
answer in 3 s [PROPOSED], take the lock with `steal`. A tab
opened by a mailbox-connect redirect never takes over: it delivers the callback to the active tab, else shows today's
notice. Without Web Locks (unknown on `capacitor://`) continue as a single window.

**First red tests** (`CT/session-tabs.test.tsx`, fake lock manager): two `App`s → one refresh in total; "Use here" → the
second opens the store, the first has closed it; type in tab 1 and take over from tab 2 within 100 ms → tab 2 lists the draft with
the full text; the first tab hangs → takeover after 3 s; a connect callback in a second
tab leaves the first tab's session alone.

**Acceptance (both).** Chromium, Firefox and WebKit: sign in, reload, the mail is there. Electron: close, open, the mail is
there. Offline reload shows cached mail. **Out of scope.** DPoP; protection of a copied browser profile (say so in the UI
text of ADR-0002); mobile device runs are not a merge gate.
**Depends on.** P20.01, P20.02.
**Critical path rules.** [credentials](../../../.claude/rules/credentials.md) (read it although the path is client code), [shells](../../../.claude/rules/shells.md) if a shell file changes.
**Docs to update.** `docs/security/threat-model.md`, `docs/architecture/client.md` (secret storage, start), `docs/product/ux.md` (sign-in, tabs, public computer), `docs/quality/acceptance-matrix.md` (E03, E04 evidence).

---

### P20.04 — The sent mail stays in Gmail's Sent

**Why.** A mail sent with ToWhom does not appear in Gmail's Sent and its draft stays. If the user deletes that draft, no
trace of the mail is left in their account. Proven live: same Message-ID → no Sent copy; different ID → Sent copy.
Decision: [ADR-0031](../../adr/0031-gmail-one-message-one-row.md). This task needs its own security review (double send).

#### P20.04a — Draft and submitted mail carry different Message-IDs

**Scope** (IMAP/SMTP only; JMAP submits the draft object and keeps its ID)

- **Outgoing ID [PROPOSED form]:** `stable_message_id(operation, domain)` (`PI/smtp.rs:456`; today used only by tests). Every retry of
  one send computes the same value and nothing has to be stored. `domain`: the `From` domain if the function accepts it,
  else the domain of the draft's own ID, else `towhom.invalid`. The draft keeps its random ID (`compose_from`,
  `backend/crates/service/src/drafts.rs`). If both IDs are equal (a test uses one UUID for both), refuse before SMTP.
- **New trait method** in `PC/lib.rs` [PROPOSED name] `outgoing_message_id(draft_headers, operation) -> Option<String>`.
  Default: the draft's own ID (JMAP, fakes). IMAP: the outgoing ID. Forward it in `W/adapters.rs` (`AnyAdapter`) and
  `W/routing.rs`, otherwise the default hides the IMAP version.
- **`do_submit`** (`PI/adapter.rs:1113`, the operation is the unused `_key`): after reading the draft, replace exactly the one `Message-ID`
  field, then `OutgoingMessage::prepare`. Everything else stays byte for byte: `In-Reply-To`, `References`, `Date`, MIME
  boundaries, attachments. `Bcc` stays in the Sent copy and never goes on the wire. `append_sent_copy` appends the
  message **with the outgoing ID**, and both Sent lookups use it.
- **`sent_lacks_message_id`** (`W/account.rs:777`): fetch the draft's headers, ask the adapter for the outgoing ID, look for **that** ID
  in Sent, store **its** keyed hash in `message_id_hash`. The rest of `check_sent` is unchanged.
- `reconcile_sent` compares hashes only and needs no change.

**What must stay true**

| Case | Behaviour |
|---|---|
| Lost final reply after `DATA` | `unknown_outcome`, never submitted again; becomes `sent_reconciled` when a Sent copy with the outgoing ID arrives |
| `retry_wait` recorded by an older version | next attempt runs `check_sent` again and overwrites the old hash |
| `accepted` / `unknown_outcome` recorded by an older version | keep their stored hash (the ID they were sent with); not touched |
| Draft saved by an older version or edited in another client | any valid ID is accepted; the outgoing ID is computed at send time |
| Draft without a usable ID | as today: no evidence, then a definite refusal before SMTP |
| Reply to a message we sent | threads through the Sent copy, which holds the outgoing ID |

**First red tests**

| File | Scenario | Expected |
|---|---|---|
| `PIT/submit_sent_copy.rs` | Submit a draft (`ProviderSaves`) | wire ID = `<operation@from-domain>`, ≠ draft ID; Sent is searched for the wire ID; other header bytes equal |
| same | Sent holds the wire ID / only the draft ID | draft expunged / draft stays |
| same | `ClientAppends` | the appended copy has the wire ID |
| same | Reply draft with folded `References`, Turkish subject, `Bcc` | threading headers unchanged, no `Bcc` on the wire |
| same | Internationalized `From` domain | an ASCII outgoing ID, accepted by `OutgoingMessage::prepare` |
| `WT/wiring.rs` | A fake with its own outgoing ID; Sent already holds a message with the *draft's* ID | the check is clear; hash of the outgoing ID recorded |
| same | `ambiguous_submission`, then a Sent copy with the outgoing ID | `sent_reconciled`, `sent_count` 1 |
| same | Attempt 1 fails before `DATA`, attempt 2 succeeds | both use the same ID |

Unchanged and green: `property_no_automatic_duplicate_send` (`PST/send.rs`), every `*_never_confirms_*` test in
`WT/wiring.rs`, `PST/chaos.rs`. In `PIT/stalwart_contract.rs` the adapter test uses UUID `…d9` for the draft ID **and** the
operation: give the draft another ID and expect the outgoing one in Inbox and Sent.

#### P20.04b — The draft goes when the Sent copy appears later

**Why.** Gmail may file the Sent copy after `do_submit` has looked. Then the draft stays forever.

**Scope.** When `AccountWorker::reconcile_sent` moves a send to `sent_reconciled`, remove its provider draft. New trait method
[PROPOSED] `remove_draft(account, draft)`; default `Ok(())` (JMAP moved the draft object). IMAP: only inside the mapped
Drafts folder, only if the UIDVALIDITY matches **and** the message there still has the draft's Message-ID, only
`UID EXPUNGE` of that UID; already gone = `Ok`. Best effort: a failure is retried in the next cycles, at most 5 times
[PROPOSED], and never changes the send state. An `unknown_outcome` that was not reconciled keeps its draft.

**Durable marker.** Nothing deletes `provider_drafts` rows, so "the draft row still exists" would match every past send at every
start. Deleting the row is no marker either: `operation_dedupe_draft_fkey` is `ON DELETE CASCADE`
(`backend/migrations/20261209000012_send_state.up.sql`) and would remove the send operation, its state and its idempotency
record, which P21.06 polls. **The `provider_drafts` row is never deleted here.** A migration adds to `operation_dedupe` a nullable
`draft_removed_at` and an attempt counter [PROPOSED names]. Existing reconciled sends are marked done by the migration, so an
upgrade does not go through old mail. After a restart select only `sent_reconciled` sends without the marker and with attempts
left; set the marker on success, when the draft is already gone, and when the adapter has nothing to remove (JMAP).

**First red tests.** `WT/wiring.rs`: Sent copy arrives one cycle later → draft gone, one `remove_draft`; never arrives →
draft kept; first removal fails → next cycle removes it; the worker restarts twice after a reconciled send → one `remove_draft` in
total, and `getOperation` still answers. Fresh and upgrade migration tests (`backend/crates/storage/tests/migrations.rs`). `PIT/submit_sent_copy.rs`: another message at that UID → no
`UID STORE`, no `UID EXPUNGE`.

**Acceptance (both).** Gmail after one send: Sent 1, Drafts 0, one copy at the recipient (checked live in P23.02). On a server
that keeps no copy: Sent 1 as today. If the Sent copy never shows up, the draft remains and is not presented as "not sent".

**Out of scope.** The status on screen (P21.06), the display name in `From` (P21.07), JMAP.
**Depends on.** Nothing; 04b on 04a.
**Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md); 04b also [tenancy](../../../.claude/rules/tenancy.md) (migration).
**Docs to update.** `docs/architecture/providers.md` (SMTP submission, reconcile and Sent copy, canonical contract), `docs/architecture/sync.md` (send chain, drafts and send engine), `docs/architecture/data-model.md` (04b: send operations), `.claude/rules/sync-send.md` (reconcile by the outgoing ID; keep it under 60 lines).

---

### P20.05 — Client: user work never waits for the envelope fill

**Why.** After connecting, the screen said "Your mailbox is connected" and "No active mailbox yet" together for more than a
minute; Send waited behind the download of old subjects. ADR-0032.

#### P20.05a — Envelope fill in its own lane

**Scope**

- `C/sync/runtime.ts`: `runOnce()` no longer awaits `envelopes.fill()`. After a successful sync it starts the fill lane if it
  is idle. At most one fill per runtime; a trigger during a fill starts one more afterwards.
- `kick()` calls `onChange` after **each** iteration that changed something, not once after the `while (this.again)` loop.
  The fill calls `onChange` after every stored answer (new callback in `C/sync/envelopes.ts`).
- `stop()` aborts the running fill request (`signal`), and nothing is written to the store afterwards. `MailRuntimes.stop()`
  waits for the lane before it closes or wipes the store.
- A failed fill keeps the run `online`. On `429` it waits at least `Retry-After`; actions and sends go on.
- The end of the undo delay starts a run even when the composer is closed: after each run the runtime sets one timer for the
  earliest `sendAfter` / `sendAt` of its queued drafts.

**First red tests** (`CT/sync-runtime.test.ts`, `getMessageEnvelopes` returns a promise that never settles)

| Scenario | Expected |
|---|---|
| First run | `onChange` called, rows readable, `kick()` resolved |
| Second `kick()` with a queued send | `createDraft` and `sendDraft` called |
| Undo delay ends, nobody kicks | the send leaves at `sendAfter`, not at the next 30 s tick |
| `stop()` while the request hangs, answer arrives later | request aborted, 0 store writes, store closed |
| 3 kicks during a fill | 1 fill in flight |

`CT/envelopes.test.ts:182` ("in the same run") changes: the requirement is now "after the run, without blocking it".

#### P20.05b — A new mailbox appears by itself

**Cause.** `startMailRuntimes().once()` stores the accounts from `GET /v1/accounts` but never calls `onChange`, and nothing asks
for a new pass when onboarding connects a mailbox; the workspace reads `listAccounts` only when `refreshKey` changes.

**Scope**

- `C/app/mailRuntimes.ts`: call `onChange` when a pass added, removed or changed an account. New `kick()` on `MailRuntimes`:
  one account pass, then `kick()` of every runtime.
- `C/features/onboarding/Onboarding.tsx`: new `onConnected(mailbox)` at step 3 → 4 (today only `onFinish`, after step 6).
  `C/app/App.tsx` calls `MailRuntimes.kick()` there, and after a mailbox was disconnected in Settings.
- Give the shipped composer the same `kick` through `MailArea` and `SignedInMail` to `MailWorkspace`. Do **not** pass `actions`:
  that would mark mail as read on opening (P21.02).

**First red tests** (`CT/app-signed-in-mail.test.tsx`): the backend lists a new account after onboarding step 3 → it is in the
mail tree without a section switch and before any 30 s tick; "No active mailbox yet" is gone. The account vanishes from the
list → no crash, the others stay. `GET /v1/accounts` fails → old accounts stay, the next pass repairs it.

**Acceptance (both).** After "Connect", the mailbox is visible within one server round trip; rows appear as soon as the server
has them; Send leaves when the undo delay ends, also during the fill.
**Out of scope.** Faster envelopes (08), live push instead of polling (P21.09), wiring mail actions (P21.02).
**Depends on.** Nothing. 05b on 05a (same files).
**Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md).
**Docs to update.** `docs/architecture/sync.md` (Runtime P6.10, Shipped app P8.33, Message envelopes), `docs/architecture/client.md`.

---

### P20.06 — Worker: user work first

**Why.** A mail waits until the whole mailbox is synced, and does not leave at all while sync is failing. ADR-0032.

#### P20.06a — Actions and sends before the delta, between pages, and on time

**Scope**

- `W/account.rs`, `cycle()` (today delta → classification → `reconcile_sent` → actions → backfill → sends):
  1. `run_actions`, then `run_sends`, before the delta, always.
  2. The same two after every committed delta page. `sync_until_caught_up` (`PS/pipeline.rs`) gets an async hook between
     steps, or `delta()` steps the engine itself. A hook error of kind lease lost stops everything.
  3. A delta error is remembered, the user work of this cycle has already run, then the error is returned as today.
     `reconcile_sent` stays after the delta.
- **Listing down.** `AccountWorker::start()` calls `sync_folders()` and returns its error, so `cycle()` is never reached; the task
  ends, waits `retry_after` (30 s) and starts again. On a provider failure other than a refused login, `start()` therefore
  loads the stored map (`PgSyncStore::folder_map`), hands it to the adapter, runs the user work and then reports the error.
  `use_folder_map` takes the special use from the last listing, which is empty here: hand over the stored folder roles too,
  otherwise Drafts, Sent and Trash cannot be found. During the retry pause the due-work poll below keeps running.
- **Paused scheduled send.** With sends before the delta, a due scheduled send whose draft was changed elsewhere is paused inside
  `submit_one` (`check_scheduled_draft`, `PS/send.rs`), and nobody says so: `run_sends` never calls `notify`, and the later
  delta finds nothing left to pause. `run_sends` calls `notify(record, Some(DRAFT_CHANGED))` when `submit_one` returns
  `provider_draft`.
- `wait()` (`W/account.rs:882`): besides the mail notice, poll the database every 2 s [TARGET] for due work of this account: a due
  `mail.action` job or a send with `due_at <= now`. One cheap indexed query; no provider call. A wake-up for user work does
  **not** hint a delta run.
- **Never drop a running `wait_for_change`.** `ImapSession::idle` (`PI/idle.rs`) sends `DONE` only at its own end. If a `select!`
  drops the future, the kept session is in the middle of an IDLE; the next wait gets a protocol error, drops the connection
  and sleeps for the whole interval, so notices are lost and extra logins follow. Keep the future pinned while the poll and
  the user work run (commands use the other connection), or add a stop signal that makes `idle` send `DONE` and read the
  completion. The fake's wait may be dropped safely, so `WT/wiring.rs` cannot show this.
- Action order per account, the Sent check before every submission, `keep_lease` before every provider effect and "a running
  submission is never cut" stay.
- Actions now run **between snapshot pages** that were listed earlier. A page may still name a message where it no longer is.
  The adapter therefore remembers what it changed since the listing and corrects the remaining pages (moved key dropped,
  flag as written). P20.10 relies on this.

**First red tests** (`WT/wiring.rs`)

| Scenario | Expected |
|---|---|
| `changes` fails with `Transient`, one send is due | `sent_count` 1; the cycle still reports the error; today 0 |
| Call log of a cycle with a due send, an action and a pending delta | `apply` and `submit` before `bootstrap` / `changes` |
| 3 pages; a send falls due after page 1 | submitted before page 2 is committed |
| Idle worker, no notice; a send falls due | submitted within 2 s of test time, no extra `changes` call |
| Archive between pages 1 and 2, message listed on page 2 | it does not come back to the inbox |
| Through `Worker::drive`: `list_folders` always fails, one send is due (`TestAdapter` needs a failure hook for `list_folders`) | `sent_count` 1; the error is reported; a send that falls due during the retry pause leaves too |
| A scheduled send is due, its draft vanished and that is not synced yet | 0 sent, state `provider_draft`, exactly one `operation.updated` with `draft_changed` |
| `PIT/delta_idle.rs`: work falls due during an IDLE | the connection is reused, 1 login, a later notice still arrives |
| The lease is taken during the hook | no further provider call (`a_worker_that_lost_its_lease_mid_cycle_submits_nothing_more` stays green) |

#### P20.06b — User work during one long listing

**Why.** On IMAP the first page is one adapter call that lists every folder (`take_snapshot`, `PI/adapter.rs:527`). "Between pages" does not
reach inside it.

**Scope.** While `engine.step()` runs, the worker also polls for due work and runs it on the **same** connection. The session
mutex already serializes: `with_session` is taken per folder. Take it per command group instead (one listing chunk of
P20.07b), and have each closure open its own mailbox again, because user work may have selected another one. No second connection
(ADR-0032). Both sides stop when the lease is lost; a running submission finishes first.

**First red tests.** `WT/wiring.rs`: a new hook makes `bootstrap` wait on a `Notify`; a due send is submitted **before** the test
releases it. `PIT/scripted.rs`: `apply` during a 5-chunk listing → its commands appear between two chunks, the listing is
complete and correct.

The hook also hands the engine's **in-memory** generation to `run_action`; P20.10 needs it.

#### P20.06c — One undo delay, not two

**Finding.** The client holds a send for 5–30 s, default 10 s (`C/composer/undoSend.ts`); the engine then adds another 10 s (`SendConfig.undo_window_ms`,
`PS/send.rs:372`) in which the app offers no undo. **[PROPOSED] decision:** one delay, the one the user sees.

**Scope.** `SendDraftRequest` gets an optional integer `undo_window_seconds`, 0–30. Absent = the server's 10 s (older clients, agents,
other API users). The first-party dispatcher (`C/sync/drafts.ts`) sends 0, because its hold is over. With `send_at` it is
`400`. It is not part of the payload digest, so a replay under the same key returns the first operation. An agent send
with the field is `400`: the approval path keeps the server window. `request_send` takes the window from the request.

**First red tests.** `backend/crates/server-api/tests/drafts.rs`: 0 → `due_at` = now; absent → now + 10 s; 31 or −1 → `400`; together
with `send_at` → `400`; same key again without the field → same operation. `CT/drafts-dispatch.test.ts`: the dispatcher sends 0.

**Acceptance (all).** Send on an idle account: the provider accepts within 10 s + a few seconds [TARGET ≤ 25 s during a first sync].
An archive reaches the provider in ≤ 5 s [TARGET]. Sync is down (listing fails) but submission works → the mail leaves.
**Out of scope.** A second connection, live push to the client (P21.09).
**Depends on.** 06a: P20.07b first (shorter commands). 06b: 06a and 07a. 06c: independent; contract change.
**Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md), [contracts](../../../.claude/rules/contracts.md) (06c).
**Docs to update.** `docs/architecture/sync.md` (Sync worker wiring, send request), `docs/api/rest.md` (06c), `docs/product/ux.md` (Undo Send, 06c).

---

### P20.07 — The first sync survives

**Why.** On a large mailbox the first sync may never finish: the account lease lasts 90 s and is renewed only before the
listing. After 90 s nothing can be stored and the next attempt starts from zero. Known from code, not seen live.

#### P20.07a — Lease heartbeat

**Scope.** `W/process.rs`, `drive_inner`: a companion task renews the lease every `lease_ms / 3` while the account is driven, start included
(`LeaseManager::renew`). It only sets a "lost" flag that `keep_lease` reads; it never cancels a running call, because a cut
submission would become `unknown_outcome`. Watchdog: if the worker reports no progress (a provider command answered, a page or
job committed) for 5 minutes [TARGET], stop renewing, so a hung process loses the account. After the end of the task no
renewal may happen. `Worker::claim` must not claim an account this process already drives: today it raises the epoch in the
database and then drops the claim.

- **Migration.** The epoch is raised inside `towhom_conn_lease_claim(owner, limit, seconds, now)`, which cannot leave accounts
  out. A new migration pair adds an array of excluded accounts (the ones in `running`), with the same owner role, `REVOKE`
  and `GRANT` as in `backend/migrations/20261209000009_connection_leases.up.sql`.
- **After the watchdog fired.** An installation usually has one worker, and nobody else can take the account over. Once the
  lease has expired and no submission is running, the process ends the hung task and removes the account from `running`, so
  it can claim it again with a new epoch.

**First red tests** (`WT/wiring.rs`; add an `on_bootstrap` hook to `TestAdapter` like `on_submit`)

| Scenario | Expected |
|---|---|
| `bootstrap` lasts 95 s of clock time, moved in steps so the heartbeat can run; a second worker tries to claim | claim empty; rows stored; epoch unchanged; `bootstrap(None)` called once |
| No progress for more than 5 minutes | renewal stops, another worker takes over, the first writes nothing |
| The same with **one** worker | the hung task is ended after the lease expired; the same process claims the account with a higher epoch and syncs |
| A claim while this process drives the account | epoch unchanged |
| Takeover while a submission runs | that submission ends normally, no second one |

#### P20.07b — No command covers more than 500 messages

**Scope.** One IMAP command must end within 60 s (`PI/wire.rs`, `command_timeout`), but one `UID FETCH` can name 20,000 UIDs (`LIST_WINDOW`) or 400
unlimited ranges. `PI/uidset.rs`: split by **number of UIDs** (500 [TARGET]) as well as by ranges. Use it for flags, metadata, thread
headers and `X-GM-MSGID` (`PI/delta.rs`, `PI/fetch.rs`), and for the Message-ID scan (`PI/sent.rs`). To list a folder, first ask for the UIDs with
`UID SEARCH` (one answer line per window), then fetch in chunks: fixed UID windows would cost hundreds of empty commands on a
sparse folder. Keep "mail that arrived after `EXAMINE` is included" and the `n:*` rule.

**First red tests** (`PIT/delta_idle.rs`): 5,000 consecutive UIDs → no `UID FETCH` names more than 500; 3 messages with UIDs up to 900,000 →
fewer than 60 commands [PROPOSED bound]; a message arriving during the listing is found; a scripted server that delays each
line → no timeout with a short `command_timeout` (add a delay field to `Script`).

#### P20.07c — Do not download bodies nobody reads

**Scope.** The worker uses `NoBodies` (`W/main.rs:105`), whose comment says "nothing is fetched". The engine still downloads the 50 newest messages
in full and drops them (`PS/engine.rs:242-258`). `BodySink::wants_bodies()`, default `true`, `NoBodies` → `false`; the engine and
`PS/backfill.rs` ask it. Forward it in `Shared<B>` (`W/process.rs:99`), or the wrapper hides it. A history backfill with such a sink
completes at once without a provider call and with 0 fetched bodies.

**First red tests.** `PST/initial_sync.rs`: 60 messages, `NoBodies` → 0 `fetch_message`, today 50; a real sink still gets 50.
`PST/delta_backfill_batch.rs`: backfill with `NoBodies` → `Done`, 0 fetches. `WT/wiring.rs`: the same through `Worker`.

**Acceptance (all).** A synthetic mailbox of 40,000 messages on the local Stalwart, with a delay proxy, reaches `Live` in one generation;
0 timeouts, 0 lost leases. Record the numbers in `docs/benchmarks/`; do not present them as Gmail speed.
**Out of scope.** Inbox first (D6) and a checkpoint that survives a restart (D10): follow-ups, open them only after measuring.
**Depends on.** Nothing. **Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md); 07a also [credentials](../../../.claude/rules/credentials.md) (leases) and [tenancy](../../../.claude/rules/tenancy.md) (migration, with the fresh and upgrade tests).
**Docs to update.** `docs/architecture/sync.md` (Initial sync, worker wiring), `docs/architecture/data-model.md` (connection leases), `docs/architecture/providers.md` (listing).

---

### P20.08 — Envelopes in one batch per folder

**Why.** Measured live: 50 subjects took 24.8 s, and Gmail reported throttling. ToWhom opens the folder again and downloads the
whole message for every single subject. ADR-0032. **No further live run before this task is done.**

#### P20.08a — No second `EXAMINE` of an open folder

**Scope.** `fetch_raw` (`PI/fetch.rs:50`): if the session already has this mailbox open (`self.selected`, `PI/session.rs`) with the same UIDVALIDITY,
skip `EXAMINE`. If the UID is not found, `EXAMINE` once and try again, because new mail may not be visible yet. Mailbox closed,
connection new or UIDVALIDITY unknown → as today. `BODY.PEEK` stays (I-07).
**First red tests** (`PIT/scripted.rs`): two reads in one folder → 1 `EXAMINE`; A, B, A → 3; a message that arrived after opening is found;
a folder with a new UIDVALIDITY answers "not found", never another message.

#### P20.08b — Bulk header read in the provider

**Scope.** `ProviderAdapter::fetch_headers(messages) -> per message result`; default: one by one, so JMAP keeps working. IMAP: group by folder, one
`EXAMINE` + one `UID FETCH <set> (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SENDER TO CC BCC REPLY-TO SUBJECT DATE)])` per folder.
Forward it in `W/adapters.rs` and `W/routing.rs`; add it to `StreamSource` (`backend/crates/service/src/streams.rs`).
**First red tests** (`PIT/scripted.rs`): 50 messages of one folder → at most 3 commands; two folders → 2 `EXAMINE`; one expunged UID → only that one
missing; one unparseable header → only that one missing; connection lost → error for all.

#### P20.08c — Contract and service: headers first, preview second

**Scope.** `contracts/openapi.yaml` first. `EnvelopeRequest` gets an optional `parts`: `headers` or `preview`. Absent = today's full
envelope, so older clients keep working. `headers`: addresses, subject, date through 08b; no `snippet`, no `attachments`.
`preview`: the full envelope of ADR-0028 (whole message up to 4 MiB, else headers). `message_envelopes`
(`backend/crates/service/src/envelopes.rs`) keeps grants, quota, `missing`, the `mail:body` scope for agents, and stores nothing (I-06).
**First red tests** (`backend/crates/server-api/tests/envelopes.rs`): `headers` for 50 → one bulk call, 0 full reads; no field → same answer as today;
unknown value → `400`; the canary scan finds nothing in database and log; another tenant's ID → `missing`.

#### P20.08d — Client: show headers at once, then fill previews

**Scope.** `C/store/migrations.ts` (next version): envelope state per message: none, headers, complete, preview unavailable. Existing envelopes are
"complete". `C/store/localStore.ts`: `listMissingEnvelopes` per step; `putEnvelope` for headers must not overwrite a complete envelope, and a preview
re-indexes search and the attachment explorer. `C/sync/envelopes.ts`: headers for the newest first; then previews, visible rows first (IDs
handed in by the list), then newest. One preview request at a time; after `429` or `503` pause and let user work go first. The UI shows
nothing for a pending preview: not "no preview", not "no attachments".
**First red tests** (`CT/envelopes.test.ts`, `CT/local-store-migrations.test.ts`): subject visible after step 1, `has attachments` unknown; after step 2
snippet, attachment and search hit; a visible old row gets its preview before newer hidden rows; reload between the steps → step 2
continues; a store of the previous version upgrades without a new download.

**P20.08 also covers the Sent scan before each send** (put it into 08a or its own commit): `do_find` (`PI/adapter.rs:1226`) reads the Message-ID of
**every** message in Sent before every send. Keep per (folder, UIDVALIDITY) the highest scanned UID and a keyed digest per UID, in
memory only, key random per process (I-06). Next time read only newer UIDs. A cached hit is confirmed by reading that UID again,
so a message removed meanwhile is no hit. Red test (`PIT/submit_sent_copy.rs`): 5,000 messages in Sent, two lookups → the second
does not start at UID 1; plus the hit that was expunged. `a_sent_message_the_provider_removed_before_the_submission_never_confirms_it` stays green.

**Acceptance.** 50 headers of one folder ≤ 3 IMAP commands; first 50 subjects of a new account ≤ 15 s [TARGET]; opening a mail during the
fill ≤ 1.5 s [TARGET]. **Out of scope.** A bulk call for JMAP; storing subjects on the server (rejected in ADR-0032).
**Depends on.** 05a (own lane); 08c on 08b; 08d on 08c.
**Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md), [contracts](../../../.claude/rules/contracts.md) (08c).
**Docs to update.** `docs/architecture/sync.md` (Message envelopes), `docs/architecture/providers.md` (canonical contract), `docs/api/rest.md`, `docs/architecture/client.md` and `docs/architecture/data-model.md` (client schema).

---

### P20.09 — Gmail archive and an honest undo

**Why.** Archiving a Gmail message reports success and changes nothing. And "Undone" appears although nothing was undone; this
affects every IMAP account. ADR-0031.

#### P20.09a — Archive is `UID MOVE` INBOX → `\All`

**Scope**

- `PI/mutate.rs`: replace `ArchiveTarget::RemoveInboxLabel` with a Gmail target that names the `\All` mailbox. `archive_target`: a chosen folder
  still wins; else on Gmail the mailbox with special use `\All` (never by name; it is localized); no visible `\All` or no
  `MOVE` capability → `Unavailable`. Never `\Deleted`, `EXPUNGE` or `X-GM-LABELS` for an archive, also not through the copy
  fallback of `move_messages`.
- `PI/adapter.rs`, `do_apply`, `Archive` on Gmail: the source is the **INBOX** copy. If the key names another folder, find it by `gm_msgid` in the
  known state, else `UID SEARCH X-GM-MSGID <n>` in INBOX. No INBOX copy → `applied: false` (already archived), no error.
- `Move { to: INBOX }` of a Gmail message that is not in Trash or Spam = `UID COPY` from `\All` to INBOX. From Trash or Spam it is a move.
- Keep in step: `PI/capability.rs` (archive semantics without `\All`), `ArchiveMap` in `backend/crates/provider-presets/src/preset.rs`, module comments.

**First red tests** (`PIT/mutations.rs`; adapter cases in a new `PIT/gmail_actions.rs`)

| Scenario | Expected |
|---|---|
| Archive UID 4 of INBOX, All Mail named in Turkish | `UID MOVE 4 "<that name>"`; no `X-GM-LABELS`, `\Deleted`, `EXPUNGE` |
| Archive with an All Mail key; the message is in INBOX | `UID SEARCH X-GM-MSGID`, then the move from INBOX |
| Archive a message that is not in INBOX | `applied: false`, no move |
| `\All` hidden from IMAP, or no `MOVE` | `Unsupported`; the operation fails visibly, the row comes back |
| Back to INBOX from All Mail / from Trash | `UID COPY` / `UID MOVE` |
| Not Gmail | the `\Archive` rules as today |

`archive_map_and_gmail_archive` (`PIT/mutations.rs:294`) expects the refuted command and changes.

#### P20.09b — "Undone" only when it is true

**Scope.** `C/features/mail/mailActions.ts`, `undoBatch` adds `c.messageIds.length` whatever happened. Return `{ undone, notUndone }`: `cancelled` / `dismissed` count the
chunk; `compensated` counts the distinct message IDs in the returned actions; the rest is not undone. A store error for one chunk
does not hide the others. `compensated` moves are only queued, so their notice says "being moved back", not "Undone". `MailActions.tsx` / `MailWorkspace.tsx`: "Undone", "{n} of {total} undone", or "Could not be undone. {n} messages are in
{folder}." The folder is the action's destination (Trash, Archive or All Mail, the chosen folder). EN + TR.

**First red tests** (`CT/mail-actions.test.ts`): trash 1 message, send, the sync removes the row and adds one with a **new** ID in Trash → `undone` 0, `notUndone` 1
(today 1); 3 messages of which 1 is gone → 2 and 1; not yet sent → all undone. `CT/mail-workspace.test.tsx`: the notice names Trash.

**Acceptance (both).** An archived Gmail message leaves the inbox and stays in All Mail with its star. The app never says "Undone" for a
message that is still in Trash. **Out of scope.** Making undo work after a sync (10), spam (P21), passing `actions` to the app (P21.02).
**Depends on.** Nothing; 09a and 09b are independent.
**Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md) (09a).
**Docs to update.** `docs/architecture/providers.md` (archive map, presets), `docs/architecture/sync.md` (Undo P11.06), `docs/product/ux.md` (Mail actions and undo).

---

### P20.10 — A moved message keeps its identity

**Why.** After archive, delete or move the next sync deletes the row and creates a new one. Undo then finds nothing, and snooze,
corrections and the cached text are lost. ADR-0031; all IMAP providers.

**Scope** (one atomic change, no migration)

- `PS/batch.rs`: `ItemOutcome::Applied` carries the `new_key` that the adapter already returns (`CommandOutcome`, today dropped at lines 121-123). The enum loses
  `Copy`; adapt its users.
- `W/actions.rs`: `run_action` hands the re-keyed items to `finish`, which rewrites them in the **same transaction** as the operation state, behind the fence:
  `messages.provider_key`, the location (old folder out, new folder in, `provider_uid`), one `message.updated` change and webhook with the new
  folders. Put the SQL into `PS/pg.rs` beside `upsert`, so payload and event stay equal.
- A partially failed or deferred batch re-keys the items that did move, otherwise the retry addresses a message that is gone.
- Not rewritten: no `COPYUID` mapping (`new_key` absent), or the new key already belongs to a live row (`messages_provider_live_key`). Check inside the
  transaction; a conflict must not fail the operation. P20.09b then tells the truth.
- A provider draft that is moved: `provider_drafts` keeps its old key as today; do not touch it here.
- **During a running snapshot** (P20.06a): set `sync_generation` of a re-keyed row to the generation being written, or the final sweep
  (`commit_snapshot_page`) deletes it, because the listing did not contain the new key. The old key must not be inserted again from a later page.
  **The stored checkpoint does not hold that value yet:** `InitialSync::reconcile` and `restart` raise the generation only in memory, and
  the store learns it with page 1. An action that runs during the first listing (P20.06b) must therefore get the engine's
  in-memory generation through the hook and pass it to `run_action` / `finish`; never read it from the database here.
- Next delta: "old key vanished" finds no row; the new key finds the same row. No duplicate `message.received`.

**First red tests**

| File | Scenario | Expected |
|---|---|---|
| `WT/wiring.rs` (an IMAP-like fake that returns a new key) | Trash → delta | same row UUID, location Trash, 0 `message.deleted`, 0 `message.created` |
| same | then "move to INBOX" | reaches the provider with the Trash key |
| same | the same **before** the delta | reaches the provider; today no command is sent |
| same | new key already live / no mapping | operation `applied`, row not rewritten |
| same | item 1 moved, item 2 deferred, retry | item 1 not addressed again under the old key; both end up moved |
| same | move between snapshot pages 1 and 2 | same UUID after the sweep, once in the list |
| same | reconciliation snapshot with several pages; move while `bootstrap(None)` is waiting | same UUID after the sweep, 0 `message.deleted` |
| same | lease lost before `finish` | nothing rewritten |
| `PIT/stalwart_contract.rs` | archive, delta, back | INBOX 1, Archive 0 |

**Acceptance.** On an IMAP account: archive, delete or move, wait 90 s, Undo → the message is back in its folder with its snooze and cached
text. **Known limit until P20.11:** an *archived Gmail* message moves onto the All Mail copy, which already is a live row, so this one
case stays "could not be undone". Trash and move to a label work. **Out of scope.** Moves made in another client (they get a new row).
**Depends on.** 09a, 09b, 06a, 06b.
**Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md), [tenancy](../../../.claude/rules/tenancy.md) (tenant writes).
**Docs to update.** `docs/architecture/sync.md` (batch, undo, reconciliation), `docs/architecture/data-model.md` (sync store), `docs/api/webhooks.md` if an event changes.

---

### P20.11 — One Gmail message is one row

**Why.** Gmail shows each label as a folder. About 1,600 messages became about 3,350 rows: one mail appears two or three times in a
conversation and in search, and everything is downloaded as often. ADR-0031.

**Live facts to build on.** The All Mail UID survives archive and its undo. It **changes** when a message returns from Trash. A move to Trash removes
every other copy. Flags are shared by all copies. A label change raises `MODSEQ` in All Mail.

#### P20.11a — Grouping in the adapter

**Scope** (`PI/adapter.rs`; server without `X-GM-EXT-1`: no change)

- `take_snapshot` and `do_changes` group by `X-GM-MSGID` and emit one `RemoteMessage`; `locations` = all folders that hold it. `Known` already has
  `gm_msgid`; add an index `gm_msgid → {(folder, uid)}`. The store already takes several locations (`set_locations`, `PS/pg.rs:796`).
- Canonical key: Drafts copy, else `\All`, else Trash or Spam, else INBOX → Sent → other labels by folder ID. Flags come from the canonical copy; thread
  headers are read once per message, not per copy.
- A copy leaves a folder → `Upsert` with fewer locations. No copy left → `Vanished` with the canonical key. The canonical copy changes (Trash,
  return from Trash, draft sent) → `Vanished(old)` before `Upsert(new)`. For a move made **by ToWhom** the row was already re-keyed (P20.10).
- A label can change in one folder of a run before it is seen in another. Build the groups after all folders of the run were read.
- `do_apply`: from the canonical key find the needed copy (state, else `UID SEARCH X-GM-MSGID`). Seen and star: any one copy. Trash: from INBOX if there, else
  from `\All`. Move to a label: `UID MOVE` from INBOX if there, else `UID COPY` from `\All`; other labels stay. `new_key` = the canonical key after the
  command: unchanged after archive, move and archive undo; the Trash copy after delete; looked up again after a return from Trash.
- `save_draft` returns `gm_msgid: None`, while a later "vanished" key carries the number, so `pause_changed_drafts` (`PS/send.rs`) misses it. Compare drafts by folder,
  UIDVALIDITY and UID. This makes a scheduled send pause at once when its draft was changed in Gmail.
- `\All` hidden from IMAP → the fallback order. If it could not be read in this run, the run is transient (P20.12a), so keys never flip.
- Existing installation: the next worker start takes a snapshot, and its sweep removes the extra rows. State that hangs only on a removed copy is lost
  and each removal emits `message.deleted`. Accepted in ADR-0031 because no installation holds data to keep; write it into the release notes.

**First red tests** (new `PIT/gmail_dedupe.rs`)

| Scenario | Expected |
|---|---|
| One message in INBOX, All Mail, Important, Starred | 1 message, 4 locations, All Mail key |
| It leaves INBOX | 1 `Upsert` with 3 locations, 0 `Vanished` |
| Trash in another client; back again | `Vanished` old, `Upsert` new; never two live messages |
| All Mail hidden; two equal `X-GM-MSGID` in two accounts | still 1 row per account; never merged across accounts |
| A draft | the key stays in Drafts; send and update still find it |
| Archive, 90 s, undo; trash, delta, undo | same row in the store (`WT/wiring.rs`), INBOX 1 |
| Server without Gmail extensions | byte-identical results to today |

`PST/pg_store.rs`: 4 old rows + a new snapshot → 1 live row. `PST/scheduled_send.rs`: draft key without number, vanished key with number → the send pauses.

#### P20.11b — Search and client projection

**Scope.** `do_search` on Gmail: search `\All`, Trash, Spam and Drafts, never each label. A folder filter becomes a label condition in `\All`. Hits carry the canonical
key in the API process too, which has only the folder map (`PIT/gmail_search.rs`), because `backend/crates/service/src/search.rs` looks rows up by exact key.
`C/store/outboxApply.ts`, `applyIntent`: for an account with an `all` folder, archive = without inbox; move to X = without inbox, plus X, other folders kept; move to inbox = plus inbox; trash =
only Trash. Otherwise the accepted action never matches the synced base and the row jumps after the sync. `leavesList` and folder counts follow.

**First red tests.** `PIT/gmail_search.rs`: a message with 3 labels → 1 hit; folder filter → only that label; Turkish text; paging without gaps. `CT/reader-thread.test.ts` and `CT/search.test.ts`: 1
entry. `CT/outbox.test.ts`: archive and move with 4 locations → the projection equals the later base, the action settles.
Search in the middle of an unfinished migration (old rows still there) → no error, possibly fewer hits.

**Acceptance (both).** as many rows as messages on the live account (about 1,600) [TARGET]; one mail appears once in conversation and search; archive → 90 s → undo works on
Gmail. **Out of scope.** Syncing only `\All` + Trash + Spam (deferred in ADR-0031); conversation grouping in the message list (P19.08); Gmail categories.
**Depends on.** 09a, 10. **Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md).
**Docs to update.** `docs/architecture/providers.md` (identity rules, server search), `docs/architecture/sync.md` (threading, projection), `.claude/rules/sync-send.md` (identity line), `docs/adr/0031-gmail-one-message-one-row.md` (Enforcement: tests exist).

---

### P20.12 — A temporary error never empties or drops a folder

**Why.** If the server refuses to open one folder once, ToWhom treats the folder as gone and removes its messages from the user's
list; an incomplete folder list removes whole folders. The mail at the provider is safe, but local state is lost. Known from code, not seen live.

#### P20.12a — A folder that could not be read is not empty

**Scope**

- `PI/session.rs`, `open_mailbox` (line 760): a `NO` without a known code means `NoSuchMailbox` today. Only `[NONEXISTENT]` may mean that. Everything else → new `ImapError` "could not be
  opened", kind `Transient`; the connection is not dropped for it.
- `take_snapshot` (`PI/adapter.rs:553`): on that error ask `LIST` once. Folder not listed → skip as today. Listed → "unreadable": report it, reset its cursor so that the next
  run compares the whole folder, but keep its `known` map, otherwise deletions are missed. On Gmail an unreadable `\All` fails the run as `Transient`.
- `SnapshotPage` (`PC/lib.rs`) gets `unreadable: Vec<FolderId>`, set on **every** page (the listing is complete before page 1 exists). JMAP: empty. Two uses in
  `commit_snapshot_page` (`PS/pg.rs`, `PS/memory.rs`):
  - The sweep skips messages that have a location in such a folder.
  - **The upsert keeps stored locations in such a folder.** After the grouping of P20.11 a message whose INBOX copy could not be read is still
    seen in All Mail, so it arrives without INBOX, and `set_locations` (`PS/pg.rs:796`) deletes every location that is not in the list: one
    refused open would empty the inbox. The kept `known` map does not help, because it is empty after a worker restart.
- `do_changes` does the same: a page names its unreadable folders (also one whose cursor was reset and which was not read since), and the
  `Upsert` of a grouped message keeps the stored locations there.
- `do_changes`: an unreadable folder is skipped with its cursor unchanged; the other folders are committed. A folder that refuses every time must
  not stop the account and must not start a snapshot in every cycle.
- An action on such a folder is `Transient`, so the job is retried instead of failing with `not_found`. An envelope request answers `503`, not `missing`.

**First red tests.** The scripted server answers by prefix only: add ordered answers ("first `NO`, then `OK`") to `Script`.

| File | Scenario | Expected |
|---|---|---|
| `PIT/scripted.rs` | `EXAMINE` → `NO [SERVERBUG] try later`, `LIST` shows the folder | folder in `unreadable`, other folders complete |
| same | plain `NO`, `LIST` does not show it / `NO [NONEXISTENT]` | treated as gone |
| `PST/chaos.rs` | one refused open in a snapshot, next run fine | 0 rows removed, UUIDs unchanged |
| same | one folder refuses for 10 runs | the others keep syncing, no snapshot loop |
| `PST/pg_store.rs` | sweep with an unreadable folder; a message in it and in another folder | row **and** its location in that folder kept |
| same | message stored in INBOX and All Mail; a fresh adapter's snapshot, INBOX refuses once | the INBOX location row is still there, 0 `message.updated` |
| same | the same through a delta `Upsert` | the same |
| `WT/wiring.rs` | archive while the folder refuses once | retried and applied, not `failed` |

#### P20.12b — An incomplete folder list deletes nothing

**Scope.** `PI/adapter.rs`, `list_folders`: an `OK` answer without INBOX is `Transient` (RFC 3501 §5.1 reserves the name). `W/account.rs`, `sync_folders`: compare with
the stored map (`folder_map`); if a known folder is missing, list a second time in the same run; delete only what is missing in both. For JMAP the second
read is the same call again. The API process (`W/routing.rs`) uses the same rule and never deletes.

**First red tests** (`WT/wiring.rs`): empty list → 0 folders and 0 messages deleted, the cycle fails as transient; missing once → kept; missing twice → deleted; a rename (old gone,
new there) → as today. `PIT/scripted.rs`: a list without INBOX → `Transient`.

**Acceptance (both).** Neither one `NO` nor one short list removes a row; the message keeps its snooze and draft link. A folder really deleted at the
provider disappears within one run. **Out of scope.** Showing "this folder could not be read" in the UI (candidate for P21.11); Gmail's own
wording of temporary errors is unknown and must not be provoked live.
**Depends on.** 11a (order in `PI/adapter.rs` and the `\All` rule). **Critical path rules.** [sync-send](../../../.claude/rules/sync-send.md).
**Docs to update.** `docs/architecture/providers.md` (error taxonomy, adapter), `docs/architecture/sync.md` (reconciliation, folder map).

---

### P20.13 — Connection state and password renewal

**Why.** The account says "Connecting" forever, also while mail arrives. If an app password is withdrawn, ToWhom tries the wrong password again
and again without telling the user, and the only repair is to delete the account with its corrections and scheduled sends.
[ADR-0033](../../adr/0033-mailbox-credential-renewal.md).

#### P20.13a — The worker writes the state and stops after a refusal

**Scope**

- State from the **cycle's** result, not from `Connector::connect`: the login runs with the first command. In `W/process.rs`, `drive_inner`:

| Result | Write |
|---|---|
| A provider **sync** command (listing or delta) of the cycle succeeded, and the cycle had no error | `connected` |
| A cycle that ran only user work (2 s wake-up of P20.06a) | never `connected` |
| `WorkerError::Provider(Unauthorized)` from `start()` or `cycle()` | `auth_required`; end the task, release the lease, no 30 s retry |
| 3 failed attempts in a row [PROPOSED] with a transient, throttling or permanent provider error | `degraded`; retry as today |
| Vault, database or key error, lost lease, shutdown | nothing |
| `ConnectError::Revoked` (OAuth grant withdrawn, vault row gone) | cancels scheduled sends as today; then `auth_required` [PROPOSED], or the account is claimed again every few seconds |

- **User work must not swallow the refusal.** Today `run_batch` turns `Unauthorized` into `Deferred` (`account_level`, `PS/batch.rs`), and
  `run_sends` postpones the send (`retryable_before_submission`, `PS/send.rs`). Such a cycle returns `Ok`, every action and send logs in
  again, and each loses an attempt. `wait_for_change` opens its own connection and hides a refused login. `run_actions`, `run_sends` and
  the IDLE login report a refused **mailbox** login up; it ends the cycle at once as `auth_required`, without another login and
  without charging the job or the send an attempt.
- A refusal by the submission server must be distinguishable: IMAP and SMTP both give the same `ProviderErrorKind::Unauthorized` today.
- **The API process logs in too.** Envelopes, bodies, search and drafts go through `ConnectedAccounts::adapter` (`W/routing.rs`), which knows only
  the grant; `settle` drops the adapter after every error, so each request is a new login with the refused password, and the client's fill
  lane repeats it. `adapter` reads `connection_state` with the folder map and answers `Unauthorized` **before any network call** when it is
  `auth_required`. When this process itself sees a refused login while the state is still another one, it keeps a per-account negative
  entry: no further login until the state has changed or 5 minutes have passed [PROPOSED].
- The adapter and `AccountWorker` are rebuilt for each attempt, so the failure counter lives in `Worker`, per account, and is cleared by success.
- The write: one tenant transaction, fenced, only if the value changes and the account is not `disabled`; in the same transaction one `account.updated` change with
  `connection_state` and one `account.sync_state_changed` webhook (as `backend/crates/service/src/mailbox_oauth.rs:510` does). No address, no provider text.
- `towhom_conn_lease_claim` skips `auth_required` already; no migration.
- A login refusal by the **SMTP** server alone fails that send as today and does not change the account state [PROPOSED]: reading still works.

**First red tests** (`WT/wiring.rs`, `WT/production.rs`): first good cycle → `connected`, 1 change, a second cycle writes nothing; `Unauthorized` → `auth_required`, 1 change, next claim empty, exactly **one**
login attempt; `Transient`, `RateLimited`, vault error → never `auth_required`; three failures → `degraded`, then success → `connected`; lost lease → no write; scheduled sends still exist
after `auth_required`; the change and the webhook contain only the code.

| File | Scenario | Expected |
|---|---|---|
| `WT/wiring.rs` | password refused in mid-life, with 1 action and 2 due sends waiting | 1 login, `auth_required`, attempts of job and sends unchanged |
| same | cycle with user work only | no state written |
| same | only the submission server refuses | account state unchanged |
| routing test beside `WT/production.rs` | account in `auth_required`, 3 envelope requests | 0 `connect` calls |
| same | state still `connected`, the login is refused, 3 requests | 1 `connect` |

#### P20.13b — `PUT /v1/accounts/{account_id}/credential`

**Scope.** Contract first. `backend/crates/service/src/accounts.rs`: a sibling of `disconnect_account` with the same gate: `MailboxModify`, a live `manage` grant (read-only `403`, others `404`), recent
authentication (`401 step_up_required`, audited). State other than `auth_required` → `409`; `oauth2` account → `409` with the OAuth route in the message; method the preset does not allow → `400`. Then
`CredentialVault::store` (it replaces the row), then `auth_required → pending` with the change and webhook of 13a. If the vault fails, nothing changes. Idempotency record per key
**without** the secret: a repeat replays the first answer and does not store again. First-party only. The API process must drop its open adapter for the account (`ConnectedAccounts`, `W/routing.rs`; kept for 5 minutes).

**First red tests.** `backend/crates/service/tests/accounts.rs`: renewal keeps account ID, messages, corrections, scheduled send; vault failure → still `auth_required`; same key twice → one vault write. New
`backend/crates/server-api/tests/account_credential.rs`: another tenant `404`, read-only `403`, no recent sign-in `401`, wrong state `409`, agent token refused; the secret is in no answer, log,
audit or dedupe row (`backend/crates/storage/tests/log_scan.rs` pattern).

#### P20.13c — Client: "Reconnect"

**Scope.** The mail tree, Settings → Mailboxes and onboarding step 4 already have state texts (`mail.tree.state.*`, `onboarding.first.state.*`). Add a "Reconnect" button for `auth_required` with one password field and
the preset's app-password help. New `Idempotency-Key` per submission; clear the field after sending; never store or log it. After success show "Connecting" until the next state arrives; a second refusal
returns to the form. `degraded` says that ToWhom keeps trying. Onboarding step 4 must not say "signing in" once mail has arrived.
While an account is `auth_required`, the client pauses its envelope fill (P20.05a) and starts it again when the state changes.
**Recent sign-in:** the backend has no step-up over HTTP yet, so the user must sign in again, as for Disconnect. Offer "Sign in again" that starts the normal sign-in **without** signing out first; since P20.02
a sign-out would wipe local work. That sign-in ends the old session with reason `replaced` (P20.02b), and a cancelled one leaves it as it was
(P20.03a). Return to the form afterwards.

**First red tests** (new `CT/app-connection-state.test.tsx`, real `App`): `account.updated` with `auth_required` → notice and button; wrong password twice, then right → same account ID, rows stay; `401 step_up_required` →
"Sign in again", drafts kept; the password is in no storage and not in the DOM after sending; EN and TR texts exist.

#### P20.13d — OAuth account the mail server refuses

**Scope.** `authorize` answers `409` while the stored grant looks usable (`backend/crates/service/src/mailbox_oauth.rs`, `RefreshStatus`), so an OAuth account in `auth_required` would be a dead end. Allow a reconnect when
`connection_state` is `auth_required`. **First red test** (`backend/crates/server-api/tests/mailbox_oauth.rs`): usable grant + `auth_required` → `authorize` starts a reconnect; usable grant + `connected` → `409`.

**Acceptance (all).** Local mail server, never a real account: change the password there → within one cycle the app says the provider refused the sign-in; the server log shows one
refused login, not more; enter the new password → the same account goes on, scheduled sends still there. Cutting the network shows "Sync problems", never "Needs sign-in".
**Out of scope.** Changing address or servers; replacing a password that still works; step-up over HTTP.
**Depends on.** 13a: P20.06a (user work decides what a cycle reports). 13c: 13b, P20.02, P20.03a, P20.05b. **Critical path rules.** [credentials](../../../.claude/rules/credentials.md), [tenancy](../../../.claude/rules/tenancy.md), [contracts](../../../.claude/rules/contracts.md), [sync-send](../../../.claude/rules/sync-send.md).
**Docs to update.** `docs/api/rest.md` (Connect and disconnect, endpoint map), `docs/api/webhooks.md` (it says the OAuth callback is the only place that changes the state), `docs/architecture/sync.md` (worker wiring), `docs/architecture/providers.md` (connection manager), `docs/security/threat-model.md` (credential vault), `docs/product/ux.md` (onboarding, UX-12, UX-13).

---

### P20.15 — A missing `auth_time` never counts as a recent authentication

**Why.** Whoever sits at an unlocked browser with an open session at the identity provider can sign in with one click and is treated as freshly authenticated, although nobody typed a password.
**Scope.** `backend/crates/auth/src/oidc.rs` (`authenticated_at: auth_time.unwrap_or(iat)`): "Sign in again" (`FreshSignIn`) refuses an ID token without `auth_time`, like step-up does. An ordinary sign-in without it succeeds, but its
session records "unknown" (0) instead of `iat`, so it never passes step-up: replacing a mailbox password, disconnecting a mailbox, requesting account deletion. The column stays `NOT NULL`, no migration. `list_sessions` returns the creation time for "unknown", so the device
list never shows 1970. The app says why the action is refused; the self-hosting guide names the requirement on the provider.
**First red tests.** `backend/crates/auth/tests/oidc.rs`: no `auth_time` + fresh sign-in → `AuthenticationNotFresh` (today accepted; the assertion changes because the requirement does); ordinary sign-in without it → `authenticated_at == 0`.
`backend/crates/server-api/tests/sign_in.rs`: provider without `auth_time` → sign-in `200`, then `DELETE /v1/accounts/{id}` → `401 step_up_required`; `prompt=login` → `access_denied`, the old session still valid.
**Acceptance.** With a provider that sends `auth_time` nothing changes. Without it: sign-in works, the three actions are refused with a readable reason. **Depends on.** P20.13b. **Critical path rules.** credentials, contracts (text only).
**Docs to update.** `docs/self-hosting/deployment.md`, `docs/security/threat-model.md`, `docs/api/rest.md`.

### P20.17 — A late retry still learns that the user ended the session

**Why.** A device that lost a refresh answer, stayed offline for more than five minutes and was signed out remotely meanwhile gets `unauthorized` instead of `session_revoked`, and keeps the mail that the user wanted gone.
**Scope.** New migration (never edit the shipped one): `towhom_auth_rotate_refresh` without the 300 s condition in the `revoked` branch only. Key match, "newest rotation" and "no child was rotated" stay; the branch writes and issues nothing. The live
retry window stays 300 s: the security review of 2026-12-24 rejected 24 h, so ADR-0029's [PROPOSED] item becomes "rejected, 300 s stays". Contract sentence, `docs/api/rest.md` and doc comments follow; regenerate.
**First red test.** `backend/crates/auth/tests/sessions.rs`, `a_session_the_user_ended_answers_revoked`: the right key at window + 1 s and much later → `SessionRevoked` (today `RefreshReused`); another key stays `RefreshReused`.
**Acceptance.** No token is issued in the new branch; reuse detection of a live session is unchanged. **Depends on.** P20.02. **Critical path rules.** credentials, tenancy, contracts.

### P20.18 — A wipe is finished, and an unreadable app lock stays locked

**Why.** When a wipe fails or the page closes during it, nobody tries again, while the screen says the data was removed. A lock record that cannot be read counts as "no lock".
**Scope.** (a) `apps/client/src/store/knownProfiles.ts`: a wipe mark on an entry, written **before** the session record is removed (`App.tsx`, `endSession`), only for endings that wipe (`wipesStore`), never for `expired`, `lockout` or `replaced`. At start, once the tab
holds the lock and before a store opens, marked profiles are wiped; success forgets the entry, failure keeps the mark. A marked profile is wiped before it is opened again. This also covers a session that ends before the mail runtimes module loaded (today no wipe at all).
"Removed" is said only when it is true; otherwise a text that points to "Remove data from this device" (EN + TR). (b) `features/security/deviceSecurity.ts`: `off`, `on` and `unreadable` are different; unreadable on a restored session shows the lock screen with sign-out
only (data kept), and Settings can replace a corrupt record. It protects against accidents, not against someone who can delete the record; the text must not promise more.
**First red tests.** `apps/client/tests/app-mail-runtimes.test.tsx`: `deleteDb` rejects once → no "was removed" text, profile still recorded; start again → file deleted, nothing recorded; the session ends before the module resolves → wiped; `401 unauthorized` → never marked, never
wiped. `apps/client/tests/session-record.test.tsx`: lock on, record overwritten with `{not json`, reload → lock screen, no mail row in the DOM.
**Depends on.** P20.02, P20.03, P20.16 (same code). **Critical path rules.** credentials. **Docs to update.** `docs/architecture/client.md`, `docs/product/ux.md`, threat model.

### P20.19 — Refused and failed credential renewals are audited

**Why.** ADR-0033 says every outcome is audited; `403`, `409`, `400` and a failure after the vault write leave no row.
**Scope.** `backend/crates/service/src/accounts.rs`: missing scope → `denied` (disconnect too); wrong state, wrong method, bad secret, OAuth account → `failed`; an error after the vault write → `failed` in a new transaction, the original error is returned. A replay writes
nothing. `404` and agent tokens are not recorded against the account, because a row would confirm that it exists: say so in ADR-0033. Rows stay bounded by the existing charge; the `403` path charges first.
**First red tests.** `backend/crates/server-api/tests/account_credential.rs`: `409`, reader's `403`, step-up, success → `failed, denied, denied, succeeded`. `backend/crates/service/tests/accounts.rs`: a trigger refuses the `change_log` insert → error, state `auth_required`, one more
`failed`; without the trigger the same key succeeds.
**Acceptance.** No secret and no foreign tenant's account in a row. **Depends on.** P20.13b. **Critical path rules.** credentials, tenancy.

### P20.20 — A missing Sent copy is appended again after acceptance

**Why.** On servers where ToWhom files the Sent copy itself (iCloud, Yahoo, Outlook, Fastmail over IMAP, "Other"; not Gmail), one lost connection after SMTP acceptance leaves the mail out of Sent for good and its draft among the drafts.
**Scope.** Migration: `operation_dedupe.sent_copy_attempts`. `ProviderAdapter::file_sent_copy(draft, operation)`, default no-op, forwarded by every wrapper and the fake; IMAP rebuilds the same bytes with the submitted Message-ID and appends only when the ID is not there. A worker pass
after `reconcile_sent` for `accepted` sends with a recorded Sent check, a few minutes old, at most 5 attempts [TARGET], counted before the call. Never for `unknown_outcome`; only when the recorded hashes match the draft's ID and the rebuilt ID; draft gone → settled.
**First red tests.** `backend/bin/worker/tests/wiring.rs`: the first filing fails → after the next cycles 1 submission, 1 Sent copy, `sent_reconciled`, draft gone; a restart adds no copy; an `unknown_outcome` send gets none. `backend/crates/provider-imap/tests/submit_sent_copy.rs`:
`APPEND` refused once, then `file_sent_copy` → 1 SMTP payload, one Sent copy with the submitted ID.
**Depends on.** P20.04, P20.11 (same adapter). Before P21.05c, which adds deleting drafts, and before the first non-Gmail account. **Critical path rules.** sync-send, tenancy.

**Review items without a task** (verified 2026-12-24; one line each belongs in `docs/security/threat-model.md`, written with P20.18): the session record is bound to the TLS origin, not to an installation ID; a takeover during a refresh recovers with the stored key for 300 s; the
Message-ID shows when Send was pressed; each API process may try a refused password once per 5 minutes; the vault commits before the account row, and a retry heals a failure in between; a changed JMAP account ID is not compared.

---

## Phase gate

P20 is done when every part above is merged with its red-then-green tests, K2 and `verify:smoke` pass, and the review has no open blocker or major finding.
The security review looks separately at P20.02a (retry window), P20.03a (record), P20.04 (double send) and P20.13b (credential); its result: [security reviews of P20](../../security/review-p20.md). Live proof on Gmail is
P23.02, not this phase; until then say "tested against a scripted server", not "works with Gmail".

## Open points

| # | Point | Decided by |
|---|---|---|
| 1 | Refresh retry window 300 s or 24 h | decided 2026-12-24: the security review rejected 24 h; 300 s stays (P20.17) |
| 2 | One undo delay through `undo_window_seconds` | [PROPOSED], built as proposed in P20.06c; owner may still change it |
| 3 | A normal new sign-in may return an old authentication time from the identity provider (only the unused step-up flow asks for `max_age=0`); then "Sign in again" would not satisfy P20.13b | closed in P20 review r1: "Sign in again" asks with `prompt=login&max_age=0` and an older time is refused; still to be tried with the trial's provider |
| 4 | Web Locks on `capacitor://` | unknown; P20.03b continues without a lock |
| 5 | Trashing a Gmail message that is only in All Mail; archive with a user label | not tested live; P23.02 |
| 6 | Thresholds: `degraded` after 3 failures, 5 min watchdog, 500 per command, 2 s wake-up | [TARGET] / [PROPOSED]; measure in the task |
