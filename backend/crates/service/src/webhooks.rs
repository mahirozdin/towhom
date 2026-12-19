// SPDX-License-Identifier: AGPL-3.0-only
//! Webhooks: endpoint lifecycle, event outbox, signed delivery with retries, dead letter, log and replay (P14.05;
//! blueprint §13.4; ADR-0011, ADR-0007; I-06, I-09, I-11; docs/api/webhooks.md).
//!
//! **Endpoints** (`GET/POST /v1/webhooks`, `DELETE /v1/webhooks/{id}`, `POST …/rotate-secret`): the same
//! organization, authorization (`MailboxRead`, every role) and quota steps as every call. An endpoint belongs to the
//! caller's membership; an agent (scope `webhooks:manage`, plus `events:read` to receive anything) creates
//! endpoints bound to its grant and sees only those. Registering validates the request (1–15 known event types,
//! optional 1–50 readable accounts, `https` — `http` only where the operator allows it), then sends the validation
//! challenge through the transport, which runs the SSRF egress guard on the target (a refused target and a failed
//! challenge are both `400`, without saying why). Only then the endpoint is stored: URL field-encrypted
//! (`webhook_endpoints.url_enc`), the secret as a generation reference (`events::webhooks::secret_ref`), the secret
//! itself answered once. Rotation moves to the next generation and keeps the previous secret signing for
//! [`ROTATION_OVERLAP_S`]. Create, delete, rotate and replay are audited (never a URL or secret).
//!
//! **Events** ([`emit_event`]): written in the tenant transaction of the change (transactional outbox) with one
//! pending delivery per enabled, verified endpoint whose event types (and account list) match — or not at all when
//! the organization has no enabled endpoint and no live `events:read` grant (P14.22); [`Service::prune_webhook_history`]
//! deletes events and finished deliveries after the 30-day replay window. Wired: `grant.revoked`
//! (P14.02 revoke), `approval.requested` and `approval.decided` (P14.03).
//!
//! **Delivery** ([`Service::deliver_due_webhooks`]): `towhom_webhook_claim` leases due deliveries across tenants;
//! each is then handled in its organization's tenant transaction. Right before the POST the scope is re-checked:
//! endpoint enabled, member and user active, the creating agent grant live with `events:read` and listing the
//! event's account, the member still holding a live grant on the account, the endpoint's own account list and
//! event types, an account-less event's member. A refusal marks the delivery `skipped` (`scope_revoked`), never
//! retried. The POST carries the envelope, `ToWhom-Signature` (current and, during an overlap, previous secret),
//! `ToWhom-Event-Id` and `ToWhom-Delivery-Id`; no transaction is held during it. `2xx` → `delivered`; anything else
//! → `failed` with a jittered retry, `dead` after [`MAX_ATTEMPTS`]. A lease that expires (worker died) is claimed
//! again: at-least-once, consumers dedupe by event ID. One delivery's error (a corrupt endpoint row, a database
//! error in its transaction) is recorded on that row and the batch goes on (P14.17): an unreadable row is `dead`
//! (`unreadable_webhook`), any other error `failed` (`internal_error`) with the same retry schedule.

use domain::metrics::{Label, LabelValue, Metric};
use std::sync::Arc;

use domain::id::{MailboxAccountId, MembershipId, OrganizationId, Uuid};
use events::webhooks::{
    self, DELIVERY_ID_HEADER, EVENT_ID_HEADER, Envelope, MAX_ATTEMPTS, ROTATION_OVERLAP_S,
    SIGNATURE_HEADER, WebhookKeyring, WebhookRequest, WebhookTransport,
};
use serde_json::{Value, json};
use storage::audit::{self, AuditActor, AuditEvent, AuditOutcome};
use storage::field::FieldContext;
use tenancy::authz::Permission;
use zeroize::Zeroizing;

use crate::agents::current_agent;
use crate::{Caller, READ_SCOPES, Service, ServiceError, has_grant, new_id, now_ms, now_s};

/// Longest endpoint URL.
pub const MAX_URL: usize = 2048;
/// Most accounts one endpoint may be limited to.
pub const MAX_ACCOUNTS: usize = 50;
/// Most endpoints and deliveries one list answer carries.
pub const MAX_LISTED: i64 = 100;
/// Lease of one claimed delivery (seconds): longer than the transport deadline.
pub const LEASE_S: i32 = 120;
/// Scope an agent needs to receive events.
pub const EVENTS_SCOPE: &str = "events:read";

const URL_COLUMN: &str = "webhook_endpoints.url_enc";

/// Webhook delivery of this process.
pub struct WebhookConfig {
    /// Derives endpoint secrets from the operator's webhook root key.
    pub keyring: WebhookKeyring,
    /// The POST transport (production: `webhook_http::GuardedWebhookTransport` through the SSRF egress guard).
    pub transport: Box<dyn WebhookTransport>,
    /// Whether plain `http` endpoints are accepted (self-hosted operator opt-in; the official cloud never).
    pub allow_http: bool,
}

impl std::fmt::Debug for WebhookConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebhookConfig")
            .field("allow_http", &self.allow_http)
            .finish_non_exhaustive()
    }
}

/// An endpoint to register.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewWebhook {
    /// The endpoint URL.
    pub url: String,
    /// Event types (1–15, each once, each known).
    pub event_types: Vec<String>,
    /// Optional account limit (1–50, each once, each readable).
    pub accounts: Option<Vec<MailboxAccountId>>,
}

