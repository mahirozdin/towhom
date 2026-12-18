// SPDX-License-Identifier: AGPL-3.0-only
//! Webhook delivery of the API process (P14.13; docs/api/webhooks.md, docs/self-hosting/deployment.md "API process
//! configuration", .claude/rules/ai-agents.md).
//!
//! With `TOWHOM_WEBHOOK_ROOT_KEY_FILE` set, the composition root enables webhook endpoints (`/v1/webhooks`) over
//! the shared service layer ([`service::webhooks::WebhookConfig`]): the endpoint secrets are derived from the root
//! key ([`events::webhooks::WebhookKeyring`]), every challenge and delivery goes through the SSRF egress guard
//! ([`service::webhook_http::GuardedWebhookTransport`]: public addresses only, plus the networks a self-hosted
//! operator lists), and [`deliver_until`] runs the delivery loop until shutdown. Every API process runs the loop;
//! the claim leases each delivery to one process (`FOR UPDATE SKIP LOCKED`), so several processes never post one
//! delivery twice at once (at-least-once overall: an expired lease is claimed again).
//!
//! The endpoint URL is stored field-encrypted with the mailbox services' field roots, so webhooks need
//! `--real-providers` (`TOWHOM_VAULT_DATABASE_URL_FILE` …).
//!
//! | Variable | Meaning |
//! |---|---|
//! | `TOWHOM_WEBHOOK_ROOT_KEY_FILE` | secret file holding the 32-byte webhook root key as 64 hex characters (`#` comments and blank lines ignored). Unset → no webhooks (registering answers `503`) and the other `TOWHOM_WEBHOOK_*` variables must be unset too. Replacing the key changes every endpoint's secret |
//! | `TOWHOM_WEBHOOK_PRIVATE_NETWORKS` | self-hosted only: CIDRs of private networks endpoints may sit on (spaces or commas); refused with `TOWHOM_BILLING=official_cloud`. Metadata addresses stay refused |
//! | `TOWHOM_WEBHOOK_ALLOW_HTTP` | self-hosted only: `true` accepts plain `http` endpoints (default `false`); refused on the official cloud |
//!
//! Errors name the variable, never its value or the key.

use std::time::Duration;

use egress::{Deployment as EgressDeployment, EgressGuard, EgressPolicy};
use events::webhooks::WebhookKeyring;
use service::Service;
use service::entitlements::Deployment;
use service::webhook_http::GuardedWebhookTransport;
use service::webhooks::WebhookConfig;
use zeroize::Zeroizing;

use crate::root::read_secret;

/// Deliveries claimed per round.
pub const BATCH: i32 = 100;
/// Pause between rounds when nothing was due.
pub const POLL: Duration = Duration::from_secs(2);
/// Longest pause after a failed round (database down): doubles from [`POLL`].
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// Rows of each table one retention round deletes ([`prune_until`]).
pub const PRUNE_BATCH: i32 = 1_000;
/// Pause between retention passes ([`prune_until`]).
pub const PRUNE_EVERY: Duration = Duration::from_secs(3_600);

/// Every webhook variable; with `TOWHOM_WEBHOOK_ROOT_KEY_FILE` unset the others must be unset.
const WEBHOOK_VARS: &[&str] = &[
    "TOWHOM_WEBHOOK_PRIVATE_NETWORKS",
    "TOWHOM_WEBHOOK_ALLOW_HTTP",
];

/// Webhook delivery as configured. `Debug` never shows the root key.
pub struct WebhookSettings {
    root: Zeroizing<[u8; 32]>,
    /// The egress policy of challenges and deliveries.
    pub policy: EgressPolicy,
    /// Whether plain `http` endpoints are accepted.
    pub allow_http: bool,
}

impl std::fmt::Debug for WebhookSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WebhookSettings")
            .field("policy", &self.policy)
            .field("allow_http", &self.allow_http)
            .finish_non_exhaustive()
    }
}

impl WebhookSettings {
    /// The service layer's webhook configuration: keyring, guarded transport and the `http` opt-in.
    pub fn config(&self) -> WebhookConfig {
        let mut transport =
            GuardedWebhookTransport::with_guard(EgressGuard::new(self.policy.clone()));
        if self.allow_http {
            transport = transport.allow_http();
        }
        WebhookConfig {
            keyring: WebhookKeyring::new(*self.root),
            transport: Box::new(transport),
            allow_http: self.allow_http,
        }
    }
}

/// Parses the root key file's text: exactly one non-comment line of 64 hex characters, not all zero.
pub fn parse_root_key(text: &str) -> Result<Zeroizing<[u8; 32]>, String> {
    let bad = || "TOWHOM_WEBHOOK_ROOT_KEY_FILE must hold one key of 64 hex characters".to_owned();
    let mut lines = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'));
    let line = lines.next().ok_or_else(bad)?;
    if lines.next().is_some() || line.len() != 64 || !line.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(bad());
    }
    let mut key = Zeroizing::new([0u8; 32]);
    for (i, pair) in line.as_bytes().chunks(2).enumerate() {
        let s = std::str::from_utf8(pair).map_err(|_| bad())?;
        key[i] = u8::from_str_radix(s, 16).map_err(|_| bad())?;
    }
    if key.iter().all(|b| *b == 0) {
        return Err("TOWHOM_WEBHOOK_ROOT_KEY_FILE holds an all-zero key".to_owned());
    }
    Ok(key)
}

