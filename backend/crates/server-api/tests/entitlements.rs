// SPDX-License-Identifier: AGPL-3.0-only
//! P15.01 acceptance: `GET /v1/entitlements` over HTTP and the plan's custom smart box count, through the shared
//! service layer, against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §2.1–§2.2, docs/product/commercial-model.md, ADR-0012, docs/api/rest.md
//! (`GET /v1/entitlements`, `profile:read`) and contracts/openapi.yaml — not from the implementation:
//!
//! * without a live entitlement record an organization is on the default plan of the §2.1 proposal (Free: 2
//!   mailboxes, 3 custom boxes, BYOK, no managed credits, low API limits), marked provisional (M11);
//! * a client's own claim never grants: plan headers, query parameters or a body change nothing;
//! * an `active` or `grace` record of a known plan grants that plan for that organization only; a revoked record or
//!   an unknown plan falls back to the default plan;
//! * classification is on and identical on every plan;
//! * the matrix is instance configuration: another matrix changes the answer;
//! * any active member may read it; no token is 401; a non-member, another tenant and an unknown organization 404;
//! * creating a custom smart box beyond the plan's count is refused (422 `invalid_policy`, `plan_limit_reached`),
//!   per member; a plan without a box limit allows more.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use serde_json::json;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::entitlements::Limit;
use service::harness::*;
use service::smart_boxes::SmartBoxConfig;

