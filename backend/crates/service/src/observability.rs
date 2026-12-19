// SPDX-License-Identifier: AGPL-3.0-only
//! Observability wiring of the API process (P17.15; blueprint §18.3, §1.6; I-06, I-10, I-15;
//! docs/operations/observability.md).
//!
//! [`Observability`] is what the service layer records into and what the operator endpoints read:
//!
//! * **Metrics** — one [`Recorder`] (`domain::metrics`) per process. The service records the error producers
//!   (`towhom.errors` for 5xx answers, `towhom.db.lock_waits` for lock timeouts and deadlocks,
//!   `towhom.security.anomalies` for refused tokens and scopes: [`Observability::record_error`]), quota refusals
//!   per hashed tenant (`towhom.quota.exhausted`), AI requests and captured managed credits, webhook retries and
//!   dead letters, push gateway answers and product telemetry. The worker records sync, queue and decision metrics
//!   into its own recorder (`worker::metrics`).
//! * **Tenant hash** — [`TenantHasher`]: HMAC-SHA256 of the organization ID under the environment's tenant-hash key
//!   (`tenant_hash_key_ref` in `infra/observability/environments.json`), first 8 bytes. Two environments with
//!   different keys never produce correlatable hashes; a raw organization ID never becomes a label.
//! * **Cost kill switches** — a [`CostGuard`] with the operator's [`CostLimits`] (none configured = no automatic cap;
//!   the operator kill still works). [`GuardedLedger`] wraps the credit ledger of every AI lifecycle run, so every
//!   managed reservation is checked first ([`LedgerError::Halted`] → 403 `ai_unavailable`, nothing reserved or
//!   sent) and every capture is counted. BYOK requests never touch the ledger and are never halted.
//! * **Operator token** — the scrape and kill-switch endpoints compare a bearer token against the SHA-256 of the
//!   configured operator token in constant time. No operator token configured = the endpoints answer 404.
//! * **Product telemetry** — off unless the deployment collects it ([`ObservabilityConfig::telemetry`]); then an
//!   event passes `domain::telemetry::accept` with the member's own recorded consent (purpose
//!   [`TELEMETRY_CONSENT_PURPOSE`], default not asked) and is only counted.

use std::sync::{Arc, Mutex};

use ai_gateway::lifecycle::{CreditLedger, LedgerError, Reservation, Settlement};
use ai_gateway::provider::BoxFuture;
use domain::cost_guard::{CostGuard, CostLimits, Scope, Trip};
use domain::id::OrganizationId;
use domain::metrics::{Label, LabelValue, Metric, Recorder, TenantHash};
use domain::telemetry::Consent;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use storage::audit::{self, AuditEvent, AuditOutcome};
use tenancy::authz::Permission;
use zeroize::Zeroizing;

use crate::{Caller, Service, ServiceError, new_id, now_ms};

/// The `ai_unavailable` message of a managed request a cost kill switch refuses.
pub const HALTED_MESSAGE: &str = "Managed AI is paused for this organization or deployment";
/// Consent purpose (`consent_records.purpose`) of product telemetry. Default: not asked (nothing collected).
pub const TELEMETRY_CONSENT_PURPOSE: &str = "product_telemetry";
/// Version of the telemetry consent text recorded with each choice.
pub const TELEMETRY_CONSENT_VERSION: &str = "product-telemetry/1";
/// Audit action of opting in to product telemetry.
pub const AUDIT_TELEMETRY_GRANT: &str = "telemetry.consent.grant";
/// Audit action of declining product telemetry.
pub const AUDIT_TELEMETRY_WITHDRAW: &str = "telemetry.consent.withdraw";
/// Shortest accepted tenant-hash key and operator token, in bytes.
pub const MIN_SECRET_BYTES: usize = 32;
/// `Content-Type` of the operator scrape.
pub const OPENMETRICS_CONTENT_TYPE: &str =
    "application/openmetrics-text; version=1.0.0; charset=utf-8";
/// `operation` label of API request errors.
pub const API_OPERATION: &str = "api.request";

/// A refused observability configuration. Content-free.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ObservabilityError {
    /// The tenant-hash key is shorter than [`MIN_SECRET_BYTES`].
    WeakTenantKey,
    /// The operator token is shorter than [`MIN_SECRET_BYTES`].
    WeakOperatorToken,
    /// No randomness for a per-process tenant key.
    Randomness,
}

impl std::fmt::Display for ObservabilityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::WeakTenantKey => "tenant_hash_key_too_short",
            Self::WeakOperatorToken => "operator_token_too_short",
            Self::Randomness => "randomness",
        })
    }
}

