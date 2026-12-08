# G-05 provider engine: crate audit and IMAP/SMTP spike

> Last updated: 2026-12-08 — P2.02
> Source: [ADR-0009](../adr/0009-provider-presets-and-auth.md) and [ADR-0006](../adr/0006-canonical-ids-threading-sync-protocol.md) (pending evidence G-05), [providers](../architecture/providers.md), blueprint §5.4, TODO P2.02 · Owner of: the G-05 crate audit (license and upkeep of the §5.4 mail-protocol candidates) and the results of the IMAP/SMTP behaviour probes against Stalwart

**Question (G-05, IMAP/SMTP part):** are the §5.4 Rust mail-protocol crates usable under the dependency policy and
maintained, and does the reference server show the protocol behaviour ADR-0006 relies on — stable IDs across
UIDVALIDITY changes, QRESYNC resync, IDLE, MOVE, APPEND, and a lost reply after SMTP `DATA`? JMAP and connection
scale are P2.03; live provider presets are P2.04 (pending M05/M06).

## Setup

- Spike: [spikes/G-05](../../spikes/G-05/README.md) — Rust 1.100.1 (pinned), Stalwart `v1.2.4` in Docker on loopback
  (IMAP 31143, SMTP submission 31587, JMAP 38080; [ports](../development/setup.md#ports)), synthetic account
  `alice@towhom.test`, synthetic messages only (I-15). Host: the Ubuntu dev machine, 2026-12-08.
- The probes use the spike's own minimal synchronous IMAP/SMTP client on `std::net` (no candidate crate is linked):
  the point is the server's behaviour and the failure classification the engine needs, not a crate's API.
- Command: `npm --prefix spikes/G-05 test` (= K1 `npm run verify:task -- spikes/G-05`): crate audit → Stalwart up
  and provisioned → `cargo test --locked` → Stalwart down (when the run started it).

## Crate audit

License: `python3 spikes/G-05/scripts/crate_audit.py --markdown` resolves [audit/Cargo.toml](../../spikes/G-05/audit/Cargo.toml)
(the candidates with the features a TLS-only Tokio engine would use, locked) with `cargo metadata` across all
targets and classifies every SPDX expression against the [dependency policy](../self-hosting/licensing.md#dependency-policy).
Upkeep: crates.io API and GitHub repository metadata, read 2026-12-08.

| Crate | Version | License | Latest releases | Repository (2026-12-08) | Role |
|---|---|---|---|---|---|
| `imap-next` | 0.3.4 | MIT OR Apache-2.0 | 0.3.4 2026-02-18 · 0.3.3 2025-11-15 | duesee/imap-next: last push 2026-04-24, 31 open issues | I/O-free IMAP client/server state machine over `imap-codec` |
| `imap-codec` / `imap-types` | 2.0.0-alpha.10 / 2.0.0-alpha.8 | MIT OR Apache-2.0 | alpha.10 2026-11-02 · alpha.9 2026-07-19; last stable 1.0.0 is 2023-08-22 | duesee/imap-codec: last push 2026-12-07, 58 open issues | IMAP grammar (parse/serialize), `ext_condstore_qresync` feature |
| `async-imap` | 0.12.0 | MIT OR Apache-2.0 | 0.12.0 2026-09-30 · 0.11.3 2026-07-17 | chatmail/async-imap (moved from async-email): last push 2026-12-04 | Higher-level async IMAP client (Tokio via `runtime-tokio`, default is async-std) |
| `mail-parser` | 1.0.4 | Apache-2.0 OR MIT | 1.0.4 2026-12-03 · 1.0.3 2026-11-29 · 1.0.2 2026-11-23 | stalwartlabs/mail-parser: last push 2026-12-03, 0 open issues | MIME parsing |
| `mail-builder` | 2.0.1 | Apache-2.0 OR MIT | 2.0.1 2026-11-02 · 2.0.0 2026-10-24 | stalwartlabs/mail-builder: last push 2026-11-02 | MIME building |
| `mail-send` | 0.7.0 | Apache-2.0 OR MIT | 0.7.0 2026-11-01 · 0.6.2 2026-08-18 | stalwartlabs/mail-send: last push 2026-11-01 | SMTP submission |
| `lettre` | 0.11.25 | MIT | 0.11.25 2026-12-02 · 0.11.24 2026-11-17 | lettre/lettre: last push 2026-12-04, 88 open issues | SMTP alternative |
| `jmap-client` | 0.4.5 | Apache-2.0 OR MIT | 0.4.5 2026-11-29 · 0.4.4 2026-11-23 | stalwartlabs/jmap-client: last push 2026-11-29, 13 open issues | JMAP client (evaluated in P2.03) |

- **License result:** 300 packages in the resolved graph (all platforms): **0 denied**, 278 in the named policy
  families (MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0), **22 in "review"** — permissive licenses the policy does
  not name yet: `Unicode-3.0` (ICU4X crates `icu_*`, `zerovec`, `yoke`, `tinystr`, `litemap`, … pulled in by
  `url`/`idna`; also `unicode-ident` as `(MIT OR Apache-2.0) AND Unicode-3.0`), `CDLA-Permissive-2.0`
  (`webpki-roots`, `webpki-root-certs`) and `0BSD` (`quoted_printable`, via `lettre`). No candidate needs GPL, AGPL
  or SSPL; dual-licensed `… OR GPL-2.0-only` / `… OR LGPL-2.1-or-later` crates are taken under their permissive
  option. The policy decision for the review set belongs to the license-audit tool (P3.05).
- **Upkeep result:** every candidate had a release in 2026 and none is archived. The Stalwart Labs crates
  (`mail-parser`, `mail-builder`, `mail-send`, `jmap-client`) release together with the server and have
  single-maintainer-organisation risk; `imap-codec`/`imap-types` 2.x are still **alpha** (1.0.0 is three years old)
  and `imap-next` is pre-1.0, so the IMAP layer needs exact pins and a contract suite that catches upgrades.
- **SMTP boundary (source reading, `mail-send` 0.7.0):** `SmtpClient::send()` returns `Error::Io` / `Error::Timeout`
  for a failure both before and after the end-of-data marker, so it cannot by itself tell `ambiguous_submission`
  from "not sent". Its step methods are public (`mail_from`, `rcpt_to`, `cmd`, `write_message`, `read`), so the
  engine can own the DATA boundary as the spike does. `lettre` 0.11.25 (`AsyncSmtpConnection::send` / `message`)
  likewise writes the marker and reads the reply in one call; there the engine would need its own error mapping
  around `message()` with the same conservative rule.

## IMAP probes (Stalwart v1.2.4)

[tests/imap_probes.rs](../../spikes/G-05/tests/imap_probes.rs) — each test in its own uniquely named mailboxes.

| Probe | Result |
|---|---|
| Capabilities | `CONDSTORE QRESYNC IDLE MOVE UIDPLUS ENABLE` after LOGIN |
| APPEND | UIDPLUS `APPENDUID uidvalidity uid` on the tagged OK; `\Draft` kept; `RFC822.SIZE` and `BODY[]` byte-identical for a UTF-8 8bit body and an RFC 2047 subject |
| UIDVALIDITY | Stable across re-SELECT; DELETE + CREATE of the same name gives a **new UIDVALIDITY and restarts UIDs at 1** (e.g. 1257610579/uid 1 → 2679795537/uid 1), so `(account, mailbox, uidvalidity, uid)` stays unique and a UID alone would collide |
| QRESYNC | After `ENABLE QRESYNC`, `SELECT … (QRESYNC (uidvalidity modseq))` returns `* VANISHED (EARLIER) <expunged uid>` and one `FETCH (UID … FLAGS … MODSEQ …)` per changed message, nothing for unchanged ones. With a wrong UIDVALIDITY the server returns no VANISHED/FETCH: the engine must detect the mismatch itself and re-map the folder |
| IDLE | A second session's APPEND reaches the idling session as `* n EXISTS` in ≈ 45 ms on loopback. Stalwart also pushes unsolicited `* STATUS` / `* LIST` lines for **other** mailboxes of the account during IDLE (without NOTIFY): the parser must accept and may use them |
| MOVE | `UID MOVE` sends `* OK [COPYUID dst-uidvalidity src-uids dst-uids]`, then `* 1 EXPUNGE` (without QRESYNC enabled); flags travel with the message; the destination UID matches COPYUID |
| Message-ID search | **Quirk:** `UID SEARCH HEADER Message-ID "<id>"` returns no match for an existing message (with or without brackets, also with an empty value, also after 40 s), while `HEADER From` works. Reconciliation by Message-ID uses a header fetch (`BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]`) instead; the test asserts the quirk so an image bump that fixes it is noticed |
| Search index lag | The search index is updated asynchronously: on a cold server with the probes running in parallel, a `HEADER From` search right after APPEND missed one or both fresh messages; it caught up within the test's 20 s wait. SEARCH is never proof of absence right after a write |

## SMTP submission probes

[tests/smtp_submission.rs](../../spikes/G-05/tests/smtp_submission.rs) — plain submission on loopback with AUTH PLAIN
(spike only; the product is TLS-only). A one-connection fault proxy in the spike sits between client and server.

| Probe | Client outcome | Server side |
|---|---|---|
| Normal submission | `250 2.0.0 Message queued` | Delivered exactly once; **no copy in "Sent Items"** — Stalwart does not save SMTP submissions to Sent |
| Wrong password | `Rejected` (5xx, definite) | — |
| Nothing listening | `NotSent` (definite, safe to retry) | — |
| Final reply after `<CRLF>.<CRLF>` dropped | `Ambiguous` | The swallowed reply was `250 2.0.0 Message queued`; the message is delivered once. A blind retry would have duplicated it |
| Connection cut before the end-of-data marker reached the server | `Ambiguous` (indistinguishable from the row above for the client) | Not delivered (checked after a later control message arrived); one resend with the same Message-ID → exactly one copy |
| Default inbound throttles | More than 5 connections/s from one IP: closed without a reply → `NotSent`. More than 25 messages/hour per sender domain → recipient: `452 4.4.5 Rate limit exceeded` at RCPT → `Rejected` (transient) | Both are Stalwart defaults that apply to authenticated submission too. The tests run serially with ≥ 250 ms between connections; provisioning turns the per-recipient throttle off for the spike only |

## Verdict (interim, IMAP/SMTP part)

- The behaviour ADR-0006 assumes exists on the reference server: canonical key with UIDVALIDITY, QRESYNC
  incremental resync with an explicit UIDVALIDITY check, IDLE, MOVE with COPYUID, APPEND with APPENDUID.
- **Throttling is normal:** a provider may refuse a connection without any reply or answer 4xx at RCPT; both are
  definite (not sent) and need backoff, never the ambiguous path. The engine should reuse one SMTP session for
  queued sends and pace new connections per account.
- **Send classification** must be owned by the engine at the DATA boundary: definite failures up to the body,
  `ambiguous_submission` once the end-of-data marker is written. Reconciliation needs a Message-ID lookup that does
  not depend on `SEARCH HEADER` (Stalwart quirk) and a provider capability "saves submissions to Sent": where it is
  false (Stalwart), the engine appends to Sent itself after a definite `250`, and an ambiguous submission cannot be
  reconciled against Sent — it is surfaced as `UNKNOWN_OUTCOME`, never retried automatically.
- **Crates:** all candidates pass the license policy (0 denied). Proposed for the P7 engine: `imap-codec`/`imap-types`
  (+ `imap-next` where its state machine fits) with exact pins because 2.x is alpha, `async-imap` as fallback;
  `mail-parser`/`mail-builder` for MIME; `mail-send` driven step by step for submission. `jmap-client` is judged in
  P2.03. The review-tier licenses (Unicode-3.0, CDLA-Permissive-2.0, 0BSD) need the P3.05 policy decision before
  the backend takes these dependencies.
- **Pending:** JMAP and bytes per idle connection (P2.03); live Gmail, Outlook/M365 XOAUTH2, iCloud, Yahoo and
  Fastmail probes (P2.04, waiting for M05/M06). Nothing here is a provider measurement.
