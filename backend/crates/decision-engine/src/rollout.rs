// SPDX-License-Identifier: AGPL-3.0-only
//! Model rollout (P9.09; docs/architecture/decision-engine.md "Rollout", blueprint §10.6): versioned models,
//! shadow and canary on transient traffic with aggregate metrics only, instant rollback and no forced
//! reprocessing.
//!
//! A [`RolloutPlan`] (`towhom.rollout/1`) names the active model, the previous one (kept loaded for one instant
//! rollback) and at most one candidate. [`Rollout::route`] tells the caller, per mailbox account, which model's
//! result commits (`serve`) and which model scores the same state in the background without ever committing
//! (`shadow`). Canary membership is a stable hash of candidate and account, so a growing share never moves an
//! account back. Rollback and promotion swap the plan only; the pools of every planned model stay warm, and a
//! result of a model that no longer serves its account is discarded by the versioned commit
//! ([`crate::check_current`]). Deploying a model enqueues nothing: [`reprocess_lane`] places a touched message
//! whose result came from another model in catch-up (current inbox) or background (history), never in new mail;
//! its old result stays visible meanwhile. [`RolloutMetrics`] holds counts only — no message, account, revision
//! or content (I-06).

use std::collections::BTreeMap;
use std::fmt;
use std::sync::RwLock;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::calibration::{CalibratedResult, ClassificationStatus, Decision};
use crate::commit::ActiveModel;
use crate::regression::Proportion;
use crate::serving::Lane;

/// Schema id of a rollout plan.
pub const ROLLOUT_SCHEMA: &str = "towhom.rollout/1";

/// Lane in which a shadow candidate scores: it never competes with served mail.
pub const SHADOW_LANE: Lane = Lane::Background;

/// How a candidate takes traffic.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Stage {
    /// Scores every message in the background; its result never commits.
    Shadow,
    /// Serves (commits for) a stable share of mailbox accounts, in ‰ (1..=999; 1000 is a promotion).
    Canary {
        /// Share of accounts in per mille.
        per_mille: u16,
    },
}

/// The model being rolled out.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Candidate {
    /// Candidate `model_version`.
    pub model_version: String,
    /// Shadow or canary.
    pub stage: Stage,
}

/// Versioned rollout state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RolloutPlan {
    /// [`ROLLOUT_SCHEMA`].
    pub schema: String,
    /// Model serving everyone outside a canary.
    pub active: String,
    /// Model a rollback returns to (kept loaded).
    pub previous: Option<String>,
    /// Model being tried.
    pub candidate: Option<Candidate>,
}

/// Why a plan or a plan change was refused.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RolloutError {
    /// The plan is malformed.
    Invalid(String),
    /// Only a canary can be promoted (a shadow has served nobody).
    NotCanary,
    /// No candidate and no previous model.
    NothingToRollBack,
}

impl fmt::Display for RolloutError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(r) => write!(f, "invalid rollout plan: {r}"),
            Self::NotCanary => f.write_str("only a canary candidate can be promoted"),
            Self::NothingToRollBack => f.write_str("nothing to roll back to"),
        }
    }
}

impl std::error::Error for RolloutError {}

/// `<id>@<at least 12 lower-case hex of the source revision>`, as in the model registry.
pub(crate) fn is_model_version(v: &str) -> bool {
    let Some((id, rev)) = v.split_once('@') else {
        return false;
    };
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
        && rev.len() >= 12
        && rev.len() <= 40
        && rev
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl RolloutPlan {
    /// Parses and validates a plan.
    pub fn from_json(json: &str) -> Result<Self, RolloutError> {
        let plan: Self =
            serde_json::from_str(json).map_err(|e| RolloutError::Invalid(e.to_string()))?;
        plan.validate()?;
        Ok(plan)
    }

    /// Pretty JSON.
    pub fn to_json(&self) -> String {
        serde_json::to_string_pretty(self).expect("plan serializes")
    }

    /// Checks schema, versioned ids, distinct roles and the canary share.
    pub fn validate(&self) -> Result<(), RolloutError> {
        let invalid = |r: &str| Err(RolloutError::Invalid(r.to_owned()));
        if self.schema != ROLLOUT_SCHEMA {
            return invalid("schema must be towhom.rollout/1");
        }
        for m in self.models() {
            if !is_model_version(m) {
                return Err(RolloutError::Invalid(format!(
                    "{m:?} is not a versioned model id (<id>@<revision hex>)"
                )));
            }
        }
        if self.previous.as_deref() == Some(self.active.as_str()) {
            return invalid("previous must differ from active");
        }
        if let Some(c) = &self.candidate {
            if c.model_version == self.active {
                return invalid("candidate must differ from active");
            }
            if self.previous.as_deref() == Some(c.model_version.as_str()) {
                return invalid("candidate equals previous: roll back instead");
            }
            if let Stage::Canary { per_mille } = c.stage
                && !(1..=999).contains(&per_mille)
            {
                return invalid("canary per_mille must be 1..=999 (1000 is a promotion)");
            }
        }
        Ok(())
    }

    /// Every model that must stay loaded: active, previous and candidate.
    pub fn models(&self) -> Vec<&str> {
        let mut v = vec![self.active.as_str()];
        v.extend(self.previous.as_deref());
        v.extend(self.candidate.as_ref().map(|c| c.model_version.as_str()));
        v
    }
}

/// Which model's result commits for one account, and which model shadows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Route {
    /// Model whose result is committed.
    pub serve: String,
    /// Candidate scoring the same state in [`SHADOW_LANE`]; never committed.
    pub shadow: Option<String>,
}

