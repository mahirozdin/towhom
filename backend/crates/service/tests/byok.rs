// SPDX-License-Identifier: AGPL-3.0-only
//! P13.04 acceptance (E13): BYOK in the shared service layer, against PostgreSQL.
//!
//! Expected behaviour from blueprint §11.1 / docs/architecture/ai-gateway.md ("BYOK is free on every plan … keys are
//! stored in the backend vault with explicit consent … never logged or echoed … arbitrary custom model URLs are
//! subject to SSRF policy"), ADR-0012 ("BYOK requests never consume credits"), ADR-0010 (policy: BYOK allowed or
//! not; audit) and I-09/I-10 — not from the implementation:
//!
//! * a member stores their own key only with explicit consent; it is listed as metadata, never echoed, and the
//!   key text appears nowhere in the database (sealed in the vault), the audit trail or the log lines;
//! * a malformed key, no consent, a plaintext `http` URL, or a custom URL whose target is private, loopback,
//!   link-local/metadata or a reserved name is refused and nothing is stored;
//! * organization policy (`byok: {"allowed": false}`, provider allow-list, AI off) refuses storing (audited
//!   `denied`); revoking is always possible and takes effect at once;
//! * keys are per member and per organization: another member or tenant neither sees nor uses them;
//! * the router serves a BYOK model only to a member holding a key for its provider — after revoke, no longer;
//! * no credit-ledger entry is ever written for BYOK.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use ai_gateway::mock::MockProvider;
use ai_gateway::{ByokConsent, ByokError, ModelRegistry, Operation, PolicyDenial};
use domain::id::{OrganizationId, UserId};
use egress::{AddressClass, EgressError, EgressGuard, EgressPolicy, Resolve};
use service::ai_requests::{AiConfig, AiTaskRequest, FixedAccess, MemoryLedger};
use service::ai_search::AiSearchRequest;
use service::byok::{ByokConfig, ByokFailure, ByokKeyRequest};
use service::harness::*;
use service::models::{AiRouteFailure, ModelSource, RouteError, RouteRequest, Selection, TaskType};
use service::search::SearchLimits;
use service::streams::StreamLimits;
use service::{Caller, Service, ServiceError};
use storage::harness;
use storage::vault::byok::ByokWriter;
use storage::vault::{FileKek, SecretBytes};

const KEY: &str = "canary-BYOK-7f3a9c2e11d04b";
const PUBLIC: &str = "https://models.example.com/v1";

const DOC: &str = r#"{"models": [
  {"id": "mock/writer-1", "provider": "mock", "display_name": "Mock writer", "source": "managed",
   "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                    "max_context_tokens": 8000, "max_output_tokens": 500},
   "pricing": {"pricing_version": "2026-12-01", "input_credits_per_1k_tokens": 3,
               "output_credits_per_1k_tokens": 15}},
  {"id": "own/chat", "provider": "own", "display_name": "Your own key", "source": "byok", "latency": "fast",
   "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                    "max_context_tokens": 8000, "max_output_tokens": 500}}
]}"#;

/// Scripted DNS: `*.example.com` is public, `internal.example.net` private, `meta.example.net` link-local.
struct Dns;

impl Resolve for Dns {
    async fn lookup(&self, name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        let ip: IpAddr = match name {
            n if n.ends_with(".example.com") => "93.184.216.34".parse().unwrap(),
            "internal.example.net" => "10.1.2.3".parse().unwrap(),
            "meta.example.net" => "169.254.169.254".parse().unwrap(),
            "rebind.example.net" => "127.0.0.1".parse().unwrap(),
            _ => return Err(io::Error::other("nxdomain")),
        };
        Ok(vec![SocketAddr::new(ip, port)])
    }
}

fn id<T: std::str::FromStr>(s: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    s.parse().expect("fixture id")
}

fn caller(user: &str, org: Option<&str>) -> Caller {
    Caller {
        user: id::<UserId>(user),
        organization: org.map(id::<OrganizationId>),
        authenticated_at_s: None,
    }
}