/// One endpoint as listed to its owner (never the secret).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WebhookView {
    /// The endpoint.
    pub id: Uuid,
    /// Its URL (decrypted for the owner).
    pub url: String,
    /// Its event types.
    pub event_types: Vec<String>,
    /// Its account limit.
    pub accounts: Option<Vec<MailboxAccountId>>,
    /// Whether deliveries are made.
    pub enabled: bool,
    /// The agent grant that created it.
    pub agent_grant: Option<Uuid>,
    /// Challenge passed (Unix ms).
    pub verified_at_ms: Option<i64>,
    /// Last rotation (Unix ms).
    pub secret_rotated_at_ms: Option<i64>,
    /// End of the previous secret's overlap (Unix ms).
    pub previous_secret_expires_at_ms: Option<i64>,
    /// Creation (Unix ms).
    pub created_at_ms: i64,
    /// Row revision.
    pub revision: i64,
}

/// An endpoint and its secret, answered once.
#[derive(Debug)]
pub struct WebhookWithSecret {
    /// The endpoint.
    pub webhook: WebhookView,
    /// The displayed secret `whsec_…`.
    pub secret: Zeroizing<String>,
}

/// One delivery of the log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeliveryView {
    /// The delivery.
    pub id: Uuid,
    /// The event.
    pub event: Uuid,
    /// The event type (empty when the event is gone).
    pub event_type: String,
    /// `pending`, `delivering`, `delivered`, `failed`, `dead` or `skipped`.
    pub status: String,
    /// Attempts made.
    pub attempt: i32,
    /// Last HTTP status.
    pub last_status_code: Option<i32>,
    /// Next attempt (Unix ms) of a pending or failed delivery.
    pub next_attempt_at_ms: Option<i64>,
    /// Success time (Unix ms).
    pub delivered_at_ms: Option<i64>,
    /// Machine code of the last failure.
    pub error_code: Option<String>,
    /// Creation (Unix ms).
    pub created_at_ms: i64,
    /// Last change (Unix ms).
    pub updated_at_ms: i64,
}

/// What one delivery run did.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DeliveryReport {
    /// Answered `2xx`.
    pub delivered: usize,
    /// Failed, retried later.
    pub failed: usize,
    /// Failed for the last time.
    pub dead: usize,
    /// Refused by the scope re-check.
    pub skipped: usize,
}

type EndpointRow = (
    String,
    Vec<u8>,
    Value,
    bool,
    Option<String>,
    Option<f64>,
    Option<f64>,
    Option<f64>,
    f64,
    i64,
);

macro_rules! endpoint_columns {
    () => {
        "id::text, url_enc, filters, enabled, agent_grant_id::text,
         extract(epoch FROM verified_at)::float8 * 1000, extract(epoch FROM secret_rotated_at)::float8 * 1000,
         CASE WHEN previous_secret_expires_at > now()
              THEN extract(epoch FROM previous_secret_expires_at)::float8 * 1000 END,
         extract(epoch FROM created_at)::float8 * 1000, revision"
    };
}

type DeliveryRow = (
    String,
    String,
    Option<String>,
    String,
    i32,
    Option<i32>,
    Option<f64>,
    Option<f64>,
    Option<String>,
    f64,
    f64,
);

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

/// Error code of an endpoint or event row that cannot be read (a corrupt field, an unparsable ID).
const UNREADABLE: &str = "unreadable_webhook";

fn bad_row() -> ServiceError {
    ServiceError::Internal(UNREADABLE)
}

fn strings(v: Option<&Value>) -> Option<Vec<String>> {
    v?.as_array()?
        .iter()
        .map(|x| x.as_str().map(str::to_owned))
        .collect()
}

fn validate(new: &NewWebhook, allow_http: bool) -> Result<(), ServiceError> {
    let bad = ServiceError::BadRequest;
    if new.url.is_empty() || new.url.len() > MAX_URL {
        return Err(bad("url must be 1-2048 characters"));
    }
    let scheme_ok = url::Url::parse(new.url.trim())
        .is_ok_and(|u| u.scheme() == "https" || (allow_http && u.scheme() == "http"));
    if !scheme_ok {
        return Err(bad("url must be an https URL"));
    }
    if new.event_types.is_empty() || new.event_types.len() > webhooks::EVENT_TYPES.len() {
        return Err(bad("event_types must list 1-15 event types"));
    }
    for (i, t) in new.event_types.iter().enumerate() {
        if !webhooks::is_event_type(t) {
            return Err(bad("event_types holds an unknown event type"));
        }
        if new.event_types[..i].contains(t) {
            return Err(bad("event_types lists an event type twice"));
        }
    }
    if let Some(accounts) = &new.accounts {
        if accounts.is_empty() || accounts.len() > MAX_ACCOUNTS {
            return Err(bad("account_ids must list 1-50 accounts"));
        }
        for (i, a) in accounts.iter().enumerate() {
            if accounts[..i].contains(a) {
                return Err(bad("account_ids lists an account twice"));
            }
        }
    }
    Ok(())
}

fn actor(caller: &Caller) -> AuditActor {
    crate::agents::audit_actor(caller.user)
}

/// SQL condition on a `webhook_endpoints` row (`$2` = membership, `$3` = agent grant or NULL): the caller's own
/// endpoints; for an agent only the ones its grant created.
macro_rules! own {
    () => {
        " AND deleted_at IS NULL AND membership_id = $2::uuid AND ($3::uuid IS NULL OR agent_grant_id = $3::uuid)"
    };
}