impl Route {
    /// The model the versioned commit accepts for this account.
    pub fn active_model(&self, taxonomy_version: u32) -> ActiveModel {
        ActiveModel {
            model_version: self.serve.clone(),
            taxonomy_version,
        }
    }
}

/// Canary bucket 0..1000 of an account for one candidate (independent per candidate, stable per account).
fn bucket(candidate: &str, account: &str) -> u16 {
    let mut h = Sha256::new();
    h.update(candidate.as_bytes());
    h.update([0]);
    h.update(account.as_bytes());
    let d = h.finalize();
    let mut first = [0u8; 8];
    first.copy_from_slice(&d[..8]);
    (u64::from_be_bytes(first) % 1000) as u16
}

/// Live rollout state: routes are read lock-free of model loads; changes are single plan swaps.
#[derive(Debug)]
pub struct Rollout {
    plan: RwLock<RolloutPlan>,
    generation: AtomicU64,
}

impl Rollout {
    /// Starts from a validated plan.
    pub fn new(plan: RolloutPlan) -> Result<Self, RolloutError> {
        plan.validate()?;
        Ok(Self {
            plan: RwLock::new(plan),
            generation: AtomicU64::new(0),
        })
    }

    /// The current plan.
    pub fn plan(&self) -> RolloutPlan {
        self.plan.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Plan changes since start.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// Route for one mailbox account.
    pub fn route(&self, mailbox_account: &str) -> Route {
        let plan = self.plan.read().unwrap_or_else(|p| p.into_inner());
        match &plan.candidate {
            None => Route {
                serve: plan.active.clone(),
                shadow: None,
            },
            Some(Candidate {
                model_version,
                stage: Stage::Shadow,
            }) => Route {
                serve: plan.active.clone(),
                shadow: Some(model_version.clone()),
            },
            Some(Candidate {
                model_version,
                stage: Stage::Canary { per_mille },
            }) => Route {
                serve: if bucket(model_version, mailbox_account) < *per_mille {
                    model_version.clone()
                } else {
                    plan.active.clone()
                },
                shadow: None,
            },
        }
    }

    fn swap(
        &self,
        change: impl FnOnce(&RolloutPlan) -> Result<RolloutPlan, RolloutError>,
    ) -> Result<RolloutPlan, RolloutError> {
        let mut plan = self.plan.write().unwrap_or_else(|p| p.into_inner());
        let next = change(&plan)?;
        next.validate()?;
        *plan = next.clone();
        self.generation.fetch_add(1, Ordering::SeqCst);
        Ok(next)
    }

    /// Sets (or re-stages) the candidate.
    pub fn set_candidate(&self, model: &str, stage: Stage) -> Result<RolloutPlan, RolloutError> {
        self.swap(|p| {
            Ok(RolloutPlan {
                candidate: Some(Candidate {
                    model_version: model.to_owned(),
                    stage,
                }),
                ..p.clone()
            })
        })
    }

    /// Canary candidate becomes active; the old active becomes the rollback target.
    pub fn promote(&self) -> Result<RolloutPlan, RolloutError> {
        self.swap(|p| match &p.candidate {
            Some(Candidate {
                model_version,
                stage: Stage::Canary { .. },
            }) => Ok(RolloutPlan {
                schema: p.schema.clone(),
                active: model_version.clone(),
                previous: Some(p.active.clone()),
                candidate: None,
            }),
            _ => Err(RolloutError::NotCanary),
        })
    }

    /// Instant rollback: drops the candidate if there is one, otherwise returns to the previous model.
    pub fn rollback(&self) -> Result<RolloutPlan, RolloutError> {
        self.swap(|p| {
            if p.candidate.is_some() {
                return Ok(RolloutPlan {
                    candidate: None,
                    ..p.clone()
                });
            }
            match &p.previous {
                Some(prev) => Ok(RolloutPlan {
                    schema: p.schema.clone(),
                    active: prev.clone(),
                    previous: None,
                    candidate: None,
                }),
                None => Err(RolloutError::NothingToRollBack),
            }
        })
    }
}

/// Where a message sits, for the reprocessing order.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Placement {
    /// In the current inbox view.
    CurrentInbox,
    /// Older history.
    History,
}