fn put(provider: &str, key: &str, url: Option<&str>, accepted: bool) -> ByokKeyRequest {
    ByokKeyRequest {
        provider: provider.to_owned(),
        key: SecretBytes::copy_from_str(key),
        base_url: url.map(str::to_owned),
        consent: ByokConsent {
            accepted,
            version: "byok-consent-2026-12".to_owned(),
        },
    }
}

fn byok_only() -> RouteRequest {
    RouteRequest {
        task: TaskType::Compose,
        operation: Operation::Complete,
        languages: vec![],
        context_tokens: 500,
        max_output_tokens: 200,
        sources: vec![ModelSource::Byok],
        selection: Selection::Auto,
    }
}

async fn routed(service: &Service, c: &Caller) -> Result<String, AiRouteFailure> {
    service
        .route_ai(c, &byok_only())
        .await
        .map(|r| r.model().entry.id.to_string())
}

async fn stored_rows(f: &ApiFixture) -> i64 {
    f.count("SELECT count(*) FROM byok_secrets").await
}

#[tokio::test]
async fn byok_keys_with_consent_policy_ssrf_revoke_and_no_credits() {
    let f = ApiFixture::start().await.expect("fixture");
    let registry = Arc::new(ModelRegistry::from_json(DOC).expect("valid document"));
    registry.register_provider(Arc::new(MockProvider::new("mock")));
    registry.register_provider(Arc::new(MockProvider::new("own")));

    let a = caller(U_OWNER_A, Some(ORG_A));
    let a_reader = caller(U_READER_A, Some(ORG_A));
    let b = caller(U_OWNER_B, Some(ORG_B));

    // Not configured: unavailable, never a silent success.
    assert_eq!(
        f.service.list_byok_keys(&a).await.err(),
        Some(ByokFailure::Service(ServiceError::Unavailable))
    );

    let vault = harness::login_pool(f.admin_pool(), storage::VAULT_ROLE)
        .await
        .expect("vault login");
    let kek = FileKek::from_roots(&[(1, VAULT_ROOT)], 1).expect("kek");
    let service = f
        .service
        .clone()
        .with_models(registry.clone())
        .with_byok(ByokConfig {
            store: Box::new(ByokWriter::new(vault, kek)),
            url_guard: Box::new(EgressGuard::with_resolver(
                EgressPolicy::official_cloud(),
                Dns,
            )),
        });

    // Before any key: no BYOK model for anyone.
    assert_eq!(
        routed(&service, &a).await,
        Err(AiRouteFailure::Route(RouteError::NoEligibleModel))
    );

    domain::log::start_capture();

    // Refusals: nothing reaches the vault.
    let refusals: Vec<(ByokKeyRequest, ByokFailure)> = vec![
        (
            put("own", KEY, None, false),
            ByokFailure::Invalid(ByokError::ConsentRequired),
        ),
        (
            put("own", "sk-has space-123", None, true),
            ByokFailure::Invalid(ByokError::InvalidKey),
        ),
        (
            put("own", "sk-abc\r\nX: 1-xyz", None, true),
            ByokFailure::Invalid(ByokError::InvalidKey),
        ),
        (
            put("Own Provider", KEY, None, true),
            ByokFailure::Invalid(ByokError::InvalidProvider),
        ),
        (
            put("own", KEY, Some("http://models.example.com/v1"), true),
            ByokFailure::Invalid(ByokError::InvalidUrl),
        ),
        (
            put(
                "own",
                KEY,
                Some("https://user:pw@models.example.com/v1"),
                true,
            ),
            ByokFailure::Invalid(ByokError::InvalidUrl),
        ),
        (
            put("own", KEY, Some("https://internal.example.net/v1"), true),
            ByokFailure::Url(EgressError::Denied(AddressClass::Private)),
        ),
        (
            put("own", KEY, Some("https://meta.example.net/latest"), true),
            ByokFailure::Url(EgressError::Denied(AddressClass::Metadata)),
        ),
        (
            put("own", KEY, Some("https://169.254.169.254/latest"), true),
            ByokFailure::Url(EgressError::Denied(AddressClass::Metadata)),
        ),
        (
            put("own", KEY, Some("https://rebind.example.net/v1"), true),
            ByokFailure::Url(EgressError::Denied(AddressClass::Loopback)),
        ),
        (
            put("own", KEY, Some("https://localhost/v1"), true),
            ByokFailure::Url(EgressError::InvalidHost),
        ),
        (
            put("own", KEY, Some("https://nowhere.example.org/v1"), true),
            ByokFailure::Url(EgressError::DnsFailed),
        ),
    ];
    for (request, expected) in refusals {
        assert_eq!(
            service.put_byok_key(&a, &request, None).await.err(),
            Some(expected.clone()),
            "{expected:?}"
        );
        let shown = format!("{expected:?} {request:?}");
        assert!(!shown.contains("canary"), "never echoed: {shown}");
    }
    assert_eq!(
        stored_rows(&f).await,
        0,
        "nothing stored by a refused request"
    );

    // With consent and a public https endpoint: stored, listed as metadata only.
    let info = service
        .put_byok_key(&a, &put("own", KEY, Some(PUBLIC), true), Some("req-byok-1"))
        .await
        .expect("store");
    assert_eq!(info.provider, "own");
    assert_eq!(info.base_url.as_deref(), Some(PUBLIC));
    assert_eq!(info.consent_version, "byok-consent-2026-12");
    let listed = service.list_byok_keys(&a).await.expect("list");
    assert_eq!(listed, vec![info.clone()]);
    assert!(!format!("{listed:?}").contains("canary"));

    // Per member and per tenant: another member, another tenant, an outsider see nothing.
    assert!(
        service
            .list_byok_keys(&a_reader)
            .await
            .expect("reader")
            .is_empty()
    );
    assert!(service.list_byok_keys(&b).await.expect("b").is_empty());
    assert!(matches!(
        service
            .list_byok_keys(&caller(U_OWNER_B, Some(ORG_A)))
            .await,
        Err(ByokFailure::Service(_))
    ));
    assert!(matches!(
        service.list_byok_keys(&caller(U_OUTSIDER, None)).await,
        Err(ByokFailure::Service(_))
    ));
    // B cannot revoke A's key by naming the provider in its own organization.
    assert_eq!(service.revoke_byok_key(&b, "own", None).await, Ok(false));

    // Routing: the key holder gets the BYOK model; other members and tenants do not.
    assert_eq!(routed(&service, &a).await.as_deref(), Ok("own/chat"));
    assert_eq!(
        routed(&service, &a_reader).await,
        Err(AiRouteFailure::Route(RouteError::NoEligibleModel))
    );
    assert_eq!(
        routed(&service, &b).await,
        Err(AiRouteFailure::Route(RouteError::NoEligibleModel))
    );

    // Never echoed or persisted in clear: not in any table (sealed), not in the audit trail, not in a log line.
    assert_eq!(
        f.canary_hits(&[KEY, "7f3a9c2e11d04b"]).await,
        Vec::<String>::new()
    );
    let lines = domain::log::finish_capture().join("\n");
    assert!(
        !lines.contains("canary") && !lines.contains("7f3a9c"),
        "{lines}"
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'ai.byok_key.store' AND outcome = 'succeeded'
               AND target_ref LIKE 'byok_secret:%' AND request_id = 'req-byok-1'"
        )
        .await,
        1
    );

    // Policy: BYOK off → storing refused (audited), the existing key no longer routes, revoke still works.
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, kind, document)
         VALUES ('01900000-0000-7000-8000-0000000f0b01', '{ORG_A}', 'organization', 'byok', '{{\"allowed\": false}}')"
    ))
    .await;
    assert_eq!(
        service
            .put_byok_key(&a, &put("own", KEY, None, true), None)
            .await
            .err(),
        Some(ByokFailure::Policy(PolicyDenial::SourceNotAllowed))
    );
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'ai.byok_key.store' AND outcome = 'denied'")
            .await,
        1
    );
    assert_eq!(
        routed(&service, &a).await,
        Err(AiRouteFailure::Route(RouteError::NoEligibleModel))
    );
    f.exec("UPDATE policies SET enabled = false WHERE kind = 'byok'")
        .await;
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, kind, document)
         VALUES ('01900000-0000-7000-8000-0000000f0b02', '{ORG_A}', 'organization', 'ai_models',
                 '{{\"allowed_providers\": [\"mock\"]}}')"
    ))
    .await;
    assert_eq!(
        service
            .put_byok_key(&a, &put("own", KEY, None, true), None)
            .await
            .err(),
        Some(ByokFailure::Policy(PolicyDenial::ProviderNotAllowed))
    );
    f.exec("UPDATE policies SET document = '{\"ai_enabled\": false}' WHERE kind = 'ai_models'")
        .await;
    assert_eq!(
        service
            .put_byok_key(&a, &put("own", KEY, None, true), None)
            .await
            .err(),
        Some(ByokFailure::Policy(PolicyDenial::AiDisabled))
    );
    f.exec("UPDATE policies SET enabled = false").await;

    // Replace without a URL, then revoke: gone at once, the router no longer serves it.
    let replaced = service
        .put_byok_key(&a, &put("own", "sk-second-key-0001", None, true), None)
        .await
        .expect("replace");
    assert_ne!(replaced.id, info.id);
    assert_eq!(
        service.list_byok_keys(&a).await.expect("list"),
        vec![replaced]
    );
    assert_eq!(
        service.revoke_byok_key(&a, "own", Some("req-byok-2")).await,
        Ok(true)
    );
    assert_eq!(service.revoke_byok_key(&a, "own", None).await, Ok(false));
    assert!(service.list_byok_keys(&a).await.expect("list").is_empty());
    assert_eq!(stored_rows(&f).await, 0);
    assert_eq!(
        routed(&service, &a).await,
        Err(AiRouteFailure::Route(RouteError::NoEligibleModel))
    );
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'ai.byok_key.revoke'")
            .await,
        1
    );

    // No credit use, ever.
    assert_eq!(f.count("SELECT count(*) FROM credit_ledger").await, 0);
}

