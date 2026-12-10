# G-07 spike: Web Push from Rust

> Last updated: 2026-12-08 — P2.09
> Source: [ADR-0013](../../docs/adr/0013-self-hosted-push-relay-custom-server.md), blueprint §6.6, §15.3, §19.1 (G-07) · Owner of: the G-07 Web Push sender spike and its live browser harness (results: [G-07 push](../../docs/benchmarks/g07-push.md))

Throwaway feasibility code (not the backend push sender). P2.09 sends an encrypted, opaque wake-up from Rust to
real Chromium and Firefox subscriptions; P2.10 adds APNs and FCM (pending M07/M08).

## What is here

- [src/lib.rs](src/lib.rs): VAPID (RFC 8292, ES256 JWT, `Authorization: vapid t=…, k=…`), message encryption
  (RFC 8291 over the RFC 8188 `aes128gcm` coding, one record, fresh ephemeral key and salt per send), the RFC 8030
  request (`TTL`, `Urgency`, `Topic`), the push-service answer → backend action mapping (`Outcome`), and the
  only payload the spike sends: `{"v":1,"e":"<128-bit random id>","t":"mail|approval|sync"}` (`WakeUp`, strict parse).
- [web/](web/index.html): the loopback test page and service worker (subscribe with the VAPID key, report the
  subscription, report the decrypted payload, show a generic notification).
- Toolchain: Rust 1.100.1 pinned in [rust-toolchain.toml](rust-toolchain.toml) (same pin as G-05), standalone crate,
  `Cargo.lock` committed. Dependencies (I-13): RustCrypto `p256`, `aes-gcm`, `hkdf`, `sha2`, `rand_core`
  (Apache-2.0 OR MIT; `subtle` BSD-3-Clause), `rustls` 0.23 with the `ring` provider (no aws-lc-rs build) and
  `ureq` 3 with the platform verifier (system roots; no `webpki-roots` in the Linux build), `serde_json`, `base64`.
  `cargo metadata` lists 112 packages, none GPL/AGPL/SSPL; `webpki-root-certs` (CDLA-Permissive-2.0) is only in
  the graph for non-Linux targets of the platform verifier.

## Tests

| File | What it proves | Network |
|---|---|---|
| [tests/ece_vapid.rs](tests/ece_vapid.rs) | RFC 8291 Appendix A vector byte for byte (encrypt and decrypt), fresh key/salt per send, tamper and wrong-secret rejection, the 3,993-byte plaintext limit, malformed subscriptions (plain `http` only to an exact loopback host: `http://127.0.0.1.attacker.example/…` is `Invalid`), VAPID checks a push service makes (signature, `aud` = endpoint origin, `exp` ≤ 24 h, `sub` URI), strict wake-up payload | none |
| [tests/mock_push_service.rs](tests/mock_push_service.rs) | `send()` against a loopback push service that enforces headers and the subscription's key and decrypts as the browser; 410/404 → `Gone`, 429 + `Retry-After` → `RateLimited`, 413, 403, 503, invalid `Topic`, unreachable service → `Transport` | loopback |
| [tests/live_browsers.rs](tests/live_browsers.rs) | Headless Chromium (FCM Web Push) and Firefox (Mozilla autopush) subscribe on the loopback page; a foreign VAPID key is refused by the real service; the wake-up is accepted (201) and the service worker receives exactly the sent payload. Prints `G07 …` metric lines | Internet |

- Browsers: `CHROME_PATH`, else the newest Playwright Chromium in `~/.cache/ms-playwright`; `FIREFOX_PATH`, else
  `firefox` (the Ubuntu snap: its profile goes under `~/snap/firefox/common/towhom-g07-*` because the snap cannot
  see `/tmp` or hidden home directories; removed when the test ends). Profiles are throwaway and pre-grant the
  notification permission. Chromium gets its own short `TMPDIR` under `/tmp` (its singleton socket must fit the
  108-byte Unix socket path limit; removed with the profile), Firefox gets `TMPDIR=/tmp` (the snap's private
  `/tmp`). Chromium runs with `--no-sandbox` (Ubuntu's user-namespace restriction aborts the sandboxed build; the
  page is the test's own loopback page).
- Headless Firefox drops a `subscribe()` issued while its push service is still starting (the promise never
  settles); the page races each attempt against 10 s and retries (the attempt count is printed).

## Run

```bash
npm --prefix spikes/G-07 test   # = K1 target spikes/G-07: toolchain check → cargo test --locked (all three files)
```
