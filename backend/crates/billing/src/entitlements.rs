// SPDX-License-Identifier: AGPL-3.0-only
//! Plan entitlements (P15.01; blueprint §2.1–§2.2, ADR-0012).
//!
//! * **Config-driven matrix.** What each plan includes comes from an [`EntitlementMatrix`] document, never from
//!   code. The values in [`PROPOSED_MATRIX`] are the §2.1 author proposals (**[PROPOSED]**, owner confirmation
//!   M11): the matrix says so (`provisional`), and nothing presents them as final (ADR-0012).
//! * **Server-side only.** [`EntitlementMatrix::resolve`] takes the organization's live entitlement record as the
//!   backend stored it from verified billing events (P15.03). There is no input for a client's own claim: a client
//!   cannot grant itself a plan. No live record, a revoked record, or a plan the matrix does not know all resolve to
//!   the default plan (fail closed: an unknown plan never grants more).
//! * **Classification is not an entitlement.** The built-in classifier is free and identical on every plan (D-04):
//!   the matrix has no field that could turn it off or change it, a document that tries is rejected, and every
//!   resolution reports [`Entitlements::classification`] = `true`.
//! * **No invented numbers.** Monthly credit amounts and API rate limits are **[TBD]**: the matrix carries only
//!   whether a plan has managed AI credits and a named API limit tier; the amounts live in the credit ledger
//!   (P15.02) and the quota configuration.
//! * **Self-hosted (P15.07).** [`EntitlementMatrix::self_hosted`] is the local entitlement provider: one plan,
//!   [`SELF_HOSTED_PLAN`], with everything unlocked, and it never reads a stored billing record — a self-hosted
//!   instance has no feature or usage limits and no billing (ADR-0012, I-12). Which provider an instance uses is
//!   [`crate::deployment::Deployment`]; a matrix document can never switch the local mode on.

use std::collections::BTreeMap;

use serde::Deserialize;

/// The §2.1 author proposal (Free 2 mailboxes and 3 custom boxes; Pro and AI unlimited with a fair-use soft cap
/// of 20 mailboxes; AI plan with managed credits and a 7-day trial). **[PROPOSED]** until M11.
pub const PROPOSED_MATRIX: &str = include_str!("../config/entitlements.proposed.json");

/// The one plan of a self-hosted instance (P15.07).
pub const SELF_HOSTED_PLAN: &str = "self_hosted";

/// The API limit tier of a self-hosted instance: whatever the operator configures (`TOWHOM_QUOTA_*`).
pub const OPERATOR_API_TIER: &str = "operator";

/// A count limit of one plan.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Limit {
    /// At most this many.
    Max(u32),
    /// No plan limit; `soft_cap` is a fair-use soft cap (not a hard block) when set.
    Unlimited {
        /// Fair-use soft cap.
        soft_cap: Option<u32>,
    },
}

impl Limit {
    /// Whether one more item fits when `current` exist (a soft cap never blocks).
    pub fn allows_another(&self, current: u64) -> bool {
        match self {
            Limit::Max(max) => current < u64::from(*max),
            Limit::Unlimited { .. } => true,
        }
    }
}

/// What one plan includes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlanEntitlements {
    /// Connected mailboxes.
    pub mailboxes: Limit,
    /// Natural-language custom smart boxes per member.
    pub custom_smart_boxes: Limit,
    /// Bring-your-own-key AI.
    pub byok_ai: bool,
    /// Managed AI credits (amounts: credit ledger, [TBD]).
    pub managed_ai_credits: bool,
    /// Named REST / MCP / webhook limit tier (numbers: quota configuration, [TBD]).
    pub api_tier: String,
    /// AI plan trial length in days, when the plan has one.
    pub ai_trial_days: Option<u32>,
}

/// Where the resolved plan came from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntitlementSource {
    /// The organization's live entitlement record (verified billing events).
    Subscription,
    /// No usable live record: the matrix's default plan.
    Default,
}

impl EntitlementSource {
    /// Stable code.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Subscription => "subscription",
            Self::Default => "default",
        }
    }
}