/// Lane to re-score a touched message whose committed result came from `committed_model`; `None` when the
/// serving model produced it. Never [`Lane::NewMail`]: a deploy does not compete with arriving mail.
pub fn reprocess_lane(committed_model: &str, route: &Route, placement: Placement) -> Option<Lane> {
    if committed_model == route.serve {
        return None;
    }
    Some(match placement {
        Placement::CurrentInbox => Lane::CatchUp,
        Placement::History => Lane::Background,
    })
}

/// Shadow comparison of one language cohort: counts only.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ShadowCohort {
    /// Pairs where both models classified.
    pub compared: u64,
    /// Pairs skipped because either side was `pending`.
    pub skipped_pending: u64,
    agreed: u64,
    /// Same per-user decision, with n and Wilson interval.
    pub decision_agreement: Proportion,
    /// Active said Important, candidate did not (safety signal).
    pub lost_important: u64,
    /// Candidate said Important, active did not.
    pub gained_important: u64,
    task_agreed: BTreeMap<String, u64>,
    /// Same top label per task.
    pub task_agreement: BTreeMap<String, Proportion>,
}

/// Decision counts of served results.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionCounts {
    /// Important.
    pub important: u64,
    /// Not important.
    pub not_important: u64,
    /// Needs review.
    pub needs_review: u64,
    /// Pending.
    pub pending: u64,
}

/// Aggregate rollout metrics: shadow agreement per language and served decision mix per model and language.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct RolloutMetrics {
    /// language → shadow comparison.
    pub shadow: BTreeMap<String, ShadowCohort>,
    /// model → language → decisions.
    pub served: BTreeMap<String, BTreeMap<String, DecisionCounts>>,
}

/// The lower-cased 2–3 letter primary subtag of a well-formed language tag (`tr-TR` → `tr`,
/// `en_US` → `en`), else `other`: only the primary subtag is kept, a tag is never stored as given.
fn language_bucket(tag: &str) -> String {
    let mut subtags = tag.split(['-', '_']);
    let primary = subtags.next().unwrap_or_default();
    let primary_ok =
        (2..=3).contains(&primary.len()) && primary.bytes().all(|b| b.is_ascii_alphabetic());
    let rest_ok =
        subtags.all(|s| (1..=8).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric()));
    if primary_ok && rest_ok {
        primary.to_ascii_lowercase()
    } else {
        "other".to_owned()
    }
}

fn top_label(labels: &BTreeMap<String, f32>) -> Option<&str> {
    labels
        .iter()
        .max_by(|a, b| a.1.total_cmp(b.1).then_with(|| b.0.cmp(a.0)))
        .map(|(l, _)| l.as_str())
}

impl RolloutMetrics {
    /// Adds one active/shadow pair of the same message.
    pub fn record_shadow(
        &mut self,
        language: &str,
        active: &CalibratedResult,
        shadow: &CalibratedResult,
    ) {
        let c = self.shadow.entry(language_bucket(language)).or_default();
        if active.status == ClassificationStatus::Pending
            || shadow.status == ClassificationStatus::Pending
        {
            c.skipped_pending += 1;
            return;
        }
        c.compared += 1;
        if active.decision == shadow.decision {
            c.agreed += 1;
        }
        let a_imp = active.decision == Decision::Important;
        let s_imp = shadow.decision == Decision::Important;
        c.lost_important += u64::from(a_imp && !s_imp);
        c.gained_important += u64::from(s_imp && !a_imp);
        c.decision_agreement = Proportion::of(c.agreed, c.compared);
        for (task, labels) in &active.tasks {
            let Some(other) = shadow.tasks.get(task) else {
                continue;
            };
            let same = top_label(labels).is_some() && top_label(labels) == top_label(other);
            let agreed = c.task_agreed.entry(task.clone()).or_default();
            *agreed += u64::from(same);
            let n = c.task_agreement.get(task).map_or(0, |p| p.n) + 1;
            let agreed = *agreed;
            c.task_agreement
                .insert(task.clone(), Proportion::of(agreed, n));
        }
    }

    /// Adds one committed (served) decision.
    pub fn record_served(&mut self, model_version: &str, language: &str, decision: Decision) {
        let c = self
            .served
            .entry(model_version.to_owned())
            .or_default()
            .entry(language_bucket(language))
            .or_default();
        match decision {
            Decision::Important => c.important += 1,
            Decision::NotImportant => c.not_important += 1,
            Decision::NeedsReview => c.needs_review += 1,
            Decision::Pending => c.pending += 1,
        }
    }
}
