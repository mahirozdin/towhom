# ADR-0013: Custom server address and self-hosted push relay

- **Status:** Accepted (custom server) — G-07 Web Push pass; APNs/FCM pending M07, M08; relay choice pending M17
- **Date:** 2026-12-03 · evidence updated 2026-12-08 (P2.09) · admin bootstrap 2026-12-17 (P16.10, KR42)
- **Amended by:** [ADR-0035](0035-onboarding-four-steps.md) (2026-12-26): the server address is in the sign-in column
- **Sources:** blueprint §15.3, §6.6, §3.2, §6.3, §6.4, §5.1, §19.1 (G-07), §20.2, §19.3 (ADR-013); owner decisions D-05, D-08
- **Invariants:** I-12, I-03

## Context

- A backend account is always required (D-05); the only alternative to the official cloud is a self-hosted
  backend reached through a server address on the sign-in screen, including on the web client (D-08)
  ([deployment](../self-hosting/deployment.md), blueprint §15.3).
- The official cloud being unavailable must not affect a self-hosted instance (blueprint §5.1), and a custom
  address must never leak data or calls to official endpoints.
- APNs and FCM credentials belong to the official app identity and are never distributed, so official mobile
  binaries cannot receive push from a self-hosted backend without help
  ([client → notifications](../architecture/client.md), blueprint §6.6, §15.3).

## Decision

Detail: [deployment → official apps with a custom server address](../self-hosting/deployment.md),
[client architecture](../architecture/client.md), [UX onboarding](../product/ux.md).

- **[DECISION]** No serverless or accountless mode. The server address control is on the sign-in screen of
  every surface (since [ADR-0035](0035-onboarding-four-steps.md) in the sign-in column, before at the top right). Empty = official cloud.
- A custom address must be HTTPS with a valid certificate; the app performs the capability handshake
  (`GET /v1/capabilities`), shows the instance identity and remembers the address locally.
- **[DECISION]** With a custom address, all data and connections go only to that server: no calls to official
  auth, billing or telemetry endpoints (I-12). The client still talks only to its backend (I-03).
- Changing the server address creates a separate encrypted local profile namespaced by backend instance ID;
  data from one instance is never sent to another.
- **Web.** The self-hosted backend serves its own copy of the web client at its origin; the official web app
  can also connect when that backend's CORS allowlist includes the official web origin (default on,
  operator-configurable). The web CSP `connect-src` allows the configured backend origin.
