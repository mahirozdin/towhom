# ADR-0013: Custom server address and self-hosted push relay

- **Status:** Accepted (custom server); relay pending G-07
- **Date:** 2026-12-03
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
  every surface (top right). Empty = official cloud.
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
| Result | Not yet run |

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
- G-07 spike in `TODO.md` P2 under `spikes/G-07/`, evidence in `docs/benchmarks/` and in the table above;
  relay implementation, if A passes, in `TODO.md` P16.
