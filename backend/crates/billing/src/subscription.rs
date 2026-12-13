// SPDX-License-Identifier: AGPL-3.0-only
//! Subscriptions from verified billing events plus reconciliation (P15.03; blueprint §2.2, ADR-0012,
//! docs/product/commercial-model.md "Billing events and subscription state").
//!
//! * **State machine** `trialing / active / past_due / canceled / expired` ([`transition`]). `canceled` means the
//!   subscription was canceled and ends with its paid period; `expired` means it has ended. What each state
//!   grants is the entitlements' job (P15.01) — nothing here grants access or touches mail when a state ends.
//! * **Verified events only.** A webhook is verified by its vendor ([`BillingVendor::verify_webhook`]: signature,
//!   timestamp tolerance, payload shape) before anything is read from it; an unverified delivery changes nothing.
//! * **Deduplicated.** Every event ID is applied at most once; a redelivery is [`Applied::Duplicate`].
//! * **Order.** Per subscription the newest event time seen is a high-water mark: an older event arriving late
//!   is [`Applied::Stale`] and never moves the state backwards. A newer event that is not a valid transition
//!   from the current state means an event was missed or reordered: it is not guessed at — the subscription is
//!   flagged ([`Applied::Deferred`]) and [`Subscriptions::reconcile`] takes the vendor's snapshot instead.
//! * **Reconciliation.** [`Subscriptions::reconcile_all`] walks every subscription the vendor knows, so missed
//!   webhooks converge too; a snapshot older than the events already applied is refused.
//! * **Tenancy.** A subscription belongs to the organization of its first verified event or snapshot; an event
//!   or snapshot naming another organization is refused.
//!
//! The table is per process and in memory; the PostgreSQL store (unique event ID, per-organization rows) lands
//! behind the same interface with the payment vendor adapter (P15.04). [`fake::FakeVendor`] is the billing
//! sandbox used by tests. Sans-IO: callers pass the time.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::str::FromStr;
use std::sync::Mutex;

use domain::id::OrganizationId;

pub mod fake;

/// Largest webhook body accepted (bytes); billing events are small JSON objects.
pub const MAX_PAYLOAD_BYTES: usize = 64 * 1024;
/// Longest event ID, subscription ID or plan code accepted.
pub const MAX_ID_LEN: usize = 255;

/// A subscription's state (blueprint §2.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SubscriptionState {
    /// In its trial period.
    Trialing,
    /// Paid and current.
    Active,
    /// A renewal payment failed; the vendor is retrying.
    PastDue,
    /// Canceled; ends with its paid period.
    Canceled,
    /// Ended.
    Expired,
}

impl SubscriptionState {
    /// Stable wire code.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Trialing => "trialing",
            Self::Active => "active",
            Self::PastDue => "past_due",
            Self::Canceled => "canceled",
            Self::Expired => "expired",
        }
    }
}

impl FromStr for SubscriptionState {
    type Err = ();

    fn from_str(s: &str) -> Result<Self, ()> {
        Ok(match s {
            "trialing" => Self::Trialing,
            "active" => Self::Active,
            "past_due" => Self::PastDue,
            "canceled" => Self::Canceled,
            "expired" => Self::Expired,
            _ => return Err(()),
        })
    }
}

/// What a billing event reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum BillingEventKind {
    /// A trial started.
    TrialStarted,
    /// A payment succeeded: first purchase, renewal, recovery, reactivation or plan change.
    Activated,
    /// A payment failed.
    PaymentFailed,
    /// The subscription was canceled (ends with its paid period).
    Canceled,
    /// The subscription ended.
    Expired,
}

impl BillingEventKind {
    /// Stable wire code (`subscription.<code>`).
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::TrialStarted => "subscription.trial_started",
            Self::Activated => "subscription.activated",
            Self::PaymentFailed => "subscription.payment_failed",
            Self::Canceled => "subscription.canceled",
            Self::Expired => "subscription.expired",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "subscription.trial_started" => Self::TrialStarted,
            "subscription.activated" => Self::Activated,
            "subscription.payment_failed" => Self::PaymentFailed,
            "subscription.canceled" => Self::Canceled,
            "subscription.expired" => Self::Expired,
            _ => return None,
        })
    }
}