/// Reads the webhook configuration through `var` (empty values already filtered out); `has_mail` = the mailbox
/// services are configured. `Ok(None)` when `TOWHOM_WEBHOOK_ROOT_KEY_FILE` is unset.
pub fn parse_webhooks(
    var: impl Fn(&str) -> Option<String>,
    has_mail: bool,
) -> Result<Option<WebhookSettings>, String> {
    let Some(path) = var("TOWHOM_WEBHOOK_ROOT_KEY_FILE") else {
        if let Some(set) = WEBHOOK_VARS.iter().find(|v| var(v).is_some()) {
            return Err(format!(
                "{set} is set but TOWHOM_WEBHOOK_ROOT_KEY_FILE is not: webhooks need the root key"
            ));
        }
        return Ok(None);
    };
    if !has_mail {
        return Err(
            "TOWHOM_WEBHOOK_ROOT_KEY_FILE needs the mailbox services (TOWHOM_VAULT_DATABASE_URL_FILE): endpoint URLs are field-encrypted"
                .to_owned(),
        );
    }
    let root = parse_root_key(&Zeroizing::new(read_secret(
        path.trim(),
        "TOWHOM_WEBHOOK_ROOT_KEY_FILE",
    )?))?;
    let official = Deployment::parse(var("TOWHOM_BILLING").as_deref())
        .map_err(|_| "TOWHOM_BILLING must be self_hosted or official_cloud".to_owned())?
        == Deployment::OfficialCloud;
    let allow_http = match var("TOWHOM_WEBHOOK_ALLOW_HTTP").as_deref().map(str::trim) {
        None | Some("false") => false,
        Some("true") => true,
        Some(_) => return Err("TOWHOM_WEBHOOK_ALLOW_HTTP must be true or false".to_owned()),
    };
    if official && allow_http {
        return Err(
            "TOWHOM_WEBHOOK_ALLOW_HTTP is refused on the official cloud: endpoints must be https"
                .to_owned(),
        );
    }
    let networks: Vec<String> = var("TOWHOM_WEBHOOK_PRIVATE_NETWORKS")
        .map(|v| {
            v.split(|c: char| c == ',' || c.is_whitespace())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if official && !networks.is_empty() {
        return Err(
            "TOWHOM_WEBHOOK_PRIVATE_NETWORKS is refused on the official cloud: public addresses only"
                .to_owned(),
        );
    }
    let deployment = if official {
        EgressDeployment::OfficialCloud
    } else {
        EgressDeployment::SelfHosted
    };
    let policy = EgressPolicy::from_operator_config(deployment, &networks).map_err(|_| {
        "TOWHOM_WEBHOOK_PRIVATE_NETWORKS must list CIDRs, e.g. 10.0.0.0/8".to_owned()
    })?;
    Ok(Some(WebhookSettings {
        root,
        policy,
        allow_http,
    }))
}

/// The delivery loop: claims and delivers due webhook deliveries ([`Service::deliver_due_webhooks`], [`BATCH`] at a
/// time) until `stop` turns `true`. A full batch is followed at once by the next round; otherwise the loop waits
/// `poll`. A failed round (database unavailable) waits with doubling backoff up to one minute. A stop during a
/// round takes effect when the round returns (each POST is bounded by the transport deadline).
pub async fn deliver_until(
    service: Service,
    mut stop: tokio::sync::watch::Receiver<bool>,
    poll: Duration,
) {
    let mut backoff = poll;
    loop {
        if *stop.borrow() {
            return;
        }
        let pause = match service.deliver_due_webhooks(BATCH).await {
            Ok(r) => {
                backoff = poll;
                let handled = r.delivered + r.failed + r.dead + r.skipped;
                if handled >= BATCH as usize {
                    Duration::ZERO
                } else {
                    poll
                }
            }
            Err(_) => {
                let pause = backoff;
                backoff = (backoff * 2).min(BACKOFF_MAX);
                pause
            }
        };
        if pause.is_zero() {
            continue;
        }
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            _ = tokio::time::sleep(pause) => {}
        }
    }
}

/// The webhook retention loop (P14.22): deletes events and finished deliveries older than the replay window
/// ([`Service::prune_webhook_history`], [`PRUNE_BATCH`] rows at a time, rounds back to back while a round fills
/// its batch) every `every`, until `stop` turns `true`. Runs in every API process whether or not webhooks are
/// configured (agents replay events without them); concurrent passes skip each other's locked rows. A failed
/// round waits for the next pass.
pub async fn prune_until(
    service: Service,
    mut stop: tokio::sync::watch::Receiver<bool>,
    every: Duration,
) {
    loop {
        if *stop.borrow() {
            return;
        }
        let pause = match service.prune_webhook_history(PRUNE_BATCH).await {
            Ok(r) if r.events >= PRUNE_BATCH as u64 || r.deliveries >= PRUNE_BATCH as u64 => {
                Duration::ZERO
            }
            _ => every,
        };
        if pause.is_zero() {
            continue;
        }
        tokio::select! {
            _ = stop.wait_for(|s| *s) => return,
            _ = tokio::time::sleep(pause) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn root_key_file_format() {
        let key = "ab".repeat(32);
        assert_eq!(
            *parse_root_key(&format!("# webhook root\n\n{key}\n")).expect("key"),
            [0xab; 32]
        );
        for bad in [
            String::new(),
            "# only a comment".to_owned(),
            "ab".repeat(31),
            "zz".repeat(32),
            format!("{key}\n{key}"),
        ] {
            let e = parse_root_key(&bad).expect_err("refused");
            assert!(!e.contains(&key), "{e}");
        }
        assert!(parse_root_key(&"00".repeat(32)).is_err());
    }
}
