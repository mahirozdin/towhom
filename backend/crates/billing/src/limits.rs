// SPDX-License-Identifier: AGPL-3.0-only
//! Plan limits, the AI trial and top-ups (P15.06; blueprint §2.2, ADR-0012, docs/product/commercial-model.md
//! "Limits, trial and top-ups"; acceptance E14 managed AI plan, E18 billing limits).
//!
//! * **Subscription → entitlement.** [`subscription_grant`] says what a subscription in each state grants:
//!   `trialing` the plan until its trial period ends, `active` the plan, `past_due` the plan in `grace`,
//!   `canceled` the plan until the paid period ends (an unknown end grants nothing more), `expired` nothing.
//!   [`resolve`] combines the organization's subscriptions and its AI trial and resolves them through the plan
//!   matrix: still only backend state, never a client claim, and an unknown plan still gives the default plan.
//! * **AI trial.** [`Trials`] grants each organization one trial of a plan that has one (`ai_trial_days` in the
//!   matrix, 7 days in the §2.1 proposal), for exactly that many days. The trial is not unlimited inference: its
//!   credits are [`LimitsConfig::trial_credit_units`] ([TBD]; unset = the trial grants no managed credits, BYOK
//!   still works), credited once per trial by [`grant_trial_credits`] into the same hard-capped ledger.
//! * **Top-ups.** Only an explicit, verified purchase adds credits ([`apply_top_up`], a `purchase` ledger row,
//!   idempotent per purchase reference). [`top_up_offers`] lists the configured packs for a plan with managed
//!   credits; the pack sizes are [TBD] (none configured = none offered). Nothing tops up automatically.
//! * **Over-limit mailboxes.** [`mailbox_sync`] never deletes anything: when connected mailboxes exceed a hard
//!   plan limit (a downgrade), the user's pick (or, until they pick, the earliest connected) stays active and the
//!   others keep syncing through the grace period, then pause. Every mailbox stays connected and can still be
//!   disconnected or exported; provider data is never touched. The grace length is
//!   [`LimitsConfig::mailbox_grace_days`] ([TBD]; unset = the grace never ends, so nothing stops syncing).
//!
//! No number here is invented: [`UNSET_LIMITS`] ships every [TBD] value unset. Sans-IO except the two ledger calls,
//! which run on the caller's tenant transaction like [`crate::ledger`].

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::sync::Mutex;

use domain::id::{OrganizationId, Uuid};
use serde::Deserialize;
use sqlx::postgres::PgConnection;

use crate::entitlements::{
    EntitlementMatrix, Entitlements, Limit, RecordStatus, StoredEntitlement,
};
use crate::ledger::{self, CreditKind, LedgerError, MAX_UNITS};
use crate::subscription::{SubscriptionRecord, SubscriptionState};

/// The limits document with every [TBD] value unset (no grace end, no trial credits, no top-up packs).
pub const UNSET_LIMITS: &str = include_str!("../config/limits.unset.json");

/// One day in milliseconds.
pub const DAY_MS: u64 = 86_400_000;

/// Why a limits document was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LimitsError {
    /// Not JSON, an unknown field or a wrong type.
    InvalidDocument,
    /// `config_version` is 0.
    InvalidVersion,
    /// A zero grace length, trial credit amount or top-up size, or a top-up larger than a ledger row.
    InvalidValue,
    /// A top-up ID that is empty, longer than 64 bytes or not `[a-z0-9_-]`.
    InvalidTopUp,
}

impl fmt::Display for LimitsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidDocument => "invalid_document",
            Self::InvalidVersion => "invalid_version",
            Self::InvalidValue => "invalid_value",
            Self::InvalidTopUp => "invalid_top_up",
        })
    }
}

