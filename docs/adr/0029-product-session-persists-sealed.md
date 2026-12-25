# ADR-0029: The product session persists sealed on the device; only a decision by the user wipes local work

- **Status:** Accepted
- **Date:** 2026-12-24
- **Sources:** owner approval 2026-12-24; live run against a real Gmail account 2026-12-24; `TODO.md` P20.01, P20.02,
  P20.03, P21.05; ADR-0002, ADR-0005, ADR-0013, ADR-0022
- **Invariants:** I-01, I-03, I-10, I-12, I-16 (none changed)

## Context

- Product tokens live in memory only ([threat model](../security/threat-model.md#auth-and-access), "Client leg";
  `SessionTokens` in `apps/client/src/session/signIn.ts`). `App` starts without a session, so a page reload or an app
  restart signs the user out. In the live run every reload ended at the sign-in screen. No ADR decided that.
- `SessionTokens.refreshNow()` signs out on **any** refresh failure: a network error, `429` and `5xx` count like a
  refusal. The sign-out wipes the local store (`MailRuntimes.stop('signOut')` → `store.signOut('delete')`), drafts and
  queued sends included.
- Every refresh sends a new `Idempotency-Key` (`apps/client/src/session/tokenEndpoint.ts`). The backend accepts a retry
  of a lost answer only with the **same** key within 300 s (`RETRY_WINDOW_S`, `backend/crates/auth/src/session.rs`);
  another key on a rotated token is reuse and revokes the session. Tolerating errors alone would therefore still end it.
- Expiry, reuse, an unknown token and a session the user ended from another device are all `401 unauthorized`, so the
  client cannot tell "sign in again" from "this device was signed out remotely".
- Without a token an authenticated request still leaves, with no `Authorization` header
  (`apps/client/src/sync/network.ts`), and the resulting `401` fails the queued action.

## Decision

- **[DECISION] The rotating refresh token is stored sealed.** One IndexedDB record per backend instance, sealed with
  AES-GCM, holds the refresh token and its expiry, the pending `Idempotency-Key`, the server identity and the
  organization ID. The key comes from the surface `KeyStore` (ADR-0002) under a profile name of its own, so the mail
  profile key and the session key are replaced independently: non-extractable WebCrypto on the web, `safeStorage` on
  Electron, Keychain/Keystore on mobile. Where the OS offers no protected storage, the existing IndexedDB baseline and
  its notice apply. The access token is never stored. A record is used only with the server it names (I-12).
- **[DECISION] "Public computer" stores nothing.** No record and no key are created; a reload ends at sign-in (ADR-0022).
- **Start.** A readable record restores the session and opens the local store without waiting for the network, so cached
  mail is readable offline; the server handshake and the refresh follow. A sign-in callback in the address is tried
  first; if it gives no session (cancelled, stale, failed exchange), the record is restored and the error is shown as a
  notice. The record is replaced only after the code exchange succeeded. An unreadable record or a lost session key leads
  to the sign-in screen and never deletes the mail store.
- **[DECISION] A restored session respects the app lock.** When an app lock is set for the server, a restored session
  starts locked and no mail content is mounted before the right passcode. The count of wrong codes survives a reload.
  Otherwise a reload on the lock screen would open the mailbox.
- **[DECISION] A refresh is retried with the same key.** The key is written to the record before the request leaves, and
  a retry reuses token and key, across a reload too. The new token is written before it is used.
- **[DECISION] Only a definite refusal ends a session.** Network errors, timeouts, malformed answers and every status other
  than `400` and `401` keep the session and the store, and the refresh is retried with growing pauses (`Retry-After` respected). While no
  valid token exists no authenticated request is sent, and queued actions wait without using up attempts.
- **[DECISION] `401 session_revoked`** is a new, additive error code of `POST /v1/auth/token`: the user ended this
  session (`revoke_reason` `sign_out`, `session`, `device` or `all_sessions`). Only a caller presenting the session's
  newest refresh token, or retrying its rotation with the same key (however late, P20.17), receives it. Expiry, reuse and unknown tokens stay
  `unauthorized`.
- **[DECISION] What is wiped when:**

  | Event | Session record | Local store, drafts, outbox |
  |---|---|---|
  | Reload, close, crash, transient refresh failure | kept | kept; lost in a "public computer" session, whose store is in memory only |
  | `401 unauthorized` or `400` on refresh | deleted | kept, not opened until the same user signs in again |
  | `401 session_revoked` | deleted | wiped |
  | User signs out or switches server | deleted | wiped; unsent work asks for confirmation first |
  | Five wrong app-lock codes | deleted | kept, not opened until the same user signs in again |
  | A new sign-in finishes while signed in | replaced | kept; the same user's profile opens again |
  | User disconnects a mailbox | kept | that mailbox's part is wiped; its drafts and unsent mail are named in the confirmation first |
  | Account deletion | deleted | wiped |
  | Another user signs in | replaced | the earlier profile stays separate and closed |

  The sign-in screen offers "Remove data from this device" for a store left behind.
- **[DECISION] One active tab per origin.** A Web Locks lock is held for the life of the tab; another tab offers to take
  over. A refresh invalidates the previous access token and the OPFS store admits one connection, so two live tabs
  would work against each other.
- **Rejected: a same-key retry window for refresh of 24 h instead of 300 s.** It was proposed so that a lost answer
  followed by a longer outage does not revoke the session. The security review of 2026-12-24 rejected it, because whoever
  copies the whole record (token and key) would gain the longer window too: 300 s stays, also for redeeming a sign-in
  code. Only the `session_revoked` answer to such a retry has no time limit, as it issues no token (P20.17).

## Alternatives

- **HttpOnly, `SameSite` cookie.** Stronger against XSS (the page cannot read the refresh token), but it does not work
  from `app://`, `capacitor://` or the official web app on a custom server. It would need credentialed CORS, which the
  backend refuses by design (`backend/crates/server-api/src/cors.rs`), CSRF defences and a second mechanism for the
  shells.
- **The token itself in the OS secret store.** Rejected: no web equivalent, and extra IPC surface in the shells.
- **Plaintext in `localStorage`.** Rejected: readable on disk.
- **Memory only (as before).** Rejected: signs the user out on every reload and loses unsent work.

## Consequences

- Code running in the page can obtain the refresh token. The CSP and the sandboxed reader (ADR-0003) stay the main
  defence; binding tokens to a device key (DPoP) is a follow-up, not part of this decision.
- On the web a non-extractable key does not protect against a copied browser profile (ADR-0002). A store kept after
  expiry or a lockout has the same limit: it is closed in the app, not protected from someone who controls the profile.
- Mail stays on the device after a session expires, until the same user signs in or removes it.
- A remote sign-out wipes the device only when it next reaches the backend; until then cached mail opens offline.
- Browser storage eviction ends in a new sign-in, not in an error.
- The contract gains one error code (I-16). The threat model's "Client leg", client architecture, REST and UX pages
  change with the tasks that implement this.

## Enforcement

All tests below are added by the named task, each seen red first.

- **P20.01** (client): refresh failure matrix (network error, `429`, `500`, `502` with HTML, `503`, malformed `200`)
  keeps session, drafts and queued sends; a retry carries the same `Idempotency-Key`; no request leaves without a
  token; queued mail goes out once after reconnecting.
- **P20.02** (backend `backend/crates/auth/tests/sessions.rs`, client): each revoke reason answers `session_revoked`;
  expiry, reuse and unknown tokens answer `unauthorized`; the wipe table above; sign-out with unsent work asks first;
  the retry window stays 300 s, another key still revokes. Contract drift: `npm run contracts:check`.
- **P20.03** (client): reload and offline start open the mail list; a public computer leaves neither record nor key; no
  plaintext token in any browser storage and `extractable: false`; a record is never sent to another server (E03); two
  tabs; a damaged record or a lost key keeps the mail store; a cancelled sign-in keeps the stored session; a reload on the
  lock screen stays locked.
- **P21.05** (client): the disconnect confirmation names drafts and unsent mail; a public computer session warns before a
  reload while unsaved work exists.
- Order: P20.01 keeps today's wipe on a plain `401`; P20.02 changes that rule together with `session_revoked`, so the
  remote sign-out protection never lapses.