const ROW_B: &str = "01900000-0000-7000-8000-0000000e1b01";
const ROW_B2: &str = "01900000-0000-7000-8000-0000000e1b02";
const ROW_P: &str = "01900000-0000-7000-8000-0000000e1c01";
const ROW_A: &str = "01900000-0000-7000-8000-0000000e1a01";

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or_default()
    }

    fn entitlements(&self) -> wire::Entitlements {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        serde_json::from_slice(&self.body).expect("entitlements")
    }

    fn error(&self) -> (u16, String, String) {
        let v = self.json();
        (
            self.status,
            v["error"]["code"].as_str().unwrap_or_default().to_owned(),
            v["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        )
    }
}

async fn send(app: &Router, req: Request<Body>) -> Reply {
    let res = tower::ServiceExt::oneshot(app.clone(), req)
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

async fn call(app: &Router, user: Option<&str>, org: Option<&str>) -> Reply {
    let req = wire::get_entitlements_request(None, org);
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    if let Some(u) = user {
        b = b.header("authorization", format!("Bearer {}", token(u)));
    }
    send(app, b.body(Body::empty()).expect("request")).await
}

async fn create_box(app: &Router, user: &str, key: &str) -> Reply {
    let def = json!({
        "name": format!("Box {key}"),
        "version": 1,
        "semantic": [{"label": "a customer asks for payment or sends an invoice", "min_score": 0.8}],
        "action": "view_only"
    })
    .to_string();
    let req = wire::create_smart_box_request(
        key,
        None,
        Some(ORG_A),
        &wire::SmartBoxCreate { definition: def },
    );
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b
        .header("authorization", format!("Bearer {}", token(user)))
        .header("content-type", "application/json");
    send(
        app,
        b.body(Body::from(req.body.unwrap_or_default()))
            .expect("request"),
    )
    .await
}

fn limit(max: Option<i64>, soft_cap: Option<i64>) -> wire::EntitlementLimit {
    wire::EntitlementLimit {
        unlimited: max.is_none(),
        max,
        soft_cap,
    }
}

fn free(org: &str) -> wire::Entitlements {
    wire::Entitlements {
        organization_id: org.to_owned(),
        plan: "free".into(),
        status: wire::EntitlementStatus::Active,
        source: wire::EntitlementSource::Default,
        config_version: 1,
        provisional: true,
        classification: true,
        mailboxes: limit(Some(2), None),
        custom_smart_boxes: limit(Some(3), None),
        byok_ai: true,
        managed_ai_credits: false,
        api_tier: "low".into(),
        ai_trial_days: None,
    }
}

fn insert_row(id: &str, org: &str, plan: &str, status: &str) -> String {
    format!(
        "INSERT INTO entitlements (id, organization_id, plan, status, config_version)
         VALUES ('{id}', '{org}', '{plan}', '{status}', 1)"
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn entitlements_over_http() {
    let fx = ApiFixture::start().await.expect("fixture");
    let app = router(fx.service.clone(), InstanceConfig::default());

    // No live record: the default plan of the §2.1 proposal, provisional; every member may read it.
    assert_eq!(
        call(&app, Some(U_OWNER_A), Some(ORG_A))
            .await
            .entitlements(),
        free(ORG_A)
    );
    assert_eq!(
        call(&app, Some(U_READER_A), Some(ORG_A))
            .await
            .entitlements(),
        free(ORG_A)
    );
    assert_eq!(
        call(&app, Some(U_PERSONAL), None).await.entitlements(),
        free(ORG_P)
    );
    let raw = call(&app, Some(U_OWNER_A), Some(ORG_A)).await.json();
    assert!(
        raw.get("ai_trial_days").is_none(),
        "no trial on Free: {raw}"
    );

    // A client's own claim never grants: headers, query and body are ignored.
    let claim = Request::builder()
        .method("GET")
        .uri("/v1/entitlements?plan=ai&managed_ai_credits=true")
        .header("authorization", format!("Bearer {}", token(U_OWNER_A)))
        .header("X-Organization-Id", ORG_A)
        .header("X-Plan", "ai")
        .header(
            "X-Entitlements",
            r#"{"plan":"ai","custom_smart_boxes":{"unlimited":true}}"#,
        )
        .header("content-type", "application/json")
        .body(Body::from(r#"{"plan":"ai","status":"active"}"#))
        .expect("request");
    assert_eq!(send(&app, claim).await.entitlements(), free(ORG_A));

    // A live record grants its plan to that organization only.
    fx.exec(&insert_row(ROW_B, ORG_B, "ai", "active")).await;
    fx.exec(&insert_row(ROW_P, ORG_P, "pro", "grace")).await;
    let ai = call(&app, Some(U_OWNER_B), Some(ORG_B))
        .await
        .entitlements();
    assert_eq!(
        ai,
        wire::Entitlements {
            organization_id: ORG_B.into(),
            plan: "ai".into(),
            status: wire::EntitlementStatus::Active,
            source: wire::EntitlementSource::Subscription,
            config_version: 1,
            provisional: true,
            classification: true,
            mailboxes: limit(None, Some(20)),
            custom_smart_boxes: limit(None, None),
            byok_ai: true,
            managed_ai_credits: true,
            api_tier: "high".into(),
            ai_trial_days: Some(7),
        }
    );
    let pro = call(&app, Some(U_PERSONAL), None).await.entitlements();
    assert_eq!(
        (
            pro.plan.as_str(),
            pro.status,
            pro.source,
            pro.api_tier.as_str()
        ),
        (
            "pro",
            wire::EntitlementStatus::Grace,
            wire::EntitlementSource::Subscription,
            "medium"
        )
    );
    assert!(!pro.managed_ai_credits);
    assert!(
        pro.classification && ai.classification,
        "classification on every plan"
    );
    assert_eq!(
        call(&app, Some(U_OWNER_A), Some(ORG_A))
            .await
            .entitlements(),
        free(ORG_A)
    );

    // Tenancy: token required; non-members, other tenants and unknown organizations get 404.
    assert_eq!(
        call(&app, None, Some(ORG_A)).await.error().1,
        "unauthorized"
    );
    for (user, org) in [
        (U_OWNER_A, Some(ORG_B)),
        (U_OWNER_B, Some(ORG_A)),
        (U_OUTSIDER, Some(ORG_A)),
        (U_OWNER_A, Some(ORG_UNKNOWN)),
        (U_PERSONAL, Some(ORG_B)),
    ] {
        let r = call(&app, Some(user), org).await;
        assert_eq!(
            (r.status, r.error().1.as_str()),
            (404, "not_found"),
            "{user} {org:?}"
        );
    }

    // Revoked, then an unknown plan: back to the default plan, never more.
    fx.exec(&format!(
        "UPDATE entitlements SET status = 'revoked' WHERE id = '{ROW_B}'"
    ))
    .await;
    assert_eq!(
        call(&app, Some(U_OWNER_B), Some(ORG_B))
            .await
            .entitlements(),
        free(ORG_B)
    );
    fx.exec(&insert_row(ROW_B2, ORG_B, "platinum", "active"))
        .await;
    assert_eq!(
        call(&app, Some(U_OWNER_B), Some(ORG_B))
            .await
            .entitlements(),
        free(ORG_B)
    );

    // The matrix is instance configuration.
    let matrix = service::entitlements::EntitlementMatrix::from_json(
        r#"{"config_version": 3, "provisional": false, "default_plan": "starter",
            "plans": {"starter": {"mailboxes": {"max": 4}, "custom_smart_boxes": {"soft_cap": 9},
                                  "byok_ai": true, "managed_ai_credits": false, "api_tier": "basic"},
                      "platinum": {"mailboxes": {}, "custom_smart_boxes": {}, "byok_ai": true,
                                   "managed_ai_credits": true, "api_tier": "top", "ai_trial_days": 3}}}"#,
    )
    .expect("matrix");
    assert_eq!(
        matrix.plan("starter").unwrap().custom_smart_boxes,
        Limit::Unlimited { soft_cap: Some(9) }
    );
    let configured = router(
        fx.service.clone().with_entitlements(matrix),
        InstanceConfig::default(),
    );
    let starter = call(&configured, Some(U_OWNER_A), Some(ORG_A))
        .await
        .entitlements();
    assert_eq!(
        (
            starter.plan.as_str(),
            starter.config_version,
            starter.provisional
        ),
        ("starter", 3, false)
    );
    assert_eq!(starter.mailboxes, limit(Some(4), None));
    assert_eq!(starter.custom_smart_boxes, limit(None, Some(9)));
    assert!(starter.classification);
    let platinum = call(&configured, Some(U_OWNER_B), Some(ORG_B))
        .await
        .entitlements();
    assert_eq!(
        (
            platinum.plan.as_str(),
            platinum.source,
            platinum.ai_trial_days
        ),
        ("platinum", wire::EntitlementSource::Subscription, Some(3))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_plan_bounds_custom_smart_boxes_per_member() {
    let fx = ApiFixture::start().await.expect("fixture");
    let service = fx.service.clone().with_smart_boxes(SmartBoxConfig {
        active_model: "box-model-v1".to_owned(),
    });
    let app = router(service, InstanceConfig::default());

    // Free (no record): three custom boxes per member, the fourth is refused and nothing is stored.
    for i in 0..3 {
        let r = create_box(&app, U_OWNER_A, &format!("k-owner-{i}")).await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    }
    let r = create_box(&app, U_OWNER_A, "k-owner-3").await;
    assert_eq!(
        r.error(),
        (
            422,
            "invalid_policy".to_owned(),
            "plan_limit_reached".to_owned()
        ),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    // The replay of an existing box is not a new box.
    assert_eq!(create_box(&app, U_OWNER_A, "k-owner-0").await.status, 200);
    // Another member of the same organization has their own three.
    assert_eq!(create_box(&app, U_READER_A, "k-reader-0").await.status, 200);

    // On a plan without a box limit the fourth is allowed.
    fx.exec(&insert_row(ROW_A, ORG_A, "pro", "active")).await;
    let r = create_box(&app, U_OWNER_A, "k-owner-3").await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
}