/// Writes one webhook event in the caller's tenant transaction and queues a delivery for every enabled, verified
/// endpoint of the organization subscribed to `event_type` (and, for an account event, not limited to other
/// accounts; for an account-less event with `membership`, only that member's endpoints). Access is re-checked at
/// delivery. `data` is metadata only (IDs, revisions, codes, flags, times; I-06). `None`: the organization has no
/// enabled endpoint and no live `events:read` grant, so nothing was written (P14.22).
pub(crate) async fn emit_event(
    conn: &mut sqlx::PgConnection,
    organization: OrganizationId,
    account: Option<MailboxAccountId>,
    membership: Option<MembershipId>,
    event_type: &'static str,
    data: Value,
) -> Result<Option<Uuid>, ServiceError> {
    debug_assert!(webhooks::is_event_type(event_type));
    let data = data.to_string();
    storage::webhook_outbox::emit(
        conn,
        &storage::webhook_outbox::NewWebhookEvent {
            organization,
            account,
            membership,
            event_type,
            data: &data,
        },
    )
    .await
    .map_err(outbox_err)
}

pub(crate) fn outbox_err(e: storage::webhook_outbox::OutboxError) -> ServiceError {
    match e {
        storage::webhook_outbox::OutboxError::Database(e) => ServiceError::from(e),
        storage::webhook_outbox::OutboxError::Invalid => ServiceError::Internal("webhook_event"),
    }
}

/// Writes one webhook event whose `data` is built with [`storage::webhook_outbox::WebhookData`] (content-free) in
/// the caller's tenant transaction; see [`emit_event`].
pub(crate) async fn emit_data(
    conn: &mut sqlx::PgConnection,
    organization: OrganizationId,
    account: Option<MailboxAccountId>,
    membership: Option<MembershipId>,
    event_type: &'static str,
    data: &storage::webhook_outbox::WebhookData,
) -> Result<Option<Uuid>, ServiceError> {
    storage::webhook_outbox::emit_data(conn, organization, account, membership, event_type, data)
        .await
        .map_err(outbox_err)
}

impl Service {
    /// The webhook retention job (P14.22): deletes, across tenants, up to `limit` finished deliveries and events
    /// older than the replay window ([`storage::webhook_outbox::RETENTION_DAYS`]); see
    /// [`storage::webhook_outbox::prune`]. Needs no webhook configuration: replay-only events age out too.
    pub async fn prune_webhook_history(
        &self,
        limit: i32,
    ) -> Result<storage::webhook_outbox::PruneReport, ServiceError> {
        Ok(storage::webhook_outbox::prune(
            &self.pool,
            limit.clamp(1, storage::webhook_outbox::MAX_PRUNE_BATCH),
        )
        .await?)
    }

    /// Configures webhook delivery.
    pub fn with_webhooks(mut self, config: WebhookConfig) -> Self {
        self.webhooks = Some(Arc::new(config));
        self
    }

    fn webhooks_config(&self) -> Result<Arc<WebhookConfig>, ServiceError> {
        self.webhooks.clone().ok_or(ServiceError::Unavailable)
    }

    fn webhook_view(
        &self,
        organization: OrganizationId,
        row: EndpointRow,
    ) -> Result<WebhookView, ServiceError> {
        let (id, url_enc, filters, enabled, agent, verified, rotated, previous, created, revision) =
            row;
        let id: Uuid = id.parse().map_err(|_| bad_row())?;
        let keys = self.accounts_config()?.keyring(organization)?;
        let url = keys
            .decrypt(&FieldContext::new(URL_COLUMN, id), &url_enc)
            .map_err(|_| bad_row())?;
        let url = String::from_utf8(url.to_vec()).map_err(|_| bad_row())?;
        let accounts = match strings(filters.get("account_ids")) {
            Some(ids) => Some(
                ids.iter()
                    .map(|a| a.parse().map_err(|_| bad_row()))
                    .collect::<Result<Vec<MailboxAccountId>, _>>()?,
            ),
            None => None,
        };
        Ok(WebhookView {
            id,
            url,
            event_types: strings(filters.get("event_types")).unwrap_or_default(),
            accounts,
            enabled,
            agent_grant: agent
                .map(|g| g.parse().map_err(|_| bad_row()))
                .transpose()?,
            verified_at_ms: verified.map(|v| v as i64),
            secret_rotated_at_ms: rotated.map(|v| v as i64),
            previous_secret_expires_at_ms: previous.map(|v| v as i64),
            created_at_ms: created as i64,
            revision,
        })
    }

