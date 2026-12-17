# Commercial model

> Last updated: 2026-12-12 — P15.01, P15.02, P15.03, P15.06, P15.07
> Source: blueprint §2.1–§2.2 · Owner of: ToWhom plans, entitlements and the billing contract

Architecture decision: [ADR-0012 — billing, credits and plan entitlements](../adr/0012-billing-credits-entitlements.md). Credit metering inside the AI path: [AI gateway](../architecture/ai-gateway.md).

## Plans

| | Free | Pro | AI | Team (post-MVP) | Self-hosted |
|---|---:|---:|---:|---:|---:|
| Monthly price (USD) **[DECISION, approximate]** | 0 | ~12 | ~25 | per user, TBD | no fee |
| Annual discount **[PROPOSED]** | — | 20% | 20% | TBD | — |
| Connected mailboxes **[PROPOSED]** | 2 | unlimited personal (fair-use soft cap 20) | same as Pro | per seat + shared mailboxes | operator's choice |
| Managed backend, 24/7 sync | yes | yes | yes | yes | own backend |
| Built-in classification + push | yes | yes | yes | yes | yes |
| Natural-language smart boxes **[PROPOSED]** | 3 custom | unlimited | unlimited | unlimited + shared | unlimited |
| Screener, snooze, scheduled send, follow-up | yes | yes | yes | yes | yes |
| Local cache / offline / search | yes | yes | yes | yes | yes |
| BYOK AI **[DECISION]** | yes | yes | yes | policy-controlled | yes |
| Managed AI credits | no | no | monthly credits + top-ups | pooled, TBD | own AI provider |
| REST / MCP / webhooks **[DECISION]** | yes, low limits | yes, medium limits | yes, high limits | org limits | operator config |
| AI plan trial **[PROPOSED]** | — | — | 7 days | — | — |
| Shared mailboxes, roles, admin policy, audit UI, SSO/SCIM | — | — | — | yes | yes |

- **[DECISION]** The classifier is built in and free on every plan with identical model and quality. It is never a paid feature. ([D-04](../reference/decisions.md); [decision engine](../architecture/decision-engine.md))
- **[PROPOSED] Value metric.** Because every user (including Free) is synchronized and classified by the backend, the real cost driver is the number of connected mailboxes (one long-lived provider connection plus classification volume per mailbox). Plans are therefore differentiated by mailbox count, custom smart box count, API/MCP limits and managed AI credits. The owner approved the price points ([D-20](../reference/decisions.md), [D-21](../reference/decisions.md)); the entitlements above are author proposals and must be confirmed ([open items](../reference/open-items.md)). Cost model: [capacity and cost](../benchmarks/capacity-and-cost.md).
- Aliases that are not separate mailboxes do not count as mailboxes. Device count is not limited.
- Exact prices are approximate until competitor pricing is re-verified on official pricing pages and store price tiers are chosen ([open items](../reference/open-items.md)).

Entitlement values are config-driven; Team plan price and packaging are [TBD] and post-MVP ([open items](../reference/open-items.md)).

<sub>Blueprint §2.1</sub>

## Billing contract — [DESIGN]

### Entitlements

- The backend returns `entitlements`; a client's own claim never grants access. Plan changes are applied only from verified billing events plus reconciliation.
- **Built (P15.01).** `GET /v1/entitlements` ([REST](../api/rest.md)) answers the request organization's plan. The
  values come from the instance's plan matrix, a JSON document (`billing::entitlements::EntitlementMatrix`). The
  default is the §2.1 proposal above, shipped as `backend/crates/billing/config/entitlements.proposed.json` and
  marked `provisional: true` until the owner confirms it (M11). Per plan the matrix sets: the mailbox and custom
  smart box limits (`max` is a hard limit, `soft_cap` a fair-use cap that never blocks), BYOK, whether managed AI
  credits are included, a named API limit tier and the AI trial length. Credit amounts and API rate numbers are
  not in the matrix: they stay [TBD].
