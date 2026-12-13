// SPDX-License-Identifier: AGPL-3.0-only
//! The fake payment vendor: the billing sandbox for tests and the P6 exit gate (P15.03).
//!
//! It keeps its own truth per subscription and, for every change, returns the signed webhook [`Delivery`] a
//! real vendor would send — tests decide whether that delivery arrives, arrives twice, arrives late or is lost.
//! Signing follows the common vendor scheme: header `t=<unix ms>,v1=<hex HMAC-SHA256(secret, "<t>." + body)>`,
//! several `v1` entries allowed; verification accepts the current and any previous secret (rotation) and refuses
//! a timestamp outside the tolerance window. It never talks to a network or to a real vendor.

use std::collections::BTreeMap;
use std::sync::Mutex;

use domain::id::OrganizationId;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use super::{
    BillingEvent, BillingEventKind, BillingVendor, VendorError, VendorSnapshot, WebhookError,
    parse_event, transition,
};

type HmacSha256 = Hmac<Sha256>;

/// One signed webhook delivery.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Delivery {
    /// The signature header value.
    pub signature: String,
    /// The raw JSON body.
    pub body: Vec<u8>,
    /// The event ID inside the body.
    pub event_id: String,
}

#[derive(Debug, Default)]
struct Truth {
    subscriptions: BTreeMap<String, VendorSnapshot>,
    next_event: u64,
    next_subscription: u64,
}

/// The sandbox vendor.
#[derive(Debug)]
pub struct FakeVendor {
    secret: Vec<u8>,
    previous: Vec<Vec<u8>>,
    tolerance_ms: u64,
    truth: Mutex<Truth>,
}

impl FakeVendor {
    /// A vendor signing with `secret`; deliveries are accepted within `tolerance_ms` of their timestamp.
    pub fn new(secret: &[u8], tolerance_ms: u64) -> Self {
        FakeVendor {
            secret: secret.to_vec(),
            previous: Vec::new(),
            tolerance_ms,
            truth: Mutex::default(),
        }
    }