    /// `POST /v1/webhooks` with `Idempotency-Key: key`: validates, challenges and registers an endpoint of the
    /// caller's membership; answers its secret once.
    pub async fn create_webhook(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        new: &NewWebhook,
    ) -> Result<WebhookWithSecret, ServiceError> {
        crate::actions::validate_key(key)?;
        let config = self.webhooks_config()?;
        let agent = current_agent();
        if agent
            .as_ref()
            .is_some_and(|a| !a.scopes.iter().any(|s| s == EVENTS_SCOPE))
        {
            return Err(ServiceError::ScopeRequired);
        }
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        validate(new, config.allow_http)?;
        let membership = auth.context.membership;
        let organization = auth.context.organization;
        for account in new.accounts.iter().flatten() {
            if !has_grant(&mut auth.tx, *account, membership, READ_SCOPES).await? {
                return Err(ServiceError::NotFound);
            }
        }
        let repeated: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM webhook_endpoints WHERE membership_id = $1::uuid AND idempotency_key = $2)",
        )
        .bind(membership.to_string())
        .bind(key)
        .fetch_one(&mut *auth.tx)
        .await?;
        if repeated {
            return Err(ServiceError::Conflict);
        }
        let keys = self.accounts_config()?.keyring(organization)?;
        drop(auth);

        // The validation challenge, outside any transaction; the transport runs the SSRF guard on the target.
        let id = new_id()?;
        let secret = config.keyring.secret(organization, id, 1);
        let challenge =
            webhooks::new_challenge().map_err(|_| ServiceError::Internal("randomness"))?;
        let body = webhooks::challenge_body(&challenge);
        let request = WebhookRequest {
            url: new.url.trim(),
            headers: vec![(
                SIGNATURE_HEADER,
                webhooks::signature_header(&[&secret], now_s(), &body),
            )],
            body: &body,
        };
        match config.transport.post(&request).await {
            Ok(r)
                if (200..300).contains(&r.status)
                    && webhooks::challenge_answered(&r.body, &challenge) => {}
            Err(webhooks::TransportError::Refused) => {
                return Err(ServiceError::BadRequest(
                    "url is not an allowed webhook target",
                ));
            }
            _ => {
                return Err(ServiceError::BadRequest(
                    "the endpoint did not answer the validation challenge",
                ));
            }
        }

        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        if auth.context.membership != membership || auth.context.organization != organization {
            return Err(ServiceError::NotFound);
        }
        for account in new.accounts.iter().flatten() {
            if !has_grant(&mut auth.tx, *account, membership, READ_SCOPES).await? {
                return Err(ServiceError::NotFound);
            }
        }
        let url_enc = keys
            .encrypt(
                &FieldContext::new(URL_COLUMN, id),
                new.url.trim().as_bytes(),
            )
            .map_err(|_| ServiceError::Internal("field_encrypt"))?;
        let mut filters = json!({"event_types": new.event_types});
        if let Some(accounts) = &new.accounts {
            filters["account_ids"] =
                json!(accounts.iter().map(ToString::to_string).collect::<Vec<_>>());
        }
        let row: Result<EndpointRow, sqlx::Error> = sqlx::query_as(concat!(
            "INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref, filters,
                                            agent_grant_id, idempotency_key, verified_at)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid, $8, now())
             RETURNING ",
            endpoint_columns!()
        ))
        .bind(id.to_string())
        .bind(organization.to_string())
        .bind(membership.to_string())
        .bind(url_enc)
        .bind(webhooks::secret_ref(1))
        .bind(&filters)
        .bind(agent.as_ref().map(|a| a.grant.to_string()))
        .bind(key)
        .fetch_one(&mut *auth.tx)
        .await;
        let row = match row {
            Ok(r) => r,
            Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                return Err(ServiceError::Conflict);
            }
            Err(e) => return Err(e.into()),
        };
        let webhook = self.webhook_view(organization, row)?;
        let mut event = AuditEvent::new(
            organization,
            actor(caller),
            "webhook.create",
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("webhook_endpoint", id));
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        auth.tx.commit().await?;
        Ok(WebhookWithSecret {
            webhook,
            secret: secret.expose(),
        })
    }

    /// `GET /v1/webhooks`: the caller's endpoints, newest first (an agent: the ones it created).
    pub async fn list_webhooks(&self, caller: &Caller) -> Result<Vec<WebhookView>, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let rows: Vec<EndpointRow> = sqlx::query_as(concat!(
            "SELECT ",
            endpoint_columns!(),
            " FROM webhook_endpoints WHERE organization_id = $1::uuid",
            own!(),
            " ORDER BY created_at DESC, id DESC LIMIT $4"
        ))
        .bind(auth.context.organization.to_string())
        .bind(auth.context.membership.to_string())
        .bind(current_agent().map(|a| a.grant.to_string()))
        .bind(MAX_LISTED)
        .fetch_all(&mut *auth.tx)
        .await?;
        let organization = auth.context.organization;
        rows.into_iter()
            .map(|r| self.webhook_view(organization, r))
            .collect()
    }

    /// `DELETE /v1/webhooks/{id}`: deletes one of the caller's endpoints and its log.
    pub async fn delete_webhook(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        webhook: Uuid,
    ) -> Result<WebhookView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let row: Option<EndpointRow> = sqlx::query_as(concat!(
            "DELETE FROM webhook_endpoints WHERE id = $1::uuid",
            own!(),
            " RETURNING ",
            endpoint_columns!()
        ))
        .bind(webhook.to_string())
        .bind(auth.context.membership.to_string())
        .bind(current_agent().map(|a| a.grant.to_string()))
        .fetch_optional(&mut *auth.tx)
        .await?;
        let organization = auth.context.organization;
        let view = self.webhook_view(organization, row.ok_or(ServiceError::NotFound)?)?;
        self.audit_webhook(&mut auth, caller, "webhook.delete", webhook, request_id)
            .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `POST /v1/webhooks/{id}/rotate-secret`: the next secret generation, answered once; the previous one keeps
    /// signing for [`ROTATION_OVERLAP_S`].
    pub async fn rotate_webhook_secret(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        webhook: Uuid,
    ) -> Result<WebhookWithSecret, ServiceError> {
        crate::actions::validate_key(key)?;
        let config = self.webhooks_config()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let current: Option<String> = sqlx::query_scalar(concat!(
            "SELECT secret_ref FROM webhook_endpoints WHERE id = $1::uuid",
            own!(),
            " FOR UPDATE"
        ))
        .bind(webhook.to_string())
        .bind(auth.context.membership.to_string())
        .bind(current_agent().map(|a| a.grant.to_string()))
        .fetch_optional(&mut *auth.tx)
        .await?;
        let current = current.ok_or(ServiceError::NotFound)?;
        // A reference that derives no secret (none of ours) has nothing worth an overlap.
        let (next, previous) = match webhooks::parse_secret_ref(&current) {
            Some(n) => (
                n.checked_add(1).ok_or(ServiceError::Conflict)?,
                Some(current),
            ),
            None => (1, None),
        };
        let row: EndpointRow = sqlx::query_as(concat!(
            "UPDATE webhook_endpoints
                SET secret_ref = $2, previous_secret_ref = $3,
                    previous_secret_expires_at = CASE WHEN $3::text IS NULL THEN NULL
                                                      ELSE now() + make_interval(secs => $4::float8) END,
                    secret_rotated_at = now()
              WHERE id = $1::uuid
              RETURNING ",
            endpoint_columns!()
        ))
        .bind(webhook.to_string())
        .bind(webhooks::secret_ref(next))
        .bind(previous)
        .bind(ROTATION_OVERLAP_S as f64)
        .fetch_one(&mut *auth.tx)
        .await?;
        let organization = auth.context.organization;
        let view = self.webhook_view(organization, row)?;
        self.audit_webhook(
            &mut auth,
            caller,
            "webhook.rotate_secret",
            webhook,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(WebhookWithSecret {
            webhook: view,
            secret: config.keyring.secret(organization, webhook, next).expose(),
        })
    }

    /// `GET /v1/webhooks/{id}/deliveries`: the newest deliveries of one of the caller's endpoints.
    pub async fn list_webhook_deliveries(
        &self,
        caller: &Caller,
        webhook: Uuid,
    ) -> Result<Vec<DeliveryView>, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let own: bool = sqlx::query_scalar(concat!(
            "SELECT EXISTS (SELECT 1 FROM webhook_endpoints WHERE id = $1::uuid",
            own!(),
            ")"
        ))
        .bind(webhook.to_string())
        .bind(auth.context.membership.to_string())
        .bind(current_agent().map(|a| a.grant.to_string()))
        .fetch_one(&mut *auth.tx)
        .await?;
        if !own {
            return Err(ServiceError::NotFound);
        }
        let rows: Vec<DeliveryRow> = sqlx::query_as(
            "SELECT d.id::text, d.event_id::text, ev.event_type, d.status, d.attempt, d.last_status_code,
                    CASE WHEN d.status IN ('pending', 'failed')
                         THEN extract(epoch FROM d.next_run_at)::float8 * 1000 END,
                    extract(epoch FROM d.delivered_at)::float8 * 1000, d.redacted_error,
                    extract(epoch FROM d.created_at)::float8 * 1000, extract(epoch FROM d.updated_at)::float8 * 1000
               FROM webhook_deliveries d LEFT JOIN webhook_events ev ON ev.id = d.event_id
              WHERE d.endpoint_id = $1::uuid
              ORDER BY d.created_at DESC, d.id DESC LIMIT $2",
        )
        .bind(webhook.to_string())
        .bind(MAX_LISTED)
        .fetch_all(&mut *auth.tx)
        .await?;
        rows.into_iter().map(delivery_view).collect()
    }

    /// `POST /v1/webhooks/{id}/deliveries/{delivery}/replay`: queues a finished delivery again at once with fresh
    /// attempts (same event ID). Pending or in flight → `409`.
    pub async fn replay_webhook_delivery(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        webhook: Uuid,
        delivery: Uuid,
    ) -> Result<DeliveryView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let status: Option<String> = sqlx::query_scalar(concat!(
            "SELECT d.status FROM webhook_deliveries d
              WHERE d.id = $4::uuid AND d.endpoint_id = $1::uuid
                AND EXISTS (SELECT 1 FROM webhook_endpoints WHERE id = $1::uuid",
            own!(),
            ") FOR UPDATE OF d"
        ))
        .bind(webhook.to_string())
        .bind(auth.context.membership.to_string())
        .bind(current_agent().map(|a| a.grant.to_string()))
        .bind(delivery.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        match status.as_deref() {
            None => return Err(ServiceError::NotFound),
            Some("delivered" | "dead" | "skipped") => {}
            Some(_) => return Err(ServiceError::Conflict),
        }
        let row: DeliveryRow = sqlx::query_as(
            "WITH replayed AS (
                 UPDATE webhook_deliveries
                    SET status = 'pending', attempt = 0, next_run_at = now(), redacted_error = NULL,
                        last_status_code = NULL, delivered_at = NULL
                  WHERE id = $1::uuid
                  RETURNING *)
             SELECT d.id::text, d.event_id::text, ev.event_type, d.status, d.attempt, d.last_status_code,
                    extract(epoch FROM d.next_run_at)::float8 * 1000,
                    extract(epoch FROM d.delivered_at)::float8 * 1000, d.redacted_error,
                    extract(epoch FROM d.created_at)::float8 * 1000, extract(epoch FROM d.updated_at)::float8 * 1000
               FROM replayed d LEFT JOIN webhook_events ev ON ev.id = d.event_id",
        )
        .bind(delivery.to_string())
        .fetch_one(&mut *auth.tx)
        .await?;
        self.audit_webhook(&mut auth, caller, "webhook.replay", webhook, request_id)
            .await?;
        auth.tx.commit().await?;
        delivery_view(row)
    }

    async fn audit_webhook(
        &self,
        auth: &mut tenancy::authz::Authorized,
        caller: &Caller,
        action: &'static str,
        webhook: Uuid,
        request_id: Option<&str>,
    ) -> Result<(), ServiceError> {
        let mut event = AuditEvent::new(
            auth.context.organization,
            actor(caller),
            action,
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("webhook_endpoint", webhook));
        event.request_id = request_id;
        audit::record(&mut auth.tx, &event)
            .await
            .map_err(audit_err)?;
        Ok(())
    }

    /// Claims up to `limit` due deliveries across tenants and delivers each (system call of the delivery worker).
    /// `Unavailable` without webhook delivery configured.
    pub async fn deliver_due_webhooks(&self, limit: i32) -> Result<DeliveryReport, ServiceError> {
        let config = self.webhooks_config()?;
        let claimed: Vec<(String, String, i32)> = sqlx::query_as(
            "SELECT delivery_id::text, organization_id::text, attempt
               FROM towhom_webhook_claim($1, $2, now())",
        )
        .bind(limit.clamp(1, 1000))
        .bind(LEASE_S)
        .fetch_all(&self.pool)
        .await?;
        let mut report = DeliveryReport::default();
        for (delivery, organization, attempt) in claimed {
            // An unreadable claim cannot be fenced; its lease expires and it is claimed again.
            let (Ok(delivery), Ok(organization)) = (delivery.parse(), organization.parse()) else {
                continue;
            };
            let outcome = match self
                .deliver_one(&config, organization, delivery, attempt)
                .await
            {
                Ok(outcome) => outcome,
                // One row's failure never aborts the batch: it is recorded on that row and the next goes on.
                Err(e) => {
                    self.record_error(organization, delivery, attempt, &e)
                        .await?
                }
            };
            // P17.15: retries and dead letters (`towhom.webhook.retries`, `towhom.webhook.dead_letters`).
            let recorder = self.observability.recorder();
            match outcome {
                Outcome::Failed => recorder.add(
                    Metric::WebhookRetries,
                    &[(Label::Outcome, LabelValue::code("failed"))],
                    1,
                ),
                Outcome::Dead => recorder.add(Metric::WebhookDeadLetters, &[], 1),
                Outcome::Delivered if attempt > 1 => recorder.add(
                    Metric::WebhookRetries,
                    &[(Label::Outcome, LabelValue::code("delivered"))],
                    1,
                ),
                _ => {}
            }
            match outcome {
                Outcome::Delivered => report.delivered += 1,
                Outcome::Failed => report.failed += 1,
                Outcome::Dead => report.dead += 1,
                Outcome::Skipped => report.skipped += 1,
                Outcome::Stale => {}
            }
        }
        Ok(report)
    }

    /// Records a `deliver_one` error on its row (fenced by the claimed attempt): an unreadable endpoint or event
    /// row is `dead` at once (`unreadable_webhook`, retrying cannot help); any other error is `failed`
    /// (`internal_error`) with the usual jittered retry, `dead` after [`MAX_ATTEMPTS`]. Only an error recording it
    /// (database unavailable) ends the run.
    async fn record_error(
        &self,
        organization: OrganizationId,
        delivery: Uuid,
        attempt: i32,
        error: &ServiceError,
    ) -> Result<Outcome, ServiceError> {
        let unreadable = matches!(error, ServiceError::Internal(c) if *c == UNREADABLE);
        let how = if unreadable {
            Finish::Dead(UNREADABLE, None)
        } else {
            let mut j = [0u8; 4];
            getrandom::fill(&mut j).map_err(|_| ServiceError::Internal("randomness"))?;
            match webhooks::retry_delay_s(attempt, u32::from_be_bytes(j)) {
                Some(delay) => Finish::Failed("internal_error", None, delay),
                None => Finish::Dead("internal_error", None),
            }
        };
        let outcome = match how {
            Finish::Failed(..) => Outcome::Failed,
            _ => Outcome::Dead,
        };
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        let recorded = finish(&mut tx, delivery, attempt, how).await?;
        tx.commit().await?;
        Ok(if recorded { outcome } else { Outcome::Stale })
    }

    async fn deliver_one(
        &self,
        config: &WebhookConfig,
        organization: OrganizationId,
        delivery: Uuid,
        attempt: i32,
    ) -> Result<Outcome, ServiceError> {
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        let row = sqlx::query(
            "SELECT e.id::text, e.membership_id::text, e.url_enc, e.secret_ref, e.previous_secret_ref,
                    coalesce(e.previous_secret_expires_at > now(), false), e.enabled AND e.deleted_at IS NULL,
                    e.filters, e.agent_grant_id::text, ev.id::text, ev.event_type, ev.mailbox_account_id::text,
                    ev.membership_id::text, ev.sequence, ev.data,
                    to_char(ev.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')
               FROM webhook_deliveries d
               JOIN webhook_endpoints e ON e.organization_id = d.organization_id AND e.id = d.endpoint_id
               LEFT JOIN webhook_events ev ON ev.organization_id = d.organization_id AND ev.id = d.event_id
              WHERE d.id = $1::uuid AND d.status = 'delivering' AND d.attempt = $2",
        )
        .bind(delivery.to_string())
        .bind(attempt)
        .fetch_optional(&mut *tx)
        .await?;
        let row = row.as_ref().map(ClaimRow::read).transpose()?;
        let Some(row) = row else {
            return Ok(Outcome::Stale);
        };
        if let Some(reason) = scope_refusal(&mut tx, &row).await? {
            finish(&mut tx, delivery, attempt, Finish::Skipped(reason)).await?;
            tx.commit().await?;
            return Ok(Outcome::Skipped);
        }
        if attempt > MAX_ATTEMPTS {
            finish(
                &mut tx,
                delivery,
                attempt,
                Finish::Dead("attempts_exhausted", None),
            )
            .await?;
            tx.commit().await?;
            return Ok(Outcome::Dead);
        }
        let endpoint: Uuid = row.endpoint.parse().map_err(|_| bad_row())?;
        let Some(generation) = webhooks::parse_secret_ref(&row.secret_ref) else {
            finish(
                &mut tx,
                delivery,
                attempt,
                Finish::Dead("secret_unavailable", None),
            )
            .await?;
            tx.commit().await?;
            return Ok(Outcome::Dead);
        };
        let keys = self.accounts_config()?.keyring(organization)?;
        let url = keys
            .decrypt(&FieldContext::new(URL_COLUMN, endpoint), &row.url_enc)
            .map_err(|_| bad_row())?;
        let url = Zeroizing::new(String::from_utf8(url.to_vec()).map_err(|_| bad_row())?);
        let current = config.keyring.secret(organization, endpoint, generation);
        let previous = row
            .previous_secret_ref
            .as_deref()
            .filter(|_| row.previous_live)
            .and_then(webhooks::parse_secret_ref)
            .map(|g| config.keyring.secret(organization, endpoint, g));
        let event: Uuid = row
            .event
            .as_deref()
            .unwrap_or_default()
            .parse()
            .map_err(|_| bad_row())?;
        let body = webhooks::envelope(&Envelope {
            id: event,
            event_type: row.event_type.as_deref().unwrap_or_default(),
            occurred_at: row.occurred_at.as_deref().unwrap_or_default(),
            account_id: row.event_account.as_deref(),
            sequence: row.sequence.unwrap_or_default(),
            data: row.data.as_ref().unwrap_or(&Value::Null),
        });
        tx.commit().await?;

        let mut secrets = vec![&current];
        secrets.extend(previous.as_ref());
        let request = WebhookRequest {
            url: &url,
            headers: vec![
                (
                    SIGNATURE_HEADER,
                    webhooks::signature_header(&secrets, now_s(), &body),
                ),
                (EVENT_ID_HEADER, event.to_string()),
                (DELIVERY_ID_HEADER, delivery.to_string()),
            ],
            body: &body,
        };
        let answer = config.transport.post(&request).await;
        let mut tx = tenancy::scoped(&self.pool, organization, None).await?;
        let outcome = match answer {
            Ok(r) if (200..300).contains(&r.status) => {
                finish(&mut tx, delivery, attempt, Finish::Delivered(r.status)).await?;
                Outcome::Delivered
            }
            other => {
                let (code, status) = match other {
                    Ok(r) => ("http_status", Some(r.status)),
                    Err(e) => (e.code(), None),
                };
                let mut j = [0u8; 4];
                getrandom::fill(&mut j).map_err(|_| ServiceError::Internal("randomness"))?;
                match webhooks::retry_delay_s(attempt, u32::from_be_bytes(j)) {
                    Some(delay) => {
                        finish(
                            &mut tx,
                            delivery,
                            attempt,
                            Finish::Failed(code, status, delay),
                        )
                        .await?;
                        Outcome::Failed
                    }
                    None => {
                        finish(&mut tx, delivery, attempt, Finish::Dead(code, status)).await?;
                        Outcome::Dead
                    }
                }
            }
        };
        tx.commit().await?;
        Ok(outcome)
    }
}