/// Status of a live entitlement record (`entitlements.status`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordStatus {
    /// In force.
    Active,
    /// In force during a grace period.
    Grace,
    /// Withdrawn: grants nothing.
    Revoked,
}

impl RecordStatus {
    /// Parses the stored status; anything else is `None` (treated as no record).
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "active" => Some(Self::Active),
            "grace" => Some(Self::Grace),
            "revoked" => Some(Self::Revoked),
            _ => None,
        }
    }
}

/// The organization's entitlement record as the backend stored it (never a client value).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StoredEntitlement<'a> {
    /// Plan ID.
    pub plan: &'a str,
    /// Record status.
    pub status: RecordStatus,
}

/// Resolved entitlements of one organization.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entitlements {
    /// Plan ID.
    pub plan: String,
    /// `active` or `grace` for a subscription; `active` for the default plan.
    pub status: RecordStatus,
    /// Where the plan came from.
    pub source: EntitlementSource,
    /// Matrix version the values come from.
    pub config_version: u32,
    /// The values are proposals, not final (M11).
    pub provisional: bool,
    /// Built-in classification: always on, identical on every plan (D-04).
    pub classification: bool,
    /// What the plan includes.
    pub values: PlanEntitlements,
}

/// Why a matrix document was refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MatrixError {
    /// Not JSON, an unknown field (e.g. a `classification` switch), or a wrong type.
    InvalidDocument,
    /// `config_version` is 0.
    InvalidVersion,
    /// No plans, or a plan ID that is empty, longer than 64 bytes or not `[a-z0-9_-]`.
    InvalidPlan,
    /// `default_plan` is not one of the plans.
    UnknownDefault,
    /// A limit sets both `max` and `soft_cap`, or a zero soft cap.
    InvalidLimit,
    /// An empty `api_tier`, or a zero trial length.
    InvalidValue,
}

impl std::fmt::Display for MatrixError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::InvalidDocument => "invalid_document",
            Self::InvalidVersion => "invalid_version",
            Self::InvalidPlan => "invalid_plan",
            Self::UnknownDefault => "unknown_default",
            Self::InvalidLimit => "invalid_limit",
            Self::InvalidValue => "invalid_value",
        })
    }
}

