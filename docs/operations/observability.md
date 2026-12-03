# Observability and operations

> Last updated: 2026-12-03 — P0.02
> Source: blueprint §18.3 · Owner of: telemetry, metrics, health/alerting, backup drills, status page and disclosure policy for running ToWhom

## Telemetry

OpenTelemetry-compatible redacted metrics and traces with hashed tenant identifiers only where needed.

<sub>Blueprint §18.3</sub>

## Metrics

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

## Health, runbooks and alerts

- Health/readiness endpoints.
- Incident runbooks.
- Alerts on queue age, quota exhaustion, security anomalies and budget spikes.

<sub>Blueprint §18.3</sub>

## Backup and recovery

Backup-restore drills; proposed RPO/RTO 1 h / 4 h for metadata (to validate).

<sub>Blueprint §18.3</sub>

## Status page and vulnerability disclosure

- Public status page with aggregate state only.
- Vulnerability disclosure policy before production (see [`SECURITY.md`](../../SECURITY.md)).

<sub>Blueprint §18.3</sub>

## Never in observability

Never a body, subject, key or prompt in observability (I-06, I-10, I-15).

<sub>Blueprint §18.3</sub>
