// SPDX-License-Identifier: AGPL-3.0-only
//! P16.05 acceptance: the push capability flag of `GET /v1/capabilities` (ADR-0013 "Degraded mode per surface",
//! docs/self-hosting/deployment.md "Push on a self-hosted instance"). Expected behaviour from those documents:
//!
//! * an instance without its own VAPID key reports `web_push: false` and no `vapid_public_key`;
//! * with a key it reports `web_push: true` and exactly that public key, which browsers bind subscriptions to;
//! * `web_push` is never true without a key (a client could not subscribe), and the key is never shown without it;
//! * without a relay or operator push the mobile mode is `none` (option C: degraded background notifications).

use axum::body::{Body, to_bytes};
use axum::http::Request;
use server_api::http::{InstanceConfig, router};
use service::harness::ApiFixture;
use tower::ServiceExt;

const KEY: &str =
    "BAq5EgKYnFoYlYKFbJCeSiwFRhmjtzBnQT6s5F8batQr0yMFHsC6y4DdM6Y-hVdZ3a1qXaDjEldpl9f8t0ccFGA";

async fn push(fx: &ApiFixture, instance: InstanceConfig) -> serde_json::Value {
    let res = router(fx.service.clone(), instance)
        .oneshot(
            Request::builder()
                .uri("/v1/capabilities")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status().as_u16(), 200);
    let body: serde_json::Value =
        serde_json::from_slice(&to_bytes(res.into_body(), 64 * 1024).await.unwrap()).unwrap();
    body["push"].clone()
}

#[tokio::test]
async fn push_flag_follows_the_instance_vapid_key_and_mobile_is_degraded() {
    let fx = ApiFixture::start().await.expect("PostgreSQL for API tests");

    let none = push(&fx, InstanceConfig::default()).await;
    assert_eq!(
        none,
        serde_json::json!({"web_push": false, "mobile": "none"})
    );

    let with_key = push(
        &fx,
        InstanceConfig {
            web_push: true,
            vapid_public_key: Some(KEY.to_owned()),
            ..InstanceConfig::default()
        },
    )
    .await;
    assert_eq!(
        with_key,
        serde_json::json!({"web_push": true, "mobile": "none", "vapid_public_key": KEY})
    );

    for inconsistent in [
        InstanceConfig {
            web_push: true,
            ..InstanceConfig::default()
        },
        InstanceConfig {
            vapid_public_key: Some(KEY.to_owned()),
            ..InstanceConfig::default()
        },
    ] {
        assert_eq!(
            push(&fx, inconsistent).await,
            serde_json::json!({"web_push": false, "mobile": "none"})
        );
    }
}
