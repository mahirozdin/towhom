# Incident runbooks

> Last updated: 2026-12-19 — P17.15, P17.06
> Source: blueprint §18.3 ("incident runbooks, alerts on queue age, quota exhaustion, security anomalies and budget spikes") · Owner of: what an operator does when an alert in `infra/observability/alerts.json` fires

One section per runbook slug; every alert names its section and every section names its alerts (`ops:check` O2).
Metrics and alert rules: [observability](observability.md#alerts). The rules for every step below:

- **Never** paste a body, subject, sender, recipient, prompt, credential or key into a ticket, chat or status page
  (I-06, I-10, I-15). Refer to messages, accounts and organizations by ID; to tenants in metrics by hash.
- Nothing is sent, deleted or moved on a user's behalf to mitigate an incident (I-08); provider folders and flags
  are never touched (I-07).
- The public status page shows aggregate state only (§18.3).

## Queue age

Alert: `queue_age_high` (paging) — the oldest ready job in a queue is older than the threshold.

1. Read `towhom.queue.depth` and `towhom.queue.age` per `queue`: one queue or all?
2. All queues: are workers running and leasing (worker logs `job.*` events, `towhom.db.lock_waits`)? Restart a
   stuck worker; leases expire and jobs are re-leased ([ADR-0007](../adr/0007-postgres-jobs-outbox-leasing.md)).
3. One queue: check its downstream (provider reconnects for sync, decision runtime for classify, push gateway for
   push). Scale the worker or pause the failing downstream; never drop jobs.
4. Close when the age is under the threshold for one alert window.

## Quota exhaustion

Alert: `quota_exhaustion_burst` (ticket) — many requests refused with `429 rate_limited`.

1. Group `towhom.quota.exhausted` by `operation` and by `tenant` hash: one tenant or many?
2. One tenant: an agent or integration loop is likely; the per-agent limits and grants are in
   [REST](../api/rest.md). Contact the organization owner through the product, not with mail content.
3. Many tenants on one operation: a client release regression or a too-low limit. Limits are configuration
   ([commercial model](../product/commercial-model.md)); change them only through a reviewed config change.

## Security anomaly

Alert: `security_anomaly_burst` (paging) — authentication failures, scope denials, SSRF blocks, signature
failures or log schema rejects above the threshold.

1. Group `towhom.security.anomalies` by `operation` to find the control that fires.
2. Follow [SECURITY.md](../../SECURITY.md) and the [threat model](../security/threat-model.md): preserve logs
   (they carry IDs and codes only), revoke the affected sessions or agent tokens, rotate a key if one may be
   exposed (vault `vault.rotate`).
3. A `log.rejected` spike means code tried to log a non-allowlisted field: treat it as a privacy defect and
   find the writer before the next release.

## AI cost kill switch

Alerts: `ai_cost_kill_switch` (paging) — `towhom.ai.kill_switch` is non-zero: an hourly cap, a spend spike or an
operator tripped a latched switch and managed-AI calls are refused. Alert class: budget spike.

1. `scope="deployment"`: every organization's managed AI is stopped. `scope="organization"`: the number of
   organizations stopped.
2. Compare `towhom.ai.credits` by `operation` with the previous hours: a loop (automation, agent, retry storm)
   or real growth?
3. Fix the cause (pause the automation with its kill switch, revoke the agent token, fix the retry), then reset
   the switch (`POST /v1/operator/ai/kill-switches` with `action: reset`, on every API process). The switch never
   resets by itself ([cost kill switches](observability.md#cost-kill-switches)).
4. BYOK calls are not affected (D-21).

## Stuck credit reservations

Alert: `stuck_credit_reservations` (ticket) — reservations older than their deadline are neither settled nor
released. Alert class: budget spike.

1. Reservations are the ceiling of an attempt; a stuck one holds the user's credits
   ([AI gateway lifecycle](../architecture/ai-gateway.md#request-lifecycle-and-credits)).
2. Run reconciliation for the marked settlements; it settles at most the reservation and releases the rest.
3. Never capture more than the reservation to "fix" a balance.

## Error rate

Alert: `error_rate_high` (paging) — server errors per second above the threshold. Also a canary abort signal.

1. Group `towhom.errors` by `operation` and `outcome`; correlate with the last deploy and the canary stage.
2. During a canary: abort and roll back to the previous release ([environments](observability.md#environments-and-canaries)).
3. Otherwise check database health (`towhom.db.lock_waits`), the decision runtime and provider reachability.

## Sync lag

Alert: `sync_lag_high` (ticket) — p95 `towhom.sync.lag` per `preset` above the threshold.

1. One preset: provider-side throttling or outage (`towhom.provider.rate_limited`); the adapter backs off by
   itself. Record the preset limitation; never switch a user to an API outside IMAP/SMTP/JMAP (I-04).
2. All presets: see [queue age](#queue-age).

## Provider reconnects

Alert: `provider_reconnect_storm` (ticket) — reconnects per second for a preset above the threshold.

1. Split `towhom.provider.reconnects` by `outcome`: authentication failures mean revoked app passwords or tokens
   (users are asked to reconnect; credentials are never logged); network errors mean the provider or our egress.
2. Check `towhom.provider.connections` for the preset and the connection-manager limits.

## Webhook dead letters

Alert: `webhook_dead_letters` (ticket) — deliveries moved to the dead letter.

1. Endpoints with dead letters are visible to their owner in the webhook log; delivery is at-least-once and can
   be replayed after the endpoint is fixed ([webhooks](../api/webhooks.md)).
2. Many endpoints at once: check the egress SSRF guard and our outbound network first.

## Telemetry violation

Alert: `telemetry_violation` (ticket) — product telemetry events refused by the §1.6 allowlist.

1. Group `towhom.telemetry.rejected` by `outcome` (`unknown_field`, `bad_value`, …).
2. A client sends a field or value outside the allowlist: a client defect. Refused events are dropped whole and
   never stored; fix the client and release. Never widen the allowlist to accept content or identity (I-15).