enum Outcome {
    Delivered,
    Failed,
    Dead,
    Skipped,
    Stale,
}

enum Finish {
    Delivered(u16),
    Failed(&'static str, Option<u16>, i64),
    Dead(&'static str, Option<u16>),
    Skipped(&'static str),
}

struct ClaimRow {
    endpoint: String,
    membership: String,
    url_enc: Vec<u8>,
    secret_ref: String,
    previous_secret_ref: Option<String>,
    previous_live: bool,
    enabled: bool,
    filters: Value,
    agent_grant: Option<String>,
    event: Option<String>,
    event_type: Option<String>,
    event_account: Option<String>,
    event_membership: Option<String>,
    sequence: Option<i64>,
    data: Option<Value>,
    occurred_at: Option<String>,
}

impl ClaimRow {
    fn read(r: &sqlx::postgres::PgRow) -> Result<Self, sqlx::Error> {
        use sqlx::Row;
        Ok(Self {
            endpoint: r.try_get(0)?,
            membership: r.try_get(1)?,
            url_enc: r.try_get(2)?,
            secret_ref: r.try_get(3)?,
            previous_secret_ref: r.try_get(4)?,
            previous_live: r.try_get(5)?,
            enabled: r.try_get(6)?,
            filters: r.try_get(7)?,
            agent_grant: r.try_get(8)?,
            event: r.try_get(9)?,
            event_type: r.try_get(10)?,
            event_account: r.try_get(11)?,
            event_membership: r.try_get(12)?,
            sequence: r.try_get(13)?,
            data: r.try_get(14)?,
            occurred_at: r.try_get(15)?,
        })
    }
}

/// Why a delivery may not go out now (the scope re-check), or `None`.
async fn scope_refusal(
    tx: &mut sqlx::PgConnection,
    row: &ClaimRow,
) -> Result<Option<&'static str>, ServiceError> {
    if !row.enabled {
        return Ok(Some("endpoint_disabled"));
    }
    let (Some(event_type), Some(_)) = (row.event_type.as_deref(), row.event.as_deref()) else {
        return Ok(Some("event_missing"));
    };
    if !strings(row.filters.get("event_types")).is_some_and(|t| t.iter().any(|x| x == event_type)) {
        return Ok(Some("scope_revoked"));
    }
    let membership: MembershipId = row.membership.parse().map_err(|_| bad_row())?;
    let active: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM memberships m JOIN users u ON u.id = m.user_id
                         WHERE m.id = $1::uuid AND m.status = 'active' AND m.deleted_at IS NULL
                           AND u.status = 'active' AND u.deleted_at IS NULL)",
    )
    .bind(membership.to_string())
    .fetch_one(&mut *tx)
    .await?;
    if !active {
        return Ok(Some("scope_revoked"));
    }
    let agent_accounts: Option<Vec<String>> = match &row.agent_grant {
        None => None,
        Some(grant) => {
            let accounts: Option<Vec<String>> = sqlx::query_scalar(
                "SELECT allowed_accounts::text[] FROM agent_grants
                  WHERE id = $1::uuid AND membership_id = $2::uuid AND revoked_at IS NULL
                    AND (expires_at IS NULL OR expires_at > now()) AND $3 = ANY (scopes)",
            )
            .bind(grant)
            .bind(membership.to_string())
            .bind(EVENTS_SCOPE)
            .fetch_optional(&mut *tx)
            .await?;
            match accounts {
                Some(a) => Some(a),
                None => return Ok(Some("scope_revoked")),
            }
        }
    };
    if let Some(m) = &row.event_membership
        && *m != row.membership
    {
        return Ok(Some("scope_revoked"));
    }
    if let Some(account) = &row.event_account {
        if agent_accounts
            .as_ref()
            .is_some_and(|a| !a.contains(account))
        {
            return Ok(Some("scope_revoked"));
        }
        if strings(row.filters.get("account_ids")).is_some_and(|ids| !ids.contains(account)) {
            return Ok(Some("scope_revoked"));
        }
        let account: MailboxAccountId = account.parse().map_err(|_| bad_row())?;
        if !has_grant(tx, account, membership, READ_SCOPES).await? {
            return Ok(Some("scope_revoked"));
        }
    }
    Ok(None)
}

