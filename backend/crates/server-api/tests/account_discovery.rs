// SPDX-License-Identifier: AGPL-3.0-only
//! P12.12 acceptance: `POST /v1/accounts/discovery` — autodiscovery for the "Other (IMAP/JMAP)" preset over the
//! shared service layer, against PostgreSQL and a scripted DNS / JMAP lookup.
//!
//! Expected behaviour from blueprint §7.2 ("Other: manual host, port and security settings with autodiscovery"),
//! ADR-0021, docs/architecture/providers.md#provider-presets and RFC 6186 / RFC 8314 / RFC 8620 §2.2, not from the
//! implementation:
//!
//! * order, first hit wins: a preset's own domain (no lookup at all) → MX of Google / Exchange Online (Workspace /
//!   Microsoft 365) → `_jmap._tcp` SRV → the JMAP well-known URL → `_imaps` / `_imap` + `_submissions` /
//!   `_submission` SRV → the `imap.<domain>` 993 / `smtp.<domain>` 465 guess;
//! * a host outside the address domain, and every guess, must be confirmed by the user (`confirm`);
//! * the answer is directly usable as `servers` of `POST /v1/accounts` with preset `other`;
//! * nothing is stored or audited; an address without a DNS domain is 400; no Idempotency-Key 400; no token 401;
//!   a non-member 404; a discovery that does not finish in time 503.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::accounts::JmapServer;
use service::discovery::{
    AccountDiscovery, DiscoverFuture, DiscoveryConfig, DiscoveryLookup, LookupDiscovery, SrvRecord,
};
use service::harness::*;

#[derive(Default)]
struct Calls {
    srv: HashMap<String, Vec<SrvRecord>>,
    mx: HashMap<String, Vec<String>>,
    jmap: Vec<String>,
    asked: Mutex<Vec<String>>,
}

/// One scripted SRV answer: priority, weight, port, target.
type SrvAnswer<'a> = (u16, u16, u16, &'a str);

/// Scripted DNS and JMAP answers; records every question.
#[derive(Clone, Default)]
struct Script(Arc<Calls>);

impl Script {
    fn build(srv: &[(&str, SrvAnswer<'_>)], mx: &[(&str, &str)], jmap: &[&str]) -> Self {
        let mut calls = Calls::default();
        for (name, (priority, weight, port, target)) in srv {
            calls
                .srv
                .entry((*name).to_owned())
                .or_default()
                .push(SrvRecord {
                    priority: *priority,
                    weight: *weight,
                    port: *port,
                    target: (*target).to_owned(),
                });
        }
        for (domain, host) in mx {
            calls
                .mx
                .entry((*domain).to_owned())
                .or_default()
                .push((*host).to_owned());
        }
        calls.jmap = jmap.iter().map(|u| (*u).to_owned()).collect();
        Script(Arc::new(calls))
    }

    fn asked(&self) -> Vec<String> {
        self.0.asked.lock().unwrap().clone()
    }
}

impl DiscoveryLookup for Script {
    async fn srv(&self, name: &str) -> Vec<SrvRecord> {
        self.0.asked.lock().unwrap().push(format!("SRV {name}"));
        self.0.srv.get(name).cloned().unwrap_or_default()
    }
    async fn mx(&self, domain: &str) -> Vec<String> {
        self.0.asked.lock().unwrap().push(format!("MX {domain}"));
        self.0.mx.get(domain).cloned().unwrap_or_default()
    }
    async fn jmap_well_known(&self, server: &JmapServer) -> bool {
        let url = server.start_url();
        self.0.asked.lock().unwrap().push(format!("JMAP {url}"));
        self.0.jmap.contains(&url)
    }
}

/// A discovery that never answers.
struct Hang;

impl AccountDiscovery for Hang {
    fn discover<'a>(&'a self, _address: &'a str) -> DiscoverFuture<'a> {
        Box::pin(std::future::pending())
    }
}

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> String {
        serde_json::from_slice::<serde_json::Value>(&self.body)
            .ok()
            .and_then(|v| v["error"]["code"].as_str().map(str::to_owned))
            .unwrap_or_default()
    }
    fn found(&self) -> wire::AccountDiscovery {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        serde_json::from_slice(&self.body).expect("AccountDiscovery")
    }
}

async fn send(app: &Router, req: wire::Request, user: Option<&str>) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    if let Some(u) = user {
        b = b.header("authorization", format!("Bearer {}", token(u)));
    }
    let body = req.body.map(Body::from).unwrap_or_else(Body::empty);
    let b = b.header("content-type", "application/json");
    let res = tower::ServiceExt::oneshot(app.clone(), b.body(body).expect("request"))
        .await
        .expect("infallible");
    let status = res.status().as_u16();
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply { status, body }
}

async fn discover(app: &Router, user: &str, org: Option<&str>, email: &str) -> Reply {
    send(
        app,
        wire::discover_account_settings_request(
            "d-1",
            None,
            org,
            &wire::DiscoverAccountRequest {
                email: email.to_owned(),
            },
        ),
        Some(user),
    )
    .await
}

