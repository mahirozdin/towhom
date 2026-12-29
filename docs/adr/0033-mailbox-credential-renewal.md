# ADR-0033: Mailbox credential renewal — a refused sign-in stops the account, a new password resumes it

- **Status:** Accepted
- **Date:** 2026-12-24
- **Sources:** owner approval 2026-12-24; live run against a real Gmail account 2026-12-24; `TODO.md` P20.13;
  ADR-0005, ADR-0007, ADR-0009, ADR-0010, ADR-0011
- **Invariants:** I-06, I-07, I-09, I-10, I-11, I-16 (none changed)

## Context

- An app password stops working in normal use: the user removes it, or the provider revokes it (Google does so when
  the account password changes).
- The worker treats a refused sign-in like any failed cycle: it pauses 30 s, releases the lease and claims the account
  again (`retry_after`, `backend/bin/worker/src/process.rs`). The refused password is presented over and over. How a
  provider reacts to that is unknown; it was not tried against the real account.
- Only the mailbox OAuth callback changes `connection_state` ([webhooks](../api/webhooks.md)). A password account stays
  `pending`: in the live run it showed "Connecting" although its mail had arrived. The client already has the texts for
  `auth_required` and applies an `account.updated` change (`apps/client/src/store/syncApply.ts`); no backend code emits
  one.
- A password cannot be replaced. `/v1/accounts/{account_id}` offers only `DELETE`, and connecting the same address again
  is `409`. The one way out, disconnect and reconnect, deletes the account's metadata, the user's corrections and the
  scheduled sends.
- The lease claim already skips `auth_required` accounts
  (`backend/migrations/20261209000009_connection_leases.up.sql`), so writing that state is enough to stop the attempts.

## Decision

- **[DECISION] The worker writes the connection state.** Only on a change of state, behind the lease fence:

  | Observation | State |
  |---|---|
  | A provider sync command succeeds (a cycle that ran only user work proves nothing) | `connected` |
  | The provider refuses the sign-in (`ProviderErrorKind::Unauthorized`) | `auth_required` |
  | Repeated transient failures | `degraded`, still retried; the threshold is set in P20.13 |

  A network error, a timeout, throttling, a vault failure or a missing permission is never `auth_required`. The sign-in
  runs with the first command, not when the connector returns, so the state is derived from the cycle's error. An action,
  a send or the IDLE connection that meets a refused mailbox login reports it too, instead of treating it as a retryable
  failure of its own. A refusal by the submission server alone is not a refused mailbox login.
- **[DECISION] One refusal stops the attempts.** The worker writes `auth_required`, ends the account's task and releases
  the lease. Waiting actions and sends lose no attempt. Nothing signs in again until the credential is renewed.
- **[DECISION] The API process stops too.** It opens provider connections of its own for envelopes, bodies, search and
  drafts (`ConnectedAccounts` in `backend/bin/worker/src/routing.rs`) and today checks only the grant, so every request
  would try the refused password again. It reads `connection_state` and refuses with `unauthorized` before any network
  call when the state is `auth_required`. A refusal it meets first also stops its own logins for that account, until the
  state changes or a short pause ends (P20.13). The client pauses its envelope fill for such an account.
- **Announcement.** The same transaction appends an `account.updated` change (`connection_state` code only) and the
  existing `account.sync_state_changed` webhook event. Neither carries the address or the provider's text.
