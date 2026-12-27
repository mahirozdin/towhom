// SPDX-License-Identifier: AGPL-3.0-only
//! P13.03 acceptance: organization AI policy in the shared service layer, against PostgreSQL — and mail works with
//! AI off.
//!
//! Expected behaviour comes from blueprint §11.1 / docs/architecture/ai-gateway.md ("Organization policy can
//! restrict providers/models or disable AI. With AI off, every mail function still works"), ADR-0010 (organization
//! policies `ai_models` / `byok`, evaluated deterministically, policy version auditable) and I-09 (tenant
//! isolation) — not from the implementation:
//!
//! * without a policy the organization sees every registered model and the auto router picks one;
//! * `{"ai_enabled": false}` empties the organization's model list and refuses every route, while another tenant is
//!   unaffected;
//! * with AI off, reading (snapshot, change feed, message context), acting (mark read), searching, drafting and
//!   sending all still work for that organization;
//! * an unreadable policy fails closed (AI off) and mail still works; an allow-list narrows list and router; a
//!   disabled or deleted policy row does not count; the route names the policy revision it used.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;

use ai_gateway::context::{ContextRequest, Representation};
use ai_gateway::mock::MockProvider;
use ai_gateway::{ModelCapabilities, ModelId, ModelRegistry, Operation, PolicyRef};
use domain::id::{DraftId, MailboxAccountId, MessageId, OrganizationId, UserId};
use service::actions::{ActionKind, ActionRequest, OperationStatus};
use service::drafts::DraftContent;
use service::harness::*;
use service::models::{
    AiRouteFailure, ModelSource, PolicyDenial, RouteError, RouteRequest, Selection, TaskType,
};
use service::search::SearchRequest;
use service::{Caller, Service};

const DOC: &str = r#"{"models": [
  {"id": "mock/writer-1", "provider": "mock", "display_name": "Mock writer", "source": "managed", "latency": "fast",
   "capabilities": {"complete": true, "structured_output": true, "rank": true, "stream": true,
                    "max_context_tokens": 8000, "max_output_tokens": 500, "languages": ["en", "tr"]},
   "pricing": {"pricing_version": "2026-12-01", "input_credits_per_1k_tokens": 3,
               "output_credits_per_1k_tokens": 15}},
  {"id": "own/chat", "provider": "own", "display_name": "Your own key", "source": "byok",
   "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": true,
                    "max_context_tokens": 8000, "max_output_tokens": 500}}
]}"#;

const POLICY_ID: &str = "01900000-0000-7000-8000-0000000f0a01";

const MAIL: &str = "From: Ayse <ayse@example.test>\r\nTo: bora@example.test\r\nSubject: Renewal\r\n\
MIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nPlease confirm the renewal before Friday.\r\n";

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

fn caps() -> ModelCapabilities {
    ModelCapabilities {
        complete: true,
        structured_output: true,
        rank: true,
        stream: true,
        max_context_tokens: 8000,
        max_output_tokens: 500,
        languages: vec![],
    }
}

fn compose() -> RouteRequest {
    RouteRequest {
        task: TaskType::Compose,
        operation: Operation::Complete,
        languages: vec!["tr".into()],
        context_tokens: 900,
        max_output_tokens: 300,
        sources: vec![ModelSource::Managed, ModelSource::Byok],
        selection: Selection::Auto,
    }
}

async fn listed(service: &Service, c: &Caller) -> Vec<String> {
    service
        .list_models(c)
        .await
        .expect("listing")
        .models
        .iter()
        .map(|m| m.entry.id.to_string())
        .collect()
}

async fn routed(service: &Service, c: &Caller) -> Result<String, AiRouteFailure> {
    service
        .route_ai(c, &compose())
        .await
        .map(|r| r.model().entry.id.to_string())
}

