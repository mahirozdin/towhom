# G-05 provider engine: crate audit, IMAP/SMTP/JMAP spike and connection scale

> Last updated: 2026-12-08 — P2.03
> Source: [ADR-0009](../adr/0009-provider-presets-and-auth.md) and [ADR-0006](../adr/0006-canonical-ids-threading-sync-protocol.md) (pending evidence G-05), [providers](../architecture/providers.md), blueprint §5.4, blueprint §16.2, TODO P2.02–P2.03 · Owner of: the G-05 crate audit (license and upkeep of the §5.4 mail-protocol candidates), the results of the IMAP/SMTP and JMAP behaviour probes against Stalwart, and the measured bytes per idle long-lived connection

**Question (G-05, reference-server part):** are the §5.4 Rust mail-protocol crates usable under the dependency policy
and maintained, and does the reference server show the protocol behaviour ADR-0006 relies on — stable IDs across
UIDVALIDITY changes, QRESYNC resync, IDLE, MOVE, APPEND, a lost reply after SMTP `DATA` (P2.02); JMAP discovery,
`Email/changes`, `cannotCalculateChanges`, EventSource and `ifInState` (P2.03) — and how many bytes does one idle
long-lived connection cost (§16.2, P2.03)? Live provider presets are P2.04 (pending M05/M06).

## Setup