/// The next state after `kind` from `from` (`None` = no subscription yet), or `None` when the event cannot
/// follow that state — a missed or reordered event, resolved by reconciliation rather than by a guess.
pub fn transition(
    from: Option<SubscriptionState>,
    kind: BillingEventKind,
) -> Option<SubscriptionState> {
    use BillingEventKind as K;
    use SubscriptionState as S;
    match (from, kind) {
        (None, K::TrialStarted) => Some(S::Trialing),
        (_, K::Activated) => Some(S::Active),
        (Some(S::Trialing | S::Active | S::PastDue), K::PaymentFailed) => Some(S::PastDue),
        (Some(S::Trialing | S::Active | S::PastDue | S::Canceled), K::Canceled) => {
            Some(S::Canceled)
        }
        (Some(_), K::Expired) => Some(S::Expired),
        _ => None,
    }
}

/// One verified billing event.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BillingEvent {
    /// The vendor's unique event ID (deduplication key).
    pub event_id: String,
    /// The vendor's subscription ID.
    pub subscription_id: String,
    /// The organization the subscription was bought for (set by ToWhom at checkout).
    pub organization: OrganizationId,
    /// What happened.
    pub kind: BillingEventKind,
    /// Plan code (config-driven plan matrix, P15.01).
    pub plan: String,
    /// When it happened at the vendor (Unix ms).
    pub occurred_at_ms: u64,
    /// End of the current paid or trial period, if the vendor reports one.
    pub period_end_ms: Option<u64>,
}

/// The vendor's current view of one subscription.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VendorSnapshot {
    /// The vendor's subscription ID.
    pub subscription_id: String,
    /// Owning organization.
    pub organization: OrganizationId,
    /// Current state.
    pub state: SubscriptionState,
    /// Current plan code.
    pub plan: String,
    /// End of the current period, if any.
    pub period_end_ms: Option<u64>,
    /// The vendor time this snapshot reflects (its last change, Unix ms).
    pub as_of_ms: u64,
}

/// Why a webhook delivery was refused (nothing was applied).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WebhookError {
    /// The signature header is missing or unparsable.
    MalformedSignature,
    /// No signature matches the body under any configured secret.
    BadSignature,
    /// The signed timestamp is outside the tolerance window (replay).
    OutsideTolerance,
    /// The body exceeds [`MAX_PAYLOAD_BYTES`].
    PayloadTooLarge,
    /// Verified, but not a billing event this service understands.
    MalformedPayload,
    /// The event names another organization than the subscription's.
    OrganizationMismatch,
}

impl WebhookError {
    /// Stable code (logs, response detail).
    pub fn code(&self) -> &'static str {
        match self {
            Self::MalformedSignature => "malformed_signature",
            Self::BadSignature => "bad_signature",
            Self::OutsideTolerance => "outside_tolerance",
            Self::PayloadTooLarge => "payload_too_large",
            Self::MalformedPayload => "malformed_payload",
            Self::OrganizationMismatch => "organization_mismatch",
        }
    }
}

impl fmt::Display for WebhookError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for WebhookError {}

/// Why a reconciliation did not apply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VendorError {
    /// The vendor does not know the subscription.
    NotFound,
    /// The vendor could not be reached or answered with an error; retry later.
    Unavailable,
    /// The snapshot is older than events already applied.
    StaleSnapshot,
    /// The snapshot names another organization than the subscription's.
    OrganizationMismatch,
}

impl fmt::Display for VendorError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::NotFound => "not_found",
            Self::Unavailable => "unavailable",
            Self::StaleSnapshot => "stale_snapshot",
            Self::OrganizationMismatch => "organization_mismatch",
        })
    }
}

impl std::error::Error for VendorError {}

/// A payment vendor (web checkout vendor, store adapter or the [`fake::FakeVendor`] sandbox).
pub trait BillingVendor {
    /// Verifies a webhook delivery (`signature` header, raw `body`) at `now_ms` and parses its event.
    fn verify_webhook(
        &self,
        signature: &str,
        body: &[u8],
        now_ms: u64,
    ) -> Result<BillingEvent, WebhookError>;
    /// The vendor's current view of subscription `id`.
    fn fetch_subscription(&self, id: &str) -> Result<VendorSnapshot, VendorError>;
    /// Every subscription ID the vendor holds for this service.
    fn list_subscriptions(&self) -> Result<Vec<String>, VendorError>;
}