/// Records the end of one attempt; fenced by the claimed attempt (a re-claimed delivery is not overwritten).
async fn finish(
    tx: &mut sqlx::PgConnection,
    delivery: Uuid,
    attempt: i32,
    how: Finish,
) -> Result<bool, ServiceError> {
    let (status, code, http, delay): (&str, Option<&str>, Option<u16>, Option<i64>) = match how {
        Finish::Delivered(s) => ("delivered", None, Some(s), None),
        Finish::Failed(c, s, d) => ("failed", Some(c), s, Some(d)),
        Finish::Dead(c, s) => ("dead", Some(c), s, None),
        Finish::Skipped(c) => ("skipped", Some(c), None, None),
    };
    let done = sqlx::query(
        "UPDATE webhook_deliveries
            SET status = $3, redacted_error = $4,
                last_status_code = coalesce($5, last_status_code),
                delivered_at = CASE WHEN $3 = 'delivered' THEN now() ELSE delivered_at END,
                next_run_at = CASE WHEN $6::float8 IS NULL THEN NULL
                                   ELSE now() + make_interval(secs => $6::float8) END
          WHERE id = $1::uuid AND status = 'delivering' AND attempt = $2",
    )
    .bind(delivery.to_string())
    .bind(attempt)
    .bind(status)
    .bind(code)
    .bind(http.map(i32::from))
    .bind(delay.map(|d| d as f64))
    .execute(&mut *tx)
    .await?;
    Ok(done.rows_affected() == 1)
}