impl std::error::Error for ObservabilityError {}

/// HMAC-SHA256 of organization IDs under the environment's tenant-hash key.
pub struct TenantHasher {
    key: ring::hmac::Key,
}

impl std::fmt::Debug for TenantHasher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TenantHasher")
    }
}

impl TenantHasher {
    /// A hasher under `key` (at least [`MIN_SECRET_BYTES`]).
    pub fn new(key: &[u8]) -> Result<Self, ObservabilityError> {
        if key.len() < MIN_SECRET_BYTES {
            return Err(ObservabilityError::WeakTenantKey);
        }
        Ok(Self {
            key: ring::hmac::Key::new(ring::hmac::HMAC_SHA256, key),
        })
    }

    /// A hasher under a fresh random key: hashes are stable within this process only (no key configured).
    pub fn random() -> Result<Self, ObservabilityError> {
        let mut key = Zeroizing::new([0u8; 32]);
        getrandom::fill(key.as_mut()).map_err(|_| ObservabilityError::Randomness)?;
        Self::new(key.as_ref())
    }

    /// The tenant label of `organization`: HMAC-SHA256 over its canonical UUID text, first 8 bytes.
    pub fn hash(&self, organization: OrganizationId) -> TenantHash {
        let tag = ring::hmac::sign(&self.key, organization.to_string().as_bytes());
        TenantHash::from_digest(tag.as_ref())
            .unwrap_or_else(|| unreachable!("HMAC-SHA256 is 32 bytes"))
    }
}

/// Process configuration of [`Observability`].
#[derive(Default)]
pub struct ObservabilityConfig {
    /// The environment's tenant-hash key; `None` = a random key per process.
    pub tenant_hash_key: Option<Zeroizing<Vec<u8>>>,
    /// The operator token; `None` = the operator endpoints answer 404.
    pub operator_token: Option<Zeroizing<String>>,
    /// Managed-AI cost limits; `None` = no automatic cap (operator kill only).
    pub cost_limits: Option<CostLimits>,
    /// The deployment collects opted-in product telemetry (production only, `environments.json`).
    pub telemetry: bool,
}

impl std::fmt::Debug for ObservabilityConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ObservabilityConfig")
            .field("tenant_hash_key", &self.tenant_hash_key.is_some())
            .field("operator_token", &self.operator_token.is_some())
            .field("cost_limits", &self.cost_limits)
            .field("telemetry", &self.telemetry)
            .finish()
    }
}

/// Parses `TOWHOM_AI_COST_LIMITS`: `deployment_per_hour=<n>,organization_per_hour=<n>,spike_factor=<n>,
/// spike_floor=<n>,baseline_hours=<n>`, every key once, in any order (credit units per clock hour; operator
/// configuration with no built-in amounts).
pub fn parse_cost_limits(value: &str) -> Result<CostLimits, String> {
    const VAR: &str = "TOWHOM_AI_COST_LIMITS";
    let bad = || {
        format!(
            "{VAR} must be deployment_per_hour=<n>,organization_per_hour=<n>,spike_factor=<n>,spike_floor=<n>,baseline_hours=<n>"
        )
    };
    let mut got: [Option<u64>; 5] = [None; 5];
    const KEYS: [&str; 5] = [
        "deployment_per_hour",
        "organization_per_hour",
        "spike_factor",
        "spike_floor",
        "baseline_hours",
    ];
    for part in value.split(',').map(str::trim).filter(|p| !p.is_empty()) {
        let (k, v) = part.split_once('=').ok_or_else(bad)?;
        let i = KEYS
            .iter()
            .position(|key| *key == k.trim())
            .ok_or_else(bad)?;
        if got[i].is_some() {
            return Err(bad());
        }
        got[i] = Some(v.trim().parse().map_err(|_| bad())?);
    }
    let [Some(d), Some(o), Some(f), Some(floor), Some(h)] = got else {
        return Err(bad());
    };
    let baseline_hours = u32::try_from(h)
        .ok()
        .filter(|h| *h <= 24 * 30)
        .ok_or_else(bad)?;
    Ok(CostLimits {
        deployment_per_hour: d,
        organization_per_hour: o,
        spike_factor: f,
        spike_floor: floor,
        baseline_hours,
    })
}