- **Resolution.** Only the organization's live `entitlements` row (`active` or `grace`, written from verified
  billing events, P15.03) of a plan the matrix knows grants that plan. No row, a `revoked` row or an unknown plan
  gives the matrix's default plan (`source: default`), never more. The request carries no plan input. The matrix
  has no classification field (a document with one is refused) and every answer reports `classification: true`.
- **Enforced so far.** The custom smart box count per member, at create (`422 invalid_policy`,
  `plan_limit_reached`), next to the 200-box engineering bound. Subscription states, the trial and over-limit
  mailboxes: [Limits, trial and top-ups](#limits-trial-and-top-ups) (P15.06); the self-hosted all-unlocked provider
  is P15.07.

### Purchase surfaces

- Web is the primary purchase surface. Payment vendor for web/desktop is TBD ([open items](../reference/open-items.md)). iOS StoreKit and Android Play Billing requirements are evaluated per region against current store policy; an external payment link is not assumed to be allowed everywhere.

### Credit ledger

- Credit ledger is append-only: reserve → settle or release. Per model/operation price estimate and hard budget; input/output/cache tokens metered separately. BYOK requests never consume credits. Implementation (P15.02): integer units, the balance never below zero, unique reference per row, stale holds released — [AI gateway](../architecture/ai-gateway.md#request-lifecycle-and-credits).
- Monthly credit amount, conversion factor, top-up validity and refund policy are TBD. The trial is not unlimited inference; trial credits and abuse controls are TBD ([open items](../reference/open-items.md)).

### Subscription end and downgrade

- When a subscription ends, no mail or source data is deleted. If connected mailboxes exceed the plan, the user picks which stay active; the others stop syncing after a grace period (TBD) but can still be disconnected or exported. Provider data is never touched.

### Limits, trial and top-ups

Built in `billing::limits` (P15.06, acceptance E14/E18 on the fake vendor: `backend/crates/billing/tests/limits.rs`).
The [TBD] values live in a limits document next to the plan matrix; the shipped `config/limits.unset.json` leaves
every one unset, and each unset value takes the side that never takes anything away.

| Subscription state | Grants |
|---|---|
| `trialing` | the plan until the trial period ends (no reported end: nothing) |
| `active` | the plan |
| `past_due` | the plan, status `grace` |
| `canceled` | the plan until the paid period ends (unknown end: nothing more) |
| `expired` | nothing: the default plan |

- **Resolution.** A paid grant wins over a grace grant, which wins over a trial; an unknown plan gives the default.
- **AI trial.** One per organization, ever, and only for a plan with `ai_trial_days` (7 days in the §2.1 proposal);
  not for an organization already on a managed-credit plan. It is not unlimited inference: its credits are
  `trial_credit_units` ([TBD]; unset = none, BYOK still works), credited once per trial into the hard-capped
  ledger and never after the trial ended. The trial table is in memory until the P15.04 store.
- **Top-ups.** Credits arrive only from an explicit, verified purchase (`purchase` ledger row, once per purchase
  reference). Packs are offered only on a plan with managed AI credits; pack sizes are `top_ups` ([TBD]; none
  configured = none offered). There is no automatic top-up and no overage.
- **Over-limit mailboxes.** Only a hard `max` can be exceeded (after a downgrade); a soft cap never pauses. The
  user's pick (at most `max`) stays active; until they pick, the earliest connected do. The others keep syncing
  through `mailbox_grace_days` ([TBD]; unset = the grace never ends) and then pause. Nothing is deleted, every
  mailbox stays connected and can be disconnected or exported, provider data is untouched.
- **Plan UI.** `apps/client/src/features/plan/PlanPanel.tsx` shows the backend's plan (`GET /v1/entitlements`), the
  limits against what is in use, the credits (`GET /v1/credits`, managed-credit plans only), the trial length, the
  grace and over-limit notices, and that top-ups are an explicit purchase. The REST endpoints to start a trial, buy
  a top-up and save the mailbox pick come with the vendor adapter and store (P15.04).

### Billing events and subscription state

- Billing webhooks: signature verification, unique event ID, redelivery tolerance, order reconciliation. Subscription state machine `trialing / active / past_due / canceled / expired`. Store purchases: restore and server-side receipt validation.
- Implemented in `billing::subscription` (P15.03): the vendor verifies a delivery (signature, timestamp tolerance, payload) before anything is read; each event ID applies once; per subscription the newest event time is a high-water mark, so a late older event is stale and never moves the state back; an event that is not a valid transition is not guessed at — the subscription is flagged and reconciled against the vendor snapshot (`reconcile_all` also recovers lost webhooks; a snapshot older than applied events is refused); an event or snapshot naming another organization is refused. `canceled` ends with the paid period, `expired` has ended; what each state grants is the entitlements' job (P15.01). The fake vendor is the billing sandbox; the table is in memory until the vendor adapter (P15.04) adds the PostgreSQL store.

### Self-hosted builds

- Self-hosted builds use a local entitlement provider with everything unlocked and never call the official billing control plane (I-12; [custom server address](../self-hosting/deployment.md)).
- **Built (P15.07).** `billing::deployment::Deployment` decides: an instance is self-hosted unless the operator sets
  `TOWHOM_BILLING=official_cloud` ([API process configuration](../self-hosting/deployment.md#api-process-configuration)),
  so the open-source image never falls back to Free plan limits. Self-hosted → `EntitlementMatrix::self_hosted()`:
  one `self_hosted` plan, no mailbox or custom smart box limit (no soft cap), BYOK on, official managed credits off
  (the operator's own AI provider), API tier `operator` (`TOWHOM_QUOTA_*`), no trial, classification on; stored
  billing records are never read, and a plan matrix is a configuration error. `Deployment::billing_vendor` is the
  gate in front of every billing vendor call: a self-hosted instance gets `billing_disabled` before anything
  reaches a vendor or the subscription table. Free-tier abuse controls are refused there too.

### Free-tier abuse controls

- Blueprint §14.1: verified account, connection quotas, risk checks, per-user send limits, burst controls.
  `billing::abuse` (P15.07) implements them as config: `AbuseConfig` names the plans the controls apply to (the
  free tier) and each control — require a verified account, a risk hold refuses, mailbox connection attempts per
  user, sends per user and a short send burst window (`{"count", "window_s"}` each). A refused attempt consumes
  nothing and carries `Retry-After`; users never share a budget; paid plans are not held back. The amounts are
  [TBD] ([open items](../reference/open-items.md)): nothing ships a number and the default is off.
- **Wired (P15.08, `service::abuse`).** The guard runs in front of `POST /v1/accounts` (a new attempt, not an
  idempotent replay), `POST /v1/accounts/{id}/oauth/authorize` (connect attempts) and `POST /v1/drafts/{id}/send`
  (a new send, agent sends included; a replay with an Idempotency-Key already recorded for the account returns the
  original operation without spending or hitting the send windows, P15.09), after authorization, account grant and quota. It reads the plan from the
  organization's entitlements and, only when the configuration names that plan, the caller's signals from
  `account_standing` (`verified_at`, `risk_hold_at`; no row = unverified, no hold). The application role reads only
  the caller's own row and never writes it, so a user cannot verify itself or lift its own hold. The only writer is
  operator tooling (P15.10): support, as `towhom_operator`, calls `towhom_operator_set_account_standing(operator,
  user, verify|unverify|hold|release, ticket, now)` (`storage::audit::operator_set_account_standing`), audited in
  the user's personal organization; an operator cannot change its own standing
  ([operator access](../architecture/data-model.md#audit-trail-and-operator-access)). Until an operator verifies an account it
  stays unverified, so with `require_verified_account` on every new free-tier account waits for that step. Mapping: unverified or risk hold → `403 scope_required` (static
  message, no `Retry-After`); a window → `429 rate_limited` with `Retry-After`. The operator sets the controls
  with `TOWHOM_ABUSE_CONFIG_FILE` on the official cloud
  ([API process configuration](../self-hosting/deployment.md#api-process-configuration)); unset = off, and a
  self-hosted instance refuses it. Windows are per API process (like the request quota).

<sub>Blueprint §2.2</sub>
