# G-07 push: Web Push from the backend

> Last updated: 2026-12-08 — P2.09
> Source: [ADR-0013](../adr/0013-self-hosted-push-relay-custom-server.md) (pending evidence G-07), [client → notifications](../architecture/client.md#notifications), blueprint §6.6, §15.3, §19.1, TODO P2.09–P2.10 · Owner of: the measured G-07 Web Push results (delivery from Rust to Chromium and Firefox, push-service behaviour); the relay threat analysis and degraded mode live in ADR-0013

**Question (G-07, Web Push part):** can the Rust backend send an encrypted Web Push carrying only an opaque
wake-up to the real push services behind Chromium and Firefox, using a VAPID key it generates itself (as a
self-hosted backend would), and what does each push service answer? APNs and FCM to native apps are P2.10
(pending M07, M08).

## Setup

- Spike: [spikes/G-07](../../spikes/G-07/README.md) — Rust 1.100.1 (pinned), RustCrypto `p256`/`aes-gcm`/`hkdf`,
  `ureq` 3 over rustls (`ring`) with the system root store. Payload: `{"v":1,"e":"<22-char base64url of 128 random
  bits>","t":"mail"}` (47 bytes plaintext, ≈ 150 bytes encrypted), `TTL: 300`, `Urgency: high`, `Topic: mail`.
- Browsers: Playwright Chromium build 1248 (HeadlessChrome 156, unbranded) and Firefox 161.0 (Ubuntu snap), both
  headless with throwaway profiles that pre-grant notifications; loopback test page `http://127.0.0.1:<ephemeral>/`
  (a secure context), service worker reports `event.data.text()` back to the test.
- Host: the Ubuntu dev machine, 2026-12-08, public Internet. Command: `npm --prefix spikes/G-07 test`
  (= K1 `npm run verify:task -- spikes/G-07`); the live part is `cargo test --test live_browsers -- --nocapture`.
- Data: synthetic wake-ups only, no mail (I-15).

## Results

Three runs (2026-12-08). Times are wall-clock from the test process: *accept* = POST to the push service until its
response; *deliver* = start of the POST until the service worker's report arrived on loopback (includes accept).

| Browser → push service | Endpoint origin | Subscribe (page load → subscription) | Foreign VAPID key | Accept | Deliver |
|---|---|---|---|---|---|
| Chromium → FCM Web Push | `https://fcm.googleapis.com` (path `/preprod/wp/…` on this unbranded build) | 30.6–38.1 s (1–2 attempts; first-run GCM check-in) | 403 | 201 in 194–239 ms | 211–253 ms |
| Firefox → Mozilla autopush | `https://updates.push.services.mozilla.com` (`/wpush/v2/…`) | 6.3–12.8 s (1–2 attempts) | 401 | 201 in 367–375 ms | 358–387 ms |

- Every run delivered exactly once, and the service worker received exactly the sent JSON (strict parse:
  only `v`, `e`, `t`). The push sent with a foreign VAPID key never arrived.
- RFC 8291 Appendix A vector: the Rust encryption reproduces the RFC ciphertext byte for byte and decrypts it
  ([tests/ece_vapid.rs](../../spikes/G-07/tests/ece_vapid.rs)); the live browsers decrypting the spike's pushes
  confirm interoperability with two independent implementations.
- Error handling (loopback mock, [tests/mock_push_service.rs](../../spikes/G-07/tests/mock_push_service.rs)):
  404/410 → delete the subscription, 429 + `Retry-After` → back off, 413 → payload bug, 401/403 → VAPID/key
  mismatch (keep the subscription, alert), 5xx → retry later, connection failure → transport error (retry).

## Interpretation

- **Web Push from the backend works without a relay** on Chromium and Firefox: the backend's own VAPID key is
  enough, so a self-hosted backend gets the same web notifications as the official cloud (ADR-0013 decision).
- Both push services bind a subscription to the `applicationServerKey`: rotating the backend's VAPID key
  invalidates every web subscription (status 401/403), so the key is long-lived instance state that must be
  backed up and migrated with the instance; rotation means re-subscribing every browser.
- Subscribe latency is the browser's first-run cost (Chromium's GCM check-in, Firefox's push-service connection),
  not a server cost. Headless Firefox drops a `subscribe()` issued while its push service is still starting; the
  client should subscribe after the user turns notifications on, not during page load, and retry once.
- Accept + delivery of a few hundred milliseconds is one sample from one network on an idle subscription;
  it is not a delivery-time promise (delivery is never guaranteed, ADR-0013).
- NOT RUN: Safari/WebKit Web Push (macOS/iOS hardware, Apple push service), Edge (Windows push service),
  unsubscribe → 410 against the live services, `Topic` replacement of an undelivered message, payloads under load.

<sub>Blueprint §6.6, §19.1 (G-07)</sub>