/// The outcome of one verified event.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Applied {
    /// Applied; the subscription is now in this state.
    Applied(SubscriptionState),
    /// This event ID was already processed.
    Duplicate,
    /// Older than an event already seen for the subscription; recorded, not applied.
    Stale,
    /// Not a valid transition from the current state; the subscription awaits reconciliation.
    Deferred,
}

/// One subscription as this service knows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SubscriptionRecord {
    /// The vendor's subscription ID.
    pub subscription_id: String,
    /// Owning organization.
    pub organization: OrganizationId,
    /// Current state.
    pub state: SubscriptionState,
    /// Current plan code.
    pub plan: String,
    /// End of the current period, if known.
    pub period_end_ms: Option<u64>,
    /// Vendor time of the last applied event or snapshot.
    pub updated_at_ms: u64,
    /// A missed or reordered event was seen; [`Subscriptions::reconcile`] is due.
    pub needs_reconciliation: bool,
}

#[derive(Debug)]
struct Entry {
    organization: OrganizationId,
    /// `None` until an event or snapshot has set a state.
    current: Option<Current>,
    /// Newest event time seen (applied or not).
    high_water_ms: u64,
    needs_reconciliation: bool,
}

#[derive(Clone, Debug)]
struct Current {
    state: SubscriptionState,
    plan: String,
    period_end_ms: Option<u64>,
    updated_at_ms: u64,
}

#[derive(Debug, Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    processed: HashSet<String>,
}

/// The subscription table: applies verified events and reconciles against the vendor.
#[derive(Debug, Default)]
pub struct Subscriptions {
    inner: Mutex<Inner>,
}

impl Subscriptions {
    /// An empty table.
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Verifies a webhook delivery with `vendor` and applies its event.
    pub fn handle_webhook(
        &self,
        vendor: &impl BillingVendor,
        signature: &str,
        body: &[u8],
        now_ms: u64,
    ) -> Result<Applied, WebhookError> {
        if body.len() > MAX_PAYLOAD_BYTES {
            return Err(WebhookError::PayloadTooLarge);
        }
        let event = vendor.verify_webhook(signature, body, now_ms)?;
        self.apply(event)
    }

    /// Applies one **verified** event (see the module docs for the rules).
    pub fn apply(&self, event: BillingEvent) -> Result<Applied, WebhookError> {
        let mut inner = self.lock();
        if inner.processed.contains(&event.event_id) {
            return Ok(Applied::Duplicate);
        }
        if let Some(entry) = inner.entries.get(&event.subscription_id)
            && entry.organization != event.organization
        {
            return Err(WebhookError::OrganizationMismatch);
        }
        let Inner { entries, processed } = &mut *inner;
        processed.insert(event.event_id.clone());
        let entry = entries
            .entry(event.subscription_id.clone())
            .or_insert_with(|| Entry {
                organization: event.organization,
                current: None,
                high_water_ms: 0,
                needs_reconciliation: false,
            });
        if event.occurred_at_ms < entry.high_water_ms {
            return Ok(Applied::Stale);
        }
        entry.high_water_ms = entry.high_water_ms.max(event.occurred_at_ms);
        let from = entry.current.as_ref().map(|c| c.state);
        match transition(from, event.kind) {
            Some(next) => {
                let period_end_ms = event
                    .period_end_ms
                    .or_else(|| entry.current.as_ref().and_then(|c| c.period_end_ms));
                entry.current = Some(Current {
                    state: next,
                    plan: event.plan,
                    period_end_ms,
                    updated_at_ms: event.occurred_at_ms,
                });
                Ok(Applied::Applied(next))
            }
            None => {
                entry.needs_reconciliation = true;
                Ok(Applied::Deferred)
            }
        }
    }

    /// Replaces subscription `id` with the vendor's snapshot.
    pub fn reconcile(
        &self,
        vendor: &impl BillingVendor,
        id: &str,
    ) -> Result<SubscriptionRecord, VendorError> {
        // Fetch outside the lock: the vendor call is slow; the high-water check below catches events applied
        // meanwhile.
        let snap = vendor.fetch_subscription(id)?;
        if snap.subscription_id != id {
            return Err(VendorError::NotFound);
        }
        let mut inner = self.lock();
        let entry = inner
            .entries
            .entry(snap.subscription_id.clone())
            .or_insert_with(|| Entry {
                organization: snap.organization,
                current: None,
                high_water_ms: 0,
                needs_reconciliation: false,
            });
        if entry.organization != snap.organization {
            return Err(VendorError::OrganizationMismatch);
        }
        if snap.as_of_ms < entry.high_water_ms {
            return Err(VendorError::StaleSnapshot);
        }
        entry.high_water_ms = snap.as_of_ms;
        entry.needs_reconciliation = false;
        entry.current = Some(Current {
            state: snap.state,
            plan: snap.plan,
            period_end_ms: snap.period_end_ms,
            updated_at_ms: snap.as_of_ms,
        });
        Ok(record(id, entry).expect("state just set"))
    }