/// Reads the observability configuration of a process through `var` (empty values already filtered out):
///
/// | Variable | Meaning |
/// |---|---|
/// | `TOWHOM_TENANT_HASH_KEY_FILE` | secret file: the environment's tenant-hash key (`tenant_hash_key_ref`), at least 32 bytes after trimming; unset = a random key per process |
/// | `TOWHOM_OPERATOR_TOKEN_FILE` | secret file: the operator token of the `operator` endpoints, at least 32 characters; unset = those endpoints answer 404 |
/// | `TOWHOM_AI_COST_LIMITS` | managed-AI cost limits ([`parse_cost_limits`]); unset = operator kill only |
/// | `TOWHOM_TELEMETRY` | `none` (default) or `opt_in_aggregate` (production only, `environments.json`) |
///
/// `read` reads a secret file (it names the variable, never the content, in its error).
pub fn parse_config(
    var: impl Fn(&str) -> Option<String>,
    read: impl Fn(&str, &str) -> Result<String, String>,
) -> Result<ObservabilityConfig, String> {
    let tenant_hash_key = match var("TOWHOM_TENANT_HASH_KEY_FILE") {
        None => None,
        Some(path) => {
            let text = Zeroizing::new(read(&path, "TOWHOM_TENANT_HASH_KEY_FILE")?);
            let key = Zeroizing::new(text.trim().as_bytes().to_vec());
            if key.len() < MIN_SECRET_BYTES {
                return Err("TOWHOM_TENANT_HASH_KEY_FILE must hold at least 32 bytes".to_owned());
            }
            Some(key)
        }
    };
    let operator_token = match var("TOWHOM_OPERATOR_TOKEN_FILE") {
        None => None,
        Some(path) => {
            let text = Zeroizing::new(read(&path, "TOWHOM_OPERATOR_TOKEN_FILE")?);
            let token = Zeroizing::new(text.trim().to_owned());
            if token.len() < MIN_SECRET_BYTES || token.contains(char::is_whitespace) {
                return Err(
                    "TOWHOM_OPERATOR_TOKEN_FILE must hold one token of at least 32 characters"
                        .to_owned(),
                );
            }
            Some(token)
        }
    };
    let cost_limits = var("TOWHOM_AI_COST_LIMITS")
        .map(|v| parse_cost_limits(&v))
        .transpose()?;
    let telemetry = match var("TOWHOM_TELEMETRY").as_deref().map(str::trim) {
        None | Some("none") => false,
        Some("opt_in_aggregate") => true,
        Some(_) => return Err("TOWHOM_TELEMETRY must be none or opt_in_aggregate".to_owned()),
    };
    Ok(ObservabilityConfig {
        tenant_hash_key,
        operator_token,
        cost_limits,
        telemetry,
    })
}

/// Limits that never trip on their own: only the operator kill applies.
const NO_LIMITS: CostLimits = CostLimits {
    deployment_per_hour: u64::MAX,
    organization_per_hour: u64::MAX,
    spike_factor: u64::MAX,
    spike_floor: u64::MAX,
    baseline_hours: 0,
};

/// The observability state of one API process (module docs).
pub struct Observability {
    recorder: Arc<Recorder>,
    tenants: TenantHasher,
    cost: Mutex<CostGuard>,
    operator: Option<[u8; 32]>,
    telemetry: bool,
}

impl std::fmt::Debug for Observability {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Observability")
            .field("operator", &self.operator.is_some())
            .field("telemetry", &self.telemetry)
            .finish_non_exhaustive()
    }
}

fn digest(token: &[u8]) -> [u8; 32] {
    Sha256::digest(token).into()
}

impl Observability {
    /// From `config`.
    pub fn new(config: ObservabilityConfig) -> Result<Self, ObservabilityError> {
        let tenants = match &config.tenant_hash_key {
            Some(k) => TenantHasher::new(k)?,
            None => TenantHasher::random()?,
        };
        let operator = match &config.operator_token {
            Some(t) if t.len() < MIN_SECRET_BYTES => {
                return Err(ObservabilityError::WeakOperatorToken);
            }
            Some(t) => Some(digest(t.as_bytes())),
            None => None,
        };
        Ok(Self {
            recorder: Arc::new(Recorder::new()),
            tenants,
            cost: Mutex::new(CostGuard::new(config.cost_limits.unwrap_or(NO_LIMITS))),
            operator,
            telemetry: config.telemetry,
        })
    }

    /// Nothing configured: random tenant key, no operator, no limits, no telemetry.
    pub fn unconfigured() -> Result<Self, ObservabilityError> {
        Self::new(ObservabilityConfig::default())
    }

