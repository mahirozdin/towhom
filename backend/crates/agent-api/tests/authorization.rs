// SPDX-License-Identifier: AGPL-3.0-only
//! P5.04 acceptance: the cross-tenant harness over every MCP tool (I-09). Each tool contract in
//! `contracts/mcp/*.json` (file stem = tool name, docs/api/mcp.md) needs a declaration in
//! `tools::TOOLS`; a tool is never public; every tool passes the cross-tenant negatives with the production
//! check. A tool contract without a declaration fails here (shown red below).

use std::path::Path;

use agent_api::tools::TOOLS;
use tenancy::authz::{self, Access, ContractOperation, Declared};
use tenancy::harness::check_surface;

fn tool_contracts() -> Vec<String> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/mcp");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread")]
async fn every_mcp_tool_is_authorized_and_cross_tenant_safe() {
    let names = tool_contracts();
    // MCP tools always need a token: the contract side is never public.
    let contract: Vec<ContractOperation<'_>> = names
        .iter()
        .map(|n| ContractOperation {
            id: n,
            public: false,
        })
        .collect();
    assert_eq!(check_surface(&contract, TOOLS).await, Vec::<String>::new());
    assert!(TOOLS.iter().all(|t| t.access != Access::Public));
}

#[test]
fn an_undeclared_or_public_tool_is_red() {
    let contract = [ContractOperation {
        id: "search_messages",
        public: false,
    }];
    // Against an empty table (TOOLS itself now declares the real tools, P14.04).
    assert_eq!(
        authz::coverage(&contract, &[]),
        vec!["unchecked operation search_messages: no declared authorization".to_owned()]
    );
    let public = [Declared {
        id: "search_messages",
        access: Access::Public,
    }];
    assert_eq!(
        authz::coverage(&contract, &public),
        vec!["search_messages: needs a token in the contract but declared public".to_owned()]
    );
}