/// `rival/chat` (listed first, so auto prefers it) and `own/chat`: both BYOK, both rank and complete.
const TWO_BYOK: &str = r#"{"models": [
  {"id": "rival/chat", "provider": "rival", "display_name": "Rival key", "source": "byok", "latency": "fast",
   "capabilities": {"complete": true, "structured_output": false, "rank": true, "stream": false,
                    "max_context_tokens": 32000, "max_output_tokens": 2000}},
  {"id": "own/chat", "provider": "own", "display_name": "Your own key", "source": "byok", "latency": "fast",
   "capabilities": {"complete": true, "structured_output": false, "rank": true, "stream": false,
                    "max_context_tokens": 32000, "max_output_tokens": 2000}}
]}"#;

fn two_byok() -> Arc<ModelRegistry> {
    let caps = ai_gateway::ModelCapabilities {
        complete: true,
        structured_output: false,
        rank: true,
        stream: false,
        max_context_tokens: 32000,
        max_output_tokens: 2000,
        languages: vec![],
    };
    let r = ModelRegistry::from_json(TWO_BYOK).expect("registry");
    for (provider, model) in [("rival", "rival/chat"), ("own", "own/chat")] {
        r.register_provider(Arc::new(
            MockProvider::new(provider)
                .with_model(ai_gateway::ModelId::parse(model).expect("id"), caps.clone()),
        ));
    }
    Arc::new(r)
}