    /// The process's recorder.
    pub fn recorder(&self) -> &Arc<Recorder> {
        &self.recorder
    }

    /// The tenant label of `organization`.
    pub fn tenant(&self, organization: OrganizationId) -> TenantHash {
        self.tenants.hash(organization)
    }

    /// Whether the deployment collects opted-in product telemetry.
    pub fn telemetry_enabled(&self) -> bool {
        self.telemetry
    }

    /// The operator check: `Err(NotFound)` without an operator token configured, `Err(Unauthorized)` for a missing
    /// or wrong token (constant-time comparison of digests).
    pub fn authorize_operator(&self, token: Option<&str>) -> Result<(), ServiceError> {
        let Some(want) = &self.operator else {
            return Err(ServiceError::NotFound);
        };
        let got = digest(token.unwrap_or("").as_bytes());
        let diff = want
            .iter()
            .zip(got.iter())
            .fold(0u8, |d, (a, b)| d | (a ^ b));
        if token.is_some() && diff == 0 {
            Ok(())
        } else {
            Err(ServiceError::Unauthorized)
        }
    }

    fn code(c: &str) -> LabelValue {
        LabelValue::code(c)
    }

    /// Records one refused or failed API call: 5xx answers in `towhom.errors`, lock timeouts and deadlocks also in
    /// `towhom.db.lock_waits`, refused tokens and scopes in `towhom.security.anomalies`. Codes only.
    pub fn record_error(&self, error: &ServiceError) {
        let r = &self.recorder;
        match error {
            ServiceError::Internal(detail) => {
                r.add(
                    Metric::Errors,
                    &[
                        (Label::Operation, Self::code(API_OPERATION)),
                        (Label::Outcome, Self::code("internal")),
                    ],
                    1,
                );
                if *detail == DB_LOCK {
                    r.add(
                        Metric::DbLockWaits,
                        &[(Label::Operation, Self::code(API_OPERATION))],
                        1,
                    );
                }
            }
            ServiceError::Unavailable => r.add(
                Metric::Errors,
                &[
                    (Label::Operation, Self::code(API_OPERATION)),
                    (Label::Outcome, Self::code("unavailable")),
                ],
                1,
            ),
            ServiceError::Unauthorized => r.add(
                Metric::SecurityAnomalies,
                &[(Label::Operation, Self::code("auth.unauthorized"))],
                1,
            ),
            ServiceError::ScopeRequired => r.add(
                Metric::SecurityAnomalies,
                &[(Label::Operation, Self::code("auth.scope_denied"))],
                1,
            ),
            _ => {}
        }
    }

    /// A quota refusal of `organization`.
    pub fn record_quota_exhausted(&self, organization: OrganizationId) {
        self.recorder.add(
            Metric::QuotaExhausted,
            &[
                (Label::Operation, Self::code(API_OPERATION)),
                (Label::Tenant, LabelValue::Tenant(self.tenant(organization))),
            ],
            1,
        );
    }

    /// One AI request of `operation` (`ai.request`, `ai.search`) ended with `outcome` (an error code or `ok`).
    pub fn record_ai_request(&self, operation: &str, outcome: &str) {
        self.recorder.add(
            Metric::AiRequests,
            &[
                (Label::Operation, Self::code(operation)),
                (Label::Outcome, Self::code(outcome)),
            ],
            1,
        );
    }

    /// One AI request of `operation` ended with `result` (outcome `ok` or the contract error code).
    pub fn record_ai_result<T>(&self, operation: &str, result: &Result<T, ServiceError>) {
        let outcome = match result {
            Ok(_) => "ok",
            Err(e) => e.code().as_str(),
        };
        self.record_ai_request(operation, outcome);
    }

    /// Managed spend may proceed for `organization`.
    pub fn cost_check(&self, organization: &str) -> Result<(), Trip> {
        self.cost
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .check(organization)
    }

    /// Captured managed credits of `organization`: the cost guard's hour and `towhom.ai.credits`.
    pub fn record_capture(&self, organization: &str, units: u64) {
        if units == 0 {
            return;
        }
        let now = u64::try_from(now_ms()).unwrap_or(0);
        self.cost
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .record(organization, units, now);
        self.recorder.add(
            Metric::AiCredits,
            &[(Label::Operation, Self::code("ai.capture"))],
            units,
        );
    }

    /// Operator kill.
    pub fn kill(&self, scope: Scope) {
        self.cost
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .kill(scope);
    }

    /// Operator reset; `false` when nothing was tripped there.
    pub fn reset(&self, scope: &Scope) -> bool {
        self.cost
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .reset(scope)
    }