fn app(f: &ApiFixture, discovery: Box<dyn AccountDiscovery>, timeout: Duration) -> Router {
    router(
        f.service
            .clone()
            .with_discovery(DiscoveryConfig { discovery, timeout }),
        InstanceConfig::default(),
    )
}

fn mail(host: &str, port: i64, security: wire::TlsMode) -> wire::MailServer {
    wire::MailServer {
        host: host.to_owned(),
        port,
        security,
    }
}

fn script() -> Script {
    Script::build(
        &[
            ("_jmap._tcp.jmap.example", (0, 1, 443, "mail.jmap.example.")),
            // Outside the address domain (a hoster): to be confirmed. Lower priority value wins.
            (
                "_imaps._tcp.kucuk.example",
                (10, 0, 993, "imap2.hoster.example."),
            ),
            (
                "_imaps._tcp.kucuk.example",
                (0, 5, 993, "imap.hoster.example."),
            ),
            (
                "_submission._tcp.kucuk.example",
                (0, 0, 587, "smtp.hoster.example."),
            ),
            // Inside the domain, STARTTLS only.
            ("_imap._tcp.ev.example", (0, 0, 143, "mail.ev.example.")),
            (
                "_submissions._tcp.ev.example",
                (0, 0, 465, "mail.ev.example."),
            ),
        ],
        &[
            ("firma.com.tr", "aspmx.l.google.com."),
            ("ofis.example", "ofis-example.mail.protection.outlook.com."),
        ],
        &["https://wk.example/.well-known/jmap"],
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn discovery_proposes_settings_in_the_blueprint_order() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = script();
    let app = app(
        &f,
        Box::new(LookupDiscovery(s.clone())),
        Duration::from_secs(5),
    );
    let accounts_before = f.count("SELECT count(*) FROM mailbox_accounts").await;
    let audit_before = f.count("SELECT count(*) FROM audit_events").await;

    // A preset's own domain: no lookup at all.
    let d = discover(&app, U_OWNER_A, Some(ORG_A), "zeynep@me.com")
        .await
        .found();
    assert_eq!(d.result, wire::DiscoveryResult::Preset);
    assert_eq!(d.provider_preset.as_deref(), Some("icloud"));
    assert_eq!(d.source, wire::DiscoverySource::KnownDomain);
    assert!(!d.confirm && d.servers.is_none());
    assert!(s.asked().is_empty(), "{:?}", s.asked());

    // MX of Google / Exchange Online → Workspace / Microsoft 365.
    let d = discover(&app, U_OWNER_A, Some(ORG_A), "ceo@firma.com.tr")
        .await
        .found();
    assert_eq!(
        (d.result, d.provider_preset.as_deref(), d.source),
        (
            wire::DiscoveryResult::Preset,
            Some("google_workspace"),
            wire::DiscoverySource::MxRecord
        )
    );
    let d = discover(&app, U_OWNER_A, Some(ORG_A), "ali@ofis.example")
        .await
        .found();
    assert_eq!(d.provider_preset.as_deref(), Some("microsoft_365"));

    // `_jmap._tcp` SRV inside the domain.
    let d = discover(&app, U_OWNER_A, Some(ORG_A), "a@jmap.example")
        .await
        .found();
    assert_eq!(
        (d.result, d.provider_preset.as_deref(), d.source, d.confirm),
        (
            wire::DiscoveryResult::Jmap,
            Some("other"),
            wire::DiscoverySource::Srv,
            false
        )
    );
    assert_eq!(
        d.servers,
        Some(wire::AccountServers {
            imap: None,
            smtp: None,
            jmap: Some(wire::JmapServerSetting {
                session_url: None,
                host: Some("mail.jmap.example".to_owned()),
                port: Some(443),
            }),
        })
    );

    // The JMAP well-known URL of the domain answers.
    let d = discover(&app, U_OWNER_A, Some(ORG_A), "c@wk.example")
        .await
        .found();
    assert_eq!(
        (d.result, d.source, d.confirm),
        (
            wire::DiscoveryResult::Jmap,
            wire::DiscoverySource::WellKnown,
            false
        )
    );
    assert_eq!(
        d.servers.unwrap().jmap.unwrap().host.as_deref(),
        Some("wk.example")
    );

    // IMAP / submission SRV at a hoster outside the domain: confirm.
    let d = discover(&app, U_OWNER_A, Some(ORG_A), "b@kucuk.example")
        .await
        .found();
    assert_eq!(
        (d.result, d.provider_preset.as_deref(), d.source, d.confirm),
        (
            wire::DiscoveryResult::Imap,
            Some("other"),
            wire::DiscoverySource::Srv,
            true
        )
    );
    let kucuk = d.servers.clone().unwrap();
    assert_eq!(
        kucuk,
        wire::AccountServers {
            imap: Some(mail("imap.hoster.example", 993, wire::TlsMode::ImplicitTls)),
            smtp: Some(mail("smtp.hoster.example", 587, wire::TlsMode::Starttls)),
            jmap: None,
        }
    );

    // STARTTLS IMAP and implicit-TLS submission inside the domain: no confirmation.
    let d = discover(&app, U_OWNER_A, Some(ORG_A), "ev@ev.example")
        .await
        .found();
    assert!(!d.confirm);
    assert_eq!(
        d.servers.unwrap(),
        wire::AccountServers {
            imap: Some(mail("mail.ev.example", 143, wire::TlsMode::Starttls)),
            smtp: Some(mail("mail.ev.example", 465, wire::TlsMode::ImplicitTls)),
            jmap: None,
        }
    );

    // Nothing found: the conventional guess (IDNA domain), to be confirmed.
    let d = discover(&app, U_OWNER_A, Some(ORG_A), "kullanıcı@şirket.com.tr")
        .await
        .found();
    assert_eq!(
        (d.result, d.source, d.confirm),
        (
            wire::DiscoveryResult::Imap,
            wire::DiscoverySource::Guess,
            true
        )
    );
    assert_eq!(
        d.servers.unwrap(),
        wire::AccountServers {
            imap: Some(mail(
                "imap.xn--irket-idb.com.tr",
                993,
                wire::TlsMode::ImplicitTls
            )),
            smtp: Some(mail(
                "smtp.xn--irket-idb.com.tr",
                465,
                wire::TlsMode::ImplicitTls
            )),
            jmap: None,
        }
    );

    // Discovery stores and audits nothing.
    assert_eq!(
        f.count("SELECT count(*) FROM mailbox_accounts").await,
        accounts_before
    );
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events").await,
        audit_before
    );

    // The proposal is directly usable as the servers of a connect with preset other.
    let r = send(
        &app,
        wire::connect_account_request(
            "c-1",
            None,
            Some(ORG_A),
            &wire::ConnectAccountRequest {
                provider_preset: "other".to_owned(),
                protocol: wire::MailProtocol::Imap,
                kind: None,
                email: "b@kucuk.example".to_owned(),
                auth_method: wire::CredentialMethod::Password,
                secret: Some("parola-1".to_owned()),
                servers: Some(kucuk),
            },
        ),
        Some(U_OWNER_A),
    )
    .await;
    assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
}