/// Every mail function of organization A, step by step; `round` keeps idempotency keys and draft IDs apart.
async fn mail_works(service: &Service, round: u8) {
    let owner = caller(U_OWNER_A, Some(ORG_A));
    let account: MailboxAccountId = id(ACCT_A);

    let snap = service
        .snapshot(&owner, account, None, None)
        .await
        .expect("snapshot with AI off");
    assert!(!snap.messages.is_empty(), "the inbox lists");
    service
        .changes(&owner, account, &snap.cursor, None)
        .await
        .expect("change feed with AI off");

    let ctx = service
        .message_context(
            &owner,
            account,
            id::<MessageId>(MSG_A[0]),
            &ContextRequest {
                representation: Representation::CleanText,
                max_tokens: None,
                max_raw_bytes: None,
            },
        )
        .await
        .expect("message body with AI off");
    assert!(ctx.content.contains("Please confirm the renewal"));

    let op = service
        .submit_action(
            &owner,
            &format!("ai-off-read-{round}"),
            &ActionRequest {
                account,
                kind: ActionKind::SetRead,
                messages: vec![id(MSG_A[0])],
                value: Some(true),
                target_folder: None,
                also_folders: Vec::new(),
                from_folder: None,
            },
        )
        .await
        .expect("mark read with AI off");
    assert_eq!(op.status, OperationStatus::Accepted);

    service
        .search(
            &owner,
            &SearchRequest {
                accounts: vec![account],
                text: Some("renewal".into()),
                ..SearchRequest::default()
            },
        )
        .await
        .expect("search with AI off");

    let draft: DraftId = id(&format!("01900000-0000-7000-8000-0000000de0{round:02}"));
    let view = service
        .create_draft(
            &owner,
            &format!("ai-off-draft-{round}"),
            account,
            draft,
            &DraftContent {
                to: vec!["bora@example.test".into()],
                cc: vec![],
                bcc: vec![],
                subject: "Re: Renewal".into(),
                body_text: "Onaylıyorum, teşekkürler.".into(),
                rich: None,
                from: None,
            },
            None,
            &[],
        )
        .await
        .expect("draft with AI off");
    let sent = service
        .send_draft(
            &owner,
            &format!("ai-off-send-{round}"),
            draft,
            view.revision,
            None,
            None,
            None,
        )
        .await
        .expect("send with AI off");
    assert_eq!(sent.status, OperationStatus::Accepted);
}