    /// Every tripped switch, deployment first.
    pub fn tripped(&self) -> Vec<Trip> {
        self.cost
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .tripped()
    }

    /// The OpenMetrics exposition: the kill-switch gauges brought up to date, then every series.
    pub fn export(&self) -> String {
        let cost = self
            .cost
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.recorder.update(|r| cost.export_to(r));
        drop(cost);
        self.recorder.export()
    }
}

/// The `ServiceError::Internal` detail of a lock timeout or deadlock (SQLSTATE 55P03, 40P01).
pub const DB_LOCK: &str = "db_lock";

/// The credit ledger of every AI lifecycle run: the cost kill switch is checked before each managed reservation and
/// each capture is recorded (module docs).
pub struct GuardedLedger {
    inner: Arc<dyn CreditLedger>,
    observability: Arc<Observability>,
}

impl GuardedLedger {
    /// `inner` guarded by `observability`'s cost guard.
    pub fn new(inner: Arc<dyn CreditLedger>, observability: Arc<Observability>) -> Self {
        Self {
            inner,
            observability,
        }
    }
}

impl CreditLedger for GuardedLedger {
    fn reserve<'a>(
        &'a self,
        organization: &'a str,
        key: &'a str,
        units: u64,
    ) -> BoxFuture<'a, Result<Reservation, LedgerError>> {
        Box::pin(async move {
            if self.observability.cost_check(organization).is_err() {
                return Err(LedgerError::Halted);
            }
            self.inner.reserve(organization, key, units).await
        })
    }

    fn settle<'a>(
        &'a self,
        reservation: &'a Reservation,
        used: u64,
    ) -> BoxFuture<'a, Result<Settlement, LedgerError>> {
        Box::pin(async move {
            let s = self.inner.settle(reservation, used).await?;
            self.observability
                .record_capture(&reservation.organization, s.captured);
            Ok(s)
        })
    }
}

/// The caller's product telemetry choice.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TelemetryChoice {
    /// The newest record opts in (none = off).
    pub opted_in: bool,
    /// [`TELEMETRY_CONSENT_VERSION`].
    pub version: &'static str,
}

async fn telemetry_consent(
    conn: &mut PgConnection,
    organization: OrganizationId,
    user: domain::id::UserId,
) -> Result<Consent, ServiceError> {
    let status: Option<String> = sqlx::query_scalar(
        "SELECT status FROM consent_records
          WHERE organization_id = $1::uuid AND user_id = $2::uuid AND purpose = $3
          ORDER BY recorded_at DESC, id DESC LIMIT 1",
    )
    .bind(organization.to_string())
    .bind(user.to_string())
    .bind(TELEMETRY_CONSENT_PURPOSE)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match status.as_deref() {
        Some("granted") => Consent::OptedIn,
        Some(_) => Consent::Declined,
        None => Consent::NotAsked,
    })
}

/// A telemetry field value as the API received it.
pub use domain::telemetry::TelemetryValue;

impl Service {
    /// Uses `observability` (the default is [`Observability::unconfigured`]).
    pub fn with_observability(mut self, observability: Arc<Observability>) -> Self {
        self.observability = observability;
        self
    }

    /// The process's observability state.
    pub fn observability(&self) -> &Arc<Observability> {
        &self.observability
    }

    /// The caller's own product telemetry choice (`GET /v1/telemetry/consent`): every member; default off.
    pub async fn telemetry_consent(
        &self,
        caller: &Caller,
    ) -> Result<TelemetryChoice, ServiceError> {
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let consent =
            telemetry_consent(&mut auth.tx, auth.context.organization, auth.context.user).await?;
        auth.tx.commit().await?;
        Ok(TelemetryChoice {
            opted_in: consent == Consent::OptedIn,
            version: TELEMETRY_CONSENT_VERSION,
        })
    }

