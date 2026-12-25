// SPDX-License-Identifier: AGPL-3.0-only
//! P5.04 acceptance: the cross-tenant harness over every REST operation (I-09). Every operation of the
//! generated contract table (`generated::OPERATIONS`, from `contracts/openapi.yaml`) must have a declared
//! authorization in `routes::ROUTES`, public exactly where the contract is public, and every member route
//! passes the cross-tenant negatives with the production check. An operation added to the contract without a
//! route declaration fails here (shown red below).

use server_api::generated::OPERATIONS;
use server_api::routes::{LIVE, ROUTES};
use tenancy::authz::{self, ContractOperation, ExplicitCheck};
use tenancy::harness::{TenantFixture, check_surface};

fn contract() -> Vec<ContractOperation<'static>> {
    OPERATIONS
        .iter()
        .map(|o| ContractOperation {
            id: o.id,
            public: o.public,
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn every_rest_operation_is_authorized_and_cross_tenant_safe() {
    assert!(!OPERATIONS.is_empty());
    assert_eq!(
        check_surface(&contract(), ROUTES).await,
        Vec::<String>::new()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_live_channel_is_cross_tenant_safe() {
    // P5.13: `WS /v1/live` is not an OpenAPI operation; its declaration runs through the same negatives.
    let fixture = TenantFixture::start().await.expect("database");
    assert_eq!(
        fixture
            .cross_tenant_negatives(&ExplicitCheck, LIVE.access)
            .await,
        Vec::<String>::new()
    );
}

#[test]
fn every_p5_13_operation_needs_a_member() {
    // docs/api/rest.md endpoint map: me, snapshot, changes, actions and operations all need a token.
    for id in [
        "getMe",
        "getAccountSnapshot",
        "getAccountChanges",
        "createAction",
        "getOperation",
        "connectAccount",
        "disconnectAccount",
        "renewAccountCredential",
        "authorizeAccountOAuth",
    ] {
        let op = OPERATIONS.iter().find(|o| o.id == id).expect(id);
        assert!(!op.public, "{id}");
        let declared = ROUTES.iter().find(|d| d.id == id).expect(id);
        assert!(matches!(declared.access, authz::Access::Member(_)), "{id}");
    }
}

#[test]
fn public_operations_are_the_handshake_sign_in_and_provider_callback_only() {
    // docs/api/rest.md: only GET /health, GET /v1/capabilities (handshake), the P6.11 sign-in endpoints, which
    // run before any session exists, and the mail provider's P8.13 OAuth callback (a browser navigation from the
    // provider, bound to a single-use pending authorization) are public (no token).
    let mut public: Vec<_> = OPERATIONS
        .iter()
        .filter(|o| o.public)
        .map(|o| (o.method, o.path))
        .collect();
    public.sort();
    assert_eq!(
        public,
        vec![
            ("GET", "/health"),
            ("GET", "/v1/accounts/oauth/callback"),
            ("GET", "/v1/auth/authorize"),
            ("GET", "/v1/auth/callback"),
            ("GET", "/v1/capabilities"),
            ("POST", "/v1/auth/token"),
        ]
    );
    for o in OPERATIONS.iter().filter(|o| o.public) {
        assert_eq!(o.scope, "public", "{}", o.id);
    }
}

#[test]
fn an_unchecked_contract_operation_is_red() {
    let mut ops = contract();
    ops.push(ContractOperation {
        id: "undeclaredOperation",
        public: false,
    });
    assert_eq!(
        authz::coverage(&ops, ROUTES),
        vec!["unchecked operation undeclaredOperation: no declared authorization".to_owned()]
    );
}
