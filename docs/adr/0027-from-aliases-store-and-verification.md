# ADR-0027: From aliases — JMAP identities live, IMAP/SMTP aliases declared and verified once

- **Status:** Accepted
- **Date:** 2026-12-17
- **Sources:** blueprint §8.5, §13.2; owner decision KR39 (2026-12-13); `TODO.md` P12.21 (split from P12.01);
  ADR-0005, ADR-0009, ADR-0011
- **Invariants:** I-03, I-04, I-06, I-08, I-09, I-10, I-11, I-14, I-16

## Context

- Until P12.21 every draft was composed `From` the mailbox account's own address (`mailbox_accounts.email_enc`).
  People send as more than one address from one mailbox: a shared `sales@`, a domain alias, a provider-side identity.
- The owner decided (KR39): JMAP identities (`Identity/get`) are offered automatically; an IMAP/SMTP account takes
  user-declared aliases, each verified once (a test submission / provider acceptance) before it can be used.
- JMAP has a first-class answer: the submission account's `Identity` objects are exactly the addresses the server
  lets that login send as, and `EmailSubmission/set` must name one. IMAP/SMTP has none: the only reliable answer to
  "may this login send as X" is the submission server accepting a message `From` X.

## Decision

- **[DECISION] JMAP identities are read live, never stored.** `GET /v1/accounts/{id}/sender-addresses` asks the
  provider (`Identity/get` on the submission account through the worker's draft port) each time. Malformed addresses,
  wildcard identities (`*@domain`) and case-insensitive duplicates are dropped; names lose control characters and are
  capped. The provider vouches for them, so they are `verified` and usable at once. A JMAP account declares no aliases
  (`declarable: false`; `POST` is `400`).
- **[DECISION] Declared aliases live in `sender_aliases`.** One row per IMAP/SMTP account and address: the address
  field-encrypted (`sender_aliases.address_enc`, ADR-0005 keyring), found by a tenant-scoped keyed hash
  (`HashPurpose::SenderAlias`, Unicode lower-case fold), `status` `unverified` → `verified` (with `verified_at`) or
  `failed`, the declaring membership, `revision`, tombstone. Live (account, address) is unique; at most 20 live aliases
  per account; the account's own address is never declared. RLS forced, `organization_id` on the row and in every
  foreign key (I-09); deleting the account cascades.
- **[DECISION] Verification is one test submission, a human action.** `POST …/sender-addresses/{alias}/verify`
  composes one short, fixed, bilingual (EN + TR) plain-text message `From` the alias `To` the account's own address and
  submits it through the account's SMTP submission server (no Sent copy is appended). Accepted → `verified` for good.
  A 5xx at `MAIL FROM` or end of data (the server refused the sender) → `failed`: the member fixes the provider's
  settings and verifies again. Anything else (connect, auth, 4xx, timeout) is `503 provider_unavailable` and the
  status stays. A verified alias answers at once without submitting again. The message is composed in memory and
  dropped (I-06).
- **[DECISION] A draft's `from` is checked on every create/update.** `DraftContent.from` (optional; omitted or the own
  address = the own address) must be one of the account's usable addresses: a verified declared alias (looked up by
  hash, the stored spelling is used) or, for a JMAP account, a live identity. Anything else is `400`. The provider
  stays the final gate at submission (JMAP `EmailSubmission/set` names the identity matching `From`; SMTP refuses a
  sender it does not allow).
- **Scopes and audit.** Listing needs a draft grant (`mail:draft`, the composer's From picker). Declaring, verifying
  and removing need `accounts:manage`, which no agent grant can hold (first-party only). Agents (MCP) keep composing
  `From` the own address. Every change is audited (`account.alias.add`, `.verify` succeeded/failed, `.remove`;
  target `sender_alias:<id>`, never the address).
- **Client.** Settings → Sender addresses lists every non-disabled mailbox (own address, provider identities or
  declared aliases with their state; add / verify / remove for declared ones). The composer shows a From picker only
  when the account has more than one usable address; the pick is kept with the local draft and sent as `from`.

- **Added 2026-12-24 (P21.07): the account's name.** One name per mailbox account, chosen by a `manage` grantee in Settings
  (`setSenderName`), field-encrypted in `mailbox_accounts.sender_name_enc` and never guessed from the address. A JMAP identity keeps
  the name its provider gives it, which is now written into `From` too; every other address, a declared alias included, uses the
  account's name; without one `From` is the bare address. Agents compose with it as well: the agent path uses the same code. The
  composer now always shows From, with the addresses of every mailbox.

## Alternatives

- **Trust a declared alias without verification** — rejected by KR39: a draft could carry a From the provider later
  refuses, or one the member does not own.
- **Verify by an emailed confirmation link** — rejected: needs product email delivery and a public callback; the
  submission server's acceptance is the fact that matters for sending.
- **Store JMAP identities** — rejected: they change at the provider and the live list is cheap; storing adds a sync
  path and a stale-identity failure mode.
- **Verify with SMTP `MAIL FROM` + `RSET` (no message)** — rejected: many submission servers check the sender only
  against the `From` header at end of data, so an early accept proves nothing.

## Consequences

- Migration `20261217220000_sender_aliases` (fresh + upgrade seed in `backend/crates/storage/tests/seeds/`).
- Contract operations `listSenderAddresses`, `addSenderAlias`, `removeSenderAlias`, `verifySenderAlias`, schema
  `DraftContent.from`; detail in [REST — sender addresses](../api/rest.md#sender-addresses-from-aliases).
- `ProviderAdapter` gains `sender_identities` (JMAP) and `submit_sender_check` (IMAP/SMTP); both default to
  `Unsupported`.
- Gmail and Outlook rewrite or refuse an unverified From at their side; a refusal there shows as `failed`. A
  provider that accepts at submission but rewrites `From` later is outside what one submission can prove.
- An alias removed after a draft was composed does not rewrite that draft; the provider decides at submission.

## Enforcement

- `backend/crates/server-api/tests/sender_aliases.rs` (JMAP identities, IMAP verify flow, limits, scopes and
  cross-tenant negatives), `backend/crates/server-api/tests/http.rs` (route sweep),
  `backend/crates/provider-imap/tests/stalwart_contract.rs` and `backend/crates/provider-jmap/tests/stalwart_contract.rs`
  (real Stalwart sender check / identities), `backend/crates/storage/tests/migrations.rs` (fresh + upgrade + down),
  `apps/client/tests/composer-from.test.tsx`, `apps/client/tests/settings-sender-aliases.test.tsx`;
  OpenAPI drift check `contracts:check`; i18n parity `i18n:check`.