    /// Records the caller's own product telemetry choice (`PUT /v1/telemetry/consent`): append-only consent record
    /// and one audit record in one transaction. An agent never records it.
    ///
    /// Idempotent per `idempotency_key` (P17 review r1): the record carries the key's SHA-256
    /// (`idempotency_digest`, unique per organization, user and purpose), so a retry of an earlier request (even
    /// one delayed past a newer choice) replays that request's choice without appending a record or an audit
    /// event: it never reverses a newer choice. The same key with the other choice is a conflict.
    pub async fn set_telemetry_consent(
        &self,
        caller: &Caller,
        opted_in: bool,
        idempotency_key: &str,
    ) -> Result<TelemetryChoice, ServiceError> {
        if crate::agents::current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        if idempotency_key.is_empty() || idempotency_key.len() > crate::actions::MAX_KEY_LEN {
            return Err(ServiceError::BadRequest("Idempotency-Key is required"));
        }
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        let user = auth.context.user;
        let id = new_id()?;
        let digest = Sha256::digest(idempotency_key.as_bytes()).to_vec();
        let status = if opted_in { "granted" } else { "withdrawn" };
        // A concurrent duplicate waits on the unique index and then finds the first attempt's record.
        let inserted = sqlx::query(
            "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status,
                                          idempotency_digest)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)
             ON CONFLICT (organization_id, user_id, purpose, idempotency_digest)
                WHERE idempotency_digest IS NOT NULL DO NOTHING",
        )
        .bind(id.to_string())
        .bind(organization.to_string())
        .bind(user.to_string())
        .bind(TELEMETRY_CONSENT_PURPOSE)
        .bind(TELEMETRY_CONSENT_VERSION)
        .bind(status)
        .bind(&digest)
        .execute(&mut *auth.tx)
        .await?
        .rows_affected();
        if inserted == 0 {
            // A retry: the key's record decides; the other choice under the same key is a conflict.
            let stored: Option<String> = sqlx::query_scalar(
                "SELECT status FROM consent_records
                  WHERE organization_id = $1::uuid AND user_id = $2::uuid AND purpose = $3
                    AND idempotency_digest = $4",
            )
            .bind(organization.to_string())
            .bind(user.to_string())
            .bind(TELEMETRY_CONSENT_PURPOSE)
            .bind(&digest)
            .fetch_optional(&mut *auth.tx)
            .await?;
            if stored.as_deref() != Some(status) {
                return Err(ServiceError::Conflict);
            }
            auth.tx.commit().await?;
            return Ok(TelemetryChoice {
                opted_in,
                version: TELEMETRY_CONSENT_VERSION,
            });
        }
        let event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(user),
            if opted_in {
                AUDIT_TELEMETRY_GRANT
            } else {
                AUDIT_TELEMETRY_WITHDRAW
            },
            AuditOutcome::Succeeded,
            now_ms(),
        );
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(|_| ServiceError::Internal("audit"))?;
        auth.tx.commit().await?;
        Ok(TelemetryChoice {
            opted_in,
            version: TELEMETRY_CONSENT_VERSION,
        })
    }

    /// One product telemetry event (`POST /v1/telemetry/events`): 404 where the deployment collects none; the
    /// member's own consent and the §1.6 allowlist (`domain::telemetry::accept`) decide; a refused event is counted
    /// by reason in `towhom.telemetry.rejected` and answered 400; an accepted one is only counted. Answers the
    /// accepted event code.
    pub async fn record_telemetry(
        &self,
        caller: &Caller,
        event: &str,
        fields: &[(&str, TelemetryValue)],
    ) -> Result<&'static str, ServiceError> {
        if crate::agents::current_agent().is_some() {
            return Err(ServiceError::ScopeRequired);
        }
        if !self.observability.telemetry_enabled() {
            return Err(ServiceError::NotFound);
        }
        let mut auth = self.begin(caller, Permission::OrganizationRead).await?;
        self.charge(&auth, None)?;
        let consent =
            telemetry_consent(&mut auth.tx, auth.context.organization, auth.context.user).await?;
        auth.tx.commit().await?;
        let r = self.observability.recorder();
        match domain::telemetry::accept(consent, event, fields) {
            Ok(accepted) => {
                let code = accepted.event().as_str();
                r.add(
                    Metric::TelemetryEvents,
                    &[(Label::Operation, LabelValue::code(code))],
                    1,
                );
                if accepted.event() == domain::telemetry::ProductEvent::SessionCrashed
                    && let Some((_, TelemetryValue::Text(surface))) = fields
                        .iter()
                        .find(|(k, _)| *k == domain::telemetry::TelemetryField::Surface.as_str())
                {
                    r.add(
                        Metric::ClientCrashes,
                        &[(Label::Surface, LabelValue::code(surface))],
                        1,
                    );
                }
                Ok(code)
            }
            Err(e) => {
                r.add(
                    Metric::TelemetryRejected,
                    &[(Label::Outcome, LabelValue::code(e.code()))],
                    1,
                );
                Err(ServiceError::BadRequest(
                    "The telemetry event is outside the allowlist or the user has not opted in",
                ))
            }
        }
    }
}