fn summary(model: Option<&str>) -> AiTaskRequest {
    AiTaskRequest {
        task: TaskType::Summary,
        account: id(ACCT_A),
        messages: vec![id(MSG_A[0])],
        draft_text: None,
        instruction: None,
        target_language: None,
        model: model.map(str::to_owned),
        allow_provider_switch: false,
        max_output_tokens: Some(200),
        output_schema: None,
    }
}

fn ask_search(model: Option<&str>) -> AiSearchRequest {
    AiSearchRequest {
        account: id(ACCT_A),
        question: "When is the renewal due?".to_owned(),
        query: None,
        local: vec![id(MSG_A[0])],
        local_complete: true,
        target_language: None,
        model: model.map(str::to_owned),
        allow_provider_switch: false,
        max_output_tokens: Some(200),
    }
}

/// P13 review r1: `POST /v1/ai/requests` and `POST /v1/ai/search` route a BYOK model only to a member holding a
/// stored key for its provider, like `route_ai` — manual or auto, and no longer after revoke.
#[tokio::test(flavor = "multi_thread")]
async fn ai_requests_and_search_use_byok_only_for_the_callers_stored_providers() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        b"From: Ayse <ayse@example.test>\r\nTo: a@example.test\r\nSubject: Renewal\r\n\r\nThe renewal is due on Friday.\r\n"
            .to_vec(),
    );
    f.exec(&format!(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES ('01900000-0000-7000-8000-0000000c0b01', '{ORG_A}', '{U_OWNER_A}', 'ai_processing',
                 'ai-processing/1', 'granted')"
    ))
    .await;
    let vault = harness::login_pool(f.admin_pool(), storage::VAULT_ROLE)
        .await
        .expect("vault login");
    let kek = FileKek::from_roots(&[(1, VAULT_ROOT)], 1).expect("kek");
    let ledger = Arc::new(MemoryLedger::new());
    let service = f
        .service
        .clone()
        .with_streams(mail.streams(StreamLimits::default()))
        .with_search(mail.search(SearchLimits::default()))
        .with_models(two_byok())
        .with_byok(ByokConfig {
            store: Box::new(ByokWriter::new(vault, kek)),
            url_guard: Box::new(EgressGuard::with_resolver(
                EgressPolicy::official_cloud(),
                Dns,
            )),
        })
        .with_ai(AiConfig {
            ledger: ledger.clone(),
            access: Arc::new(FixedAccess(vec![ModelSource::Byok])),
            timeout: Duration::from_secs(10),
        });
    // P21.11: the `ai` flag needs all three: requests, a model whose provider is here, and the store for its keys.
    let ai = || AiConfig {
        ledger: ledger.clone(),
        access: Arc::new(FixedAccess(vec![ModelSource::Byok])),
        timeout: Duration::from_secs(10),
    };
    assert!(service.offers_ai());
    assert!(!f.service.offers_ai());
    assert!(!f.service.clone().with_ai(ai()).offers_ai());
    assert!(!f.service.clone().with_models(two_byok()).offers_ai());
    assert!(
        !f.service
            .clone()
            .with_models(two_byok())
            .with_ai(ai())
            .offers_ai(),
        "models for the member's own key without a key store"
    );
    let a = caller(U_OWNER_A, Some(ORG_A));
    let chosen_unfit = ServiceError::AiUnavailable("The chosen model cannot serve this request");
    let none_fits = ServiceError::AiUnavailable("No model can serve this request");

    // No key at all: no BYOK model, manual or auto.
    for (n, model, expected) in [
        (1, Some("rival/chat"), &chosen_unfit),
        (2, None, &none_fits),
    ] {
        let r = service
            .ai_request(&a, &format!("r-{n}"), &summary(model))
            .await;
        assert_eq!(r.err().as_ref(), Some(expected), "ai_request {model:?}");
        let r = service
            .ai_search(&a, &format!("s-{n}"), &ask_search(model))
            .await;
        assert_eq!(r.err().as_ref(), Some(expected), "ai_search {model:?}");
    }

    // A key for `own` only: `rival/chat` stays unavailable; auto and manual use `own/chat`.
    service
        .put_byok_key(&a, &put("own", KEY, None, true), None)
        .await
        .expect("store");
    let r = service
        .ai_request(&a, "r-3", &summary(Some("rival/chat")))
        .await;
    assert_eq!(r.err().as_ref(), Some(&chosen_unfit), "manual rival");
    let r = service
        .ai_search(&a, "s-3", &ask_search(Some("rival/chat")))
        .await;
    assert_eq!(r.err().as_ref(), Some(&chosen_unfit), "manual rival search");
    for (n, model) in [(4, None), (5, Some("own/chat"))] {
        let out = service
            .ai_request(&a, &format!("r-{n}"), &summary(model))
            .await
            .expect("own key serves the request");
        assert_eq!(out.model.to_string(), "own/chat");
        let out = service
            .ai_search(&a, &format!("s-{n}"), &ask_search(model))
            .await
            .expect("own key serves the search");
        assert_eq!(out.answer.expect("answer").model.to_string(), "own/chat");
    }

    // Revoked: no longer.
    assert!(
        service
            .revoke_byok_key(&a, "own", None)
            .await
            .expect("revoke")
    );
    let r = service
        .ai_request(&a, "r-6", &summary(Some("own/chat")))
        .await;
    assert_eq!(r.err().as_ref(), Some(&chosen_unfit), "after revoke");
    let r = service.ai_search(&a, "s-6", &ask_search(None)).await;
    assert_eq!(r.err().as_ref(), Some(&none_fits), "after revoke search");
    assert!(ledger.entries().is_empty(), "BYOK never touches the ledger");
}