impl std::error::Error for LimitsError {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LimitsDoc {
    config_version: u32,
    provisional: bool,
    mailbox_grace_days: Option<u32>,
    trial_credit_units: Option<u64>,
    top_ups: BTreeMap<String, u64>,
}

fn id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

/// The instance's limit values that the plan matrix does not carry. Every one is [TBD] until the owner decides.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LimitsConfig {
    /// Document version.
    pub config_version: u32,
    /// The values are not final.
    pub provisional: bool,
    /// Over-limit mailboxes keep syncing this many days; `None` = no end configured (they keep syncing).
    pub mailbox_grace_days: Option<u32>,
    /// Managed credit units of one AI trial; `None` = the trial grants none.
    pub trial_credit_units: Option<u64>,
    /// Top-up pack ID → units; empty = no top-up offered.
    pub top_ups: BTreeMap<String, u64>,
}

impl LimitsConfig {
    /// Parses and validates a limits document.
    pub fn from_json(document: &str) -> Result<Self, LimitsError> {
        let doc: LimitsDoc =
            serde_json::from_str(document).map_err(|_| LimitsError::InvalidDocument)?;
        if doc.config_version == 0 {
            return Err(LimitsError::InvalidVersion);
        }
        let positive = |v: Option<u64>| v.is_none_or(|v| (1..=MAX_UNITS).contains(&v));
        if doc.mailbox_grace_days == Some(0) || !positive(doc.trial_credit_units) {
            return Err(LimitsError::InvalidValue);
        }
        for (id, units) in &doc.top_ups {
            if !id_ok(id) {
                return Err(LimitsError::InvalidTopUp);
            }
            if !positive(Some(*units)) {
                return Err(LimitsError::InvalidValue);
            }
        }
        Ok(LimitsConfig {
            config_version: doc.config_version,
            provisional: doc.provisional,
            mailbox_grace_days: doc.mailbox_grace_days,
            trial_credit_units: doc.trial_credit_units,
            top_ups: doc.top_ups,
        })
    }

    /// [`UNSET_LIMITS`]: every [TBD] value unset.
    pub fn unset() -> Self {
        Self::from_json(UNSET_LIMITS).unwrap_or_else(|e| panic!("UNSET_LIMITS: {e}"))
    }

    /// The over-limit grace in milliseconds, when configured.
    pub fn mailbox_grace_ms(&self) -> Option<u64> {
        self.mailbox_grace_days
            .map(|d| u64::from(d).saturating_mul(DAY_MS))
    }
}

impl Default for LimitsConfig {
    fn default() -> Self {
        Self::unset()
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Subscription and trial → entitlements
// ---------------------------------------------------------------------------------------------------------------

/// What a subscription or a trial grants right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Grant {
    /// Plan ID.
    pub plan: String,
    /// `active`, or `grace` while a renewal payment is being retried.
    pub status: RecordStatus,
    /// When the grant ends without a further billing event, if it does.
    pub until_ms: Option<u64>,
    /// The grant is a trial.
    pub trial: bool,
}

impl Grant {
    /// The grant as the entitlement record the matrix resolves.
    pub fn as_stored(&self) -> StoredEntitlement<'_> {
        StoredEntitlement {
            plan: &self.plan,
            status: self.status,
        }
    }
}

/// What `record` grants at `now_ms` (`None`: nothing, the default plan applies).
pub fn subscription_grant(record: &SubscriptionRecord, now_ms: u64) -> Option<Grant> {
    let grant = |status, until_ms, trial| {
        Some(Grant {
            plan: record.plan.clone(),
            status,
            until_ms,
            trial,
        })
    };
    let before_end = |end: Option<u64>| end.is_some_and(|end| now_ms < end);
    match record.state {
        // A trial without a known end is not unlimited: it grants nothing until the vendor reports one.
        SubscriptionState::Trialing if before_end(record.period_end_ms) => {
            grant(RecordStatus::Active, record.period_end_ms, true)
        }
        SubscriptionState::Trialing => None,
        // A paid subscription stays in force until an event (or reconciliation) says otherwise.
        SubscriptionState::Active => grant(RecordStatus::Active, None, false),
        SubscriptionState::PastDue => grant(RecordStatus::Grace, None, false),
        // Canceled ends with its paid period; an unknown end grants nothing more (fail closed).
        SubscriptionState::Canceled if before_end(record.period_end_ms) => {
            grant(RecordStatus::Active, record.period_end_ms, false)
        }
        SubscriptionState::Canceled | SubscriptionState::Expired => None,
    }
}

