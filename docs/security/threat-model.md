# Threat model and credential security

> Last updated: 2026-12-30 — P25.03, P23.04, P20.27, P20.19, P20.18, P20.17, P20.15
> Source: blueprint §14.1–14.3 · Owner of: threats and their controls, the credential vault design, product-account auth and operator access

ToWhom's backend holds full-mailbox credentials for every user, which makes it the highest-value security
target in the system; that risk is tracked in the [risk register](../reference/risks.md). This document is the
control catalogue that answers it.

## Threat model

| Threat | Control | Invariant / related |
|---|---|---|
| Theft of stored mailbox credentials (passwords, app passwords, OAuth tokens) or BYOK keys | Envelope encryption with KMS-held keys, isolated vault DB role and service, per-organization key reference, rotation, immediate revoke, never logged, decrypt only inside the connection manager | I-10; [Credential vault](#credential-vault); ADR [0005](../adr/0005-server-side-sync-and-credential-vault.md) |
| Cross-tenant access (IDOR), agent overreach | `organization_id` on every row, RLS + explicit checks, scope + account + resource checks, negative tests for every endpoint and tool | I-09; ADR [0010](../adr/0010-tenancy-roles-policy-audit.md) |
| Malicious HTML / MIME / attachment | Two-pass sanitization, sandboxed iframe, no scripts/forms/iframes, CSP, remote images blocked or proxied, bounded parsers, fuzzing | ADR [0003](../adr/0003-html-reader-sandbox.md) (gate G-03) |
| XSS in the client (critical: one web codebase holds the session on every surface) | Strict CSP, Trusted Types where supported, no `dangerouslySetInnerHTML` outside the sandboxed reader, dependency review, Electron hardening ([client rules](../architecture/client.md)) | — |
| SSRF via custom IMAP/SMTP/JMAP host, webhook URL, BYOK URL, image proxy | DNS/IP deny rules for private and metadata networks, DNS rebinding prevention, redirect guard, egress isolation; private targets only by explicit operator config on self-hosted | [SSRF egress guard](#ssrf-egress-guard); [Deployment](../self-hosting/deployment.md) |
| Prompt injection / data exfiltration | [Prompt-injection defense](../architecture/ai-gateway.md): untrusted-content separation, structured outputs, deterministic policy validator, recipient guard, approvals, CI red-team suite | I-08 |
| OAuth CSRF / token substitution | PKCE S256, state/nonce, exact redirect URIs, issuer/audience validation, short-lived access tokens, refresh rotation | [Provider authentication](../architecture/providers.md) |
| Replay / duplicate send | Idempotency keys, event dedupe, timestamped signatures, ambiguous-submission reconciliation | — |
| Free-tier abuse / spam | Verified account, connection quotas, risk checks, per-user send limits, burst controls | [Free-tier abuse controls](../product/commercial-model.md#free-tier-abuse-controls) (`billing::abuse`, P15.07; wired into connect and send with `account_standing` signals, P15.08; signals set only by the audited operator writer, P15.10; amounts [TBD]) |
| Supply chain / model artifact tampering | Lockfiles, signed images and releases, SBOM, checksum-pinned model weights (`models/registry`; refused at fetch and at load on any size or SHA-256 difference, P9.02), desktop updates only from an Ed25519-signed manifest with size + SHA-256 checked artifacts, no downgrade, rollback of a failing version ([desktop auto-update](../self-hosting/distribution.md#desktop-auto-update), P16.07), license checks, dependency scanning | I-13; [Licensing](../self-hosting/licensing.md) |
| Device theft / shared browser | Encrypted local cache, secret storage per surface, session revoke and device list, optional app lock, explicit "public computer" sign-in mode with no persistent cache | ADR [0002](../adr/0002-local-store.md) (gate G-02) |
| Push path leaks content or metadata; flooding or forged wake-ups (Web Push, APNs/FCM, self-hosted relay) | Opaque wake-up only (version, 128-bit random event ID, kind), encrypted per RFC 8291; client treats a push as a hint and fetches over its authenticated API; relay threats and controls per option | ADR [0013](../adr/0013-self-hosted-push-relay-custom-server.md#relay-options-threat-analysis-p209) (gate G-07) |
| A folder filter tells whom a user writes with (P25.03) | Names, filters and history field-encrypted per organization and row, request digests keyed, no hash of a name; every statement names organization and user on top of RLS; a foreign folder answers like an unknown one; no agent scope, MCP tool or webhook; errors carry codes only | I-06, I-09; ADR [0037](../adr/0037-user-folders-and-filters.md) |
| Sensitive logs and backups | Allowlisted log schema, no bodies/secrets, encrypted backups, restore-purge tests | I-06, I-10 |
| Billing abuse / races | Verified receipts, event dedupe, atomic credit reservations, server-side entitlements | ADR [0012](../adr/0012-billing-credits-entitlements.md) |

The "Invariant / related" column is navigation only; the controls are the blueprint's. "CI red-team suite":
in this project CI-style gates run in the local K2 gate (`verify:batch`) and in manually dispatched
self-hosted CI — see [ADR-0018](../adr/0018-ci-self-hosted-manual-local-merge-gate.md) (I-18).

<sub>Blueprint §14.1</sub>

## SSRF egress guard

One guard, `backend/crates/egress` (P7.04), sits in front of every connection whose target came from a user, a
mail or a discovered document: custom IMAP/SMTP hosts, JMAP session and discovered URLs, webhook endpoints,
BYOK/custom model URLs and the image proxy. Callers wire it as they are built (P7 adapters, webhooks, AI gateway;
the image proxy and the one-click unsubscribe POST since P8.20, `service::remote_http`; webhook challenges and
deliveries since P14.05, `service::webhook_http`, no redirect followed); none of them opens a socket
by name.

- **Deny rules.** Only global unicast is reachable. Private (RFC 1918, ULA, site-local), loopback, link-local,
  CGNAT, documentation, benchmarking and reserved ranges are denied; IPv4-mapped and NAT64 (`64:ff9b::/96`)
  spellings are judged by the IPv4 host they carry. Metadata endpoints (`169.254.169.254`, `fd00:ec2::254`, …),
  unspecified and multicast are denied under every configuration.
- **Host syntax.** IP literal or LDH DNS name only: forms only a resolver reads as an address (`2130706433`,
  `0x7f.1`, `127.1`), zone indices and `localhost` names are refused. URLs are normalized by the WHATWG parser
  first; userinfo in a URL is refused.
- **DNS rebinding.** Resolve once per connection, every answer must pass (one denied answer denies the
  target), connect only to the pinned addresses and re-check the peer; the next connection or delivery
  resolves and checks again. Nothing is cached.
- **Redirects.** Bounded hops chosen by the caller; each hop is joined, scheme-checked and resolved afresh;
  `https` → anything else is refused.
- **Self-hosted opt-in.** The operator lists networks (CIDRs) whose private addresses become reachable — only
  those; the official cloud refuses a list at start-up. Reading the list from the deployment config arrives with
  the self-host bundle (P16).
- Errors carry a code and the address class, never the URL, host or address (a webhook URL can hold a token).
  Network-level egress isolation stays a deployment control on top of the guard.

Tests: `backend/crates/egress/tests/guard.rs`.

## Credential vault

**[DESIGN]** — enforced by invariant **I-10**; decision recorded in
[ADR-0005](../adr/0005-server-side-sync-and-credential-vault.md).

- Passwords and app passwords grant full mailbox access and cannot be scoped; they are treated as the most
  sensitive data in the system.
- Vault writes go through a single service.
- Ciphertext, nonce and key version are stored in a table reachable only by a dedicated database role.
- Data-encryption keys are wrapped by a KMS/secret-store key that never enters the database.
- Decryption happens only in connection-manager workers and only in memory.
- Disconnecting a mailbox deletes its secret immediately.
- A refused password is presented once: the account becomes `auth_required` and neither the worker nor the API process
  signs in again until it is renewed, so ToWhom causes no provider lockout ([ADR-0033](../adr/0033-mailbox-credential-renewal.md),
  P20.13). `PUT /v1/accounts/{id}/credential` replaces it: `manage` grant, recent sign-in, never an agent, every outcome
  on an account the caller can see audited with the account ID only (a `404` leaves no row, P20.19); the secret goes one way and no answer, log, change or key record holds it. Whoever
  holds a live session cannot swap a mailbox credential without that recent sign-in.
- Backups copy vault rows as ciphertext (never opened) inside an encrypted backup file; a restore deletes every
  credential and BYOK key a newer replay set no longer lists, so a deleted secret never comes back (P16.02,
  [deployment → backup and restore](../self-hosting/deployment.md#backup-and-restore)).
- The connect screen states in plain language that the credential is stored encrypted on the chosen backend.

Implementation (P5.08, [`storage::vault`](../../backend/crates/storage/src/vault.rs)):

- **Envelope encryption:** each stored credential gets a fresh random 256-bit DEK (XChaCha20-Poly1305, random
  24-byte nonce); the DEK is wrapped by a versioned key-encryption key behind the `KeyEncryptionKey` interface —
  a KMS / secret-store adapter, or `FileKek` for self-hosting (a key file outside the database, refused when group
  or others can read it; per-organization KEKs derived from it). Associated data binds the credential to its
  organization, mailbox account, row, auth method and KEK version, so a copied or altered row does not decrypt.
  The KMS adapter itself (per-organization `kms_key_ref`) waits for the cloud KMS choice (M12).
- **Single writer, own role:** `VaultWriter` is the only code that stores, replaces or deletes a secret; every
  statement runs under `SET LOCAL ROLE towhom_vault` in one organization's RLS scope. A login role that is not a
  member of the vault role (the API's) cannot use it, and the answer for another tenant's account is the same as
  for a missing one. `arch:check` ARCH-VAULT fails any `provider_secrets` SQL outside the vault module.
- **Decrypt only in connection-manager:** opening, unwrapping and rotation compile only with the `storage`
  feature `vault-open`, which only `connection-manager` enables (ARCH-VAULT); workers read through
  `connection_manager::credentials` with a timeout, into zeroizing buffers whose `Debug` is redacted. Errors carry
  no key, credential or ciphertext bytes and no database message (SQLSTATE only).
- **Rotation and revoke:** rotation re-wraps a row under the current KEK version; removing a version from the KEK
  revokes every row still wrapped by it at once. Disconnect deletes the secret immediately.
- Proofs: `backend/crates/storage/tests/vault.rs` (writer, role separation) and
  `backend/crates/connection-manager/tests/vault.rs` (other tenants, other accounts, copied or tampered rows,
  foreign or revoked KEKs and the application role all fail to decrypt).
- **BYOK keys (P13.04,** [`storage::vault::byok`](../../backend/crates/storage/src/vault/byok.rs)**):** a member's
  own model key is sealed the same way in `byok_secrets` (vault role only, organization RLS; one key per
  organization, user and provider). Associated data also binds the provider and the optional custom URL, so a key
  moved to another member or provider, or redirected to another URL, does not open. Stored only with explicit
  consent (the consent-text version and time are kept); revoke is a hard delete, and the row goes with the
  membership. `ByokWriter` stores, lists metadata and deletes; only `connection_manager::byok` decrypts, right before
  the AI call. ARCH-VAULT keeps every `byok_secrets` statement in that module. Proofs:
  `backend/crates/connection-manager/tests/byok.rs`, `backend/crates/service/tests/byok.rs`.

How credentials are collected (TLS only, never logged, explained before submission) is described in
[provider authentication](../architecture/providers.md).

<sub>Blueprint §14.2</sub>

## Auth and access

- OIDC login to the backend through the system browser (never an embedded credential collector for the
  product account), PKCE, MFA/passkeys evaluated, recent-authentication step-up for high-risk actions,
  session and device revocation.
- Product-account identity is separate from mailbox credentials.
- Operator access is least-privilege with audited support tooling and no default human view of raw mail.
  Implemented (P5.15): the operator database role reads no table; support tooling gets account health
  metadata only through one SECURITY DEFINER function that audits every call, allowed or denied, in the
  customer organization's own trail ([audit trail and operator access](../architecture/data-model.md#audit-trail-and-operator-access)).

<sub>Blueprint §14.3</sub>

### Product login implementation

Fresh self-hosted instance (P16.10, KR42): until claimed, sign-in admits only the identity presenting the one-time
[admin bootstrap code](../self-hosting/deployment.md#admin-bootstrap-code) (256-bit, SHA-256 stored, shown once), so
nobody else in the operator's identity provider can take the first account before the operator; no default password
exists. `TOWHOM_SIGNIN_NEW_USERS=closed` (P23.04, [ADR-0036](../adr/0036-closed-registration.md)) keeps the server to the users it has:
an identity without one is refused before anything is written, whatever the identity provider admits. A misspelt value stops the API.

Crate [`auth`](../../backend/crates/auth/src/lib.rs) (P5.07), two legs:

- **Backend → identity provider** (`auth::oidc`, sans-IO): authorization-code flow opened in the system browser
  with PKCE S256, `state` (CSRF, checked first, constant time) and `nonce`, one exact HTTPS redirect URI, RFC 9207
  `iss` (mix-up; required when the provider advertises it), a 10-minute single-use pending login. The ID token
  must be RS256/ES256/EdDSA from the provider's JWKS (never `none`/HMAC, no `crit`, `kid` and key type must
  match), with exact `iss`, `aud` containing the client (`azp` = client when several audiences), `exp`/`iat`/`nbf`
  within 60 s skew and the login's own `nonce`. The HTTPS token-endpoint call and JWKS fetch belong to the API
  transport.
- **Client → backend** (`auth::session`, migration `20261209000004_auth_sessions`): the backend issues a 60 s
  one-time code bound to the client's PKCE S256 challenge and exact registered redirect URI (loopback
  `http://127.0.0.1/<path>` matches any port, RFC 8252). A wrong verifier or redirect URI burns the code; a
  second redemption revokes the session the first created. Access tokens live 10 min; refresh tokens rotate on
  every use (30 days, capped by the 90-day absolute session) and a rotated refresh token presented again revokes
  the whole session — clients serialize refreshes (single-flight). Lifetimes are operator-configurable defaults.
  A retry of a lost answer is not reuse (P6 review r1, migration `20261209000014_token_retry`): the same grant with
  the same `Idempotency-Key` within 300 s issues a fresh sibling pair in the same session. The first answer's pair
  stays valid (a duplicate request must not kill an answer that arrived); the first refresh with any sibling ends
  the others, so a session has one live branch again, and a duplicate arriving after that is refused without
  revocation (P6 review r2). A sibling pair superseded that way is refused once without revocation (both answers
  may have reached the client; a same-key retry of that request too), and presented again it is reuse (P6.15).
  Token paths lock the session row before token rows, so a redemption retry and a
  refresh cannot deadlock. Only the SHA-256 of the key is stored; a thief without the key still trips reuse
  detection.
- **Client leg (P6.06):** the client opens the backend authorization URL in the system browser with its own PKCE S256
  verifier and a 256-bit `state`, accepts the callback once (pending login consumed first, 10-minute expiry, exact
  redirect URI, constant-time `state`), keeps the access token in memory only and serializes refreshes; every retry of a
  refresh carries the same token and `Idempotency-Key`, only a `400` or `401` ends the session, and no authenticated
  request leaves without a token (P20.01, [ADR-0029](../adr/0029-product-session-persists-sealed.md)). Only the user's
  decision deletes the local store (P20.02): `session_revoked`, a sign-out here (confirmed when unsent work would be
  lost) or an account deletion. After an expired session or a lockout at the app lock the store stays, closed until the
  same user signs in; it is not protected from someone who controls the browser profile, and the sign-in screen offers
  to delete it. A wipe that failed or was cut off stays marked on the device and is finished at the next start, before that
  profile can be opened again; "removed" is said only when it is true (P20.18). A remote sign-out takes effect when the device next reaches the backend. A custom server is never
  shown as official ([client → sign-in](../architecture/client.md#client-rules)).
- **Session at rest on the device (P20.03, [ADR-0029](../adr/0029-product-session-persists-sealed.md)):** the rotating
  refresh token, its pending `Idempotency-Key`, the server identity and the organization ID are stored in one IndexedDB
  record per server, sealed with AES-GCM and bound to that server; the key is separate from the mail key, non-extractable
  in the page and wrapped by the OS where the surface offers it. No token is ever written in the clear, a record is read
  only for the configured server (**I-12**), and a public computer stores nothing. The record is deleted with the session.
  A restored session starts behind the app lock, agent access requests included, and wrong passcodes are counted across
  reloads. A lock record that cannot be read keeps a restored session locked, with only the sign-out (P20.18); this covers
  accidents, not someone who can delete the record, which turns the lock off. **Not covered:** code running in the page can use the key (the CSP and the sandboxed reader are the defence,
  DPoP is a follow-up), and a copied browser profile carries record and key; the sign-in screen says so. Between tabs only a
  random tab ID and the mailbox-connect redirect URL (no token, no code) are exchanged, on a same-origin channel. Tests:
  `apps/client/tests/session-record.test.tsx`, `apps/client/tests/session-tabs.test.tsx`.
- **Known limits, no task ([security reviews of P20](review-p20.md)):**
  - The session record is bound to the server's TLS origin, not to an installation ID.
  - A tab takeover during a refresh recovers with the stored key, for 300 s.
  - The Message-ID of a mail shows when Send was pressed.
  - Each API process may try a refused mailbox password once per 5 minutes.
  - The vault commits before the account row; a retry heals a failure in between.
  - A changed JMAP account ID is not compared.
  - The app lock does not hide the sender and subject in a new-mail notification, if the user turned those on.
- **HTTP endpoints (P6.11):** `GET /v1/auth/authorize` refuses a bad client request with `400` before anything
  reaches the identity provider (no open redirect); the callback consumes the pending login first, fetches the
  provider's token endpoint and JWKS only over HTTPS with verified certificates, and returns to the client's exact
  redirect URI with the code and the client's own `state` (failures as `error`, no detail); `POST /v1/auth/token`
  redeems and rotates ([REST → product sign-in](../api/rest.md#product-sign-in)). Pending logins are held in the
  API process (sticky routing with several replicas).
- **Step-up:** high-risk actions call `require_recent_auth` (last provider authentication ≤ 5 min); a step-up login
  sends `prompt=login&max_age=0`, needs an `auth_time` after it started and the session's own issuer + subject. Over HTTP
  the user signs in again instead: `GET /v1/auth/authorize?prompt=login` asks for the same and refuses an older or a missing
  `auth_time`. The issue time of an ID token never counts as an authentication: an ordinary sign-in without `auth_time`
  opens a session whose authentication time is unknown (epoch 0), which passes no step-up (P20.15).
- **Revocation:** per session, per device (every session with that installation ID) and all-but-current; a
  revoked session's tokens fail at once. Another user's session is never visible (404). Only the holder of the
  session's newest refresh token learns that the user ended it (`401 session_revoked`, P20.02), also when it retries that
  token's rotation with the same key, however late (P20.17; no token is issued); an older or stolen rotated token, reuse
  and expiry answer `unauthorized`. The same-key retry window of a live session stays 300 s: the security review of
  2026-12-24 rejected the 24 h proposed in [ADR-0029](../adr/0029-product-session-persists-sealed.md).
- **Storage:** tokens and codes are 256-bit random secrets, redacted in `Debug`, zeroized on drop and stored only
  as SHA-256 hashes; see [Auth sessions](../architecture/data-model.md#auth-sessions) for RLS and roles.

### The owner's trial on one machine

[`trial.sh`](../self-hosting/deployment.md#trial-on-one-machine) (P23.04) puts a real mailbox behind one passphrase in a private network.
Its sign-in service (`infra/compose/trial/idp.mjs`) is no part of the product images.

| Threat | Control |
|---|---|
| Somebody on the internet or the local network reaches the stack | One published port, on `127.0.0.1`; Tailscale Serve in front of it, never Funnel; a port with a Funnel mark is refused, and `up` fails when Serve does not show exactly the trial's entry afterwards |
| Another device of the private network guesses the passphrase | At least 8 characters with a capital letter, a small letter and a symbol (the owner's choice of 2026-12-29, 12 before); scrypt; constant-time comparison; 5 wrong attempts per 15 minutes for everybody together, counted before the hash is computed, so parallel requests gain nothing |
| Another website uses up the attempts or frames the page | A form sent from another site is refused uncounted (`Sec-Fetch-Site`); `frame-ancestors 'none'`; no script on the page |
| A sign-in code goes to somebody else | One registered client and redirect URI, PKCE S256, `iss`, one-time codes of 2 minutes; the token endpoint is reachable from the API only |
| A stolen identity service opens other systems | Own internal network without internet access, no other secret, read-only, no capabilities |
| The passphrase leaks from the machine | Read without echo or from standard input; on no command line, in no log and no file, only its hash |
| The trial damages other projects of the machine | Only its own Serve port is added and removed; no HSTS, which would bind the shared host name on every port |

**Accepted for a trial:** any process of the same user can read the secrets; any device of the private network can make the owner wait
15 minutes at the sign-in; restarting the sign-in container clears the count; there is no second factor and no backup.