/// P13.12 (P13 review r0): a request the organization's AI policy denies is audited with the revision of the
/// policy that denied it — `ai_models` at revision 3 → `policy_version = 3` on the `denied` row, for both
/// `POST /v1/ai/requests` and `POST /v1/ai/search`.
#[tokio::test(flavor = "multi_thread")]
async fn ai_requests_denied_by_policy_audit_the_policy_version() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        b"From: Ayse <ayse@example.test>\r\nTo: a@example.test\r\nSubject: Renewal\r\n\r\nThe renewal is due on Friday.\r\n"
            .to_vec(),
    );
    f.exec(&format!(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES ('01900000-0000-7000-8000-0000000c0b02', '{ORG_A}', '{U_OWNER_A}', 'ai_processing',
                 'ai-processing/1', 'granted')"
    ))
    .await;
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, kind, document, revision)
         VALUES ('01900000-0000-7000-8000-0000000f0b02', '{ORG_A}', 'organization', 'ai_models',
                 '{{\"ai_enabled\": false}}', 3)"
    ))
    .await;
    let service = f
        .service
        .clone()
        .with_streams(mail.streams(StreamLimits::default()))
        .with_search(mail.search(SearchLimits::default()))
        .with_models(two_byok())
        .with_ai(AiConfig {
            ledger: Arc::new(MemoryLedger::new()),
            access: Arc::new(FixedAccess(vec![ModelSource::Managed, ModelSource::Byok])),
            timeout: Duration::from_secs(10),
        });
    let a = caller(U_OWNER_A, Some(ORG_A));

    let r = service.ai_request(&a, "pv-r", &summary(None)).await;
    assert!(
        matches!(r, Err(ServiceError::AiUnavailable(_))),
        "AI off denies the request: {r:?}"
    );
    let r = service.ai_search(&a, "pv-s", &ask_search(None)).await;
    assert!(
        matches!(r, Err(ServiceError::AiUnavailable(_))),
        "AI off denies the search: {:?}",
        r.err()
    );
    for action in ["ai.request", "ai.search"] {
        assert_eq!(
            f.count(&format!(
                "SELECT count(*) FROM audit_events
                  WHERE action = '{action}' AND outcome = 'denied' AND policy_version = 3"
            ))
            .await,
            1,
            "{action}: the denied row names policy revision 3"
        );
    }
}
