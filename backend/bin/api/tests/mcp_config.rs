// SPDX-License-Identifier: AGPL-3.0-only
//! P14.04: the MCP server settings of the composition root (`TOWHOM_MCP_*`). Expected from docs/self-hosting
//! deployment and the MCP authorization specification: unset → no MCP endpoint; the public origin must be an
//! `https://` origin without a path; authorization servers are `https://` URLs; the list variables need the origin.

use api::root::parse_mcp;

fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let pairs: Vec<(String, String)> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
        .collect();
    move |name| {
        pairs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
    }
}

#[test]
fn mcp_is_served_only_with_a_valid_public_origin() {
    assert_eq!(parse_mcp(env(&[])).expect("ok"), None);
    let c = parse_mcp(env(&[
        ("TOWHOM_MCP_PUBLIC_ORIGIN", "https://api.örnek.test/"),
        (
            "TOWHOM_MCP_AUTHORIZATION_SERVERS",
            "https://auth.example.test",
        ),
        (
            "TOWHOM_MCP_ALLOWED_ORIGINS",
            "https://app.example.test, https://web.example.test",
        ),
    ]))
    .expect("ok")
    .expect("served");
    assert_eq!(c.public_origin, "https://api.örnek.test");
    assert_eq!(c.authorization_servers, ["https://auth.example.test"]);
    assert_eq!(
        c.allowed_origins,
        ["https://app.example.test", "https://web.example.test"]
    );
    assert_eq!(
        c.resource(agent_api::mcp::Profile::Full),
        "https://api.örnek.test/mcp"
    );

    for bad in [
        vec![("TOWHOM_MCP_PUBLIC_ORIGIN", "http://api.example.test")],
        vec![("TOWHOM_MCP_PUBLIC_ORIGIN", "https://api.example.test/v1")],
        vec![("TOWHOM_MCP_PUBLIC_ORIGIN", "https://")],
        vec![
            ("TOWHOM_MCP_PUBLIC_ORIGIN", "https://api.example.test"),
            (
                "TOWHOM_MCP_AUTHORIZATION_SERVERS",
                "http://auth.example.test",
            ),
        ],
        vec![("TOWHOM_MCP_ALLOWED_ORIGINS", "https://app.example.test")],
    ] {
        let err = parse_mcp(env(&bad)).unwrap_err();
        assert!(err.contains("TOWHOM_MCP_"), "{err}");
    }
}