fn rank(g: &Grant) -> u8 {
    match (g.status, g.trial) {
        (RecordStatus::Active, false) => 3,
        (RecordStatus::Grace, _) => 2,
        (RecordStatus::Active, true) => 1,
        (RecordStatus::Revoked, _) => 0,
    }
}

/// The organization's entitlements from its subscriptions and its AI trial: a paid grant before a grace grant
/// before a trial; nothing in force (or an unknown plan) gives the matrix's default plan.
pub fn resolve(
    matrix: &EntitlementMatrix,
    subscriptions: &[SubscriptionRecord],
    trial: Option<&Trial>,
    now_ms: u64,
) -> Entitlements {
    let mut grants: Vec<Grant> = subscriptions
        .iter()
        .filter_map(|r| subscription_grant(r, now_ms))
        .filter(|g| matrix.plan(&g.plan).is_some())
        .collect();
    if let Some(g) = trial.and_then(|t| t.grant(now_ms)) {
        grants.push(g);
    }
    let best = grants.into_iter().max_by_key(rank);
    matrix.resolve(best.as_ref().map(Grant::as_stored))
}

/// One organization's AI trial.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Trial {
    /// Trial ID (the ledger event of its credits).
    pub id: Uuid,
    /// The organization.
    pub organization: OrganizationId,
    /// The trial's plan.
    pub plan: String,
    /// Start (Unix ms).
    pub started_at_ms: u64,
    /// End (Unix ms, exclusive): the start plus the plan's `ai_trial_days`.
    pub ends_at_ms: u64,
}

impl Trial {
    /// The trial is in force at `now_ms`.
    pub fn is_active(&self, now_ms: u64) -> bool {
        self.started_at_ms <= now_ms && now_ms < self.ends_at_ms
    }

    /// What the trial grants at `now_ms`.
    pub fn grant(&self, now_ms: u64) -> Option<Grant> {
        self.is_active(now_ms).then(|| Grant {
            plan: self.plan.clone(),
            status: RecordStatus::Active,
            until_ms: Some(self.ends_at_ms),
            trial: true,
        })
    }
}

/// Why a trial was not started.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TrialError {
    /// The plan is unknown or has no trial.
    NoTrial,
    /// The organization already had a trial (one per organization, ever).
    AlreadyUsed(Trial),
    /// The organization is already on a plan with managed AI credits.
    AlreadyOnPlan,
    /// The operating system's random source failed.
    Randomness,
}

impl TrialError {
    /// Stable machine code.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoTrial => "no_trial",
            Self::AlreadyUsed(_) => "trial_used",
            Self::AlreadyOnPlan => "already_on_plan",
            Self::Randomness => "randomness",
        }
    }
}

impl fmt::Display for TrialError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for TrialError {}

/// The AI trial table: one trial per organization, ever. In memory until the vendor adapter's PostgreSQL store
/// (P15.04) holds it behind the same interface.
#[derive(Debug, Default)]
pub struct Trials {
    inner: Mutex<HashMap<OrganizationId, Trial>>,
}

impl Trials {
    /// An empty table.
    pub fn new() -> Self {
        Self::default()
    }

    /// Starts `organization`'s trial of `plan` at `now_ms`, whose current entitlements are `current`.
    pub fn start(
        &self,
        organization: OrganizationId,
        plan: &str,
        matrix: &EntitlementMatrix,
        current: &Entitlements,
        now_ms: u64,
    ) -> Result<Trial, TrialError> {
        let days = matrix
            .plan(plan)
            .and_then(|p| p.ai_trial_days)
            .ok_or(TrialError::NoTrial)?;
        let mut table = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(t) = table.get(&organization) {
            return Err(TrialError::AlreadyUsed(t.clone()));
        }
        if current.values.managed_ai_credits {
            return Err(TrialError::AlreadyOnPlan);
        }
        let mut rand = [0u8; 16];
        getrandom::fill(&mut rand).map_err(|_| TrialError::Randomness)?;
        let trial = Trial {
            id: Uuid::v7(now_ms, u128::from_be_bytes(rand)),
            organization,
            plan: plan.to_owned(),
            started_at_ms: now_ms,
            ends_at_ms: now_ms.saturating_add(u64::from(days).saturating_mul(DAY_MS)),
        };
        table.insert(organization, trial.clone());
        Ok(trial)
    }

