# ADR-0009: Provider presets and authentication methods

- **Status:** Accepted — G-05 pass on Stalwart, live presets pending M05, M06; G-08 Gmail flow pass, usability pending MV-02, Microsoft pending M05
- **Date:** 2026-12-03
- **Amended by:** [ADR-0031](0031-gmail-one-message-one-row.md) (2026-12-24): the Gmail archive is a move to `\All`, not a label removal; [ADR-0033](0033-mailbox-credential-renewal.md): renewal of a refused
  mailbox credential; [ADR-0035](0035-onboarding-four-steps.md) (2026-12-26): the storage note stands directly above the password field on
  one screen and is no longer accepted on a screen of its own
- **Sources:** blueprint §7.2–7.4, §7.5, §7.6, §9.3, §14.4, §19.1, §20.2, §20.3; owner decisions D-12, D-13, D-14, D-15, D-24
- **Invariants:** I-04, I-10

## Context

v1.0 planned Gmail REST API and Microsoft Graph adapters next to IMAP/SMTP and JMAP. v2.0 keeps **IMAP/SMTP and JMAP only**;
Gmail, Workspace, Outlook.com and Microsoft 365 are reached over IMAP/SMTP (D-14, [decision log](../reference/decisions.md)).

Forces ([providers](../architecture/providers.md)):

- Gmail/Workspace IMAP with OAuth needs the *restricted* scope `https://mail.google.com/`; a public app must pass Google OAuth
  verification and, because access goes through a server, the annual third-party security assessment (CASA). Unverified
  clients are capped and show a warning screen.
- Microsoft switched off password sign-in for IMAP/SMTP; an Entra ID app registration is required.
- No external legal opinion is commissioned (D-12); provider-term risks are **[RISK-ACCEPTED]**.
- First enterprise target is Google Workspace (D-24); agents use only ToWhom's MCP/REST, no Google MCP (D-13).

## Decision

- **[DECISION] Only IMAP/SMTP and JMAP.** No Gmail REST API and no Microsoft Graph adapter. Presets (full table in
  [providers](../architecture/providers.md)): Gmail — app password (guided setup) with Gmail IMAP extensions; Google
  Workspace — app password where the admin allows it, organization-owned OAuth client post-MVP; Outlook.com/Hotmail and
  Microsoft 365 — OAuth 2.0 (XOAUTH2) only; iCloud, Yahoo — app-specific password; Fastmail — JMAP preferred (API token / OAuth
  as offered); Stalwart, Thundermail, other JMAP — per server; Other — manual host/port/security with autodiscovery.
- **[DECISION] MVP does not pursue Google verification** (D-15): Gmail is connected with an app password through a guided,
  step-by-step screen (requires 2-Step Verification; not available under Advanced Protection; Workspace admins can block it).
- **[GATE] Microsoft:** an Entra ID multi-tenant app registration with delegated `IMAP.AccessAsUser.All`, `SMTP.Send`,
  `offline_access`. Microsoft presets ship only when the registration exists and live sign-in is verified, with clear errors
  for admin-consent required, IMAP disabled and SMTP AUTH disabled.
- **[RISK-ACCEPTED] No Graph:** a Microsoft 365 tenant that disables SMTP AUTH cannot send; the capability is reported as
  `send: unavailable` with an explanation for the admin.
- OAuth flows use the system browser, PKCE (S256), state and nonce, exact redirect URIs, refresh single-flight and a reconnect
  flow. Passwords and app passwords are accepted only over TLS, never logged, stored only in the credential vault (I-10,
  [ADR-0005](0005-server-side-sync-and-credential-vault.md)); the UI explains this before submission.
- Transport: TLS only (IMAPS 993 or STARTTLS; SMTP 587 STARTTLS or 465); no plaintext fallback; port 25 relay never used.
  SSRF/egress control on every user-supplied host and discovered JMAP URL.
- **[DECISION] Workspace post-MVP path** (D-24): organization-owned *Internal* OAuth client entered in organization settings;
  admin-provisioned mailboxes via service account with domain-wide delegation only after a validating spike. OAuth client
  configuration is stored at organization scope from the first migration (`idp_configs`, [ADR-0010](0010-tenancy-roles-policy-audit.md)).
- **Open:** Microsoft publisher verification for work/school tenants is [TBD] (personal accounts first); the verified Google
  OAuth client is not planned and needs an owner decision ([open items](../reference/open-items.md)).

### Pending evidence (G-05, G-08)

- **G-05 question:** IMAP/SMTP + JMAP against Gmail (app password, Gmail extensions), Outlook.com and Microsoft 365 (XOAUTH2),
  iCloud, Yahoo, Fastmail, Stalwart; connection-scale test. **Fallback:** preset-specific limitations documented; preset removed
  from launch if unusable.
