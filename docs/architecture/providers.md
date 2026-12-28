# Provider integrations (IMAP/SMTP and JMAP)

> Last updated: 2026-12-28 — P23.06, P22.33, P20.26, P21.17, P20.20, P21.06, P20 root cause
> Source: blueprint §7.1–§7.6 · Owner of: the canonical `ProviderAdapter` contract, provider presets, provider authentication reality, the Google Workspace path, and the IMAP + SMTP and JMAP adapters, and MIME parse/canonicalization, the server HTML pass and text extraction.

Related: [system overview](overview.md) · [sync](sync.md) · [data model](data-model.md) · [threat model](../security/threat-model.md)

Invariant **I-04**: providers are IMAP/SMTP and JMAP only. Invariant **I-03**: only the backend connects to providers. Invariant **I-10**: provider credentials live only in the credential vault.

## Canonical contract

ADR: [ADR-0006 Canonical message IDs, threading, draft and sync protocol](../adr/0006-canonical-ids-threading-sync-protocol.md) · Crate: `provider-core`

```rust
// Draft interface; error and type definitions are completed during implementation.
trait ProviderAdapter {
    async fn capabilities(&self, account: AccountRef) -> Result<Capabilities>;
    async fn bootstrap(&self, account: AccountRef, page: Option<OpaqueCursor>) -> Result<SnapshotPage>;
    async fn changes(&self, account: AccountRef, cursor: OpaqueCursor) -> Result<ChangePage>;
    async fn fetch_message(&self, message: ProviderRef, fields: FetchFields) -> Result<MessagePayload>;
    async fn fetch_headers(&self, messages: &[ProviderRef]) -> Result<Vec<Option<MessagePayload>>>;
    async fn search(&self, account: AccountRef, query: ProviderQuery) -> Result<SearchPage>;
    async fn apply(&self, command: ProviderCommand) -> Result<CommandOutcome>;
    async fn submit(&self, draft: ProviderDraftRef, key: OperationId) -> Result<SubmissionOutcome>;
    async fn outgoing_message_id(&self, account: AccountRef, key: OperationId, draft_headers: &[u8], draft_id: &str) -> Result<String>;
    async fn remove_draft(&self, draft: ProviderDraftRef, message_id: &str) -> Result<()>;
    async fn file_sent_copy(&self, draft: ProviderDraftRef, key: OperationId) -> Result<()>;
    async fn find_by_message_id(&self, account: AccountRef, folder: FolderId, message_id: &str) -> Result<Vec<ProviderKey>>;
}
```