    /// The organization's trial, if it had one.
    pub fn get(&self, organization: OrganizationId) -> Option<Trial> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&organization)
            .cloned()
    }
}

/// Credits `trial`'s configured units (once per trial; a replay changes nothing). Answers the units credited now
/// (0: none configured, or already credited). Runs on the caller's tenant transaction.
pub async fn grant_trial_credits(
    conn: &mut PgConnection,
    trial: &Trial,
    config: &LimitsConfig,
    now_ms: u64,
) -> Result<u64, LedgerError> {
    let Some(units) = config.trial_credit_units else {
        return Ok(0);
    };
    if !trial.is_active(now_ms) {
        return Ok(0);
    }
    let reference = format!("trial:{}", trial.id);
    let credited = ledger::credit(
        conn,
        trial.organization,
        CreditKind::Grant,
        &reference,
        trial.id,
        units,
        now_ms,
    )
    .await?;
    Ok(if credited { units } else { 0 })
}

// ---------------------------------------------------------------------------------------------------------------
// Top-ups
// ---------------------------------------------------------------------------------------------------------------

/// A top-up pack the purchase surface may offer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TopUpOffer {
    /// Pack ID.
    pub id: String,
    /// Credit units.
    pub units: u64,
}

/// The packs offered to an organization with `entitlements`: none unless its plan has managed AI credits.
pub fn top_up_offers(entitlements: &Entitlements, config: &LimitsConfig) -> Vec<TopUpOffer> {
    if !entitlements.values.managed_ai_credits {
        return Vec::new();
    }
    config
        .top_ups
        .iter()
        .map(|(id, units)| TopUpOffer {
            id: id.clone(),
            units: *units,
        })
        .collect()
}

/// A verified top-up purchase (from the payment vendor or a validated store receipt).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TopUpPurchase<'a> {
    /// The organization that bought it.
    pub organization: OrganizationId,
    /// Pack ID.
    pub top_up: &'a str,
    /// The vendor's unique purchase reference (idempotency).
    pub reference: &'a str,
    /// The billing event ID.
    pub event: Uuid,
}

/// Why a top-up was not credited.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TopUpError {
    /// The pack is not configured.
    UnknownTopUp,
    /// The ledger refused or failed.
    Ledger(LedgerError),
}

impl fmt::Display for TopUpError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownTopUp => f.write_str("unknown_top_up"),
            Self::Ledger(e) => write!(f, "{e}"),
        }
    }
}

impl std::error::Error for TopUpError {}

/// Credits a verified top-up purchase: the pack's units as one `purchase` row under the purchase reference, so a
/// redelivered purchase credits once. Answers the units credited now (0: a replay). A paid purchase is credited
/// even if the plan changed since it was offered (money is never kept without credits).
pub async fn apply_top_up(
    conn: &mut PgConnection,
    config: &LimitsConfig,
    purchase: TopUpPurchase<'_>,
    now_ms: u64,
) -> Result<u64, TopUpError> {
    let units = *config
        .top_ups
        .get(purchase.top_up)
        .ok_or(TopUpError::UnknownTopUp)?;
    let credited = ledger::credit(
        conn,
        purchase.organization,
        CreditKind::Purchase,
        purchase.reference,
        purchase.event,
        units,
        now_ms,
    )
    .await
    .map_err(TopUpError::Ledger)?;
    Ok(if credited { units } else { 0 })
}

// ---------------------------------------------------------------------------------------------------------------
// Over-limit mailboxes
// ---------------------------------------------------------------------------------------------------------------

/// One connected mailbox.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectedMailbox {
    /// Mailbox account ID.
    pub id: String,
    /// When it was connected (Unix ms).
    pub connected_at_ms: u64,
}

/// Whether a mailbox syncs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MailboxSync {
    /// Within the plan: syncs.
    Active,
    /// Over the plan, still syncing until `until_ms` (`None`: no grace end configured).
    Grace {
        /// End of the grace period.
        until_ms: Option<u64>,
    },
    /// Over the plan after the grace period: not syncing. Still connected, can be disconnected or exported; its
    /// mail and provider data are untouched.
    Paused,
}