- **G-08 question:** Microsoft Entra registration live; Gmail app-password guided flow usability tested. **Fallback:**
  Microsoft presets postponed; improved guidance.
- **G-08 result, Gmail part (P3.02): flow built, usability pending MV-02.** A clickable EN/TR guided flow
  ([spikes/G-08](../../spikes/G-08/README.md)) covers the address check (personal vs Workspace), Advanced Protection
  (dead end), 2-Step Verification (turn on / Workspace admin block with a message for the admin), creating the app
  password, a storage note that must be accepted before the password field appears, and 16-letter input hints; a
  headless Chromium click-through of every branch passes with no request leaving loopback (2026-12-09). Usability
  with a real person is the MV-02 script in [G-08 Gmail app password](../benchmarks/g08-gmail-app-password.md):
  **pending MV-02**. Verdict: no hidden blocker in the flow itself; Advanced Protection accounts and Workspace
  tenants that block app passwords cannot connect Gmail in MVP (already **[RISK-ACCEPTED]** below); if MV-02
  shows friction the fallback is improved guidance in the client connect screen. Microsoft part: P3.01 (M05).
- **Evidence required:** live contract-suite results per preset and the connection-scale measurement, in `docs/benchmarks/` and this ADR.
- **Result:** Partial. Setup (P2.01): pinned Rust 1.100.1 and Stalwart v1.2.4 in Docker log in over IMAP and
  JMAP from `cargo test` ([spikes/G-05](../../spikes/G-05/README.md)). IMAP/SMTP against Stalwart (P2.02,
  [G-05 provider engine](../benchmarks/g05-provider-engine.md)): APPEND/APPENDUID, UIDVALIDITY change on re-create,
  QRESYNC resync (VANISHED + changed FETCH only), IDLE, MOVE/COPYUID pass; Stalwart quirks recorded (`SEARCH HEADER
  Message-ID` finds nothing; SMTP submissions are not saved to Sent). Crate audit: all §5.4 candidates
  MIT/Apache-2.0, 0 denied licenses in 300 resolved packages, 22 review-tier permissive licenses (Unicode-3.0,
  CDLA-Permissive-2.0, 0BSD) for P3.05; `imap-codec` 2.x is alpha. JMAP against Stalwart (P2.03): discovery via
  `/.well-known/jmap`, `Email/changes` with paging, `cannotCalculateChanges` (and `invalidArguments` for a malformed
  state), `ifInState` → `stateMismatch`, EventSource push and `closeafter=state` pass; limits the engine must honour
  per account: 4 concurrent JMAP requests (`400 limit`, an EventSource *open* counts), 1000 HTTP requests/min,
  16 concurrent IMAP connections, EventSource ping clamped to ≥ 30 s. Connection scale (P2.03, loopback, 2000
  connections each): an idle Tokio + rustls holder costs ≈ 20.6 KB heap per IMAP IDLE or EventSource connection
  (≈ 13.7 KB without TLS, 8 KB of it the read buffer). `jmap-client` 0.4.5 judged by source reading. Live presets
  pending M05/M06 (P2.04).

## Alternatives

- **Gmail REST API and Microsoft Graph adapters (v1.0)** — removed from product (D-14).
- **Verified public Google OAuth client ("Sign in with Google")** — optional later track needing a legal entity, verified domain,
  privacy policy, scope justification, demo video and yearly CASA; not pursued in MVP.
- **Google Workspace MCP integration** — removed from product (D-13).

## Consequences

- **[RISK-ACCEPTED]** Gmail depends on app passwords ("not recommended" by Google, need 2-Step Verification, blockable by
  admins or withdrawable); tenants with IMAP or SMTP AUTH disabled cannot be fully served; provider terms are not externally
  reviewed ([risks](../reference/risks.md)).
- App passwords are full-mailbox credentials, raising the stakes of the vault (High risk).
- Latency and connection limits are provider-dependent and shown honestly.

## Enforcement

- `invariants:check` **INV-PROVIDER** (dependency/URL denylist: no Gmail REST, no Graph, no Google Workspace MCP) — I-04.
- Provider contract tests (`tests/provider-contracts/`): Stalwart (IMAP + JMAP) as real server, scrubbed fixtures, live sandbox
  accounts; tests never send unsolicited mail ([testing](../quality/testing.md)). Acceptance **E02** provider presets.
- Vault access tests and log allowlist scan (I-10). Path rule `.claude/rules/sync-send.md`.
- Phase wiring (TODO): G-05 in P2; G-08 in P3; IMAP/SMTP adapter in P7; JMAP and presets in P8; E02 in P17.
