// SPDX-License-Identifier: AGPL-3.0-only
//! Self-hosted versus official cloud billing (P15.07; blueprint §1, §2.2, ADR-0012, ADR-0013, I-12).
//!
//! * **Self-hosted is the default.** The open-source image run without billing configuration is a self-hosted
//!   instance: [`Deployment::parse`] of an unset value is [`Deployment::SelfHosted`]; only an explicit
//!   `official_cloud` turns the official billing on. A self-hosted instance must never fall back to Free plan
//!   limits because an operator left a variable out.
//! * **Entitlements.** Self-hosted → the local provider [`EntitlementMatrix::self_hosted`] (everything unlocked,
//!   no billing record read); a plan matrix is refused there rather than enforced. Official cloud → the operator's
//!   matrix, else the §2.1 proposal (P15.01).
//! * **No official billing calls.** [`Deployment::billing_vendor`] is the one gate in front of a
//!   [`BillingVendor`]: a self-hosted instance never gets the vendor back, so no webhook is verified, no
//!   subscription fetched or listed, and the subscription table never changes ([`BillingDisabled`]).
//! * **No usage limits.** The free-tier abuse controls ([`crate::abuse`]) refuse any configuration on a
//!   self-hosted instance.

use std::fmt;

use crate::entitlements::EntitlementMatrix;
use crate::subscription::BillingVendor;

/// Where this instance runs, as far as billing is concerned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Deployment {
    /// A self-hosted backend: local entitlements, everything unlocked, no billing.
    SelfHosted,
    /// The official cloud: plan matrix, payment vendor, credits and free-tier abuse controls.
    OfficialCloud,
}

/// A deployment configuration error.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeploymentError {
    /// Not `self_hosted` or `official_cloud`.
    UnknownDeployment,
    /// A plan matrix was configured on a self-hosted instance (which has no plans to enforce).
    MatrixOnSelfHosted,
}

impl fmt::Display for DeploymentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::UnknownDeployment => "unknown_deployment",
            Self::MatrixOnSelfHosted => "matrix_on_self_hosted",
        })
    }
}

impl std::error::Error for DeploymentError {}

/// A billing call on a self-hosted instance: refused before anything reaches a vendor.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BillingDisabled;

impl fmt::Display for BillingDisabled {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("billing_disabled")
    }
}

impl std::error::Error for BillingDisabled {}

impl Deployment {
    /// Parses the configured value: unset or blank → [`Deployment::SelfHosted`]; `self_hosted` or
    /// `official_cloud` (surrounding whitespace ignored); anything else is an error.
    pub fn parse(value: Option<&str>) -> Result<Self, DeploymentError> {
        match value.map(str::trim) {
            None | Some("") | Some("self_hosted") => Ok(Self::SelfHosted),
            Some("official_cloud") => Ok(Self::OfficialCloud),
            Some(_) => Err(DeploymentError::UnknownDeployment),
        }
    }

    /// Stable code.
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::SelfHosted => "self_hosted",
            Self::OfficialCloud => "official_cloud",
        }
    }

    /// The entitlement provider of this deployment. `matrix` is the operator's plan matrix, if one is configured.
    pub fn entitlements(
        &self,
        matrix: Option<EntitlementMatrix>,
    ) -> Result<EntitlementMatrix, DeploymentError> {
        match (self, matrix) {
            (Self::SelfHosted, None) => Ok(EntitlementMatrix::self_hosted()),
            (Self::SelfHosted, Some(_)) => Err(DeploymentError::MatrixOnSelfHosted),
            (Self::OfficialCloud, None) => Ok(EntitlementMatrix::proposed()),
            (Self::OfficialCloud, Some(m)) => Ok(m),
        }
    }

    /// The gate in front of every billing vendor call: the vendor on the official cloud, [`BillingDisabled`] on a
    /// self-hosted instance.
    pub fn billing_vendor<'v, V: BillingVendor>(
        &self,
        vendor: &'v V,
    ) -> Result<&'v V, BillingDisabled> {
        match self {
            Self::OfficialCloud => Ok(vendor),
            Self::SelfHosted => Err(BillingDisabled),
        }
    }
}