impl std::error::Error for MatrixError {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LimitDoc {
    max: Option<u32>,
    soft_cap: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanDoc {
    mailboxes: LimitDoc,
    custom_smart_boxes: LimitDoc,
    byok_ai: bool,
    managed_ai_credits: bool,
    api_tier: String,
    ai_trial_days: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MatrixDoc {
    config_version: u32,
    provisional: bool,
    default_plan: String,
    plans: BTreeMap<String, PlanDoc>,
}

fn limit(doc: LimitDoc) -> Result<Limit, MatrixError> {
    match (doc.max, doc.soft_cap) {
        (Some(_), Some(_)) | (None, Some(0)) => Err(MatrixError::InvalidLimit),
        (Some(max), None) => Ok(Limit::Max(max)),
        (None, soft_cap) => Ok(Limit::Unlimited { soft_cap }),
    }
}

fn plan_id_ok(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

/// The plan → entitlements matrix of this instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EntitlementMatrix {
    config_version: u32,
    provisional: bool,
    default_plan: String,
    plans: BTreeMap<String, PlanEntitlements>,
    /// The self-hosted local provider: stored billing records are never read (P15.07).
    local: bool,
}

impl EntitlementMatrix {
    /// Parses and validates a matrix document.
    pub fn from_json(document: &str) -> Result<Self, MatrixError> {
        let doc: MatrixDoc =
            serde_json::from_str(document).map_err(|_| MatrixError::InvalidDocument)?;
        if doc.config_version == 0 {
            return Err(MatrixError::InvalidVersion);
        }
        if doc.plans.is_empty() || !doc.plans.keys().all(|id| plan_id_ok(id)) {
            return Err(MatrixError::InvalidPlan);
        }
        if !doc.plans.contains_key(&doc.default_plan) {
            return Err(MatrixError::UnknownDefault);
        }
        let mut plans = BTreeMap::new();
        for (id, p) in doc.plans {
            if p.api_tier.trim().is_empty() || p.api_tier.len() > 64 || p.ai_trial_days == Some(0) {
                return Err(MatrixError::InvalidValue);
            }
            plans.insert(
                id,
                PlanEntitlements {
                    mailboxes: limit(p.mailboxes)?,
                    custom_smart_boxes: limit(p.custom_smart_boxes)?,
                    byok_ai: p.byok_ai,
                    managed_ai_credits: p.managed_ai_credits,
                    api_tier: p.api_tier,
                    ai_trial_days: p.ai_trial_days,
                },
            );
        }
        Ok(EntitlementMatrix {
            config_version: doc.config_version,
            provisional: doc.provisional,
            default_plan: doc.default_plan,
            plans,
            local: false,
        })
    }

    /// The self-hosted local entitlement provider (P15.07; blueprint §2.1 Self-hosted column, §2.2, ADR-0012):
    /// every organization gets [`SELF_HOSTED_PLAN`] — no mailbox or custom smart box limit and no soft cap, BYOK,
    /// the operator's API limits, no trial. Official managed AI credits never apply (the operator brings its own
    /// AI provider). Stored billing records are ignored.
    pub fn self_hosted() -> Self {
        let plan = PlanEntitlements {
            mailboxes: Limit::Unlimited { soft_cap: None },
            custom_smart_boxes: Limit::Unlimited { soft_cap: None },
            byok_ai: true,
            managed_ai_credits: false,
            api_tier: OPERATOR_API_TIER.to_owned(),
            ai_trial_days: None,
        };
        EntitlementMatrix {
            config_version: 1,
            provisional: false,
            default_plan: SELF_HOSTED_PLAN.to_owned(),
            plans: BTreeMap::from([(SELF_HOSTED_PLAN.to_owned(), plan)]),
            local: true,
        }
    }

    /// Whether this is the self-hosted local provider (no billing record is read).
    pub fn is_local(&self) -> bool {
        self.local
    }

    /// The §2.1 proposal ([`PROPOSED_MATRIX`]), the default until an operator configures another matrix.
    pub fn proposed() -> Self {
        // The shipped document is validated by the crate's tests.
        Self::from_json(PROPOSED_MATRIX).unwrap_or_else(|e| panic!("PROPOSED_MATRIX: {e}"))
    }

    /// Matrix version.
    pub fn config_version(&self) -> u32 {
        self.config_version
    }

    /// The default plan ID.
    pub fn default_plan(&self) -> &str {
        &self.default_plan
    }

    /// One plan's values.
    pub fn plan(&self, id: &str) -> Option<&PlanEntitlements> {
        self.plans.get(id)
    }

    /// Every plan ID, sorted.
    pub fn plan_ids(&self) -> impl Iterator<Item = &str> {
        self.plans.keys().map(String::as_str)
    }

    /// The organization's entitlements from its stored record (`None`: no live record). Only an `active` or
    /// `grace` record of a known plan grants that plan; everything else is the default plan.
    /// The local provider ignores `stored` and always answers its one plan.
    pub fn resolve(&self, stored: Option<StoredEntitlement<'_>>) -> Entitlements {
        let stored = stored.filter(|_| !self.local);
        let live = stored.and_then(|s| match s.status {
            RecordStatus::Active | RecordStatus::Grace => {
                self.plans.get(s.plan).map(|v| (s.plan, s.status, v))
            }
            RecordStatus::Revoked => None,
        });
        let (plan, status, source, values) = match live {
            Some((plan, status, values)) => (plan, status, EntitlementSource::Subscription, values),
            None => (
                self.default_plan.as_str(),
                RecordStatus::Active,
                EntitlementSource::Default,
                &self.plans[&self.default_plan],
            ),
        };
        Entitlements {
            plan: plan.to_owned(),
            status,
            source,
            config_version: self.config_version,
            provisional: self.provisional,
            classification: true,
            values: values.clone(),
        }
    }
}

impl Default for EntitlementMatrix {
    fn default() -> Self {
        Self::proposed()
    }
}