impl MailboxSync {
    /// The mailbox is synchronized.
    pub fn syncs(&self) -> bool {
        !matches!(self, Self::Paused)
    }
}

/// The sync decision for every connected mailbox.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MailboxPlan {
    /// More mailboxes are connected than the plan allows.
    pub over_limit: bool,
    /// The user's pick decided which stay active (otherwise: the earliest connected).
    pub picked: bool,
    /// Every connected mailbox, in the input order, with its decision (none is ever dropped).
    pub mailboxes: Vec<(String, MailboxSync)>,
}

/// Why the user's pick was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelectionError {
    /// A picked mailbox is not connected.
    UnknownMailbox,
    /// A mailbox is picked twice.
    Duplicate,
    /// More mailboxes picked than the plan allows.
    TooMany,
}

impl fmt::Display for SelectionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::UnknownMailbox => "unknown_mailbox",
            Self::Duplicate => "duplicate",
            Self::TooMany => "too_many",
        })
    }
}

impl std::error::Error for SelectionError {}

/// Validates the user's pick of mailboxes that stay active under `limit`.
pub fn validate_pick(
    limit: &Limit,
    mailboxes: &[ConnectedMailbox],
    pick: &[String],
) -> Result<(), SelectionError> {
    let connected: HashSet<&str> = mailboxes.iter().map(|m| m.id.as_str()).collect();
    let mut seen = HashSet::new();
    for id in pick {
        if !connected.contains(id.as_str()) {
            return Err(SelectionError::UnknownMailbox);
        }
        if !seen.insert(id.as_str()) {
            return Err(SelectionError::Duplicate);
        }
    }
    if let Limit::Max(max) = limit
        && pick.len() as u64 > u64::from(*max)
    {
        return Err(SelectionError::TooMany);
    }
    Ok(())
}

/// Decides which mailboxes sync under `limit`. `pick` is the user's choice of mailboxes that stay active (`None`:
/// not chosen yet: the earliest connected stay active); `over_limit_since_ms` is when the organization went over
/// the limit (`None`: now). A soft cap never pauses anything.
pub fn mailbox_sync(
    limit: &Limit,
    mailboxes: &[ConnectedMailbox],
    pick: Option<&[String]>,
    over_limit_since_ms: Option<u64>,
    config: &LimitsConfig,
    now_ms: u64,
) -> Result<MailboxPlan, SelectionError> {
    let max = match limit {
        Limit::Max(max) if mailboxes.len() as u64 > u64::from(*max) => *max as usize,
        _ => {
            return Ok(MailboxPlan {
                over_limit: false,
                picked: false,
                mailboxes: mailboxes
                    .iter()
                    .map(|m| (m.id.clone(), MailboxSync::Active))
                    .collect(),
            });
        }
    };
    let keep: HashSet<String> = match pick {
        Some(pick) => {
            validate_pick(limit, mailboxes, pick)?;
            pick.iter().cloned().collect()
        }
        None => {
            let mut order: Vec<&ConnectedMailbox> = mailboxes.iter().collect();
            order.sort_by(|a, b| {
                a.connected_at_ms
                    .cmp(&b.connected_at_ms)
                    .then_with(|| a.id.cmp(&b.id))
            });
            order.into_iter().take(max).map(|m| m.id.clone()).collect()
        }
    };
    let since = over_limit_since_ms.unwrap_or(now_ms);
    let until_ms = config.mailbox_grace_ms().map(|g| since.saturating_add(g));
    let other = match until_ms {
        Some(end) if now_ms >= end => MailboxSync::Paused,
        _ => MailboxSync::Grace { until_ms },
    };
    Ok(MailboxPlan {
        over_limit: true,
        picked: pick.is_some(),
        mailboxes: mailboxes
            .iter()
            .map(|m| {
                let sync = if keep.contains(&m.id) {
                    MailboxSync::Active
                } else {
                    other
                };
                (m.id.clone(), sync)
            })
            .collect(),
    })
}