#[tokio::test(flavor = "multi_thread")]
async fn discovery_refuses_bad_input_strangers_and_slow_lookups() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = script();
    let app = app(
        &f,
        Box::new(LookupDiscovery(s.clone())),
        Duration::from_secs(5),
    );

    for email in [
        "no-at-sign",
        "user@",
        "@example.org",
        "user@localhost",
        "user@192.0.2.1",
        "",
    ] {
        let r = discover(&app, U_OWNER_A, Some(ORG_A), email).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{email:?}"
        );
    }
    let long = format!("{}@example.org", "a".repeat(250));
    let r = discover(&app, U_OWNER_A, Some(ORG_A), &long).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    assert!(s.asked().is_empty(), "{:?}", s.asked());

    // No Idempotency-Key, no token, not a member of the named organization, a malformed body.
    let mut nokey = wire::discover_account_settings_request(
        "d-2",
        None,
        Some(ORG_A),
        &wire::DiscoverAccountRequest {
            email: "b@kucuk.example".to_owned(),
        },
    );
    nokey
        .headers
        .retain(|(k, _)| *k != wire::headers::IDEMPOTENCY_KEY);
    let r = send(&app, nokey, Some(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    let r = send(
        &app,
        wire::discover_account_settings_request(
            "d-3",
            None,
            Some(ORG_A),
            &wire::DiscoverAccountRequest {
                email: "b@kucuk.example".to_owned(),
            },
        ),
        None,
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (401, "unauthorized"));
    for (user, org) in [
        (U_OWNER_B, ORG_A),
        (U_OUTSIDER, ORG_A),
        (U_OWNER_A, ORG_UNKNOWN),
    ] {
        let r = discover(&app, user, Some(org), "b@kucuk.example").await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{user} {org}"
        );
    }
    let mut malformed = wire::discover_account_settings_request(
        "d-4",
        None,
        Some(ORG_A),
        &wire::DiscoverAccountRequest {
            email: String::new(),
        },
    );
    malformed.body = Some("{\"mail\": 1}".to_owned());
    let r = send(&app, malformed, Some(U_OWNER_A)).await;
    assert_eq!((r.status, r.code().as_str()), (400, "bad_request"));
    assert!(s.asked().is_empty(), "{:?}", s.asked());

    // One's own organization works (the personal owner, no organization named).
    let d = discover(&app, U_PERSONAL, None, "b@kucuk.example")
        .await
        .found();
    assert_eq!(d.result, wire::DiscoveryResult::Imap);

    // A discovery that does not finish in time: 503, retryable.
    let slow = app_with_hang(&f);
    let r = discover(&slow, U_OWNER_A, Some(ORG_A), "b@kucuk.example").await;
    assert_eq!((r.status, r.code().as_str()), (503, "provider_unavailable"));
}

fn app_with_hang(f: &ApiFixture) -> Router {
    app(f, Box::new(Hang), Duration::from_millis(200))
}
