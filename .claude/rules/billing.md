---
paths:
  - "backend/crates/billing/**"
---
# Billing — critical path

- **K1 extra gate:** `npm run verify:task -- backend/crates/billing` plus the credit-ledger property tests and the
  concurrent credit-reservation database tests; acceptance E13 (BYOK on Free), E14 (managed AI plan),
  E18 (billing limits) (wired in TODO P15).
- **Invariants:** none owned here; I-12 (custom server never calls official billing) binds self-hosted builds.
- **Must:**
  - Access comes only from backend-computed `entitlements`; plan changes apply only from verified billing events
    plus reconciliation.
  - The credit ledger is append-only: reserve (in a transaction) → settle actual usage or release the unused part;
    ambiguous usage is reconciled; every ledger row has a unique idempotency ref.
  - Credits are fixed-precision integer units with versioned pricing config; input, output and cache tokens are
    metered separately; per model/operation price estimate and hard budget.
  - Billing webhooks: signature verification, unique event ID, redelivery tolerance, order reconciliation.
  - Subscription states `trialing / active / past_due / canceled / expired`; store purchases support restore and
    server-side receipt validation.
  - Self-hosted builds use a local entitlement provider with everything unlocked.
  - Model IDs and prices come from the dynamic registry; nothing is hardcoded.
- **Never:**
  - Grant access from a client's own claim.
  - Deduct credits for a BYOK request.
  - Call the official billing control plane from a self-hosted instance.
  - Delete mail or source data when a subscription ends, or touch provider data.
  - Make classification a paid feature or silently disable it.
  - Invent numbers: monthly credits, conversion factor, top-up validity, refund policy, trial credits and grace
    period are TBD; no unlimited AI credit, no surprise overage.
- **Traps:**
  - Retries must not double-bill; billing events are redelivered and can arrive out of order.
  - Long streams stop gracefully at the hard ceiling; top-ups need an explicit purchase.
  - Over-plan mailboxes: the user picks which stay active; the others stop syncing after a grace period but can
    still be disconnected or exported.
  - An external payment link is not assumed allowed in every store region; the trial is not unlimited inference.
- **Detail:**
  - [Billing contract](../../docs/product/commercial-model.md#billing-contract--design) ·
    [Plans](../../docs/product/commercial-model.md#plans) ·
    [Request lifecycle and credits](../../docs/architecture/ai-gateway.md#request-lifecycle-and-credits)
  - [Open items](../../docs/reference/open-items.md) · [ADR-0012](../../docs/adr/0012-billing-credits-entitlements.md) ·
    [ADR-0013](../../docs/adr/0013-self-hosted-push-relay-custom-server.md)
