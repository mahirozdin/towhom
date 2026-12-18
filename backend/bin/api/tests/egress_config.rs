// SPDX-License-Identifier: AGPL-3.0-only
//! P16.16 acceptance: the operator's private-network allow list for provider egress.
//!
//! Expected behaviour (TODO P16.16; blueprint §14.1 / SECURITY.md rule 6 via the `egress` crate; docs/self-hosting/
//! deployment.md "API process configuration" and "Worker process configuration"): a self-hosted instance opens no
//! private network by default, so a mail server inside the compose network is refused by the SSRF guard until the
//! operator lists its network. `TOWHOM_EGRESS_PRIVATE_ALLOW` (CIDRs, separated by commas or spaces) is read the same
//! way by the API process (`--real-providers` mailbox services) and the worker:
//!
//! * unset or blank → self-hosted with no private network (private addresses refused);
//! * listed CIDRs → private addresses inside them are reachable, every other private address stays refused, and the
//!   cloud metadata endpoint stays refused even when its network is listed;
//! * a list with `TOWHOM_EGRESS=official_cloud` or an entry that is not a CIDR → a configuration error naming the
//!   variable and never echoing the value.

use std::net::IpAddr;

use egress::{AddressClass, EgressError, EgressGuard, EgressPolicy};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const ROOT: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";