fn delivery_view(row: DeliveryRow) -> Result<DeliveryView, ServiceError> {
    let (id, event, event_type, status, attempt, http, next, delivered, error, created, updated) =
        row;
    Ok(DeliveryView {
        id: id.parse().map_err(|_| bad_row())?,
        event: event.parse().map_err(|_| bad_row())?,
        event_type: event_type.unwrap_or_default(),
        status,
        attempt,
        last_status_code: http,
        next_attempt_at_ms: next.map(|v| v as i64),
        delivered_at_ms: delivered.map(|v| v as i64),
        error_code: error,
        created_at_ms: created as i64,
        updated_at_ms: updated as i64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new(url: &str, types: &[&str]) -> NewWebhook {
        NewWebhook {
            url: url.to_owned(),
            event_types: types.iter().map(|t| (*t).to_owned()).collect(),
            accounts: None,
        }
    }

    #[test]
    fn validation_refuses_bad_endpoints() {
        let ok = new("https://hooks.example.com/t/abc", &["approval.decided"]);
        assert_eq!(validate(&ok, false), Ok(()));
        let all = new("https://h.example.com", webhooks::EVENT_TYPES);
        assert_eq!(validate(&all, false), Ok(()));
        let http = new("http://h.example.com", &["approval.decided"]);
        assert!(validate(&http, false).is_err());
        assert_eq!(validate(&http, true), Ok(()));
        let a: MailboxAccountId = "01900000-0000-7000-8000-00000001a001".parse().expect("id");
        for bad in [
            new("", &["approval.decided"]),
            new(
                &format!("https://h.example.com/{}", "a".repeat(MAX_URL)),
                &["approval.decided"],
            ),
            new("ftp://h.example.com", &["approval.decided"]),
            new("not a url", &["approval.decided"]),
            new("javascript:alert(1)", &["approval.decided"]),
            new("https://h.example.com", &[]),
            new("https://h.example.com", &["message.*"]),
            new("https://h.example.com", &["webhook.challenge"]),
            new("https://h.example.com", &["box.updated", "box.updated"]),
            NewWebhook {
                accounts: Some(vec![]),
                ..ok.clone()
            },
            NewWebhook {
                accounts: Some(vec![a, a]),
                ..ok.clone()
            },
        ] {
            assert!(
                matches!(validate(&bad, true), Err(ServiceError::BadRequest(_))),
                "{bad:?}"
            );
        }
    }
}