    /// Also verifies deliveries signed with `secret` (rotation).
    pub fn with_previous_secret(mut self, secret: &[u8]) -> Self {
        self.previous.push(secret.to_vec());
        self
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Truth> {
        self.truth.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The signature header for `body` signed at `t_ms` with the current secret.
    pub fn sign(&self, body: &[u8], t_ms: u64) -> String {
        format!("t={t_ms},v1={}", hex(&tag(&self.secret, t_ms, body)))
    }

    /// Starts a trial for `organization` on `plan`; returns the new subscription ID and its delivery.
    pub fn start_trial(
        &self,
        organization: OrganizationId,
        plan: &str,
        at_ms: u64,
        period_end_ms: Option<u64>,
    ) -> (String, Delivery) {
        let id = {
            let mut t = self.lock();
            t.next_subscription += 1;
            format!("sub_{}", t.next_subscription)
        };
        let d = self.change(
            &id,
            Some(organization),
            BillingEventKind::TrialStarted,
            Some(plan),
            at_ms,
            period_end_ms,
        );
        (id, d)
    }

    /// A successful payment on `plan` (purchase, renewal, recovery, reactivation or plan change).
    pub fn activate(
        &self,
        id: &str,
        plan: &str,
        at_ms: u64,
        period_end_ms: Option<u64>,
    ) -> Delivery {
        self.change(
            id,
            None,
            BillingEventKind::Activated,
            Some(plan),
            at_ms,
            period_end_ms,
        )
    }

    /// A failed payment.
    pub fn fail_payment(&self, id: &str, at_ms: u64) -> Delivery {
        self.change(id, None, BillingEventKind::PaymentFailed, None, at_ms, None)
    }

    /// A cancellation.
    pub fn cancel(&self, id: &str, at_ms: u64) -> Delivery {
        self.change(id, None, BillingEventKind::Canceled, None, at_ms, None)
    }

    /// The end of the subscription.
    pub fn expire(&self, id: &str, at_ms: u64) -> Delivery {
        self.change(id, None, BillingEventKind::Expired, None, at_ms, None)
    }

    /// A signed delivery of a (re)sent event for `id` that does **not** change the vendor's truth — a late
    /// redelivery of a past event under a fresh event ID.
    pub fn event_at(&self, id: &str, kind: BillingEventKind, plan: &str, at_ms: u64) -> Delivery {
        let (organization, event_id) = {
            let mut t = self.lock();
            t.next_event += 1;
            let org = t
                .subscriptions
                .get(id)
                .expect("known subscription")
                .organization;
            (org, format!("evt_{}", t.next_event))
        };
        self.delivery(&event_id, id, organization, kind, plan, at_ms, None)
    }

    fn change(
        &self,
        id: &str,
        organization: Option<OrganizationId>,
        kind: BillingEventKind,
        plan: Option<&str>,
        at_ms: u64,
        period_end_ms: Option<u64>,
    ) -> Delivery {
        let (event_id, snap) = {
            let mut t = self.lock();
            t.next_event += 1;
            let event_id = format!("evt_{}", t.next_event);
            let prev = t.subscriptions.get(id).cloned();
            let next = transition(prev.as_ref().map(|s| s.state), kind)
                .unwrap_or_else(|| panic!("sandbox misuse: {kind:?} after {prev:?}"));
            let snap = VendorSnapshot {
                subscription_id: id.to_owned(),
                organization: organization
                    .or(prev.as_ref().map(|p| p.organization))
                    .expect("organization of a new subscription"),
                state: next,
                plan: plan
                    .map(str::to_owned)
                    .or(prev.as_ref().map(|p| p.plan.clone()))
                    .expect("plan of a new subscription"),
                period_end_ms: period_end_ms.or(prev.as_ref().and_then(|p| p.period_end_ms)),
                as_of_ms: at_ms,
            };
            t.subscriptions.insert(id.to_owned(), snap.clone());
            (event_id, snap)
        };
        self.delivery(
            &event_id,
            id,
            snap.organization,
            kind,
            &snap.plan,
            at_ms,
            period_end_ms,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn delivery(
        &self,
        event_id: &str,
        id: &str,
        organization: OrganizationId,
        kind: BillingEventKind,
        plan: &str,
        at_ms: u64,
        period_end_ms: Option<u64>,
    ) -> Delivery {
        let body = serde_json::json!({
            "id": event_id,
            "type": kind.as_str(),
            "subscription": id,
            "organization": organization.to_string(),
            "plan": plan,
            "occurred_at_ms": at_ms,
            "period_end_ms": period_end_ms,
        })
        .to_string()
        .into_bytes();
        Delivery {
            signature: self.sign(&body, at_ms),
            body,
            event_id: event_id.to_owned(),
        }
    }
}

impl BillingVendor for FakeVendor {
    fn verify_webhook(
        &self,
        signature: &str,
        body: &[u8],
        now_ms: u64,
    ) -> Result<BillingEvent, WebhookError> {
        let (t_ms, tags) = parse_header(signature)?;
        if now_ms.abs_diff(t_ms) > self.tolerance_ms {
            return Err(WebhookError::OutsideTolerance);
        }
        let ok = std::iter::once(&self.secret)
            .chain(self.previous.iter())
            .any(|secret| {
                tags.iter()
                    .any(|t| mac(secret, t_ms, body).verify_slice(t).is_ok())
            });
        if !ok {
            return Err(WebhookError::BadSignature);
        }
        parse_event(body)
    }

    fn fetch_subscription(&self, id: &str) -> Result<VendorSnapshot, VendorError> {
        self.lock()
            .subscriptions
            .get(id)
            .cloned()
            .ok_or(VendorError::NotFound)
    }

    fn list_subscriptions(&self) -> Result<Vec<String>, VendorError> {
        Ok(self.lock().subscriptions.keys().cloned().collect())
    }
}

fn mac(secret: &[u8], t_ms: u64, body: &[u8]) -> HmacSha256 {
    let mut mac =
        <HmacSha256 as KeyInit>::new_from_slice(secret).expect("HMAC takes any key length");
    mac.update(t_ms.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);
    mac
}

fn tag(secret: &[u8], t_ms: u64, body: &[u8]) -> Vec<u8> {
    mac(secret, t_ms, body).finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.is_empty() || !s.len().is_multiple_of(2) || s.len() > 128 {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// `t=<ms>,v1=<hex>[,v1=<hex>…]`; unknown keys are ignored.
fn parse_header(header: &str) -> Result<(u64, Vec<Vec<u8>>), WebhookError> {
    if header.len() > 1024 {
        return Err(WebhookError::MalformedSignature);
    }
    let mut t = None;
    let mut tags = Vec::new();
    for part in header.split(',') {
        let (k, v) = part
            .trim()
            .split_once('=')
            .ok_or(WebhookError::MalformedSignature)?;
        match k {
            "t" => {
                t = Some(
                    v.parse::<u64>()
                        .map_err(|_| WebhookError::MalformedSignature)?,
                )
            }
            "v1" => tags.push(unhex(v).ok_or(WebhookError::MalformedSignature)?),
            _ => {}
        }
    }
    match t {
        Some(t) if !tags.is_empty() => Ok((t, tags)),
        _ => Err(WebhookError::MalformedSignature),
    }
}