- Spike: [spikes/G-05](../../spikes/G-05/README.md) — Rust 1.100.1 (pinned), Stalwart `v1.2.4` in Docker on loopback
  (IMAP 31143, IMAPS 31993, SMTP submission 31587, JMAP 38080, HTTPS 38443; [ports](../development/setup.md#ports)), synthetic account
  `alice@towhom.test`, synthetic messages only (I-15). Host: the Ubuntu dev machine, 2026-12-08.
- The probes use the spike's own minimal synchronous IMAP/SMTP/JMAP clients on `std::net` / `ureq` (no candidate crate
  is linked): the point is the server's behaviour and the failure classification the engine needs, not a crate's API.
  The connection-scale probe alone uses Tokio + rustls (`ring`) as dev-dependencies, shaped like an async engine.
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
| `jmap-client` | 0.4.5 | Apache-2.0 OR MIT | 0.4.5 2026-11-29 · 0.4.4 2026-11-23 | stalwartlabs/jmap-client: last push 2026-11-29, 13 open issues | JMAP client on `reqwest` 0.13 ([judged below](#jmap-client-crate-source-reading)) |

- **License result:** 300 packages in the resolved graph (all platforms): **0 denied**, 278 in the named policy
  families (MIT, Apache-2.0, BSD, ISC, Zlib, MPL-2.0), **22 in "review"** — permissive licenses the policy does
  not name yet: `Unicode-3.0` (ICU4X crates `icu_*`, `zerovec`, `yoke`, `tinystr`, `litemap`, … pulled in by
  `url`/`idna`; also `unicode-ident` as `(MIT OR Apache-2.0) AND Unicode-3.0`), `CDLA-Permissive-2.0`
  (`webpki-roots`, `webpki-root-certs`) and `0BSD` (`quoted_printable`, via `lettre`). No candidate needs GPL, AGPL
  or SSPL; dual-licensed `… OR GPL-2.0-only` / `… OR LGPL-2.1-or-later` crates are taken under their permissive
  option. The license-audit tool (P3.05) accepts this review set as its "permissive" tier
  ([licensing](../self-hosting/licensing.md#dependency-license-audit)).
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

## JMAP probes (Stalwart v1.2.4)

[tests/jmap_probes.rs](../../spikes/G-05/tests/jmap_probes.rs) — each test in its own uniquely named mailbox with
synthetic drafts. The account's change log is shared by tests running in parallel, so assertions look for the test's
own ids.

| Probe | Result |
|---|---|
| Discovery | `/.well-known/jmap` → `307` → `/jmap/session` (P2.01: follow by hand, same origin, credentials re-sent). Session has `core`, `mail`, `submission`, `websocket` (`supportsPush`), an `eventSourceUrl` template with `{types}`, `{closeafter}`, `{ping}`. Core limits: `maxConcurrentRequests` 4, `maxCallsInRequest` 16, `maxObjectsInGet`/`InSet` 500, `maxSizeRequest` 10 MB |
| `Email/changes` | Created, updated (`keywords/$seen`) and destroyed ids reported; `maxChanges: 1` pages through `hasMoreChanges` (≥ 3 pages for 3 creates; 6 in one run with parallel tests), `oldState` echoes `sinceState`. An email **created and destroyed inside the window is omitted** from both lists |
| `cannotCalculateChanges` | A well-formed state the server never issued (`szzzzzzz`) → `cannotCalculateChanges` on `Email/changes`, `Mailbox/changes` and `Thread/changes`. A malformed state (`bogus`, `s0`, `""`) → **`invalidArguments`**, not `cannotCalculateChanges`. The engine treats any error on `*/changes` as "full resync of that type". Expiry of an old state (change-log pruning) was not provoked |
| `ifInState` | A stale state fails the whole `Email/set` with `stateMismatch` and applies nothing (checked with `Email/query`); with the current state it applies (`oldState` = the given state). Under parallel writers a fresh state can be stale again: the retry loop is the normal path |
| EventSource | `text/event-stream`, chunked. No initial event on connect. After `Email/set` a `state` event `{"@type":"StateChange","changed":{acct:{"Email":…}}}` arrived ≈ 1.3 ms after the `Email/set` response on loopback (one run); its state is a valid `sinceState` and `Email/changes` up to it contains the new id. `closeafter=state` ends the stream after one event. A requested 1 s ping is **clamped to 30 s** (`event: ping`, `data: {"interval": 30}`), first ping ≈ 31 s after open |
| Request limits | A fifth concurrent API request (or session GET, or EventSource **open**) gets `400` `urn:ietf:params:jmap:error:limit` / `maxConcurrentRequests`; an open stream no longer counts. Each EventSource open also counts toward `rateLimitAuthenticated` (1000 HTTP requests/min per account → `429`). The spike client backs off and retries the `limit` error |

### `jmap-client` crate (source reading)

`jmap-client` 0.4.5 (Stalwart Labs; not linked by the spike) covers the probed surface with types: `ifInState` on
`/set`, `cannotCalculateChanges` and the `limit` request error as enum values, and an EventSource stream behind its
`async` feature. It is built on `reqwest` 0.13 with a shared connection pool and follows the `.well-known` redirect
only to hosts in an explicit `follow_redirects` allow-list (empty by default → the Stalwart redirect fails until the
host is listed). No retry/backoff on `maxConcurrentRequests`, no per-account request cap and no stream reconnect
policy: the engine has to add those around it either way.

## Connection scale

[tests/connection_scale.rs](../../spikes/G-05/tests/connection_scale.rs) holds N idle long-lived connections for the
one spike account, each in its own Tokio task (current-thread runtime) with an 8 KiB `BufReader`, the shape an async
engine would use: IMAP `LOGIN` → `SELECT INBOX` → `IDLE` over implicit TLS (993) and over plain TCP (143), and a JMAP
EventSource over HTTPS (443). TLS is rustls 0.23 with the `ring` provider (certificate checks off for Stalwart's
self-signed loopback certificate, spike only). After warm-up and a 3 s settle with every connection idle and still
open, it samples:

- **client:** live heap bytes from a counting global allocator (task + socket wrapper + TLS state + buffers; exact,
  unaffected by allocator reuse); the client's kernel socket memory is not included;
- **server:** the Stalwart container's cgroup v2 `memory.stat` (`anon`, `sock`, `kernel`).

Host: Ubuntu dev machine (Linux 7.0, 20 cores), Docker loopback through `docker-proxy`, debug build, 2026-12-08.
`G05_SCALE_N=2000 cargo test --locked --test connection_scale -- --nocapture` (K1 runs the same test with N = 500).

| Connection (N = 2000) | Client heap per connection | Stalwart anon per connection | Stalwart kernel per connection | Open time for N |
|---|---|---|---|---|
| IMAP IDLE, TLS | 20,628 B | 50,493 B | 4,547 B | 8.2 s |
| IMAP IDLE, plain | 13,737 B | 47,075 B | 4,284 B | 6.2 s |
| JMAP EventSource, TLS | 20,592 B | 40,382 B | 3,856 B | 5.7 s |

- **Client:** stable to the byte across runs and N (N = 500: 20,627 / 13,741 / 20,596 B). TLS adds ≈ 6.9 KB per
  connection; 8 KiB of every figure is the read buffer, which an engine can shrink or allocate on wake-up. Socket
  `sock` memory is ≈ 0 for an idle connection (empty queues); the kernel part is ≈ 4–5 KB per socket on the server
  side and of the same order on the client.
- **Server (Stalwart):** noisy across runs, 25–55 KB anon per held connection (N = 500 runs: 24.6–43.9 KB). Relevant
  for self-hosters running Stalwart, not for ToWhom's backend.
- **§16.2 input (engine side, not yet the engine):** `memory ≈ connections × (≈ 21 KB heap + ≈ 4–5 KB kernel)`; for
  the illustrative 15,000–30,000 connections that is ≈ 0.4–0.8 GB. The P7 engine (its parser state, per-account
  bookkeeping, aws-lc-rs vs ring) must re-measure with this test's method.
- **Limits found on the way** (Stalwart defaults, raised for the spike by `scripts/stalwart.sh` step 5 and
  `compose.yaml`): 16 concurrent IMAP connections per account (`NO [LIMIT] Too many concurrent requests` at LOGIN),
  2000 IMAP requests/min per account, 1000 authenticated HTTP requests/min per account (EventSource opens count →
  `429`), and the container's inherited `nofile` soft limit of 1024, which stalled the server at ≈ 970 connections.
  The engine keeps `c` (connections per mailbox) small and per-account caps below provider limits; a self-hosted
  long-lived-connection server needs a raised `nofile`.

## Verdict (interim, reference-server part)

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
  P2.03 (below). The review-tier licenses (Unicode-3.0, CDLA-Permissive-2.0, 0BSD) need the P3.05 policy decision before
  the backend takes these dependencies.
- **JMAP:** the behaviour the sync protocol needs exists: `*/changes` with paging, a distinct resync signal (treat
  `cannotCalculateChanges` and `invalidArguments` alike), `ifInState` for desired-state writes, EventSource push
  as a hint followed by `*/changes`. The engine caps concurrent JMAP requests per account at the session's
  `maxConcurrentRequests` (counting stream opens), backs off on `limit`/`429`, and does not rely on short pings
  (≥ 30 s on Stalwart) for liveness. `jmap-client` is usable as the typed request layer with that wrapper around it;
  hand-rolled `serde` types on `reqwest`/`hyper` are the fallback.
- **Connection scale:** ≈ 21 KB heap + ≈ 4–5 KB kernel per idle TLS connection in an async spike holder; the
  §16.2 memory term is small next to model inference, and the binding limits are per-account provider caps and
  file descriptors, not bytes.
- **Pending:** live Gmail, Outlook/M365 XOAUTH2, iCloud, Yahoo and Fastmail probes (P2.04, waiting for M05/M06);
  re-measurement on the real engine (P7). Nothing here is a provider measurement.
