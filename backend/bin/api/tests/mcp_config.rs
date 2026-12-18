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

/// P14.12: the MCP OAuth flow is served only next to the MCP server, with an `https://` consent URL; its issuer is
/// the MCP public origin and its resources are both profiles.
#[test]
fn mcp_oauth_needs_the_mcp_server_and_an_https_consent_url() {
    use api::root::parse_mcp_oauth;
    let origin = ("TOWHOM_MCP_PUBLIC_ORIGIN", "https://api.örnek.test");
    let mcp = parse_mcp(env(&[origin])).expect("ok");
    assert_eq!(
        parse_mcp_oauth(env(&[origin]), mcp.as_ref()).expect("ok"),
        None
    );
    let consent = (
        "TOWHOM_MCP_CONSENT_URL",
        "https://app.örnek.test/mcp/consent",
    );
    let c = parse_mcp_oauth(env(&[origin, consent]), mcp.as_ref())
        .expect("ok")
        .expect("served");
    assert_eq!(c.issuer, "https://api.örnek.test");
    assert_eq!(c.consent_url, "https://app.örnek.test/mcp/consent");
    assert_eq!(
        c.resources,
        [
            "https://api.örnek.test/mcp",
            "https://api.örnek.test/mcp/read-only"
        ]
    );
    // P14 review r1: only loopback proxies are trusted by default; TOWHOM_TRUSTED_PROXIES lists the others.
    let lan = "192.168.1.20".parse().unwrap();
    assert!(
        c.trusted_proxies
            .iter()
            .any(|b| b.contains("127.0.0.1".parse().unwrap()))
    );
    assert!(
        c.trusted_proxies
            .iter()
            .any(|b| b.contains("::1".parse().unwrap()))
    );
    assert!(!c.trusted_proxies.iter().any(|b| b.contains(lan)));
    let listed = parse_mcp_oauth(
        env(&[
            origin,
            consent,
            ("TOWHOM_TRUSTED_PROXIES", "172.18.0.0/16, fd00::/8 10.0.0.7"),
        ]),
        mcp.as_ref(),
    )
    .expect("ok")
    .expect("served")
    .trusted_proxies;
    for (ip, trusted) in [
        ("172.18.4.5", true),
        ("172.19.0.1", false),
        ("fd12::1", true),
        ("10.0.0.7", true),
        ("10.0.0.8", false),
        ("127.0.0.1", false),
        ("192.168.1.20", false),
    ] {
        let ip = ip.parse().unwrap();
        assert_eq!(listed.iter().any(|b| b.contains(ip)), trusted, "{ip}");
    }
    for bad in ["172.18.0.0/33", "proxy.local", "::1/129"] {
        let err = parse_mcp_oauth(
            env(&[origin, consent, ("TOWHOM_TRUSTED_PROXIES", bad)]),
            mcp.as_ref(),
        )
        .unwrap_err();
        assert!(err.contains("TOWHOM_TRUSTED_PROXIES"), "{bad}: {err}");
        assert!(!err.contains(bad), "{bad}: {err}");
    }
    // Without the MCP server, or with a non-https or fragment URL, the configuration is refused.
    let err = parse_mcp_oauth(env(&[consent]), None).unwrap_err();
    assert!(err.contains("TOWHOM_MCP_PUBLIC_ORIGIN"), "{err}");
    for bad in [
        "http://app.example.test/mcp/consent",
        "https://app.example.test/mcp/consent#x",
        "https://",
        "app.example.test/consent",
    ] {
        let err = parse_mcp_oauth(
            env(&[origin, ("TOWHOM_MCP_CONSENT_URL", bad)]),
            mcp.as_ref(),
        )
        .unwrap_err();
        assert!(err.contains("TOWHOM_MCP_CONSENT_URL"), "{bad}: {err}");
    }
}

/// P14.12: `towhom-api mcp-stdio` arguments and its token: one provider mode, optional `--read-only`; exactly one of
/// `TOWHOM_MCP_TOKEN_FILE` / `TOWHOM_MCP_TOKEN`, an agent token, never echoed in an error.
#[test]
fn mcp_stdio_command_arguments_and_token() {
    use api::{ProviderMode, StdioConfig, stdio_token};
    let c = StdioConfig::from_args(["--fake-provider"]).expect("ok");
    assert_eq!((c.provider, c.read_only), (ProviderMode::Fake, false));
    let c = StdioConfig::from_args(["--read-only", "--real-providers"]).expect("ok");
    assert_eq!((c.provider, c.read_only), (ProviderMode::Real, true));
    for bad in [
        vec![],
        vec!["--read-only"],
        vec!["--fake-provider", "--real-providers"],
        vec!["--fake-provider", "--listen"],
    ] {
        assert!(StdioConfig::from_args(bad.clone()).is_err(), "{bad:?}");
    }

    let secret =
        "twg_01900000-0000-7000-8000-00000000a0a0.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ";
    assert_eq!(
        stdio_token(env(&[("TOWHOM_MCP_TOKEN", secret)])).expect("ok"),
        secret
    );
    let dir = std::env::temp_dir().join(format!("towhom-mcp-token-{}", std::process::id()));
    std::fs::write(&dir, format!("{secret}\n")).expect("write");
    let path = dir.to_string_lossy().into_owned();
    assert_eq!(
        stdio_token(env(&[("TOWHOM_MCP_TOKEN_FILE", &path)])).expect("ok"),
        secret
    );
    let both = stdio_token(env(&[
        ("TOWHOM_MCP_TOKEN", secret),
        ("TOWHOM_MCP_TOKEN_FILE", &path),
    ]));
    std::fs::remove_file(&dir).ok();
    assert!(both.is_err());
    for bad in [
        vec![],
        vec![("TOWHOM_MCP_TOKEN", "twa_session-token-ğ")],
        vec![("TOWHOM_MCP_TOKEN", "twg_a b")],
        vec![("TOWHOM_MCP_TOKEN_FILE", "/nonexistent/towhom-token")],
    ] {
        let err = stdio_token(env(&bad)).unwrap_err();
        assert!(
            !err.contains("twa_session") && !err.contains("twg_a b"),
            "{err}"
        );
    }
}