- **[DECISION] `PUT /v1/accounts/{account_id}/credential`** replaces the password or app password of an `auth_required`
  account. It is an additive contract operation:
  - It needs a live `manage` grant (read-only `403`, anyone else `404`), is first-party only, and needs a recent
    authentication (`401 step_up_required`), exactly as disconnect does.
  - Any other state is `409`. A method the preset does not allow is `400`. An `oauth2` account keeps using
    `POST /v1/accounts/{account_id}/oauth/authorize`.
  - The secret goes one way: over TLS, in a zeroizing buffer, sealed into the vault in place of the old one. No answer,
    error, log, audit event or change contains it (I-10). Address, protocol and servers cannot be changed here.
  - After the vault write the account moves `auth_required` → `pending` and the worker claims it. The answer says that
    the credential was stored, not that the provider accepted it; the next state change says that.
  - The `Idempotency-Key` record excludes the secret, as in connect: a repeat with the same key replays the first
    answer, so a corrected password needs a new key.
  - Every outcome is audited (`succeeded`, `failed`, `denied`) with the account ID only, once the caller is known to
    see the account (P20.19): `403` and `401 step_up_required` are `denied` (for disconnect too); a wrong state, method
    or secret, an OAuth account, a key used for another request and any error up to the commit are `failed`. A failure
    after the vault write is recorded in a transaction of its own, and the caller gets the original error.
  - Not recorded: a replay, which does nothing; a `404`, because a row would confirm that the account exists; an agent
    token, which is refused before the account is looked at; a malformed request; and `429`. The quota is charged before
    any row is written, so a configured user or organization limit also bounds the rows.
- **[DECISION] The account survives.** Account ID, folders, messages, corrections, grants and scheduled sends stay. A
  refused password does not take the path of a deleted credential, which cancels scheduled sends (`revoke` in
  `backend/bin/worker/src/account.rs`). The provider mailbox is not touched (I-07).
- **Client.** The account tree, Settings and onboarding say that the provider refused the sign-in and offer
  "Reconnect" with one password field. The field is cleared after sending and never stored; its `Idempotency-Key` is
  new for each submission. Texts exist in English and Turkish.

## Alternatives

- **Disconnect and connect again (as before).** Rejected: an everyday event would delete the user's corrections and
  scheduled sends.
- **Let `POST /v1/accounts` replace the credential of a connected address.** Rejected: it weakens the `409` on
  duplicates and lets any member who can connect overwrite an account they may hold no `manage` grant on.
- **Keep retrying, only more slowly.** Rejected: a refused password does not heal by itself, and repeated refusals risk a
  provider lockout.
- **Test the new password inside the request.** Rejected: provider connections and decrypted credentials belong to the
  connection-manager workers (ADR-0005), and the request would hang on a slow provider.

## Consequences

- A provider that wrongly refuses one sign-in stops that account until the user acts. That is accepted: it is visible,
  and cheaper than a lockout.
- In the API process a sign-in that is not answered within 8 s is cut and tried once more, at most once a minute per
  account (P23.17). A server that takes longer than that to refuse a password therefore sees it twice, not once.
- Scheduled sends that come due during `auth_required` wait; they are sent after the renewal, possibly late.
- A leaked app password must still be removed at the provider; renewing it in ToWhom does not revoke the old one.
- Replacing a password that still works is not possible with this operation; it can be added later without a break.
- Someone holding a live session cannot swap a credential without a recent authentication.
- `auth_required` on an `oauth2` account needs an authorization that starts: today `authorize` answers `409` while the
  stored grant looks usable. P20.13 must cover a grant the mail server refuses, so that state is not a dead end.

## Enforcement

All tests below are added by **P20.13** (audit rows: **P20.19**), each seen red first.

- Worker (`backend/bin/worker/tests/`): a refused sign-in writes `auth_required`, one `account.updated` change and no
  further claim; the same with an action and two due sends waiting costs one login and no attempt; network, throttling and
  vault failures never do; a worker that lost its lease writes nothing; scheduled sends survive.
- API process: an account in `auth_required` and three envelope requests give no connection attempt.
- Service and API (`backend/crates/service/tests/accounts.rs`, `backend/crates/server-api/tests/`): the same account ID,
  corrections and scheduled sends after renewal; another tenant `404`, read-only `403`, no step-up `401`, wrong state
  `409`; the secret appears in no answer, log or audit row. P20.19: one audit row for each refusal and failure, none for a
  replay, a `404` or an agent; a database failure after the vault write; the quota bounds the rows.
- Contract: `contracts/openapi.yaml` first, then `npm run contracts:check` (I-16).
- Client: a component test through the real `App` shows the refusal and resumes the same account.
- Wrong passwords are tried only against a local mail server or a fake, never against a real provider account.