fn temp_dir(tag: &str) -> std::path::PathBuf {
    let base = std::env::var_os("TMPDIR")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join(format!("towhom-egress-config-{}-{tag}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The secret files both processes need, plus `extra`; returns a variable lookup (empty values count as unset, as in
/// the composition roots).
fn env(tag: &str, extra: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> + Clone {
    let dir = temp_dir(tag);
    let file = |name: &str, text: &str| {
        let p = dir.join(name);
        std::fs::write(&p, text).unwrap();
        p.to_string_lossy().into_owned()
    };
    let mut pairs: Vec<(String, String)> = vec![
        (
            "DATABASE_URL".into(),
            "postgres://app:app-pw@db/towhom".into(),
        ),
        (
            "TOWHOM_VAULT_DATABASE_URL_FILE".into(),
            file("vault", "postgres://vault:vault-pw@db/towhom"),
        ),
        (
            "TOWHOM_KEK_FILE".into(),
            file("kek", &format!("v1 = {ROOT}\n")),
        ),
        (
            "TOWHOM_FIELD_ROOTS_FILE".into(),
            file("roots", &format!("v1 = {ROOT}\n")),
        ),
        (
            "TOWHOM_STREAM_KEYS_FILE".into(),
            file("stream_keys", &format!("1:{ROOT}\n")),
        ),
        ("TOWHOM_WORKER_ID".into(), "w1".into()),
    ];
    for (k, v) in extra {
        pairs.push(((*k).to_owned(), (*v).to_owned()));
    }
    move |k: &str| {
        pairs
            .iter()
            .rev()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.clone())
            .filter(|v| !v.trim().is_empty())
    }
}

/// The provider egress policy each process builds from `extra`.
fn policies(tag: &str, extra: &[(&str, &str)]) -> [Result<EgressPolicy, String>; 2] {
    let var = env(tag, extra);
    let api =
        api::mail::parse_mail(var.clone()).map(|m| m.expect("mailbox services configured").egress);
    let worker = worker::config::ProcessConfig::from_env(var).map(|c| c.egress);
    [api, worker]
}

fn ip(s: &str) -> IpAddr {
    s.parse().unwrap()
}

#[test]
fn self_hosted_opens_no_private_network_until_the_operator_lists_one() {
    for (tag, extra) in [
        ("default", vec![]),
        ("blank", vec![("TOWHOM_EGRESS_PRIVATE_ALLOW", "  ")]),
        ("explicit", vec![("TOWHOM_EGRESS", "self_hosted")]),
    ] {
        for p in policies(tag, &extra) {
            let p = p.expect("config");
            assert_eq!(p, EgressPolicy::self_hosted(), "{tag}");
            assert_eq!(
                p.check_ip(ip("172.20.0.5")),
                Err(EgressError::Denied(AddressClass::Private)),
                "{tag}"
            );
            assert_eq!(p.check_ip(ip("93.184.216.34")), Ok(()), "{tag}");
        }
    }
}

#[test]
fn listed_networks_are_reachable_and_every_other_private_address_stays_refused() {
    let extra = [(
        "TOWHOM_EGRESS_PRIVATE_ALLOW",
        "172.16.0.0/12, 192.168.10.0/24 fd00:abcd::/32,169.254.0.0/16",
    )];
    for p in policies("listed", &extra) {
        let p = p.expect("config");
        // Inside a listed network: reachable (the compose network, a LAN mail server, a ULA host).
        for ok in ["172.20.0.5", "192.168.10.25", "fd00:abcd::25"] {
            assert_eq!(p.check_ip(ip(ok)), Ok(()), "{ok}");
        }
        // Outside every listed network: still refused.
        for (bad, class) in [
            ("10.0.0.5", AddressClass::Private),
            ("192.168.11.25", AddressClass::Private),
            ("127.0.0.1", AddressClass::Loopback),
            ("100.64.0.1", AddressClass::SharedAddressSpace),
        ] {
            assert_eq!(
                p.check_ip(ip(bad)),
                Err(EgressError::Denied(class)),
                "{bad}"
            );
        }
        // The metadata endpoint stays refused although its link-local network is listed.
        assert_eq!(
            p.check_ip(ip("169.254.169.254")),
            Err(EgressError::Denied(AddressClass::Metadata))
        );
        // Public addresses are unaffected.
        assert_eq!(p.check_ip(ip("93.184.216.34")), Ok(()));
    }
}

#[test]
fn a_list_on_the_official_cloud_or_a_bad_entry_is_refused_without_echoing_it() {
    for (tag, extra) in [
        (
            "official",
            vec![
                ("TOWHOM_EGRESS", "official_cloud"),
                ("TOWHOM_EGRESS_PRIVATE_ALLOW", "10.0.0.0/8"),
            ],
        ),
        (
            "bad-cidr",
            vec![(
                "TOWHOM_EGRESS_PRIVATE_ALLOW",
                "10.0.0.0/8,secret-host.internal",
            )],
        ),
        (
            "bad-prefix",
            vec![("TOWHOM_EGRESS_PRIVATE_ALLOW", "10.0.0.0/33")],
        ),
    ] {
        for p in policies(tag, &extra) {
            let e = p.expect_err(tag);
            assert!(e.contains("TOWHOM_EGRESS_PRIVATE_ALLOW"), "{tag}: {e}");
            assert!(
                !e.contains("secret-host") && !e.contains("10.0.0.0"),
                "{tag}: {e}"
            );
        }
    }
    // The official cloud without a list stays public-only.
    for p in policies("official-plain", &[("TOWHOM_EGRESS", "official_cloud")]) {
        assert_eq!(p.expect("config"), EgressPolicy::official_cloud());
    }
}

/// The policy each process builds is the one its guard enforces: a listed network reaches a server, the same
/// server is refused without the list.
#[tokio::test]
async fn the_guard_reaches_a_server_on_a_listed_network_only() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            let _ = s.write_all(b"* OK ready\r\n").await;
        }
    });
    for p in policies("reach", &[("TOWHOM_EGRESS_PRIVATE_ALLOW", "127.0.0.0/8")]) {
        let guard = EgressGuard::new(p.expect("config"));
        let target = guard
            .resolve_host("127.0.0.1", port)
            .await
            .expect("allowed");
        let mut stream = guard.connect(&target).await.expect("connect");
        let mut buf = [0u8; 12];
        stream.read_exact(&mut buf).await.unwrap();
        assert_eq!(&buf, b"* OK ready\r\n");
    }
    for p in policies("refuse", &[("TOWHOM_EGRESS_PRIVATE_ALLOW", "10.0.0.0/8")]) {
        let guard = EgressGuard::new(p.expect("config"));
        assert_eq!(
            guard.resolve_host("127.0.0.1", port).await.map(|_| ()),
            Err(EgressError::Denied(AddressClass::Loopback))
        );
    }
}