Code (P5.12): [`backend/crates/provider-core/src/lib.rs`](../../backend/crates/provider-core/src/lib.rs) owns the trait
(`Send` futures, typed `ProviderError` = taxonomy kind + `Retry-After`, never mail content). Every call is bound to an
`AccountRef` (organization + account): another organization's account, an unknown account or a key of another account is
`not_found`. `fetch_headers` (P20.08, [ADR-0032](../adr/0032-envelopes-two-steps-and-user-work-first.md)) reads the envelope
header fields of many messages of one account: one entry per message in order, `None` for one the provider has nothing for,
any other failure fails the call; the default reads one message at a time (JMAP), IMAP one batch per folder. Bootstrap's last page carries a delta cursor taken before its first page, so mail arriving meanwhile is replayed;
commands are desired state (`applied: false` on replay) and an IMAP move returns the new key; `submit` is deduplicated by
operation key (same key, other draft → `conflict`). `outgoing_message_id` (P20.04, [ADR-0031](../adr/0031-gmail-one-message-one-row.md))
names the `Message-ID` that `submit` puts on the wire, the same on every retry: the draft's own one by default (JMAP submits
the draft object), a derived one for IMAP/SMTP. `remove_draft` removes a sent draft once its Sent copy is confirmed; the
default does nothing (JMAP moved the draft). `file_sent_copy` (P20.20) files the Sent copy that `submit` could not, never
submits, and does nothing by default (the provider keeps the copy). `find_by_message_id` (P8 review r3) reads the provider, never synced
state: the keys a folder holds now whose own `Message-ID` equals the given one (all of them; IMAP via the read-only
`ImapSession::find_by_message_id` below, JMAP via `Email/query` `inMailbox` + `header`). The worker's pre-submission Sent
check uses it ([sync](sync.md#sync-worker-wiring-p814)). Payloads and search text are redacted in `Debug` (I-06).

**Fake provider** ([`fake.rs`](../../backend/crates/provider-core/src/fake.rs), blueprint §15.2): deterministic in-memory
adapter (no clock, randomness or I/O) for tests and development without real mail. Mail arrives via `deliver`/`vanish`; bootstrap pages run newest arrival first (the §8.2 order every adapter follows, P8.06);
`invalidate_cursors` makes old cursors `cursor_invalid`; `script(account, op, failure)` injects failures that fire once, in
order, per account and operation, with optional `Retry-After`, before the effect (state untouched) or after it (the
`ambiguous_submission` case: sent, reply lost; the retry with the same key never sends twice). Tests:
`backend/crates/provider-core/tests/fake_provider.rs`.

### Capabilities

- labels vs folders
- native thread IDs
- delta support (CONDSTORE/QRESYNC, JMAP state)
- server search
- push (IDLE, JMAP EventSource)
- drafts
- native scheduled send
- send-as
- shared mailboxes
- MOVE/UIDPLUS
- attachment size limit
- archive semantics
- sent-copy behavior
- auth methods

The UI and automation never pretend an unsupported capability exists.

### Identity rules

Provider IDs are opaque; an email address is never a primary key.

### Error taxonomy

`unauthorized`, `permission_denied`, `rate_limited`, `cursor_invalid`, `not_found`, `conflict`, `transient`, `unsupported`, `ambiguous_submission`, `message_too_large`, `permanent`.

Code (P5.01): [`backend/crates/domain/src/error.rs`](../../backend/crates/domain/src/error.rs) gives each kind exactly one
recovery policy and one API mapping (codes from `contracts/openapi.yaml`):

| Kind | Recovery | API code (`retryable`) |
|---|---|---|
| `unauthorized` | stop the account's jobs, ask the user to re-authenticate | `provider_unavailable` (false) — never the caller's `401` |
| `permission_denied`, `not_found`, `unsupported`, `permanent` | fail visibly, no automatic retry | `provider_unavailable` / `not_found` / `bad_request` / `bad_request` (false) |
| `message_too_large` | fail visibly, no automatic retry | `too_large` (false) |
| `rate_limited` | retry after `Retry-After` | `rate_limited` (true) |
| `cursor_invalid` | drop the cursor, controlled snapshot of the scope | `provider_unavailable` (true) |
| `conflict` | re-read provider state, re-apply the desired state | `conflict` (false) |
| `transient` | jittered backoff | `provider_unavailable` (true) |
| `ambiguous_submission` | reconcile against Sent by Message-ID, never resend | `provider_unavailable` (false) |

`message_too_large` (P21.06) is a refusal for the size alone: over the announced SMTP `SIZE`, `552` or any refusal with `5.3.4` /
`5.2.3` (a `552` with another enhanced code, such as a full mailbox or a blocked file, is `permanent`), IMAP `[TOOBIG]` or over `APPENDLIMIT`,
JMAP `tooLarge` or over `maxSizeUpload`. **The limit before Send:** once per lease, after the first delta run, the worker asks
`ProviderAdapter::message_limit` (SMTP `SIZE` read without a sign-in, `APPENDLIMIT`, `maxSizeUpload`) and keeps it in
`mailbox_accounts.capabilities.message_bytes`; the account summary carries the smaller of it and the preset's documented limit
(25 MB for Gmail) as `message_limit_bytes`.

A `NO` to opening an IMAP mailbox is `not_found` only with `[NONEXISTENT]`. Any other one is `transient`
(`imap_mailbox_unavailable`), except the codes about the account, `[LIMIT]` and `[NOPERM]`, which keep their kind (P20.12).

The capability model and identity types live in the same crate (`capability.rs`, `provider.rs`; provider cursors are
redacted in `Debug` output, I-03).

<sub>Blueprint §7.1</sub>

## Provider presets

**Status: [DECISION] only IMAP/SMTP and JMAP** — invariant **I-04** · ADR: [ADR-0009 Provider presets and authentication methods](../adr/0009-provider-presets-and-auth.md) · Crate: `provider-presets`

No Gmail REST API and no Microsoft Graph adapter exist in ToWhom.

| Preset | Protocol | Auth in MVP | Notes |
|---|---|---|---|
| Gmail (personal) | IMAP + SMTP | App password (guided setup) | Uses Gmail IMAP extensions (`X-GM-MSGID`, `X-GM-THRID`, `X-GM-LABELS`) for stable IDs, native threads and labels; "All Mail" semantics; per-account connection limit |
| Google Workspace | IMAP + SMTP | App password where the admin allows it; organization-owned OAuth client post-MVP ([Google Workspace path](#google-workspace-as-first-enterprise-target)) | Admin may disable IMAP or app passwords |
| Outlook.com / Hotmail | IMAP + SMTP | OAuth 2.0 (XOAUTH2) only | Password sign-in for IMAP/SMTP is switched off by Microsoft |
| Microsoft 365 (work/school) | IMAP + SMTP | OAuth 2.0 (XOAUTH2) only | Tenant may require admin consent; IMAP and SMTP AUTH can be disabled per tenant or mailbox |
| iCloud Mail, Yahoo Mail | IMAP + SMTP | App-specific password | Standard IMAP |
| Fastmail | JMAP (preferred) or IMAP | API token / OAuth as offered by provider | Native scheduled send via JMAP submission where available |
| Stalwart, Thundermail, other JMAP | JMAP | Per server | Stalwart is also the CI reference server (CI model: [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md)) |
| Other | IMAP + SMTP or JMAP | Password / app password / provider OAuth where supported | Manual host, port and security settings with autodiscovery |

Live validation of these presets (incl. connection-scale test) is Feasibility gate [G-05](../reference/implementation-plan.md); a preset that proves unusable is removed from launch.

Code (P8.02): [`backend/crates/provider-presets`](../../backend/crates/provider-presets/src/lib.rs), data only, no I/O.

- **Table** (`PresetId::preset()`): transports in preference order with TLS-only endpoints (Gmail/Workspace
  `imap.gmail.com` 993 / `smtp.gmail.com` 465; Outlook.com and Microsoft 365 `outlook.office365.com` 993 with
  `smtp-mail.outlook.com` / `smtp.office365.com` 587; iCloud `imap.mail.me.com` 993 / `smtp.mail.me.com` 587;
  Yahoo `imap.mail.yahoo.com` 993 / `smtp.mail.yahoo.com` 465; Fastmail JMAP session
  `https://api.fastmail.com/jmap/session`, then IMAP; Stalwart and Thundermail JMAP well-known per server; Other
  none), MVP auth (`Fixed`: Gmail/Workspace/iCloud/Yahoo app password, Microsoft OAuth only with the delegated
  scopes, Fastmail API token or app password; `PerServer` otherwise), archive map (Gmail's `\All` folder,
  `\Archive` special use, JMAP role), sent copy where known (Gmail saves, Stalwart does not; unknown → reconcile
  by Message-ID), launch status (Microsoft `Gated` on M05+M06, the others `PendingLiveSuite` on M06 → P8.12,
  Stalwart reference server, Other manual) and quirk codes for the client's localized guidance (I-14).
- **Limits** carry their source: Google's documented 15 IMAP connections and 25 MB per message; Stalwart's G-05
  measurements (16 IMAP connections, 4 concurrent JMAP requests, 1000 requests/min); otherwise the engine
  default of 4 IMAP connections and the server's own message bound. No provider number is invented; P8.12
  records live values in ADR-0009.
- **Capability overlay** (`Preset::refine`): only the auth methods, the sent-copy behaviour and a smaller
  message bound change; no unsupported capability becomes supported.
- **Autodiscovery** (`discover`, caller-supplied `DiscoveryLookup` for SRV, MX and the guarded well-known
  probe): address domain (IDNA → ASCII; IP literals, single labels, reserved names refused) → preset domain →
  MX of Google / Exchange Online (Workspace, Microsoft 365 on custom domains) → `_jmap._tcp` SRV → JMAP
  well-known → `_imaps`/`_imap` and `_submissions`/`_submission` SRV (RFC 6186/8314; lowest priority, highest
  weight; `.`, port 0/25 and non-DNS targets dropped) → a guess. SRV targets outside the address domain and
  guesses need the user's confirmation; every host still passes the `egress` guard at connect.
  `ManualSettings::validate` refuses missing servers, invalid hosts, port 0, SMTP port 25 and a non-`https`
  or credential-bearing session URL. Tests: `tests/presets.rs`, `tests/discovery.rs`.
  The backend runs it for the client at `POST /v1/accounts/discovery` (P12.12, `service::discovery`: system DNS
  through `hickory-resolver`, the well-known probe through the SSRF guard without credentials; [REST](../api/rest.md#connect-and-disconnect)).

<sub>Blueprint §7.2</sub>

## Authentication reality

**Status: [GATE] per preset** — Feasibility gates [G-05 and G-08](../reference/implementation-plan.md) · ADR: [ADR-0009](../adr/0009-provider-presets-and-auth.md)

- **Gmail and Workspace over IMAP with OAuth** require the scope `https://mail.google.com/`, which Google classifies as *restricted*. A publicly distributed app using it must pass Google OAuth verification, and because ToWhom accesses the data through a server it must also pass the annual third-party security assessment (CASA). Unverified clients are capped and show a warning screen.
- **[DECISION] MVP does not pursue Google verification.** Gmail mailboxes are connected with an **app password** (the Google account needs 2-Step Verification; not available under Advanced Protection; Workspace admins can block it). The connect flow is a guided, step-by-step screen (prototype and MV-02 usability script: [G-08 Gmail app password](../benchmarks/g08-gmail-app-password.md)). Google describes app passwords as not recommended; continued availability is a tracked risk ([risk register](../reference/risks.md)).
- **Optional later track (owner decision required):** obtain a verified public Google OAuth client for one-click "Sign in with Google". This needs a legal entity, verified domain, privacy policy, scope justification, demo video and yearly CASA. Tracked as an [open item](../reference/open-items.md).
- **Microsoft accounts** have no password option. An Entra ID multi-tenant app registration with delegated permissions `IMAP.AccessAsUser.All`, `SMTP.Send`, `offline_access` is required (free). Personal accounts can consent without publisher verification; work/school tenants generally require a verified publisher or tenant admin consent (publisher verification is an [open item](../reference/open-items.md)). **[GATE]** Microsoft presets ship only when the registration exists and live sign-in is verified ([G-08](../reference/implementation-plan.md)). Clear errors for admin-consent required, IMAP disabled and SMTP AUTH disabled.
- **Consequence of no Graph adapter [RISK-ACCEPTED]:** a Microsoft 365 tenant that disables SMTP AUTH cannot send through ToWhom. The capability is reported as `send: unavailable` with an explanation for the user's admin. (See [risk register](../reference/risks.md).)
- OAuth flows always use the system browser, PKCE (S256), state and nonce, exact redirect URIs, refresh single-flight and a reconnect flow.
- Passwords and app passwords are full-mailbox credentials. They are accepted only over TLS, never logged, stored only in the [credential vault](../security/threat-model.md#credential-vault) (invariant **I-10**), and the UI explains this before the user submits them.

**XOAUTH2 flow (P8.05):** [`auth::mailbox_oauth`](../../backend/crates/auth/src/mailbox_oauth.rs) (sans-IO) builds
the authorization URL (PKCE S256, `state`, `nonce`, exact redirect, `openid email` + the preset's mail scopes;
`prompt=select_account` to connect, `login_hint` to reconnect), binds it to one organization and account, refuses a
foreign/old `state` and a mix-up `iss`, and accepts a token answer only with Bearer type, a refresh token, every mail
scope granted and a valid ID token (Microsoft `{tenantid}` issuer matched against `tid`; a reconnect must sign in the
same mailbox). Errors are stable codes: `oauth_admin_consent_required` (`AADSTS90094`/`90095`), `oauth_access_denied`,
`oauth_reconnect_required` (`invalid_grant`, `interaction_required`, …), `oauth_client_rejected`, `oauth_transient`.
[`connection_manager::oauth`](../../backend/crates/connection-manager/src/oauth.rs) hands workers access tokens from the
vault with **single-flight refresh** per account (refresh 5 min before expiry; a "token rejected" report refreshes
once however many callers send it), stores rotated refresh tokens, and sets `provider_secrets.refresh_status`
(`refreshing` → `ok` / `failed` / `revoked`; `revoked` = reconnect). The IMAP and SMTP adapters log in with
`AUTHENTICATE XOAUTH2` / `AUTH XOAUTH2` (initial response when offered, RFC 7628 error challenge answered empty):
`imap_token_rejected` / `smtp_token_rejected` → refresh once; `imap_disabled` ("authenticated but not connected") and
`smtp_auth_disabled` (`5.7.139`) → an admin must enable the protocol. The REST endpoints (P8.13,
[`service::mailbox_oauth`](../../backend/crates/service/src/mailbox_oauth.rs); [REST](../api/rest.md#connect-and-disconnect))
start a connect, or a reconnect when the vault's `refresh_status` is `revoked`, and take the provider's callback
(token endpoint with client authentication and JWKS over HTTPS; the signed-in mailbox must be the account's) into the
vault; live Microsoft sign-in waits for M05/M06 (P8.12).

<sub>Blueprint §7.3</sub>

## Google Workspace as first enterprise target

**Status: [DECISION] post-MVP path** — ADR: [ADR-0009](../adr/0009-provider-presets-and-auth.md)

Because ToWhom uses only IMAP/SMTP and holds no verified Google OAuth client, organization onboarding for Workspace uses credentials owned by the customer organization:

1. **Organization-owned OAuth client (bring your own client):** the Workspace admin creates an OAuth client of type *Internal* in their own Google Cloud project and enters client ID and secret in the organization settings. Internal clients are limited to that organization's users and need no Google verification. Members then use "Sign in with Google" for IMAP/SMTP XOAUTH2.
2. **Admin-provisioned mailboxes** via a service account with domain-wide delegation for IMAP XOAUTH2 — to be validated in a spike before it is promised.

The [tenancy model](data-model.md) stores OAuth client configuration at organization scope from the first migration so this needs no schema change.

<sub>Blueprint §7.4</sub>

## IMAP + SMTP adapter

Crate: `provider-imap` · ADR: [ADR-0006](../adr/0006-canonical-ids-threading-sync-protocol.md)

- TLS only: IMAPS 993 or STARTTLS; SMTP submission 587 STARTTLS or 465 implicit TLS. No plaintext fallback. Port 25 relay is never used.
- `CAPABILITY`, `LIST` with special-use, `SELECT`, UID / UIDVALIDITY, CONDSTORE/QRESYNC when available, `UID FETCH`, flags, expunge handling with tombstones. Sequence numbers are never persistent IDs. ID key `(account, mailbox, uidvalidity, uid)`; Gmail additionally keyed by `X-GM-MSGID`. A UIDVALIDITY change triggers a scoped re-map of that folder and a review of pending optimistic actions. RFC Message-ID is not assumed unique.
- IDLE on INBOX (and a bounded set of folders) per connection; reconnect with backoff; polling scheduler for the rest. Latency is provider-dependent and is shown honestly. Legacy IMAP4rev1 servers are tested.
- `MOVE`/`UIDPLUS` when present; otherwise copy + safe delete only with correct UID mapping; never a global `EXPUNGE`. Archive-folder mapping is chosen per preset or by the user.
- SMTP: SMTPUTF8/8BITMIME/SIZE capabilities; the mail's Message-ID differs from its draft's and is stable per send; envelope vs header separation (BCC). No final reply after `DATA` = `ambiguous_submission`: reconcile against Sent by Message-ID, never blind-retry. Append to Sent exactly once when the provider does not do it automatically.
- Drafts are persisted with IMAP `APPEND` to the Drafts folder so scheduled send can work while devices are off ([sending, scheduled send, snooze](sync.md)).
- Search fallback via IMAP `SEARCH` / Gmail `X-GM-RAW` where available.
- SSRF and egress control on every user-supplied host ([threat model](../security/threat-model.md)).

**Connect and identity (P7.05, [`backend/crates/provider-imap`](../../backend/crates/provider-imap/src/lib.rs)):**

- **Connect:** the host goes through the `egress` guard (resolve, check every answer, connect only to the
  pinned addresses); TLS is rustls 0.23 (`ring`, TLS 1.3 + 1.2) with name verification against the user's host,
  trust = Mozilla roots (`webpki-roots`) or an operator-supplied CA (`TlsTrust`). `Security` is implicit TLS or
  STARTTLS, with no plaintext variant. STARTTLS is refused — before any credential is written — when the server
  does not offer it, answers anything but a tagged `OK`, sends bytes after that `OK` (response injection) or
  greets with a plaintext `PREAUTH`. A failed handshake is final (`imap_tls_handshake`, never a plaintext retry).
- **CAPABILITY:** read over TLS only (pre-TLS capabilities are discarded), re-read after login; IMAP4rev1 and
  IMAP4rev2 are accepted, anything else is `unsupported`. Mapping to the domain model: `X-GM-EXT-1` → label
  model, native thread ids, archive = out of INBOX into All Mail (only with `MOVE` and a visible `\All` folder, else none); `QRESYNC`/`CONDSTORE` → delta; `IDLE` → push;
  `MOVE`, `UIDPLUS`, `APPENDLIMIT`; auth methods from the pre-login set (`AUTH=XOAUTH2`/`OAUTHBEARER` →
  OAuth 2.0). Login is `LOGIN`, or `AUTHENTICATE PLAIN` (SASL-IR when offered) under `LOGINDISABLED`.
- **Special-use LIST:** `LIST "" "*" RETURN (SPECIAL-USE)` when SPECIAL-USE and LIST-EXTENDED (or IMAP4rev2)
  are advertised, Gmail's `XLIST` when only that exists, plain `LIST` on legacy servers (attributes still
  honored). Names stay as the server spells them for commands; mUTF-7 is decoded for display only;
  `\Noselect`/`\NonExistent` entries are not selectable.
- **IDs:** `EXAMINE` (read-only, I-07) gives UIDVALIDITY (missing or 0 → protocol error); `UID FETCH <set>
  (UID [X-GM-MSGID])` gives `domain::provider::ImapKey` = `(account, folder, UIDVALIDITY, UID)` plus
  `X-GM-MSGID` on Gmail. Sequence numbers are never kept, FETCH lines without a UID (unsolicited flag updates)
  are skipped, UID 0 is a protocol error, and UIDs outside the requested range are dropped (the `n:*` rule
  returns the newest message even when its UID is below `n`). Re-creating a mailbox restarts UIDs under a new
  UIDVALIDITY, so old keys become stale (`ImapKey::is_stale`) and never collide (asserted on Stalwart).
- **Bounds and errors:** responses are framed with literals and bounded (`Limits`: 1 MiB per response,
  100,000 untagged lines per command, 30 s connect, 60 s per command — engineering defaults). `ImapError` codes
  carry no server text, host, mailbox name or credential; each maps to one §7.1 kind (`[AUTHENTICATIONFAILED]`
  → unauthorized, `[CONTACTADMIN]`/`[NOPERM]` → permission denied, `[LIMIT]`/`[INUSE]`/`[UNAVAILABLE]` → rate
  limited, `[NONEXISTENT]` → not found, I/O and timeouts → transient, TLS/STARTTLS problems → permanent).
- **Tests:** `cargo test -p provider-imap` — unit tests (grammar, mUTF-7, framing, encoding), scripted TLS
  servers (`tests/scripted.rs`: legacy IMAP4rev1, Gmail, every STARTTLS/TLS refusal, egress denial, failure
  mapping, bounds) and the Stalwart contract suite ([provider contract tests](../quality/testing.md#provider-contract-tests)).
  `APPEND` exists for the contract suite and drafts; mutations and search are P7.07, SMTP P7.08 (below).

**Delta, IDLE and polling (P7.06, [`delta.rs`](../../backend/crates/provider-imap/src/delta.rs),
[`remap.rs`](../../backend/crates/provider-imap/src/remap.rs), [`idle.rs`](../../backend/crates/provider-imap/src/idle.rs),
[`watch.rs`](../../backend/crates/provider-imap/src/watch.rs)):**

- **Delta** (`ImapSession::delta`, read-only `EXAMINE` + `BODY.PEEK`, I-07): input is the folder's
  `FolderCursor` (UIDVALIDITY, `HIGHESTMODSEQ`, `UIDNEXT`; backend-only, opaque form `imap1.…` for the job
  record) and the known UIDs with flags. **QRESYNC:** `ENABLE QRESYNC`, `EXAMINE box (QRESYNC (uv modseq
  known-uids))`; `VANISHED (EARLIER)` and the changed `FETCH` lines are read after the last `[CLOSED]`, plus
  `UID FETCH <uidnext>:* … (CHANGEDSINCE m)` for arrivals, because a server may limit its report to the known
  UIDs (Stalwart does). **CONDSTORE:** `EXAMINE box (CONDSTORE)` + `UID FETCH 1:* (UID FLAGS MODSEQ)
  (CHANGEDSINCE m)`; expunges by count (`EXISTS` = known + new → none), else a UID listing. **Full compare**
  (legacy IMAP4rev1, `NOMODSEQ`, first listing): every UID and flag, diffed with the known state. Metadata of new messages (`RFC822.SIZE`, `INTERNALDATE`, Gmail `X-GM-MSGID`/`X-GM-THRID`)
  comes in one follow-up fetch; a new UID expunged meanwhile is dropped. The cursor's `HIGHESTMODSEQ` is the
  one `EXAMINE` reported before the fetches, so a change during the delta is read again (duplicates are safe).
- **Listing (P20.07):** a command must end within 60 s, so a folder is listed in two steps: the UIDs with
  `UID SEARCH UID <first>:*` (one command up to 20,000 messages however sparse the UIDs are, else one per 20,000-UID
  window; the open end finds mail that arrived after `EXAMINE`), then `UID FETCH` of at most 500 of them [TARGET] in
  at most 400 ranges. Flags, metadata, fingerprints, threading headers, `X-GM-MSGID` and the Message-ID scan all fetch
  this way, and so do arrivals when more than 500 UIDs were assigned since the cursor. Changes of
  already known messages keep to the same bound without a command per 500 messages of the folder: with more than 500
  messages in it, `UID SEARCH UID 1:* MODSEQ <m+1>` names the changed UIDs (one command up to 80,000 messages), and only
  those are fetched in chunks. A server that refuses the `MODSEQ` key gets every UID in chunks. The QRESYNC report is one
  `EXAMINE` answer that cannot be split, so `Auto` uses it only while at most 500 messages are known (and their UIDs fit
  the command); a larger folder uses CONDSTORE.
- **User work during a listing (P20.06):** the snapshot takes the command connection per command group (`EXAMINE` with
  the `UID SEARCH`, then each `UID FETCH`), so an action or a submission runs between two of them. Each group opens
  its mailbox again if another one is open; a changed UIDVALIDITY ends the listing (`cursor_invalid`). What the adapter
  itself changed since a folder was read is corrected in the snapshot and delta pages not served yet: a message that
  left its folder is dropped (and stays known, so the next delta reports it as vanished), a flag is as written.
- **Tombstones:** expunged known messages come back as `vanished` keys; a server-sent UID range is kept as
  ranges and only intersected with known UIDs (never expanded), so an unknown UID never becomes a tombstone.
  The caller commits changes, tombstones and the new cursor in one transaction.
- **UIDVALIDITY change:** checked by the engine itself (QRESYNC with a stale epoch returns nothing, G-05) →
  `DeltaOutcome::UidValidityChanged` with the new epoch's fingerprints (UID, size, internal date,
  `Message-ID` via `BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]`, `X-GM-MSGID`). `plan_remap` re-maps that folder
  only: `X-GM-MSGID`, else the triple (Message-ID, size, internal date) when it is unique on both sides;
  everything else becomes a tombstone or a new message. Pending optimistic actions on a mapped key are
  re-targeted (desired state, replay-safe); on an unmapped key they go to review, never to another message.
- **IDLE** (`ImapSession::idle`): bounded (default 10 min, below RFC 2177's 29 min); ends with `DONE` at the
  first `EXISTS`/`EXPUNGE`/`VANISHED`/`FETCH`; keep-alives and other mailboxes' `STATUS`/`LIST` are ignored;
  `BYE` or a dropped connection is a transient error.
- **Watch loop** (`watch_folder`): connect → delta → IDLE (or sleep for the poll interval, default 2 min, when
  the server has no IDLE) → delta …; a transient error (drop, timeout, throttling) reconnects after a jittered
  exponential `Backoff` (1 s → 5 min, reset after a successful delta) and the first step after a reconnect is a
  delta, so mail pushed while the connection was down is not lost; a permanent error (credentials,
  permission, TLS) stops the loop. `plan_watch` gives IDLE to INBOX, Drafts, Sent (bounded); every other
  selectable folder is polled by the `PollScheduler` (a hint makes a folder due at once). Intervals are
  engineering defaults, not measured targets.
- **Tests:** `tests/delta_idle.rs` (scripted: QRESYNC, CONDSTORE count/listing, legacy compare, UIDVALIDITY
  re-map with pending review, bounded IDLE, IDLE drop → reconnect + resync, polling, permanent failure) and
  `stalwart_delta_idle_remap` in the Stalwart suite (QRESYNC = CONDSTORE = full compare after another
  session's flag change, expunge and append; IDLE wakes on another session's APPEND; DELETE + CREATE →
  re-map; fingerprinting leaves the message unseen).

**Mutations and search (P7.07, [`mutate.rs`](../../backend/crates/provider-imap/src/mutate.rs),
[`search.rs`](../../backend/crates/provider-imap/src/search.rs)):**

- **Who calls them:** only the action worker executing a human (or approved agent, I-08) action. Sync, delta
  and IDLE stay on read-only `EXAMINE`; classification, boxes, Screener and snooze never mutate (I-07).
- **Guard:** mutations need `ImapSession::select` (read-write `SELECT`; a `[READ-ONLY]` answer is
  `permission_denied`) and name the UIDVALIDITY of their UIDs; another epoch is `imap_uidvalidity_mismatch`
  (kind `cursor_invalid`: re-map first) and nothing is sent. Sets are compressed and sent in chunks of 200 ranges.
- **Flags:** desired state, `UID STORE <set> +FLAGS.SILENT (\Seen)` / `-FLAGS.SILENT`; a replay is harmless.
  The adapter always sends the store, also when the last sync showed the wanted state: another client may have changed
  the flag since, and actions run before the delta (P20 review r1, `tests/user_work.rs`, `tests/flag_cache.rs`).
- **Move:** `UID MOVE` with `MOVE`; else `UID COPY`, then `\Deleted` on exactly the copied UIDs, then
  `UID EXPUNGE` of exactly those UIDs (`UIDPLUS`). Without `UIDPLUS` the source copies are only flagged
  `\Deleted` (`CopyMarkDeleted`) — a plain `EXPUNGE`/`CLOSE` would also remove messages someone else marked, so
  it is never sent. Nothing is marked before the copy's tagged `OK` (a failure leaves both copies, never
  neither). When the connection is lost in between, the client asks for the same delete or move again; the
  interrupted one is then finished, not copied a second time (P20 root cause,
  [`unfinished.rs`](../../backend/crates/provider-imap/src/unfinished.rs)). An equal message in the destination alone proves
  nothing (it may be another record with flags of its own), so only a copy the process remembers making counts:
  `STATUS (UIDNEXT UIDVALIDITY)` of the destination before `UID COPY`, then the UID from `COPYUID`, kept in memory until the
  source is removed and shared by all adapters of a connector. A reported copy counts while it is there, not `\Deleted`,
  with the source's size and flags; when the copy's answer was lost (or had no `COPYUID`), a message counts that arrived
  since then with the same bytes and flags (at most the newest 20 of that size). Everything else is copied again: a message
  can end twice in the destination, never nowhere. That is so after a restart, in another process, for a copy without a
  reported UID that is too large to be read whole, and in a folder the user may not read. A first move neither opens nor
  searches the destination, and a refused `STATUS` changes nothing: a folder the user may only insert into takes mail.
  New UIDs come from `COPYUID` (untagged for MOVE, tagged for COPY), expanded in server order and
  bounded by the request; a chunk without it empties the whole mapping (the next delta re-identifies).
  `[TRYCREATE]` → `not_found`. Permanent delete (`delete_permanently`, "delete forever" / empty Trash) uses the
  same `\Deleted` + `UID EXPUNGE` of exactly its UIDs; a plain delete is a move to Trash.
- **Archive map** (`archive_target`): the folder chosen by the preset or the user (must exist and be
  selectable; a missing choice is `Unavailable`, never silently replaced) > Gmail (`X-GM-EXT-1`): `UID MOVE` from INBOX to the
  mailbox with special use `\All` (never by name, it is localized) > the `\Archive` special-use folder >
  unavailable.
- **Gmail archive and back (P20.09, [ADR-0031](../adr/0031-gmail-one-message-one-row.md)):** a label store is answered
  `OK` and changes nothing, so it is never sent; nor are `\Deleted` and `EXPUNGE`: without `MOVE` archive is
  `unsupported`, also into a chosen folder, and without a visible `\All` unless a folder is chosen. Whatever copy the
  key names, the INBOX copy moves: found in the last sync, else with `UID SEARCH X-GM-MSGID`. No copy there = already
  archived (`applied: false`). An `OK` without `COPYUID` is checked with the same search; a message still in INBOX is a
  failure. Move to INBOX is `UID COPY` from `\All` (the named copy when `\All` is hidden), but a move from Trash and
  Spam. Archive names a new key only when the named copy moved. All in one turn on the connection
  (`tests/gmail_actions.rs`).
- **One Gmail message is one message (P20.11, ADR-0031, [`gmail.rs`](../../backend/crates/provider-imap/src/gmail.rs)):** with
  `X-GM-EXT-1` the adapter groups an account's folder copies by `X-GM-MSGID`. `locations` = every folder that holds one; the
  key names the canonical copy: Drafts, else `\All`, else Trash or Spam, else INBOX, Sent, other labels by folder id. A
  copy that leaves a folder is an update; a changed canonical copy is the old key vanished, then the message under the new
  one; it is gone when no folder holds it. Threading headers are read once per message. One run reads the labels first, then
  `\All`, then Drafts, Trash and Spam, and reports after the last folder, so mail that arrives meanwhile gets no label key. `\All`
  that cannot be opened fails the run, snapshot or delta, as `transient`. Other servers: unchanged.
- **Gmail actions from that key (P20.11):** the copy an action needs is found in the last sync, else by `UID SEARCH
  X-GM-MSGID`. Trash and Spam: `UID MOVE` of the INBOX copy, else of the `\All` one (Gmail removes the others). A label: `UID
  MOVE` from INBOX, else `UID COPY` from `\All`; other labels stay. `\All`: `UID MOVE` from INBOX, also when the key is
  already the `\All` copy. Without `MOVE` these are `unsupported`. The new key
  is the canonical one afterwards and is given only when it changed: the Trash copy, or after a return from Trash the
  `\All` copy, looked up because its UID is new. Not measured live: trashing a message that is only in `\All`, and moving
  one with a user label (P23.02). Tests: `tests/gmail_dedupe.rs`.
- **A label taken away (P22.33):** a move whose command names the folder it leaves (`ProviderCommand::from`: the undo of a
  move to a label) is done first; then `UID MOVE` takes the copy out of that label into `\All`, the command that archives.
  A failure in between leaves a label too many, never too few, and the operation fails. No copy under the label = done.
  Not for All Mail, Drafts, Sent and Starred (`unsupported`), nor without a visible `\All` or `MOVE`. Tests:
  `tests/gmail_dedupe.rs`. Not measured live: `UID MOVE` out of a user label (P23.02).
- **Undo before the next sync (P20.09):** the worker stores a move's new key ([P20.10](sync.md#moved-messages-keep-their-row-p2010)), but not
  when another row holds it: then the stored key is still the one from before the move, so the adapter remembers its last 4,096 moves (in memory, by the named key) and applies the next action to the message's new place. A move to
  the folder the key names is `applied: false` only when `UID SEARCH UID` finds the message there; else `not_found` (no
  `COPYUID`, or the adapter was restarted in between), so the operation fails instead of passing as done.
- **APPEND:** `ImapSession::append` with flags (e.g. `\Draft`) and `APPENDUID`. **Drafts (P8.09):** `ImapSession::save_draft` appends to Drafts with `\Draft \Seen`, then for an edit selects Drafts and removes exactly the previous UID (`delete_permanently`: `UID EXPUNGE` with UIDPLUS, else `\Deleted` only); a changed UIDVALIDITY removes nothing (`ReplacedDraft::StaleEpoch`); a refused APPEND touches nothing.
- **Search:** `ImapSession::search` on an examined or selected mailbox: a `SearchQuery` tree (text, from/to/cc,
  subject, body, since/before, seen, flagged, size, and/or/not; depth ≤ 8, ≤ 64 keys), every user value sent
  as an IMAP string (quoted or literal), `CHARSET UTF-8` for non-ASCII, results from `SEARCH` or `ESEARCH`,
  newest `limit` UIDs plus the total (ranges never expanded beyond the limit). `GmailRaw` → `X-GM-RAW` only
  with `X-GM-EXT-1`, else `unsupported` before sending. Matching is the server's: Stalwart matches whole words
  and indexes new mail asynchronously.
- **Tests:** `tests/mutations.rs` (scripted: writable/epoch guard, desired-state flags, MOVE + `COPYUID`,
  copy + `UID EXPUNGE`, copy without UIDPLUS, failed copy marks nothing, oversized `COPYUID`, permanent delete,
  archive map + Gmail archive by `UID MOVE`, search encoding/injection/UTF-8/limit, `X-GM-RAW` + `ESEARCH`) and
  `stalwart_mutations_search` (flags, search incl. UTF-8 subject and a `" OR ALL` value, MOVE mapping = the
  destination's keys with flags kept, permanent delete leaves another client's `\Deleted` message, archive).

**SMTP submission (P7.08, [`smtp.rs`](../../backend/crates/provider-imap/src/smtp.rs),
[`sent.rs`](../../backend/crates/provider-imap/src/sent.rs)):**

- **Transport:** `SmtpServer::submission` (587, STARTTLS) or `submissions` (465, implicit TLS); port 25 is
  refused before any lookup (`smtp_relay_port_refused`). Same `egress` guard and rustls trust as IMAP; STARTTLS
  is refused before any credential when not offered, answered with anything but `220`, or followed by injected
  bytes; `EHLO` is re-read over TLS. Login `AUTH PLAIN` (initial response) or `AUTH LOGIN`, TLS only. Bounds
  (`SmtpConfig`, engineering defaults): 4 KiB per reply line, 256 lines, 30 s connect, 5 min per command,
  10 min for the payload and the final reply (RFC 5321 §4.5.3.2).
- **Message:** `OutgoingMessage::prepare` refuses a bare CR/LF (SMTP smuggling), NUL, lines over 998 octets,
  malformed fields and a missing or repeated `Message-ID`; it drops every `Bcc`/`Resent-Bcc` field (blind
  recipients are only in the `Envelope`, which validates and de-duplicates addresses, ≤ 1,000).
  `stable_message_id(operation, domain)` = `<operation-uuid@domain>`: every rebuild and retry of one send
  carries the same id. The adapter puts it on the submitted mail instead of the draft's own id (P20.04): Gmail files
  no Sent copy of a mail that shares its draft's id. `domain` is the `From` domain, else (an internationalized one)
  the domain of the draft's id, else `towhom.invalid`. Only that one field changes; a draft without exactly one
  readable id, or with the outgoing id itself, is refused before SMTP.
- **Extensions:** `SIZE` is checked before `MAIL` (`SIZE=` sent when advertised), an 8-bit body needs
  `8BITMIME` (`BODY=8BITMIME`), UTF-8 headers or addresses need `SMTPUTF8`; a missing one is `unsupported`
  before anything is sent (no down-conversion).
- **Transaction:** `MAIL` → every `RCPT` (one refusal → `RSET`, nobody gets a partial send) → `DATA` → the
  dot-stuffed payload → the marker. A write failure before the marker is a definite "not sent" (transient);
  from the marker on, a missing, cut, late or unreadable final reply is `ambiguous_submission` and the session
  refuses further commands; `4xx`/`5xx` after the marker is a definite rejection. Errors carry the reply code,
  never the server's text.
- **Reconcile and Sent copy:** `find_by_message_id` reads `BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]` on a read-only
  `EXAMINE` (not `SEARCH HEADER`, which Stalwart does not answer) and returns every match. A lookup over the whole
  mailbox (the check before every send) reads each message once per UIDVALIDITY (P20.08): the adapter keeps a digest
  per UID under a random key, in memory only (I-06), and the next lookup reads only newer UIDs. A remembered match is
  read again before it counts, so a message removed meanwhile is no hit.
  `reconcile_submission` → `SentReconciled` or `UnknownOutcome` (there is no resend outcome); a provider with
  `SentCopy::ClientAppends` is `UnknownOutcome` without a lookup. `append_sent_copy` appends `\Seen` to Sent only
  when no message with that id is there yet (exactly once across job retries); called only after a definite
  `250` and only for `ClientAppends` (Stalwart).
- **Tests:** `src/smtp.rs` unit tests (Bcc removal, Message-ID rules, smuggling refusals, dot-stuffing, the DATA
  boundary on a failing stream, reply bounds, a deterministic fuzz smoke), `tests/smtp_submission.rs`
  (scripted: 587/465, every TLS refusal, port 25, egress, pre-send checks, `RCPT` refusal, lost or missing
  final reply, final `4xx`/`5xx`) and `stalwart_smtp_submission`.

- **Worker adapter (P8.22):** [`ImapAdapter`](../../backend/crates/provider-imap/src/adapter.rs) is the canonical
  `ProviderAdapter` for one account: one command connection plus one IDLE connection on INBOX, opened on demand
  (opening it counts as a change notice, because nothing announces what changed before; the same for the JMAP EventSource;
  for the short rounds while the app is open see [below](#short-rounds-while-the-app-is-open-p2117));
  the credential is asked of a `LoginSource` for every new connection. While the enumeration fails, the stored special
  uses find Drafts, Sent and Trash (`use_stored_folders`, P20.06). Snapshot = every mapped folder listed
  (flags, size, internal date; threading header fields with `BODY.PEEK`), ordered newest first, served in pages.
  Delta = `ImapSession::delta` per folder against known UIDs kept in the adapter's memory; the opaque account
  cursor names the adapter instance and its generation, so another process's cursor, an uncommitted page's
  cursor, a UIDVALIDITY change or a vanished folder is `cursor_invalid` (controlled snapshot).
  **A folder that refuses to open (P20.12)** is not empty: the adapter asks `LIST` once per run, and a folder that is still
  listed is named in the page's `unreadable`. A delta skips it with its cursor unchanged. A snapshot keeps what was known
  of it, and the next run reports every message of it and what is gone since; when this instance never read the folder,
  that run is `cursor_invalid` instead, because only a snapshot takes back what the store kept of it. The other folders go on and the connection
  stays; when no folder opens, the run fails. On Gmail a remembered copy that the user's
  own action took away, or that All Mail or Trash contradicts, is dropped, and a draft is not reported while Drafts refuses, because its key is not known. A `LIST` without INBOX is
  `transient`, and a mailbox missing from one of two lists in a row keeps its special use (JMAP: its role). Fetches use
  `BODY.PEEK` in `EXAMINE` ([`fetch.rs`](../../backend/crates/provider-imap/src/fetch.rs), 50 MiB response bound);
  a mailbox the connection still has open in the key's UIDVALIDITY is not opened again, except once when a message is
  not found there, and always before a submission reads its draft (P20.08). `fetch_headers` groups by folder: 50
  messages of one folder cost one `EXAMINE` and one `UID FETCH` of the address, `Subject` and `Date` fields;
  search runs `UID SEARCH TEXT` per folder (INBOX first, then folder order, newest UID first; scoped to the
  query's folder when it names one); a page that fills before every match was returned carries a stateless
  `next_page` naming the folder, its UIDVALIDITY and the UID it stopped at (older epoch → that folder again from
  the top; unknown folder or malformed token → `cursor_invalid`), so no match is dropped behind a "last" page
  (P8.30, `tests/search_paging.rs`). On Gmail every hit carries `X-GM-MSGID` — from the sync state when this
  instance synced the folder's epoch, else read with `UID FETCH (UID X-GM-MSGID)` — so a hit's key equals the
  stored one even in the API process, whose adapter has only the folder map (P8.34, `tests/gmail_search.rs`).
  Gmail searches `\All`, Drafts, Trash and Spam, never each label, and returns a message once under its canonical key;
  a folder filter is an `X-GM-LABELS` condition in `\All` (P20.11; the condition is not yet tested against live Gmail). A
  draft's hit in `\All` gets its Drafts key. With `\All` hidden the folders are searched in canonical order;
  label membership is `unsupported`.
  Submission fetches the draft, takes the envelope from `From` and `To`/`Cc`/`Bcc`, gives the mail its own
  `Message-ID` (also on the appended copy and in the Sent lookup), submits over SMTP, then
  (best effort) appends the Sent copy exactly once for `ClientAppends` and removes the draft only once a Sent copy
  is confirmed: appended or already there, or for `ProviderSaves` found by Message-ID in the mapped Sent from its
  pre-submission `UIDNEXT`. No mapped Sent, a refused append or an unseen provider copy keeps the draft as the only
  sender-side copy (P8.27). If the provider files its copy later, the worker calls `remove_draft`
  ([sync](sync.md#sync-worker-wiring-p814)): only in the mapped Drafts, only in the key's UIDVALIDITY, only while the
  message at that UID has the draft's `Message-ID`, and then only `UID EXPUNGE` of that UID (P20.04). For `ClientAppends`
  the worker calls `file_sent_copy` when the append failed: the copy is built again from the draft, byte for byte with the
  submitted `Message-ID`, and appended only when Sent holds no message with that id (P20.20). Tests: `stalwart_worker_adapter`,
  [`submit_sent_copy.rs`](../../backend/crates/provider-imap/tests/submit_sent_copy.rs).

#### Short rounds while the app is open (P21.17)

Some servers push a new message late but tell it when asked: in one measurement Gmail sent `EXISTS` after 28 s, while a
`NOOP` saw the mail after 7.7 s. While [somebody has the app open](sync.md#watched-accounts-p2117), `wait_for_change`
is cut into rounds of 5 s [TARGET] (`SHORT_ROUND`): `IDLE`, `DONE`, one `NOOP`, again, on the same IDLE connection.

- **End:** a changed message count (or `EXPUNGE`/`FETCH`) ends the wait; the same count again is no news. The bound of the wait stays.
  A watcher who comes or goes changes a running wait at once. Without a watcher it is one IDLE and no `NOOP`.
- **Throttling:** `[THROTTLED]` (now a throttling code like `[LIMIT]`) or any other throttled answer, on either connection, ends the
  rounds for 5 minutes [TARGET] (`CALM_AFTER_THROTTLE`). The connection stays, so the account does not sign in again;
  only a throttled `EXAMINE` while the IDLE connection opens drops it, and the next wait opens a new one.
  The worker process remembers it for the account's next task; another process or a restart does not.
- **INBOX first:** the delta after such a find serves an extra page (`more`) before the full one: INBOX alone; on Gmail also All Mail,
  Drafts, Trash and Spam, which name the canonical key ([ADR-0031](../adr/0031-gmail-one-message-one-row.md)). The full page reads every folder again.
- JMAP ignores the hint: its EventSource pushes at once. Tests: `tests/delta_idle.rs`, `tests/gmail_dedupe.rs`.

#### A wait that lost its connection (P23.06)

A lost IDLE connection may mean nothing or that the server is away; only the next sync tells. So `wait_for_change` then ends
after 1 s [TARGET] (`AFTER_LOSS`) and not at its bound, but only once in 60 s: a server that drops every IDLE is not asked more often.
A server that does not answer `DONE` or `NOOP` within 10 s [TARGET] (`ANSWER_WITHIN`) is lost too, and the command connection,
as old as that one, is given up with it. JMAP does the same for an EventSource stream that broke off. Tests: `tests/delta_idle.rs`,
`provider-jmap/tests/scripted.rs`.

A silently cut network ends no connection by itself. So the kernel gives an IMAP or JMAP connection up once the peer's TCP is silent
for 20 s [TARGET] (`egress::notice_silence`: keep-alive probes; on Linux also a limit on unacknowledged data). A server that is only slow
still acknowledges and is not cut. SMTP does without it: a server may stop reading for longer while it takes a large message. A new
connection gets 12 s [TARGET] for TCP over all addresses of the server (`DEFAULT_CONNECT_TOTAL`). An address that does not answer within
250 ms [TARGET] goes on beside the next one (at most 8 open at once, `MAX_CONNECTING`). Accepting TCP does not win: the first address
through TLS wins (`EgressGuard::connect_ready`; for IMAP and SMTP also STARTTLS, greeting and `EHLO`), before any credential or request
is sent, so an address with a wrong certificate does not hide a working one. One that accepted and is not through after 2 s [TARGET]
also goes on beside the next. If none works, the error is the one of the first address that accepted. So silent addresses do not
add up, and a slow one keeps its 10 s. Tests: `egress/tests/guard.rs`, `backend/bin/worker/tests/outage.rs`.

<sub>Blueprint §7.5</sub>

## JMAP adapter

Crate: `provider-jmap` · ADR: [ADR-0006](../adr/0006-canonical-ids-threading-sync-protocol.md)

- Session discovery over HTTPS/well-known or manual; discovered URLs pass the SSRF guard ([threat model](../security/threat-model.md)). Capabilities `urn:ietf:params:jmap:mail` and `submission`.
- `Email/query`, `Email/get`, `Mailbox/get`, `Thread/get`, `Email/changes`, `Email/queryChanges` as supported; state strings are opaque. `cannotCalculateChanges` triggers a controlled snapshot. Batch limits (`maxCallsInRequest`, `maxObjectsInGet`) and upload limits are respected.
- Push via EventSource (or advertised transport) as a wake-up only. `Email/set` and `EmailSubmission/set` with `ifInState` conflict handling. Blobs are streamed, never stored (invariant **I-06**).
- If submission is not offered, the user is asked for SMTP settings or sending is reported as unavailable.

Code (P8.01): [`backend/crates/provider-jmap`](../../backend/crates/provider-jmap/src/lib.rs). One HTTP/1.1
connection per request over our own guarded TLS socket (hyper client, rustls, ALPN `http/1.1`, no pool: each
request resolves and checks afresh), `Basic` or `Bearer` auth (redacted).

- **Discovery** (`JmapClient::connect`): `https://<host>/.well-known/jmap` or a preset session URL; redirects only
  within the same origin (credentials never follow to another host; a preset gives the session URL instead,
  e.g. Fastmail), at most 3 hops, `https` → `http` refused. The session must have `core` + `mail` and a primary
  mail account, and every URL in it must be `https`; each URL (after template expansion, RFC 6570 level 1 with
  percent-encoding) passes the guard at every use.
- **Methods:** `Mailbox/get`, `Email/query` (`receivedAt` descending), metadata-only `Email/get` (no body
  values or preview; the raw message is a streamed blob), `Thread/get`, `*/changes` for Email, Mailbox, Thread
  and EmailSubmission, `Email/queryChanges`. `cannotCalculateChanges`, and `invalidArguments`/`tooManyChanges`
  on a changes call, give `SnapshotRequired` (G-05: a malformed or expired state is `invalidArguments`).
- **Limits:** calls per request, objects per `/get` (`Email/get` is chunked and the chunks grouped into
  requests), objects per `/set`, `maxSizeRequest` and `maxSizeUpload` are checked before sending (the smaller of
  server and engine bound); `maxConcurrentRequests`/`maxConcurrentUpload` are per-client semaphores; the
  `urn:ietf:params:jmap:error:limit` request error and `429` (or `503` with `Retry-After`) are `rate_limited`
  with the delay. Engine defaults (`Limits`): 30 s to the response head, 60 s per JSON body, 1 MiB session,
  32 MiB response, 256 KiB per EventSource line/event, 30 s idle per blob chunk.
- **Writes:** `Email/set` with `ifInState`; patches are desired state (`keywords/<k>: true|null`,
  `mailboxIds/<id>: true|null`, RFC 6901 escaped, keywords validated and lower-cased, a toggle inside one patch
  refused); `stateMismatch` → `StateMismatch`, nothing applied. More objects than one `/set` allows is refused,
  not split (one `ifInState` cannot span two requests).
- **Drafts (P8.09):** `save_draft(drafts_mailbox, raw, replaces)` uploads the message, `Email/import`s it into
  Drafts with `$draft` + `$seen` and, for an edit, `Email/set`-destroys the previous copy in the same request
  after the import; a refused import (`notCreated`) is a typed error and destroys nothing.
- **Push:** `event_source(types, ping)` with `closeafter=no`; `StateChange` and `ping` are parsed incrementally
  (CR, LF, CRLF, comments, multi-line data); silence past the caller's deadline is `timeout`, the end of the
  stream `connection_closed`. Only the open holds a request permit.
- **Blobs:** `download_blob` streams chunks into the caller's sink with a byte bound (over it →
  `response_too_large`, the caller drops the prefix); `download_blob_head` (a `Headers` fetch) reads only through
  the first empty line, bounded by `MAX_HEADER_BYTES` (1 MiB), so a message over `MAX_MESSAGE_BYTES` (50 MiB) still
  yields its envelope headers (P16 review r1); a longer header block degrades per message instead of failing: the
  complete fields within the bound (a folded field kept or dropped whole), closed by an empty line (P16.31); the bound applies to where the block ends, never to how the response is chunked
  (P16.32);
  `upload_blob` sends one body. Nothing is stored (I-06).
- **Capabilities:** labels unless `maxMailboxesPerEmail` is 1, native thread ids, `JmapState` delta,
  EventSource push when advertised, native scheduled send when submission has `FUTURERELEASE` and
  `maxDelayedSend` > 0, attachment limit from `maxSizeAttachmentsPerEmail`, archive when a mailbox has role
  `archive`, password vs API token from the auth used.
- **Errors:** `JmapError` codes (`jmap_*`, method errors `jmap_method_*`) mapped to the §7.1 taxonomy; no server
  `description`, URL, id or credential leaves the crate. Tests: `tests/scripted.rs`, `tests/stalwart_contract.rs`
  ([provider contract tests](../quality/testing.md#provider-contract-tests)).

- **Worker adapter (P8.22):** [`JmapAdapter`](../../backend/crates/provider-jmap/src/adapter.rs): snapshot =
  `Email` state first, then `Email/query` newest first in pages anchored on the previous page's last id (a lost
  anchor is `cursor_invalid`); delta = `Email/changes` + `Email/get` (ids gone before the read are tombstones);
  actions = keyword / `mailboxIds` patches under `ifInState` (a move leaves the message in exactly its target and
  `ProviderCommand::also`, P20.26; when the server refuses it, further folders that are gone there are left out and it is
  sent once more; `stateMismatch` → `conflict`, a replay that changes
  nothing is not applied); drafts via upload + `Email/import`; submission via `EmailSubmission/set` with the
  sender's identity and `onSuccessUpdateEmail` (draft → Sent, `$draft` cleared); JMAP has no idempotency key, so
  a retried submission (lost response) first looks for the earlier acceptance and submits nothing when the draft
  already sits in Sent without `$draft` or the provider holds a non-cancelled `EmailSubmission` of that Email
  (`EmailSubmission/query` by `emailIds` + `/get` in the `Identity/get` request; P8.26); `find_by_message_id` compares
  the parsed `messageId` of every message of the folder (no header filter); notices from EventSource. The
  submission sends no explicit envelope: the server derives it from `To`/`Cc`/`Bcc` (RFC 8621), and Stalwart
  delivers to the blind recipient without the `Bcc` field on any delivered copy (the Sent copy keeps it; P12.18,
  `stalwart_jmap_bcc_reaches_only_the_envelope`). Tests: `stalwart_worker_adapter`,
  `a_retried_submission_after_a_lost_response_delivers_once` (scripted).
- **From aliases (P12.21, [ADR-0027](../adr/0027-from-aliases-store-and-verification.md)):** `sender_identities`
  (JMAP) reads `Identity/get` on the submission account and keeps well-formed, non-wildcard, case-insensitively
  distinct addresses; submission matches `From` to an identity with the same Unicode lower-case fold.
  `submit_sender_check` (IMAP/SMTP) submits one test message through the account's SMTP server without a Sent
  copy; a 5xx at `MAIL FROM` or end of data is `permission_denied` (the sender was refused). Both default to
  `unsupported`. Tests: the `stalwart_worker_adapter` contracts of both crates.

<sub>Blueprint §7.6</sub>

## Connection manager

P8.03, [`backend/crates/connection-manager`](../../backend/crates/connection-manager/src/lib.rs),
[ADR-0007](../adr/0007-postgres-jobs-outbox-leasing.md). Tests: `tests/lease.rs` (two workers, PostgreSQL) and
`tests/scheduling.rs`.

- **Leases:** a worker drives a mailbox only while it holds the account's fenced lease
  ([connection leases](data-model.md#connection-leases)); an expired lease is taken over with a higher epoch and
  the old holder's renew, fence and cursor write are refused. The worker's heartbeat renews it during long calls
  ([sync worker wiring](sync.md#sync-worker-wiring-p814)).
- **Refused credential (P20.13, [ADR-0033](../adr/0033-mailbox-credential-renewal.md)):** `ImapAdapter` and
  `JmapClient` remember a refused sign-in and never present that credential again; the owner drops the adapter. An SMTP
  refusal is marked as the submission server's (`ErrorSource::Submission`) and is no refused mailbox sign-in. The worker
  then stops the account ([connection state](sync.md#sync-worker-wiring-p814)).
- **Limits:** every connection holds a `limits::Permit`. Per account: the preset bound (`account_cap`: IMAP
  connections; JMAP concurrent requests, else the session's `maxConcurrentRequests`, else 1). Per provider: the
  worker's configured bound (deployment configuration, no published value).
- **Push and poll:** `push_budget` keeps one connection for commands: IMAP IDLE on at most 3 folders
  (`plan_watch` picks INBOX, Drafts, Sent), JMAP one EventSource; no push or a cap of 1 → polling.
  `PollQueue` keeps due times across accounts (default 2 min, up to 10 % jitter); a hint makes a folder due at once.
- **Backoff and breakers:** `Reconnect` per account (equal jitter 1 s → 5 min, `Retry-After` floor up to 24 h,
  reset after a successful sync). `Breakers` per provider: 5 consecutive `transient` / `rate_limited` errors open
  it for 30 s, doubling per failed half-open probe up to 10 min. Account errors (credentials, permission, not
  found) count as healthy. These numbers are engineering defaults, not measured targets.

## MIME canonicalization

Crate: `mime` ([`backend/crates/mime`](../../backend/crates/mime/src/lib.rs)) · rule file: [mime-reader](../../.claude/rules/mime-reader.md) · P7.01

Both adapters hand raw RFC 5322 bytes to `mime::parse`, which runs in RAM only and returns a canonical message; nothing of it is persisted or logged (**I-06**), and its `Debug` output redacts every content-bearing value.

- **Parser:** `mail-parser` 1.0.2 (Apache-2.0 OR MIT, G-05 audit) with `full_encoding` (multi-byte charsets through `encoding_rs`). Pinned two weeks behind the newest release.
- **Body:** each text/HTML part of the body lists (RFC 8621 rules), nested messages included with their depth, decoded to UTF-8 and canonicalized: CRLF/CR → LF, control characters other than LF/TAB and U+FEFF removed, nothing else changed (context spans refer to this text, [ai-gateway](ai-gateway.md#token-optimized-representations)). HTML gets `<meta>` charsets rewritten to UTF-8; sanitizing is the next step (below). Decoding problems (malformed base64/QP, unknown charset, invalid bytes) are reported per part, not hidden.
- **Part ids** are IMAP section numbers (RFC 3501 §6.4.5): `1` for a single-part message, `1.2` inside a multipart, `3.1` for the body of a forwarded single-part message.
- **Attachments:** descriptors only (part id, sanitized filename, declared lower-case MIME type, decoded size, inline/attachment, Content-ID, nested depth); bytes stream from the provider. Filenames keep only the last path component, lose control and bidi characters, get `_` for `<>:"|?*` and a `_` prefix for Windows device names, and are cut to 255 bytes keeping a short extension. Declared-vs-sniffed type checks belong to attachment streaming: `mime::part_content` (P8.08) returns one attachment's transfer-decoded bytes by section number, refusing before decoding when over the caller's limit, for the [scoped stream](sync.md#attachments).
- **Headers:** RFC 2047/2231 decoded, one line, control-free and bounded; address domains lower-cased; message ids without angle brackets; `References` de-duplicated and bounded to the first plus the most recent ids.
- **Bounds (`mime::Limits`, engineering defaults, callers may tighten):** raw message 64 MiB (rejected before parsing), depth 16, 1000 parts, 2 levels of transfer-encoded nested messages, 2 MiB text per part, 8 MiB text per message, 2000 characters per header value, 1000 addresses per field, 100 reference ids. A limit hit, an unterminated multipart or a missing delimiter is an anomaly in the output, never a panic or a silent drop.
- **Tests:** `cargo test -p mime`: RFC/charset examples (Turkish ISO-8859-9/windows-1254, Shift_JIS, ISO-2022-JP, UTF-16LE), limits, Debug redaction, and property tests (arbitrary and MIME-shaped bytes stay bounded and never panic; generated multipart/nested trees round-trip text, sizes and section numbers; encodings are transparent; canonicalizers are idempotent). Fuzzing: [below](#mime-and-html-fuzzing).

### Server HTML pass and text extraction

`mime::extract_part` (P7.02) turns one canonical body part into `PartText`: canonical extracted text, contiguous segments over it, a language tag and, for HTML, the sanitizer output. All in RAM, nothing persisted or logged (**I-06**); `Debug` redacts text, HTML and URLs.

- **Sanitizer (`mime::sanitize_html`, ADR-0003 first pass; the client's DOMPurify pass stays mandatory).** Bounds first, as on the client: over 2 MiB, or deeper than 128 open elements on a linear tokenizer pre-scan (void and implied-end elements not counted; raw-text elements read as the tree builder reads them: `noscript` is markup with scripting off, and `style`/`script`/`title` hold markup inside SVG/MathML), the part opens in the simplified text mode (no HTML, text only). Otherwise html5ever 0.40.1 (MIT OR Apache-2.0) builds the tree with scripting off and one iterative walk emits a canonical fragment: an element allowlist (formatting, tables, lists, `img`, `a`, `style`); script, frames, objects, forms controls, media, SVG/MathML, `template`/`noscript`, `meta`/`link`/`base` dropped with their content; unknown elements unwrapped; attributes from an allowlist only (no `on*`, no `data-*`, no namespaced attributes; `body` attributes survive on a wrapping `div`).
- **URLs.** Links keep only `http(s)://host`, `mailto:` and `#fragment` (normalized like browsers do: tab/newline removed, `\` → `/`) and get `rel="noopener noreferrer" target="_blank"`. Images keep only `cid:` and small raster `data:` (≤ 256 KiB). A remote image loses its `src` and gets `data-towhom-remote="<n>"`, indexing `SanitizedHtml::remote_images`, which only the backend image proxy may load on user action. A remote image with a declared width or height of at most 2 px, or hidden, is a **tracking pixel**: dropped and only counted, never offered. `background`, `srcset`, `poster` and other URL attributes are removed and their remote values counted.
- **CSS.** `<style>` and `style=""` are scrubbed on decoded CSS (comments and escapes resolved first): every `url()` except a small raster `data:` image, `@import`, `image-set()`/`image()`/`element()`/`cross-fade()`/`src()`/`paint()`/`expression()` and `behavior`/`-moz-binding` are removed in every context; `<` is escaped so a stylesheet cannot close its element. Decoding follows CSS Syntax Level 3 in one pass (`\72`, `\000072 `, `\R`, CRLF, mixed case) and at-rule names get the same checks; a decoded backslash is re-emitted as `\5c ` so the browser's own decoding can never form a new escape (`\\75rl(` → `url(`), on the server and in the client's `policy.ts` alike. A control character in an emitted attribute becomes a space, never nothing, so it cannot join two scrubbed tokens (`ur`⏎`l(`) back into a function. The report counts remote images, other blocked remote references, tracking pixels, removed elements/attributes/CSS, blocked links and hidden elements.
- **HTML→text.** The same walk writes the visible text: whitespace collapsed outside `pre`, line breaks for blocks and `br`, an empty line after paragraphs and headings, spaces between table cells; scripts, styles and hidden elements (`hidden`, `display:none`, `visibility:hidden`, a `font-size`/`max-height`/`opacity` that is numerically zero in any spelling, such as `0`, `0.0px`, `.0` or `0%`, or a `calc()`/`min()`/`max()`/`clamp()` that evaluates to zero, mixed units included (`calc(0px + 0em)`, `min(0px, 1em)`: every length unit and `%` is a non-negative scale, so per-unit shares that are all zero or below never render above zero); the last valid declaration wins, and a declaration the browser drops or whose result cannot be checked — a wrong result type such as `opacity:calc(1px)`, a `var()` of a custom property not declared on the element (it may be inherited), `env()`, a trigonometric function — never overrides an earlier zero; a `var()` of a same-element custom property is substituted (cycles and `initial` make the property `unset`, so visible; bounded at 256 references and 16 KiB per style), and division by zero (`calc(1/0)` = infinity, `0/0` = NaN, rendered at zero), `abs()`, `sign()`, `round()`, `mod()`, `rem()`, `pow()`, `sqrt()`, `hypot()`, `exp()`, `log()`, `infinity`/`nan` and `-moz-calc()` are evaluated as the browser does; declarations split on top-level `;` only, so a `;` inside a quoted string or a `()`/`[]`/`{}` block, as in `font-family:'x;opacity:1'`, never forms a fake declaration) are left out and counted, so hidden prompt text never reaches AI context. The simplified mode extracts text with the tokenizer alone.
- **Segmentation (`mime::segment_text`, `PartText::omissions`).** Labels byte ranges as body, quoted history, forwarded or signature and never changes the text (segments tile it exactly). Hints from HTML containers (Gmail `gmail_quote`/`gmail_signature`, `blockquote`, Thunderbird `moz-cite-prefix`/`moz-signature`, Yahoo `yahoo_quoted`, Outlook `divRplyFwdMsg`/`appendonsend`/`Signature`) and plain-text markers in English and Turkish: `>` lines with their attribution ("On … wrote:", "… tarihinde … şunu yazdı:", wrapped over two lines), Outlook header blocks (`From:`/`Kimden:` with a date and subject line), `-----Original Message-----`, forward banners (rest of the text is forwarded), the RFC 3676 `-- ` delimiter (at most 20 lines) and mobile "Sent from …"/"…'dan gönderildi" lines. Omissions report characters per kind for `relevant_text` ([ai-gateway](ai-gateway.md#token-optimized-representations)).
- **Language tag (`mime::detect_language`).** Detected from the body segments with whatlang 0.18.0 (MIT; trigram/script statistics, no model, **I-02**/**I-05** untouched) on a 16 KiB prefix, as a BCP 47 tag (ISO 639-1 where one exists); when detection is not reliable, a well-formed declared `lang` of `<html>`/`<body>` is used; otherwise none.
- **Tests:** `cargo test -p mime` `tests/sanitize.rs` (34 escape probes, placeholders, pixels, `cid:`/`data:`, links, CSS, text extraction, bounds, 2 MiB pathological inputs under a time bound), `tests/segment.rs` (English/Turkish replies, Outlook, forwards, signatures, HTML containers, omissions, language, redaction) and `tests/sanitize_properties.rs` (hostile HTML noise: output re-parses to policy-conforming markup within 2 s per case; segments always tile the text). Fuzzing: below; the visual golden corpus is P11.03.

### MIME and HTML fuzzing

P7.03. One oracle (`backend/crates/mime/tests/fuzz_oracle/`) is shared by a short deterministic run in `cargo test` and the coverage-guided cargo-fuzz targets. Every case must not panic, finish within **2 s**, keep every output inside `Limits`/`HtmlLimits` (parts, depth, text per part and message, addresses, ids), keep header values on one line (no CR/LF-smuggled field survives), give HTML that re-parses to policy-conforming markup (`tests/support`), and give segments that tile the text. Seeds cover the rule-file families: malformed MIME/HTML/UTF-8 and charset lies, 64-level nested multipart, 1,500 parts, header injection through encoded words and quoted names, base64-nested `message/rfc822` 8 levels deep and a 600 KiB attachment (decompression-style amplification), 200 KB header lines, 5,000 addresses/references, 12,000-deep HTML nesting and parser-differential markup.

- **Short run (K2):** `cargo test -p mime --test fuzz_smoke`: every seed, 1,500 mutated cases per target (fixed xorshift seed: byte flips, inserts, deletes, slice duplication, dictionary tokens, splices; inputs ≤ 1 MiB), peak RSS below 512 MiB (`VmHWM`). `MIME_FUZZ_ARTIFACTS=<dir>` writes a failing input for replay. The parsers on this path (`whatlang`, `mail-parser`, html5ever, `encoding_rs`) build optimized in dev/test (`backend/Cargo.toml` profile) so the time bound measures the algorithm, not the debug profile.
- **Long runs:** `backend/crates/mime/fuzz` (own workspace, excluded from the backend lockfile; `libfuzzer-sys` 0.4.12), targets `parse` and `sanitize`. With cargo-fuzz: `cargo fuzz run <target> -- -dict=mime.dict -max_len=1048576 -rss_limit_mb=512 -timeout=2`. On the pinned stable toolchain without cargo-fuzz, build with the same instrumentation (`--sanitizer none`): from `backend/crates/mime/fuzz`, `RUSTFLAGS="-Cpasses=sancov-module -Cllvm-args=-sanitizer-coverage-level=4 -Cllvm-args=-sanitizer-coverage-inline-8bit-counters -Cllvm-args=-sanitizer-coverage-pc-table -Cllvm-args=-sanitizer-coverage-trace-compares --cfg fuzzing -Cdebug-assertions -Coverflow-checks" cargo build --release --bins --target x86_64-unknown-linux-gnu`, seed with `MIME_FUZZ_CORPUS=$PWD/corpus cargo test -p mime --test fuzz_smoke -- --ignored write_seed_corpus`, then run `target/x86_64-unknown-linux-gnu/release/<target> corpus/<target> -dict=mime.dict -max_len=1048576 -rss_limit_mb=512 -timeout=2 -max_total_time=<s>`. `corpus/`, `artifacts/` and `target/` are git-ignored.
- **Findings fixed by P7.03** (each now a regression test in `tests/sanitize.rs` and a seed): a control character inside `style` was dropped on output and joined `ur`/`l(` into a remote `url(` (and `expressi`/`on(`); nesting behind `<noscript>` (scripting off) or an SVG `<style>` skipped the depth pre-scan and drove the tree builder superlinear (76 KB → over 4 s). The CSS oracle now flags `behavior`/`-moz-binding` only as a property, not inside a selector name.
- **Fixed by P7 review r1:** quote/signature segmentation scanned every text line once per HTML hint, so a ~2 MiB part of 80k sibling `<blockquote>`s (or `id=appendonsend` / `gmail_signature` containers) took minutes in `extract_part`. Hints are now labelled last-first with a binary search on line starts and a skip pointer over lines already taken (O((hints + lines) · log lines)), checked against the old per-hint scan by a property test; `tests/segment.rs` holds the timing regression.