    /// Reconciles every subscription the vendor lists plus every flagged one; returns how many were reconciled.
    /// Stops at the first vendor error (the next run retries).
    pub fn reconcile_all(&self, vendor: &impl BillingVendor) -> Result<usize, VendorError> {
        let mut ids = vendor.list_subscriptions()?;
        for id in self.needs_reconciliation() {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        for id in &ids {
            self.reconcile(vendor, id)?;
        }
        Ok(ids.len())
    }

    /// Subscription `id`, if it has a state (a flagged subscription without one is visible through
    /// [`Self::needs_reconciliation`] only).
    pub fn get(&self, id: &str) -> Option<SubscriptionRecord> {
        let inner = self.lock();
        record(id, inner.entries.get(id)?)
    }

    /// Every subscription of `organization` that has a state.
    pub fn for_organization(&self, organization: OrganizationId) -> Vec<SubscriptionRecord> {
        let inner = self.lock();
        let mut out: Vec<_> = inner
            .entries
            .iter()
            .filter(|(_, e)| e.organization == organization)
            .filter_map(|(id, e)| record(id, e))
            .collect();
        out.sort_by(|a, b| a.subscription_id.cmp(&b.subscription_id));
        out
    }

    /// Subscriptions awaiting reconciliation, sorted.
    pub fn needs_reconciliation(&self) -> Vec<String> {
        let inner = self.lock();
        let mut out: Vec<_> = inner
            .entries
            .iter()
            .filter(|(_, e)| e.needs_reconciliation)
            .map(|(id, _)| id.clone())
            .collect();
        out.sort();
        out
    }
}

fn record(id: &str, entry: &Entry) -> Option<SubscriptionRecord> {
    let c = entry.current.as_ref()?;
    Some(SubscriptionRecord {
        subscription_id: id.to_owned(),
        organization: entry.organization,
        state: c.state,
        plan: c.plan.clone(),
        period_end_ms: c.period_end_ms,
        updated_at_ms: c.updated_at_ms,
        needs_reconciliation: entry.needs_reconciliation,
    })
}

/// Whether `s` is an acceptable vendor identifier or plan code (non-empty, bounded, printable ASCII without
/// spaces).
pub fn valid_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= MAX_ID_LEN && s.bytes().all(|b| b.is_ascii_graphic())
}

/// Parses the JSON event body shared by [`fake::FakeVendor`] (and vendor adapters that map onto it).
pub fn parse_event(body: &[u8]) -> Result<BillingEvent, WebhookError> {
    let v: serde_json::Value =
        serde_json::from_slice(body).map_err(|_| WebhookError::MalformedPayload)?;
    let str_field = |k: &str| v.get(k).and_then(|x| x.as_str());
    let id_field = |k: &str| {
        str_field(k)
            .filter(|s| valid_id(s))
            .map(str::to_owned)
            .ok_or(WebhookError::MalformedPayload)
    };
    let kind = str_field("type")
        .and_then(BillingEventKind::parse)
        .ok_or(WebhookError::MalformedPayload)?;
    let organization = str_field("organization")
        .and_then(|s| s.parse::<OrganizationId>().ok())
        .ok_or(WebhookError::MalformedPayload)?;
    let occurred_at_ms = v
        .get("occurred_at_ms")
        .and_then(|x| x.as_u64())
        .ok_or(WebhookError::MalformedPayload)?;
    let period_end_ms = match v.get("period_end_ms") {
        None | Some(serde_json::Value::Null) => None,
        Some(x) => Some(x.as_u64().ok_or(WebhookError::MalformedPayload)?),
    };
    Ok(BillingEvent {
        event_id: id_field("id")?,
        subscription_id: id_field("subscription")?,
        organization,
        kind,
        plan: id_field("plan")?,
        occurred_at_ms,
        period_end_ms,
    })
}
