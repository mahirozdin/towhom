# backend

ToWhom's Rust backend workspace (P4.03; toolchain pin in the root `rust-toolchain.toml`). Module boundaries:
blueprint §5.5 in [architecture/overview.md](../docs/architecture/overview.md#backend-module-boundaries);
layout: blueprint §18.1. Each crate is a skeleton until the task that implements it.

| Path | Holds |
|---|---|
| `crates/<name>/` | One library crate per module: `domain`, `mime`, `provider-core`, `provider-imap`, `provider-jmap`, `provider-presets`, `connection-manager`, `provider-sync`, `decision-engine`, `events`, `ai-gateway`, `agent-api`, `tenancy`, `billing`, `service`, `server-api`, `storage`, `auth`. Package name = directory name. |
| `bin/api/`, `bin/worker/` | The `towhom-api` and `towhom-worker` process binaries (blueprint §5.6). `towhom-api --fake-provider [--listen 127.0.0.1:8080]` serves only `GET /health` (std-only HTTP/1.1, P4.05, used by `verify:smoke`; test: `bin/api/tests/health.rs`) and exits 2 without a provider; `towhom-worker` exits non-zero until implemented. |
| `crates/server-api/src/generated.rs` | Wire types (serde) and a sans-IO Rust client generated from `contracts/openapi.yaml` by `npm run contracts:gen` (P4.06, I-16); never hand-edited. Test: `crates/server-api/tests/generated_client.rs`. First external dependencies: `serde`, `serde_json` (MIT OR Apache-2.0, pinned in `Cargo.lock`). |
| `crates/domain/src/` | Domain model (P5.01, std-only): UUIDv7 typed IDs, provider identity, message/thread metadata (no body), desired-state commands with the I-08 human gate and idempotency, action/send state machines, capabilities, §7.1 error taxonomy → API codes. Property and contract tests: `crates/domain/tests/properties.rs` (deterministic seeds; `ApiErrorCode` checked against `contracts/openapi.yaml`). |
| `crates/tenancy/` | Tenancy (P5.03): `scoped` opens a transaction bound to an organization (transaction-local `towhom.organization_id` / `towhom.user_id`, read by the RLS policies of `migrations/20261209000001_tenancy.up.sql`). RLS cross-tenant negatives: `crates/tenancy/tests/rls.rs` (PostgreSQL like the storage tests). |
| `crates/storage/src/field.rs` | Field encryption (XChaCha20-Poly1305, row/column/tenant-bound envelope) and tenant-scoped keyed lookup hashes (HMAC-SHA-256) with key rotation for the P5.05 mailbox metadata (`migrations/20261209000002_mailbox_metadata.up.sql`; roles `towhom_app` / `towhom_vault`). Tests: `crates/storage/tests/field.rs`, `crates/tenancy/tests/mailbox.rs`. Crypto crates: `chacha20poly1305`, `hmac`, `sha2`, `zeroize`, `getrandom` (MIT OR Apache-2.0). |
| `migrations/20261209000003_remaining_schema.up.sql` | Remaining §9.4 tables (P5.06): classification to consent/deletion, §9.4 index plan, append-only `audit_events` / `credit_ledger` / `consent_records` (`storage::APPEND_ONLY_TABLES`, harness lint), tenant list `tenancy::SCHEMA_TABLES`. Test: `crates/tenancy/tests/schema.rs`. |
| `crates/storage/src/audit.rs` | Audit writer (P5.15): append-only `audit_events` written in the caller's tenant transaction (codes and IDs only) and the audited operator path (role `towhom_operator`, `migrations/20261209000008_audit_operator.up.sql`). Test: `crates/storage/tests/audit.rs`. |
| `crates/auth/` | Product login (P5.07): `oidc` (system-browser OIDC relying party: PKCE S256, state, nonce, exact redirect, RFC 9207 `iss`, ID-token validation, step-up), `session` (one-time PKCE-bound codes, 10-min access + rotating refresh tokens with reuse revocation, step-up, session/device revocation; `migrations/20261209000004_auth_sessions.up.sql`). Tests: `crates/auth/tests/{oidc,sessions}.rs`. Signature crate: `ring` (Apache-2.0 AND ISC). |
| `crates/domain/tests/architecture.rs` | Architecture test: `domain`'s dependency closure (`cargo tree`) has no HTTP or database crate and no other workspace crate; the workspace holds exactly the crates and bins above. |

Commands (pinned toolchain on `PATH`: `eval "$(python3 infra/scripts/toolchain.py env)"`):
`cargo test --manifest-path backend/Cargo.toml --workspace` · one crate: `npm run verify:task -- backend/{crates,bin}/<name>/<test file>`
· `verify:batch` also runs `cargo fmt --check` and `cargo clippy -D warnings`. Critical-path crates have rule files
(see the table in [AGENTS.md](../AGENTS.md#critical-paths)).