- **[PROPOSED]** Official apps support the current and previous API minor version.
- **[DECISION]** (owner decision KR42, P16.10) A fresh self-hosted instance refuses every sign-in until the first one
  that presents the one-time bootstrap code `towhom-migrate` generated (only its hash is stored, shown once); that
  person becomes the instance admin, and afterwards the identity provider's users sign in freely as before
  ([admin bootstrap code](../self-hosting/deployment.md#admin-bootstrap-code)).
- Anyone may build the client with their own bundle ID, push credentials and OAuth clients, within the license
  ([ADR-0014](0014-license-cla-dependency-policy.md)).
- **Notifications.** Web Push, APNs and FCM carry an opaque event ID and notification type by default; sender
  and subject on the lock screen are opt-in; a notification is a wake-up hint and delivery is never guaranteed.
- **[GATE] Push for official mobile binaries on self-hosted backends** — options: (A) optional official
  minimal push relay (explicit consent, opaque wake-up events only, scoped installation token, rate limits,
  no content and no provider credentials); (B) self-built app with own push project; (C) no relay: foreground
  sync and polling with degraded background notifications. Web Push needs no relay (the self-hosted backend
  uses its own VAPID keys). Push parity for self-hosted mobile is not promised until path A is verified.

### Pending evidence (G-07)

| Field | Content |
|---|---|
| Question | Web Push, APNs, FCM from the backend; self-hosted relay design |
| Evidence required | Delivery from the backend on all three channels; a relay design meeting every path-A constraint above; per-surface notes on background behavior |
| Blueprint fallback | Degraded background notifications documented per surface; default until resolved: capability flag, degraded mode documented ([open items](../reference/open-items.md)) |
| Result | **Web Push: passed (P2.09).** A Rust sender (VAPID RFC 8292 + `aes128gcm` RFC 8291, RFC 8291 test vector byte-exact) delivered an encrypted opaque wake-up (47-byte `{"v":1,"e":<128-bit random id>,"t":"mail"}`) to headless Chromium through FCM Web Push and to headless Firefox through Mozilla autopush: 201 in ≈ 0.2–0.4 s, service worker received exactly the sent payload ≈ 0.2–0.4 s after the send, a foreign VAPID key refused (FCM 403, autopush 401); 3 runs each, 2026-12-08 ([G-07 push](../benchmarks/g07-push.md)). Safari/WebKit Web Push NOT RUN (needs macOS/iOS hardware). **APNs and FCM native: pending P2.10 (M07, M08).** Relay: design and threat analysis below; path A stays unverified until P2.10 delivers through APNs and FCM |

### Relay options: threat analysis (P2.09)

**[PROPOSED]** path-A shape, to be verified in P2.10 and built (if A passes) in `TODO.md` P16: the official app,
after explicit consent on a self-hosted instance, asks the official relay for a **scoped installation token**
bound to its APNs/FCM device token and to the instance's public key (from `GET /v1/capabilities`); it hands only
that token to its backend. The backend sends `{token, kind, event id}` requests signed with its instance key; the
relay validates the payload against the wake-up schema, rate-limits, and forwards an opaque wake-up. The relay
never sees mail, account or user identifiers; the backend never sees the raw device token.

| Threat | A: official relay | B: self-built app | C: no relay |
|---|---|---|---|
| Content leak to the push path (relay, Apple, Google) | Strict schema at the relay (version, 128-bit random ID, kind enum; anything else rejected); no sender/subject over the relay — lock-screen detail only after the app fetches from its backend | Operator's own push project; same payload rule in the shipped backend | None |
| Metadata at the relay (device token ↔ instance, timing of mail events) | Residual: timing is visible to the relay. Store an instance-key hash, not the address; no content-bearing logs; short abuse-log retention **[TBD]**; consent text states it; relay source published (AGPL) | Operator and Apple/Google only | None |
| Rogue or compromised self-hosted backend floods a device | Per-token and per-instance rate limits **[TBD]**; user revokes in the app; relay drops tokens on APNs/FCM "unregistered"; a wake-up only triggers a fetch from that same backend | Operator's own concern | n/a |
| Stolen installation token (from a backend DB) | Useless without the instance key (requests signed, timestamped, nonce, short validity); rotate on re-consent; revocable | n/a | n/a |
| Forged or replayed wake-up to the device | App treats every push as a hint: fetches over its authenticated API, never acts on the payload (I-08); dedupe by event ID | Same | n/a |
| Official cloud outage or shutdown (blueprint §5.1) | Relay optional; sync never depends on it; failures fall back to C automatically | Not affected | Not affected |
| Official endpoint contact with a custom address (I-12) | Path A is a deliberate, consented exception to "nothing calls official endpoints" and needs an explicit I-12 carve-out when the gate decides; off by default | None | None |
| Credential exposure | Official APNs/FCM keys stay in the relay; never distributed | Operator holds own keys (vault, I-10) | None |
| Cost / feasibility for operators | None (official) | Apple Developer + Google accounts, own signing and distribution | None; latency only |

### Degraded mode per surface (P2.09)

Applies to official mobile binaries on a self-hosted backend without path A, and to any surface when the relay
fails. The backend advertises push support in `GET /v1/capabilities` ([REST](../api/rest.md)); the client shows
the surface's mode in notification settings. Built in P16.05: `push.web_push` with `push.vapid_public_key`,
`push.mobile: none` by default, client modes `push` / `tray` / `mobileDegraded` / `openOnly`
([deployment](../self-hosting/deployment.md#push-on-a-self-hosted-instance)).

| Surface | Self-hosted backend, no relay | Basis |
|---|---|---|
| Web / PWA (Chromium, Firefox) | Not degraded: the backend's own VAPID key, delivered through the browser's push service | Measured (P2.09); production sender and key config P16.05 |
| Web / PWA (Safari) | Expected the same (Web Push via Apple; iOS only for a Home-Screen web app) | NOT RUN, no Apple hardware in this run |
| Desktop (Electron) | Not degraded while the tray process runs (WebSocket to the backend + OS notifications); nothing after quit | Design ([client](../architecture/client.md)); no APNs/FCM involved |
| Android (official binary) | No FCM: live while in the foreground; in the background only periodic sync deferred by the OS (Doze, App Standby), so notifications arrive late or on open | OS scheduling, not measured; P2.10 |
| iOS (official binary) | No APNs: live while in the foreground; background refresh is opportunistic and system-scheduled, so in practice notifications arrive on open | OS scheduling, not measured; P2.10 |

## Alternatives

- **Serverless / accountless client mode** — removed from the product (blueprint §0.2, D-05).
- **Distributing official APNs/FCM credentials to operators** — rejected: they are never distributed.
- **Official web app connects only to the official cloud** — rejected in favor of the CORS allowlist option.
- Paths B and C remain available alongside or instead of A; the gate decides whether A ships.

## Consequences

- Self-hosted users of official mobile binaries may get degraded background notifications until G-07 passes.
- The CORS default-on behavior lets the official web origin talk to self-hosted backends; operators can turn it off.
- Supporting two API minor versions is a permanent compatibility cost.

## Enforcement

- Acceptance test **E03** (any surface on a self-hosted backend, no official calls, address persists, separate
  local profile) — [acceptance matrix](../quality/acceptance-matrix.md); wired in `TODO.md` P16.
- **E07** (all devices off: backend classifies and attempts push) — wired in `TODO.md` P10.
- G-07 spike in `TODO.md` P2 under [spikes/G-07](../../spikes/G-07/README.md) (Web Push, P2.09; APNs/FCM, P2.10), evidence in
  [G-07 push](../benchmarks/g07-push.md) and in the table above;
  relay implementation, if A passes, in `TODO.md` P16.
