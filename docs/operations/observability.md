# Observability and operations

> Last updated: 2026-12-29 — P23.17, P20.31
> Source: blueprint §18.3 · Owner of: telemetry, metrics, health/alerting, backup drills, status page and disclosure policy for running ToWhom

## Telemetry

OpenTelemetry-compatible redacted metrics and traces with hashed tenant identifiers only where needed.

Status (P17.15): the catalogue, the allowlists, the kill switch and the configuration below are a library
([`domain::metrics`](../../backend/crates/domain/src/metrics.rs),
[`domain::telemetry`](../../backend/crates/domain/src/telemetry.rs),
[`domain::cost_guard`](../../backend/crates/domain/src/cost_guard.rs)), checked configuration
(`infra/observability/`, `npm run ops:check`) and wired into the API and the worker
([`service::observability`](../../backend/crates/service/src/observability.rs),
[`worker::metrics`](../../backend/bin/worker/src/metrics.rs)); see [Wiring](#wiring). Not recorded yet:
`towhom.credits.reservations_stuck` (no producer; the alert stays silent).

<sub>Blueprint §18.3</sub>

## Log and telemetry schema

Backend logs and telemetry are allowlisted, not redacted after the fact (I-10, I-15; P5.09). Code:
[`domain::log`](../../backend/crates/domain/src/log.rs).

- One JSON object per line: `level`, `event` (a code such as `vault.store`) and fields from the closed `Field`
  allowlist only. Each field has a fixed type: UUID, integer, boolean or a code `[a-z0-9_.-]{1,64}`. There is no
  free-text value and no field for a body, subject, snippet, sender, recipient, address, prompt, credential or
  key; errors are logged as machine codes (`error_code`), never as messages or database text.
- An event that fails the schema is replaced by `log.rejected` + `error_code=schema_violation`, never written as-is.
- Telemetry uses the same allowlist; it stays opt-in and aggregate ([privacy](../security/privacy-compliance.md)).
- Adding a field is a reviewed schema change in `log.rs` and in this section.
- Leak scan (`domain::log::scan`): a line that is not exactly this schema, or that contains a planted canary
  (secret, KEK root, subject, sender, body text) raw, lower-cased, hex, base64 or percent-encoded, fails. Proofs:
  `backend/crates/domain/tests/log.rs` (schema and encodings; a deliberately logged secret fails) and
  `backend/crates/storage/tests/log_scan.rs` (every vault writer path with canary credentials). The vault logs
  `vault.store`, `vault.delete`, `vault.rotate` and `vault.open` with IDs, key version, method and outcome only.
- `provider.unavailable` (P21.18): the API answered `503` because the mail provider failed; `error_code` is the
  adapter's stable code (`imap_connection_closed`, `imap_timeout`, `smtp_…`, `jmap_…`, `egress_…`; P20.31), or the provider error
  kind (`rate_limited`, `transient`, `unauthorized`, …) when the adapter gave none. No account, message or server text.
- `provider.slow` (P23.17): one IMAP command, or connecting, took longer than 5 s [TARGET] in the API or the worker, also
  when its caller gave it up. `operation` is the command (`imap_connect`, `imap_login`, `imap_fetch`, …), `duration_ms` how
  long it took; no argument, account or message. A large attachment can cause one; many short commands point to a slow provider.
  The API also names two steps of several commands, waits included: `account_open` (sign-in and folder list) and
  `headers_read` (sender and subject of new mail).
- `provider.throttled` (P23.03): the mail provider asked for patience (IMAP `THROTTLED`); the account gets no short rounds for
  5 minutes. No account or server text.

## Metrics

The catalogue is closed: `domain::metrics::Metric` (instrument, unit, labels), mirrored in
`infra/observability/metrics.json` (a domain test keeps both equal). Rules:

- Labels come from a closed allowlist (`preset`, `queue`, `outcome`, `operation`, `surface`, `scope`, `tenant`)
  with typed values: a code `[a-z0-9_.-]{1,64}` that is not identifier-shaped (no UUID, no 16+ hex run), or for
  `tenant` only a `TenantHash` — the first 8 bytes of a keyed digest of the organization ID, computed with the
  environment's tenant-hash key. Only `towhom.quota.exhausted` carries a tenant label.
- At most 1 000 series per metric; a write past the cap is refused.
- Export is OpenMetrics text (counters `_total`, histograms in fixed millisecond buckets 5 ms – 60 s), which the
  OpenTelemetry Collector's Prometheus receiver ingests. A family with a unit carries it as the suffix OpenMetrics
  1.0 requires (`towhom.queue.age` → `towhom_queue_age_seconds`, `towhom.sync.lag` →
  `towhom_sync_lag_milliseconds`). `scan_export` fails a line that is not this exposition
  (including any free-text `# HELP`), an unknown metric or label, an identifier-shaped value, or a planted canary
  (raw or encoded).

§18.3 families:

- Provider connection count and reconnect rate
- Sync lag per preset
- Cursor resets
- Queue age/depth
- Decision-model latency and abstain rate
- Rate-limited calls
- Webhook retries/dead letters
- Push acceptance
- DB locks
- AI usage/cost
- Stuck credit reservations
- Error and crash rates

<sub>Blueprint §18.3</sub>

## Wiring

One shared `Recorder` per process (a refused write — label or series cap — is counted, never fails the caller).

- **Tenant hash:** HMAC-SHA256 of the organization ID with the environment's key (`tenant_hash_key_ref`), first
  8 bytes. The API and worker read it from `TOWHOM_TENANT_HASH_KEY_FILE` (≥ 32 bytes); without it a random
  per-process key is used, so hashes never correlate across restarts or environments.
- **API producers:** every error response (`towhom.errors` by code, DB lock and deadlock SQLSTATEs as
  `towhom.db.lock_waits`, refused tokens and scopes as `towhom.security.anomalies`), quota refusals
  (`towhom.quota.exhausted`, hashed tenant), AI requests and their credits, webhook retries/dead letters, push
  deliveries by channel and outcome.
- **Worker producers:** provider connections and reconnects by preset, sync lag and cursor resets, queue age/depth
  (`towhom_queue_stats`, a SECURITY DEFINER aggregate across tenants, read each tick), decision latency and
  abstains, rate-limited calls, per-account errors.
- **Scrape:** `GET /v1/operator/metrics` (OpenMetrics) answers only the operator bearer token
  (`TOWHOM_OPERATOR_TOKEN_FILE`, ≥ 32 characters, compared in constant time); with no token configured the
  operator routes are 404. The worker serves the same export on `TOWHOM_WORKER_METRICS_LISTEN` (needs the token).
  Every export passes `scan_export`; a seeded run with canaries is the acceptance test
  (`backend/crates/server-api/tests/observability.rs`).
- **Kill switches:** every managed reservation (`ai.request`, `ai.search`) checks `CostGuard` first; a trip answers
  `ai_unavailable` and reserves nothing; BYOK is never checked. Limits come from `TOWHOM_AI_COST_LIMITS`
  (`organization_per_hour`, `deployment_per_hour`, `spike_factor`, `spike_floor`, `baseline_hours`, all required).
  `GET`/`POST /v1/operator/ai/kill-switches` list, kill and reset. State is per API process: with several
  processes the operator changes each one.
- **Telemetry:** `GET`/`PUT /v1/telemetry/consent` (default off, audited) and `POST /v1/telemetry/events`
  through `domain::telemetry::accept`; an accepted event is only counted (`towhom.telemetry.events`). With
  `TOWHOM_TELEMETRY=none` (default; development, staging, self-hosted) the events endpoint is 404. The client's
  opt-in switch is in Settings → Privacy and data (EN+TR, default off).

## Health, runbooks and alerts

- Health/readiness endpoints.
- Incident runbooks.
- Alerts on queue age, quota exhaustion, security anomalies and budget spikes.

<sub>Blueprint §18.3</sub>

## Alerts

`infra/observability/alerts.json` holds the rules: a catalogued metric, an expression that fits its instrument
(`value` gauge, `rate` counter, `p95` histogram), grouping only by labels the metric has and never by tenant,
threshold, window, hold time, severity (`page` or `ticket`) and a [runbook](runbooks.md) section that names the
alert. Every §18.3 class has a rule: queue age, quota exhaustion, security anomalies, budget spikes (kill switch,
stuck reservations); plus error rate, sync lag, reconnect storms, webhook dead letters and telemetry violations.
Thresholds are [PROPOSED] until a production baseline exists (M12). `ops:check` (O1, O2) enforces all of this.

## Product telemetry

Blueprint §1.6: opt-in and minimal; no mail content, subject or sender. `domain::telemetry::accept` is the gate:

- Nothing is counted unless the user's consent is `OptedIn`; the default (never asked) and `Declined` collect
  nothing.
- Closed events, one per §1.6 success metric observable without content: activation, session start (D7/D30 from
  whole days since install), crash, inbox scan time, search and open latency, sync lag, missed-Important report,
  overrides per visit, conversion, churn.
- Closed fields per event, all required: `surface` (the six surfaces), `app_version` (`major.minor.patch`),
  `days_since_install` (≤ 3 650), `duration_ms` (≤ 1 h), `count` (≤ 10 000), `plan` (the §2.1 plan codes). No user,
  organization, device or IP identifier, no content field.
- A violation (unknown event or field, a field the event does not take, a duplicate, a missing field, a value out
  of its set) rejects the **whole** event, which is counted in `towhom.telemetry.rejected` by reason and alerts
  (`telemetry_violation`). Nothing is stripped and kept.

Consent and privacy rules are owned by [privacy](../security/privacy-compliance.md).

## Cost kill switches

`domain::cost_guard::CostGuard` watches captured managed-AI credits per clock hour (BYOK spend is never recorded)
and trips a latched switch when one organization exceeds its hourly cap (that organization stops), the deployment
exceeds its hourly cap or spikes above `spike_factor` × the trailing hourly average and above `spike_floor`
(every organization stops), or an operator kills it. A tripped switch stays tripped until an operator resets it —
a runaway loop never resumes by itself at the next hour (operator endpoints: [Wiring](#wiring)). State is exported as `towhom.ai.kill_switch` and pages
(`ai_cost_kill_switch`; runbook [AI cost kill switch](runbooks.md#ai-cost-kill-switch)). The limits are operator
configuration with no built-in amounts.

## Environments and canaries

`infra/observability/environments.json` defines development, staging and production. `ops:check` (O3, O4) holds:

- Database, secret namespace, API origin, KEK, tenant-hash key and metrics sink are distinct per environment, and
  every secret reference lies inside its own namespace (a staging key never opens production data, and tenant
  hashes do not correlate across environments).
- Outside production: synthetic data only, no live provider, mock managed AI (no real spend), no telemetry.
  Production telemetry is opt-in aggregate.
- Production releases roll out as a canary: strictly rising stages from at most 5 % to 100 %, a soak time on each
  stage, abort and roll back to the previous release when a paging alert fires (`error_rate_high`,
  `queue_age_high`, `security_anomaly_burst`, `ai_cost_kill_switch`).

Origins stay references until the domain (M03) and the official cloud (M12) exist.

## Backup and recovery

Backup-restore drills; proposed RPO/RTO 1 h / 4 h for metadata (to validate). Tooling: `towhom-backup` and the
restore-with-purge drill `infra/deployment/backup_drill.sh`, which measures RPO (backup age at the replay capture) and
RTO (inspect + restore + replay + verify) and fails when either misses its target
([deployment → backup and restore](../self-hosting/deployment.md#backup-and-restore), P16.02, P17.04).

| Drill | Setup | RPO | RTO |
|---|---|---|---|
| P17.04 `tests/drill/restore_purge.rs` | development host, seeded test database (61 tables, under 100 rows), debug build, backup taken just before the deletion | 0.25 s | 0.57 s |

The development-host figures prove the drill and its measurement, not the targets: RPO on a deployment is the
backup interval (an hourly `create` meets 1 h; a nightly one does not), and RTO
grows with the database. Both stay [TARGET] until the drill runs against a production-sized deployment (M12).

<sub>Blueprint §18.3</sub>

## Status page and vulnerability disclosure

- Public status page with aggregate state only.
- Vulnerability disclosure policy before production (see [`SECURITY.md`](../../SECURITY.md)).

<sub>Blueprint §18.3</sub>

## Never in observability

Never a body, subject, key or prompt in observability (I-06, I-10, I-15).

<sub>Blueprint §18.3</sub>