#[tokio::test(flavor = "multi_thread")]
async fn organization_ai_policy_narrows_ai_and_mail_works_with_ai_off() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", MAIL.as_bytes().to_vec());
    f.store_email(ORG_A, ACCT_A, "a@example.test").await;

    let registry = Arc::new(ModelRegistry::from_json(DOC).expect("valid document"));
    registry.register_provider(Arc::new(
        MockProvider::new("mock").with_model(ModelId::parse("mock/writer-1").unwrap(), caps()),
    ));
    registry.register_provider(Arc::new(
        MockProvider::new("own").with_model(ModelId::parse("own/chat").unwrap(), caps()),
    ));
    let service = f
        .service
        .clone()
        .with_models(registry.clone())
        .with_streams(mail.streams(Default::default()))
        .with_drafts(mail.drafts(f.app_pool().clone()))
        .with_search(mail.search(Default::default()));

    let a = caller(U_OWNER_A, Some(ORG_A));
    let a_reader = caller(U_READER_A, Some(ORG_A));
    let b = caller(U_OWNER_B, Some(ORG_B));
    let both = vec!["mock/writer-1".to_owned(), "own/chat".to_owned()];

    // No policy: every model; the router picks the fast model declaring Turkish.
    assert_eq!(listed(&service, &a).await, both);
    assert_eq!(routed(&service, &a).await.as_deref(), Ok("mock/writer-1"));
    mail_works(&service, 1).await;

    // AI off for organization A.
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, kind, document, revision)
         VALUES ('{POLICY_ID}', '{ORG_A}', 'organization', 'ai_models', '{{\"ai_enabled\": false}}', 4)"
    ))
    .await;
    assert!(listed(&service, &a).await.is_empty());
    assert!(listed(&service, &a_reader).await.is_empty());
    assert_eq!(
        routed(&service, &a).await,
        Err(AiRouteFailure::Route(RouteError::Policy(
            PolicyDenial::AiDisabled
        )))
    );
    let manual = RouteRequest {
        selection: Selection::Manual(ModelId::parse("own/chat").unwrap()),
        ..compose()
    };
    assert_eq!(
        service.route_ai(&a, &manual).await.err(),
        Some(AiRouteFailure::Route(RouteError::Policy(
            PolicyDenial::AiDisabled
        )))
    );
    // Another tenant and the personal organization are unaffected.
    assert_eq!(listed(&service, &b).await, both);
    assert_eq!(routed(&service, &b).await.as_deref(), Ok("mock/writer-1"));
    assert_eq!(listed(&service, &caller(U_PERSONAL, None)).await, both);
    // Every mail function still works.
    mail_works(&service, 2).await;

    // An unreadable policy fails closed; mail still works.
    f.exec(&format!(
        "UPDATE policies SET document = '{{\"ai_enabled\": \"maybe\"}}' WHERE id = '{POLICY_ID}'"
    ))
    .await;
    assert!(listed(&service, &a).await.is_empty());
    assert_eq!(
        routed(&service, &a).await,
        Err(AiRouteFailure::Route(RouteError::Policy(
            PolicyDenial::PolicyInvalid
        )))
    );
    mail_works(&service, 3).await;

    // An allow-list narrows the list and the router; the route names the policy revision.
    f.exec(&format!(
        "UPDATE policies SET document = '{{\"allowed_models\": [\"own/chat\"]}}' WHERE id = '{POLICY_ID}'"
    ))
    .await;
    assert_eq!(listed(&service, &a).await, ["own/chat"]);
    let route = service.route_ai(&a, &compose()).await.expect("route");
    // Each change bumps the row revision (row conventions): inserted at 4, changed twice.
    let revision = f
        .count(&format!(
            "SELECT revision FROM policies WHERE id = '{POLICY_ID}'"
        ))
        .await;
    assert_eq!(revision, 6);
    assert_eq!(route.model().entry.id.as_str(), "own/chat");
    assert_eq!(
        route.policy_refs(),
        [PolicyRef {
            id: POLICY_ID.into(),
            kind: "ai_models".into(),
            revision
        }]
    );
    // BYOK off on top: nothing is left for this request.
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, kind, document)
         VALUES ('01900000-0000-7000-8000-0000000f0a02', '{ORG_A}', 'organization', 'byok', '{{\"allowed\": false}}')"
    ))
    .await;
    assert!(listed(&service, &a).await.is_empty());
    assert_eq!(
        routed(&service, &a).await,
        Err(AiRouteFailure::Route(RouteError::NoEligibleModel))
    );

    // Disabled or deleted rows do not count.
    f.exec("UPDATE policies SET enabled = false WHERE kind = 'byok'")
        .await;
    f.exec(&format!(
        "UPDATE policies SET deleted_at = now() WHERE id = '{POLICY_ID}'"
    ))
    .await;
    assert_eq!(listed(&service, &a).await, both);
    assert!(
        service
            .route_ai(&a, &compose())
            .await
            .expect("route")
            .policy_refs()
            .is_empty()
    );

    // Without a registry nothing is eligible, and the listing is empty at revision 0.
    let bare = f.service.clone();
    assert_eq!(
        bare.route_ai(&a, &compose()).await.err(),
        Some(AiRouteFailure::Route(RouteError::NoEligibleModel))
    );
    assert_eq!(bare.list_models(&a).await.expect("listing").revision, 0);

    // Not a member: the organization stays invisible.
    assert_eq!(
        service
            .route_ai(&caller(U_OUTSIDER, Some(ORG_A)), &compose())
            .await
            .err(),
        Some(AiRouteFailure::Service(service::ServiceError::NotFound))
    );
}
