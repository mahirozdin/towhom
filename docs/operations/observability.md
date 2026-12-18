# Observability and operations

> Last updated: 2026-12-13 — P5.09, P16.02
> Source: blueprint §18.3 · Owner of: telemetry, metrics, health/alerting, backup drills, status page and disclosure policy for running ToWhom

## Telemetry

OpenTelemetry-compatible redacted metrics and traces with hashed tenant identifiers only where needed.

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
