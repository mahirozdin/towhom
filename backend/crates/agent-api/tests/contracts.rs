// SPDX-License-Identifier: AGPL-3.0-only
//! P14.04 acceptance: the MCP tool contracts (`contracts/mcp/*.json`) against the server and the REST contract.
//!
//! Expected behaviour from blueprint §13.3, docs/api/mcp.md, `.claude/rules/contracts.md` and ADR-0011 — not from the
//! implementation: every contract file is served (file stem = tool name) and declared in `tools::TOOLS`; each tool
//! names a REST contract operation and shares its scope and permission (one scope rule, one authorization, I-11);
//! every description documents side effects, limits, failure modes and approval behavior; arguments are a closed
//! JSON Schema object; read tools are never write tools and email-derived output is labelled untrusted; sending is
//! high-risk and approval-gated (I-08).

use std::path::Path;

use agent_api::tools::{SOURCES, TOOLS, contracts};
use server_api::generated::OPERATIONS;
use server_api::routes::ROUTES;
use tenancy::scopes::{APPROVAL_GATED_OPERATIONS, is_grantable, is_high_risk};

fn files() -> Vec<String> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../contracts/mcp");
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .expect("contracts/mcp exists")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "json"))
        .filter_map(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned()))
        .collect();
    names.sort();
    names
}

#[test]
fn every_contract_file_is_compiled_in_parsed_and_declared() {
    let sources: Vec<String> = SOURCES.iter().map(|(n, _)| (*n).to_owned()).collect();
    assert_eq!(sources, files());
    let parsed: Vec<String> = contracts().iter().map(|c| c.name.clone()).collect();
    assert_eq!(
        parsed, sources,
        "a contract failed to parse or its name differs from the file stem"
    );
    let mut declared: Vec<String> = TOOLS.iter().map(|d| d.id.to_owned()).collect();
    declared.sort();
    assert_eq!(declared, sources);
}

#[test]
fn every_tool_shares_its_rest_operation_scope_and_permission() {
    for c in contracts() {
        let op = OPERATIONS
            .iter()
            .find(|o| o.id == c.operation)
            .unwrap_or_else(|| panic!("{}: unknown operation {}", c.name, c.operation));
        assert_eq!(c.scope, op.scope, "{}", c.name);
        assert!(!op.public, "{}", c.name);
        assert!(is_grantable(&c.scope), "{}: first-party scope", c.name);
        let route = ROUTES.iter().find(|r| r.id == c.operation).expect("route");
        let tool = TOOLS.iter().find(|t| t.id == c.name).expect("declared");
        assert_eq!(tool.access, route.access, "{}", c.name);
        // A high-risk tool is only one that verifies a per-action approval itself (I-08).
        if is_high_risk(&c.scope) {
            assert!(
                APPROVAL_GATED_OPERATIONS.contains(&c.operation.as_str()),
                "{}",
                c.name
            );
            assert!(c.write, "{}", c.name);
        }
    }
    let send = contracts()
        .iter()
        .find(|c| c.name == "mail.messages.send")
        .expect("send tool");
    assert_eq!(send.scope, "mail:send");
}

#[test]
fn every_description_documents_effects_limits_failures_and_approval() {
    for c in contracts() {
        for section in ["Side effects:", "Limits:", "Failures:", "Approval:"] {
            assert!(c.description.contains(section), "{}: {section}", c.name);
        }
        assert!(!c.title.is_empty(), "{}", c.name);
        assert_eq!(c.input_schema["type"], "object", "{}", c.name);
        assert_eq!(c.input_schema["additionalProperties"], false, "{}", c.name);
        // Every write tool is idempotent through an explicit key.
        if c.write {
            let required = c.input_schema["required"].as_array().expect("required");
            assert!(
                required.iter().any(|r| r == "idempotency_key"),
                "{}",
                c.name
            );
        }
        if c.untrusted_output {
            assert!(c.description.contains("untrusted"), "{}", c.name);
        }
    }
    // Tools that return email-derived text label it; reads are not writes.
    for name in ["mail.search", "mail.context.get"] {
        let c = contracts().iter().find(|c| c.name == name).expect(name);
        assert!(c.untrusted_output && !c.write, "{name}");
    }
    for name in ["mail.boxes.list", "mail.boxes.query"] {
        let c = contracts().iter().find(|c| c.name == name).expect(name);
        assert!(!c.write, "{name}");
    }
}
