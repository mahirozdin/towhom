// SPDX-License-Identifier: AGPL-3.0-only
//! P5.04 acceptance: the cross-tenant harness over every REST operation (I-09). Every operation of the
//! generated contract table (`generated::OPERATIONS`, from `contracts/openapi.yaml`) must have a declared
//! authorization in `routes::ROUTES`, public exactly where the contract is public, and every member route
//! passes the cross-tenant negatives with the production check. An operation added to the contract without a
//! route declaration fails here (shown red below).

use server_api::generated::OPERATIONS;
use server_api::routes::ROUTES;
use tenancy::authz::{self, ContractOperation};
use tenancy::harness::check_surface;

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

#[test]
fn public_operations_are_the_documented_handshake_only() {
    // docs/api/rest.md: only GET /health and GET /v1/capabilities are public (no token).
    let mut public: Vec<_> = OPERATIONS
        .iter()
        .filter(|o| o.public)
        .map(|o| (o.method, o.path))
        .collect();
    public.sort();
    assert_eq!(
        public,
        vec![("GET", "/health"), ("GET", "/v1/capabilities")]
    );
    for o in OPERATIONS.iter().filter(|o| o.public) {
        assert_eq!(o.scope, "public", "{}", o.id);
    }
}

#[test]
fn an_unchecked_contract_operation_is_red() {
    let mut ops = contract();
    ops.push(ContractOperation {
        id: "listMemberships",
        public: false,
    });
    assert_eq!(
        authz::coverage(&ops, ROUTES),
        vec!["unchecked operation listMemberships: no declared authorization".to_owned()]
    );
}
