# G-05 spike: provider engine against Stalwart

> Last updated: 2026-12-08 — P2.02
> Source: [ADR-0009](../../docs/adr/0009-provider-presets-and-auth.md), [ADR-0006](../../docs/adr/0006-canonical-ids-threading-sync-protocol.md), blueprint §5.4, §17.1 · Owner of: the G-05 spike toolchain, the local Stalwart reference server and its provisioning (results: [G-05 provider engine](../../docs/benchmarks/g05-provider-engine.md))

Throwaway feasibility code (not the backend provider engine). P2.01 sets up the toolchain and proves a
login over IMAP and JMAP; P2.02 adds the crate audit and the IMAP/SMTP behaviour probes; P2.03 adds JMAP.

## Toolchain

- **Rust 1.100.1**, pinned in [rust-toolchain.toml](rust-toolchain.toml) (minimal profile + rustfmt, clippy).
  Installed user-level by rustup (`~/.rustup`, `~/.cargo`, no shell-profile edits); `scripts/test.sh` puts
  `~/.cargo/bin` on `PATH` and fails if `rustc` is not the pinned version. Setup: [setup.md](../../docs/development/setup.md#prerequisites).
- Standalone crate (own `[workspace]`), `Cargo.lock` committed, tests run with `--locked`.
- Dependencies (all MIT/Apache-2.0, I-13): `ureq` 3 (HTTP only, TLS features off), `serde_json`, `base64`.
  The IMAP and SMTP sides are hand-rolled minimal clients on `std::net` ([src/lib.rs](src/lib.rs)), including a
  one-connection SMTP fault proxy; the crates for the real engine are only audited (below), never linked.
- **Crate audit:** [audit/Cargo.toml](audit/Cargo.toml) pins the §5.4 candidates (locked, never built);
  [scripts/crate_audit.py](scripts/crate_audit.py) resolves the graph with `cargo metadata --locked` and fails on
  any GPL/LGPL/AGPL/SSPL-only or unknown license (`--markdown` prints the candidate table).

## Stalwart

- Image `stalwartlabs/stalwart:v1.2.4` (fixed tag), compose project `towhom-g05`, label `t3.project=towhom`,
  no named volume — `down -v` deletes everything. Ports on loopback only: IMAP `31143` → 143, SMTP submission
  `31587` → 587, HTTP/JMAP `38080` → 8080 ([ports table](../../docs/development/setup.md#ports)).
- Stalwart 1.x has no config file to template: `config.json` holds only the data store and everything else
  lives in its registry, managed over JMAP (`x:*` methods, `urn:stalwart:jmap`). [scripts/stalwart.sh](scripts/stalwart.sh)
  provisions idempotently with the recovery admin from [compose.yaml](compose.yaml):
  `x:Bootstrap/set` (domain `towhom.test`, no ACME, no DKIM) → restart → `x:Account/set` (user
  `alice@towhom.test`), `x:NetworkListener/set` (plain IMAP on 143) and `x:Imap/set allowPlainTextAuth` → restart
  → `x:NetworkListener/set` (plain submission on 587) and `x:MtaStageAuth/set` (AUTH PLAIN/LOGIN off port 25
  without TLS) → restart → `x:MtaInboundThrottle/set` disables the default 25 messages/hour sender→recipient
  throttle (every probe mails the one spike account) → restart. Each step is skipped when already done, so an older
  running container is upgraded. The default 5 connections/s per-IP throttle stays on; the SMTP tests run serially
  and pace their connections under it.
- Spike-only shortcuts: plain-text IMAP and HTTP (no TLS) on loopback, synthetic credentials in the compose
  file and script. Not a pattern for the product (I-10).

## Run

```bash
npm --prefix spikes/G-05 test            # = K1 target spikes/G-05: crate audit → up (if needed) → cargo test → down (if it started it)
npm --prefix spikes/G-05 run stalwart:up # keep the server running while iterating; stalwart:down removes it
```

## Observations (P2.01, Stalwart v1.2.4)

- IMAP greeting advertises `IMAP4rev2 IMAP4rev1`; after LOGIN the capability list includes `CONDSTORE QRESYNC
  IDLE MOVE UIDPLUS OBJECTID` — the P2.02 probe set is available.
- `/.well-known/jmap` answers `307 → /jmap/session` **before** checking credentials, and `/jmap/session` without
  credentials returns `200` with an anonymous session (no accounts, relative `apiUrl`). An HTTP client that drops
  `Authorization` on redirect (ureq does, by design) therefore sees "no accounts", not `401`. The spike follows
  the redirect by hand, same origin only, re-sending credentials; a wrong password then gets `401`.
- Session URLs (`apiUrl`, `eventSourceUrl`, …) are built from `STALWART_PUBLIC_URL`, else `https://<hostname>`;
  the compose file sets it to the loopback URL.
- Tests: [tests/login.rs](tests/login.rs) (IMAP login/SELECT/LOGOUT, wrong password → `NO`, quoted-string escaping
  with `"`/`\`/non-ASCII → `NO` not `BAD`; JMAP session + `Mailbox/get` inbox role, wrong password → `401`) and
  unit tests in [src/lib.rs](src/lib.rs). Cold run (pull cached, provision, test, teardown) ≈ 20 s on the dev host.

## Tests (P2.02)

- [tests/imap_probes.rs](tests/imap_probes.rs): capabilities, APPEND/APPENDUID round trip, UIDVALIDITY on re-create,
  QRESYNC resync and stale-UIDVALIDITY fallback, IDLE push, UID MOVE/COPYUID, the `SEARCH HEADER Message-ID` quirk.
- [tests/smtp_submission.rs](tests/smtp_submission.rs): accepted submission (and no Sent copy), wrong password →
  `Rejected`, nothing listening → `NotSent`, dropped final reply → `Ambiguous` + delivered once, cut before the
  end-of-data marker → `Ambiguous` + not delivered + one resend.
- Every test uses its own uniquely named mailboxes/Message-IDs, so tests run in parallel and against a kept-running
  server. Results and interpretation: [G-05 provider engine](../../docs/benchmarks/g05-provider-engine.md).
