# G-05 spike: provider engine against Stalwart

> Last updated: 2026-12-08 — P2.01
> Source: [ADR-0009](../../docs/adr/0009-provider-presets-and-auth.md), [ADR-0006](../../docs/adr/0006-canonical-ids-threading-sync-protocol.md), blueprint §5.4, §17.1 · Owner of: the G-05 spike toolchain, the local Stalwart reference server and its provisioning

Throwaway feasibility code (not the backend provider engine). P2.01 sets up the toolchain and proves a
login over IMAP and JMAP; P2.02/P2.03 add the IMAP/SMTP and JMAP behaviour probes on the same setup.

## Toolchain

- **Rust 1.100.1**, pinned in [rust-toolchain.toml](rust-toolchain.toml) (minimal profile + rustfmt, clippy).
  Installed user-level by rustup (`~/.rustup`, `~/.cargo`, no shell-profile edits); `scripts/test.sh` puts
  `~/.cargo/bin` on `PATH` and fails if `rustc` is not the pinned version. Setup: [setup.md](../../docs/development/setup.md#prerequisites).
- Standalone crate (own `[workspace]`), `Cargo.lock` committed, tests run with `--locked`.
- Dependencies (all MIT/Apache-2.0, I-13): `ureq` 3 (HTTP only, TLS features off), `serde_json`, `base64`.
  The IMAP side is a hand-rolled minimal client on `std::net`; crate choice for the real engine is P2.02.

## Stalwart

- Image `stalwartlabs/stalwart:v1.2.4` (fixed tag), compose project `towhom-g05`, label `t3.project=towhom`,
  no named volume — `down -v` deletes everything. Ports on loopback only: IMAP `31143` → 143, HTTP/JMAP
  `38080` → 8080 ([ports table](../../docs/development/setup.md#ports)).
- Stalwart 1.x has no config file to template: `config.json` holds only the data store and everything else
  lives in its registry, managed over JMAP (`x:*` methods, `urn:stalwart:jmap`). [scripts/stalwart.sh](scripts/stalwart.sh)
  provisions idempotently with the recovery admin from [compose.yaml](compose.yaml):
  `x:Bootstrap/set` (domain `towhom.test`, no ACME, no DKIM) → restart → `x:Account/set` (user
  `alice@towhom.test`), `x:NetworkListener/set` (plain IMAP on 143) and `x:Imap/set allowPlainTextAuth` → restart.
- Spike-only shortcuts: plain-text IMAP and HTTP (no TLS) on loopback, synthetic credentials in the compose
  file and script. Not a pattern for the product (I-10).

## Run

```bash
npm --prefix spikes/G-05 test            # = K1 target spikes/G-05: up (if needed) → cargo test → down (if it started it)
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
