# ADR-0012: Billing, credits and plan entitlements

- **Status:** Accepted (contract); numbers TBD
- **Date:** 2026-12-03
- **Sources:** blueprint §2.1, §2.2, §11.1, §11.4, §15.1, §16.3, §20.2, §19.3 (ADR-012); owner decisions D-20, D-21
- **Invariants:** I-12

## Context

- Every ToWhom user, including Free, is synchronized and classified by the backend, so the real cost driver is
  the number of connected mailboxes (one long-lived provider connection plus classification volume per
  mailbox) ([commercial model](../product/commercial-model.md), blueprint §2.1).
- The owner approved approximate price points (D-20) and free BYOK on every plan (D-21); the entitlement
  numbers are author proposals awaiting confirmation ([open items](../reference/open-items.md)).
- Managed AI spends real money per token; a client-side or race-prone credit check would leak cost or
  double-bill ([AI gateway](../architecture/ai-gateway.md), blueprint §11.4).
- Self-hosted instances must have no feature or usage limits and no dependency on a proprietary control
  plane (blueprint §15.1).

## Decision

Detail: [commercial model](../product/commercial-model.md) (plans, billing contract) and
[AI gateway](../architecture/ai-gateway.md) (request lifecycle and credits).

- **[DECISION] Plans:** Free / Pro ~$12 / AI ~$25 / Team per user (post-MVP); prices are approximate until
  competitor pricing and store tiers are re-verified.
- **[DECISION]** The classifier is built in and free on every plan with the identical model and quality; it is
  never a paid feature. Under overload it degrades to visible delay, never silent disablement.
- **[DECISION]** BYOK is free on every plan; BYOK requests never consume credits.
- **[PROPOSED] Value metric and entitlements:** plans differ by mailbox count, custom smart box count,
  API/MCP limits and managed AI credits; all values are config-driven.
- **[DESIGN] Server-side entitlements.** The backend returns `entitlements`; a client's own claim never grants
  access. Plan changes apply only from verified billing events plus reconciliation.
- **Credit ledger.** Append-only, reserve → settle or release; fixed-precision integer units with versioned
  pricing config; input/output/cache tokens metered separately; hard ceilings, no surprise overage, explicit
  purchase for top-ups, duplicate-billing prevention on retries. No unlimited AI credit is ever invented.
- **Billing events.** Signature verification, unique event ID, redelivery tolerance, order reconciliation;
  subscription state machine `trialing / active / past_due / canceled / expired`; store purchases with restore
  and server-side receipt validation.
- **Purchase surfaces.** Web is primary; payment vendor TBD; iOS StoreKit and Android Play Billing evaluated
  per region against current store policy — an external payment link is not assumed to be allowed.
- **End of subscription.** No mail or source data is deleted; if connected mailboxes exceed the plan the user
  picks which stay active, the others stop syncing after a grace period (TBD); provider data is never touched.
- **Self-hosted.** A local entitlement provider with everything unlocked; never calls the official billing
  control plane (I-12).
- **[TBD]** Monthly credit amount, conversion factor, top-up validity, refund policy, trial credits and abuse
  controls, grace period, store price tiers, payment vendor, Team price — tracked in
  [open items](../reference/open-items.md).

## Alternatives

- **v1.0 pricing** (Free / Cloud $9.99 / AI Pro $19.99; 1/5/20 accounts) — superseded by D-20.
- **Classification as a paid feature** — rejected: free, identical classification is the product's premise.
- **Client-asserted entitlements** — rejected: a client claim never grants access.
- **License gating of self-hosted features** — rejected: paid plans are a service contract, not a license gate.

## Consequences

- Free-tier cost (connections + inference for every mailbox) is a Medium risk; the go/no-go is quantitative
  after load test and pilot ([capacity and cost](../benchmarks/capacity-and-cost.md),
  [risks](../reference/risks.md)).
- Store rules differ per region, so purchase flows may differ per surface.
- Until the numbers are confirmed, no entitlement value may be presented as final.

## Enforcement

- Acceptance tests **E13** (BYOK on Free), **E14** (managed AI plan) and **E18** (billing limits) —
  [acceptance matrix](../quality/acceptance-matrix.md); E13 wired in `TODO.md` P13, E14 and E18 in P15.
- Database tests for concurrent credit reservations and unit/property tests for the credit ledger and state
  machines ([testing](../quality/testing.md)), wired in `TODO.md` P15.
- **E03** proves no billing call with a custom server address (see
  [ADR-0013](0013-self-hosted-push-relay-custom-server.md)).
- Critical path: `backend/crates/billing/**` → `.claude/rules/billing.md`.
