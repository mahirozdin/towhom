// SPDX-License-Identifier: AGPL-3.0-only
//! P7.04 acceptance: the SSRF egress guard (blueprint §14.1; SECURITY.md rule 6).
//!
//! * Deny rules: private, loopback, link-local, CGNAT, documentation, reserved and metadata addresses are
//!   refused on the official cloud, in every IPv4 and IPv6 spelling (mapped, NAT64, bracketed literal, odd
//!   IPv4 forms a resolver would accept).
//! * Self-host opt-in: only operator-listed networks open, metadata never; the official cloud refuses a list.
//! * DNS rebinding: one denied answer denies the target; a later answer cannot change where a pinned target
//!   connects; each new resolution is checked again.
//! * Redirect guard: hop limit, https downgrade, redirect to an internal host, non-network schemes.
//! * Errors carry no URL, host or address.

use std::collections::VecDeque;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::sync::Mutex;
use std::time::Duration;

use egress::{
    AddressClass, ConfigError, Deployment, EgressError, EgressGuard, EgressPolicy, IpCidr, Resolve,
    TargetHost, classify, parse_host,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Scripted resolver: each lookup pops the next answer (the last one repeats); `Pending` never answers.
enum Answer {
    Addrs(Vec<&'static str>),
    Fail,
    Pending,
}

struct Scripted {
    answers: Mutex<VecDeque<Answer>>,
    calls: Mutex<Vec<String>>,
}

impl Scripted {
    fn new(answers: Vec<Answer>) -> Self {
        Self {
            answers: Mutex::new(answers.into()),
            calls: Mutex::new(Vec::new()),
        }
    }
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl Resolve for Scripted {
    async fn lookup(&self, name: &str, port: u16) -> io::Result<Vec<SocketAddr>> {
        self.calls.lock().unwrap().push(name.to_owned());
        let answer = {
            let mut q = self.answers.lock().unwrap();
            if q.len() > 1 {
                q.pop_front().unwrap()
            } else {
                match q.front() {
                    Some(Answer::Addrs(a)) => Answer::Addrs(a.clone()),
                    Some(Answer::Fail) => Answer::Fail,
                    Some(Answer::Pending) | None => Answer::Pending,
                }
            }
        };
        match answer {
            Answer::Addrs(addrs) => Ok(addrs
                .iter()
                .map(|a| SocketAddr::new(a.parse::<IpAddr>().unwrap(), port))
                .collect()),
            Answer::Fail => Err(io::Error::other("nxdomain")),
            Answer::Pending => std::future::pending().await,
        }
    }
}

fn ip(s: &str) -> IpAddr {
    s.parse().unwrap()
}

fn official() -> EgressPolicy {
    EgressPolicy::official_cloud()
}

fn guard(policy: EgressPolicy, answers: Vec<Answer>) -> EgressGuard<Scripted> {
    EgressGuard::with_resolver(policy, Scripted::new(answers))
        .with_timeouts(Duration::from_millis(200), Duration::from_secs(2))
}

// ---------------------------------------------------------------------------------------------------------
// Deny rules (§14.1: no private, loopback, link-local or metadata IPs)

#[test]
fn official_cloud_denies_every_non_public_range() {
    let p = official();
    let cases: &[(&str, AddressClass)] = &[
        ("0.0.0.0", AddressClass::Unspecified),
        ("0.1.2.3", AddressClass::Unspecified),
        ("10.0.0.1", AddressClass::Private),
        ("10.255.255.255", AddressClass::Private),
        ("100.64.0.1", AddressClass::SharedAddressSpace),
        ("100.127.255.254", AddressClass::SharedAddressSpace),
        ("127.0.0.1", AddressClass::Loopback),
        ("127.255.0.9", AddressClass::Loopback),
        ("169.254.0.1", AddressClass::LinkLocal),
        ("169.254.169.254", AddressClass::Metadata),
        ("169.254.170.2", AddressClass::Metadata),
        ("100.100.100.200", AddressClass::Metadata),
        ("192.0.0.192", AddressClass::Metadata),
        ("172.16.0.1", AddressClass::Private),
        ("172.31.255.255", AddressClass::Private),
        ("192.0.0.8", AddressClass::Reserved),
        ("192.0.2.10", AddressClass::Documentation),
        ("192.88.99.1", AddressClass::Reserved),
        ("192.168.1.1", AddressClass::Private),
        ("198.18.0.1", AddressClass::Benchmarking),
        ("198.19.255.255", AddressClass::Benchmarking),
        ("198.51.100.7", AddressClass::Documentation),
        ("203.0.113.9", AddressClass::Documentation),
        ("224.0.0.1", AddressClass::Multicast),
        ("239.255.255.250", AddressClass::Multicast),
        ("240.0.0.1", AddressClass::Reserved),
        ("255.255.255.255", AddressClass::Reserved),
        ("::", AddressClass::Unspecified),
        ("::1", AddressClass::Loopback),
        ("::ffff:127.0.0.1", AddressClass::Loopback),
        ("::ffff:10.0.0.1", AddressClass::Private),
        ("::ffff:169.254.169.254", AddressClass::Metadata),
        ("::127.0.0.1", AddressClass::Reserved),
        ("64:ff9b::7f00:1", AddressClass::Loopback),
        ("64:ff9b::a9fe:a9fe", AddressClass::Metadata),
        ("64:ff9b:1::1", AddressClass::Private),
        ("100::1", AddressClass::Reserved),
        ("2001::1", AddressClass::Reserved),
        ("2001:2::1", AddressClass::Benchmarking),
        ("2001:db8::1", AddressClass::Documentation),
        ("2002:7f00:1::1", AddressClass::Reserved),
        ("3fff::1", AddressClass::Documentation),
        ("5f00::1", AddressClass::Reserved),
        ("fc00::1", AddressClass::Private),
        ("fd12:3456::1", AddressClass::Private),
        ("fd00:ec2::254", AddressClass::Metadata),
        ("fe80::1", AddressClass::LinkLocal),
        ("febf::1", AddressClass::LinkLocal),
        ("fec0::1", AddressClass::Private),
        ("ff02::1", AddressClass::Multicast),
        ("4000::1", AddressClass::Reserved),
    ];
    for (addr, class) in cases {
        assert_eq!(classify(ip(addr)), *class, "{addr}");
        assert_eq!(
            p.check_ip(ip(addr)),
            Err(EgressError::Denied(*class)),
            "{addr}"
        );
    }
}

#[test]
fn public_addresses_are_allowed() {
    let p = official();
    for addr in [
        "1.1.1.1",
        "8.8.8.8",
        "9.255.255.255",
        "11.0.0.0",
        "100.63.255.255",
        "100.128.0.0",
        "172.15.255.255",
        "172.32.0.0",
        "192.167.255.255",
        "192.169.0.0",
        "198.17.255.255",
        "198.20.0.0",
        "223.255.255.255",
        "::ffff:8.8.8.8",
        "64:ff9b::808:808",
        "2606:4700:4700::1111",
        "2a00:1450:4001::1",
    ] {
        assert_eq!(classify(ip(addr)), AddressClass::Public, "{addr}");
        assert_eq!(p.check_ip(ip(addr)), Ok(()), "{addr}");
    }
}

// ---------------------------------------------------------------------------------------------------------
// Self-host opt-in (private targets only by explicit operator config)

#[test]
fn self_hosted_opens_only_listed_networks_and_never_metadata() {
    let none = EgressPolicy::self_hosted();
    assert_eq!(
        none.check_ip(ip("10.1.2.3")),
        Err(EgressError::Denied(AddressClass::Private))
    );

    let p = EgressPolicy::from_operator_config(
        Deployment::SelfHosted,
        &[
            "10.0.0.0/8",
            " fd12:3456::/32 ",
            "",
            "127.0.0.1",
            "169.254.0.0/16",
            "0.0.0.0/0",
        ],
    )
    .unwrap();
    assert_eq!(p.deployment(), Deployment::SelfHosted);
    assert_eq!(p.private_allow().len(), 5);
    for allowed in [
        "10.1.2.3",
        "::ffff:10.1.2.3",
        "fd12:3456::9",
        "127.0.0.1",
        "169.254.1.1",
        "192.168.1.1",
    ] {
        assert_eq!(p.check_ip(ip(allowed)), Ok(()), "{allowed}");
    }
    // Outside every listed network, or never openable.
    for (denied, class) in [
        ("fd99::1", AddressClass::Private),
        ("::1", AddressClass::Loopback),
        ("169.254.169.254", AddressClass::Metadata),
        ("fd00:ec2::254", AddressClass::Metadata),
        ("0.0.0.0", AddressClass::Unspecified),
        ("224.0.0.1", AddressClass::Multicast),
    ] {
        assert_eq!(
            p.check_ip(ip(denied)),
            Err(EgressError::Denied(class)),
            "{denied}"
        );
    }

    let narrow =
        EgressPolicy::from_operator_config(Deployment::SelfHosted, &["10.0.0.0/8"]).unwrap();
    assert_eq!(
        narrow.check_ip(ip("192.168.1.1")),
        Err(EgressError::Denied(AddressClass::Private))
    );
    assert_eq!(
        narrow.check_ip(ip("127.0.0.1")),
        Err(EgressError::Denied(AddressClass::Loopback))
    );
}

#[test]
fn operator_config_is_validated() {
    assert_eq!(
        EgressPolicy::from_operator_config(Deployment::OfficialCloud, &["10.0.0.0/8"]),
        Err(ConfigError::PrivateTargetsOnOfficialCloud)
    );
    assert_eq!(
        EgressPolicy::from_operator_config::<&str>(Deployment::OfficialCloud, &[]),
        Ok(EgressPolicy::official_cloud())
    );
    for (i, bad) in [
        "10.0.0.0/33",
        "10.0.0.1/8",
        "10.0.0/8",
        "fd00::/129",
        "10.0.0.0/",
        "10.0.0.0/+8",
        "host.example",
    ]
    .iter()
    .enumerate()
    {
        assert_eq!(
            EgressPolicy::from_operator_config(Deployment::SelfHosted, &["192.168.0.0/16", bad]),
            Err(ConfigError::InvalidCidr(1)),
            "{i}: {bad}"
        );
    }
    // An IPv4-mapped network is its IPv4 network (prefix − 96); a shorter prefix spans non-mapped space.
    let mapped: IpCidr = "::ffff:10.0.0.0/104".parse().unwrap();
    assert_eq!(mapped.prefix(), 8);
    assert!(mapped.contains(ip("10.9.9.9")) && mapped.contains(ip("::ffff:10.9.9.9")));
    assert!(!mapped.contains(ip("11.0.0.1")));
    assert!("::ffff:0.0.0.0/95".parse::<IpCidr>().is_err());
}

// ---------------------------------------------------------------------------------------------------------
// Host syntax

#[test]
fn hosts_a_resolver_would_read_as_addresses_are_refused() {
    for bad in [
        "",
        " ",
        "2130706433",
        "0x7f000001",
        "0x7f.0.0.1",
        "127.1",
        "017.0.0.1",
        "127.0.0.1.",
        "localhost",
        "LOCALHOST.",
        "imap.localhost",
        "a..example",
        "-bad.example",
        "bad-.example",
        "under_score.example",
        "exa mple.com",
        "mail.example/path",
        "user@mail.example",
        "mail.example:993",
        "[fe80::1%25eth0]",
        "fe80::1%eth0",
        "mäil.example",
        "[127.0.0.1]",
    ] {
        assert_eq!(parse_host(bad), Err(EgressError::InvalidHost), "{bad:?}");
    }
    let long_label = format!("{}.example", "a".repeat(64));
    assert_eq!(parse_host(&long_label), Err(EgressError::InvalidHost));
    let long_name = format!("{}example", "abcdefghi.".repeat(25));
    assert!(long_name.len() > 253);
    assert_eq!(parse_host(&long_name), Err(EgressError::InvalidHost));

    assert_eq!(
        parse_host("IMAP.Example.COM."),
        Ok(TargetHost::Name("imap.example.com".into()))
    );
    assert_eq!(
        parse_host("xn--mil-moa.example"),
        Ok(TargetHost::Name("xn--mil-moa.example".into()))
    );
    assert_eq!(parse_host("[::1]"), Ok(TargetHost::Ip(ip("::1"))));
    assert_eq!(
        parse_host("2001:db8::1"),
        Ok(TargetHost::Ip(ip("2001:db8::1")))
    );
    assert_eq!(
        parse_host("93.184.215.14"),
        Ok(TargetHost::Ip(ip("93.184.215.14")))
    );
}

// ---------------------------------------------------------------------------------------------------------
// Resolution, pinning and DNS rebinding

#[tokio::test]
async fn ip_literal_hosts_are_checked_without_dns() {
    let g = guard(official(), vec![Answer::Fail]);
    assert_eq!(
        g.resolve_host("127.0.0.1", 993).await,
        Err(EgressError::Denied(AddressClass::Loopback))
    );
    assert_eq!(
        g.resolve_host("[::ffff:192.168.0.1]", 993).await,
        Err(EgressError::Denied(AddressClass::Private))
    );
    let t = g.resolve_host("8.8.8.8", 993).await.unwrap();
    assert_eq!(t.addrs(), &["8.8.8.8:993".parse::<SocketAddr>().unwrap()]);
    assert_eq!(t.host(), "8.8.8.8");
    assert_eq!(
        g.resolve_host("8.8.8.8", 0).await,
        Err(EgressError::InvalidPort)
    );
    assert!(g.resolve_host("0x7f.1", 993).await.is_err());
}

#[tokio::test]
async fn every_answer_must_pass_and_answers_are_pinned() {
    // A public decoy next to an internal address: the whole target is denied.
    let g = guard(
        official(),
        vec![Answer::Addrs(vec!["93.184.215.14", "10.0.0.5"])],
    );
    assert_eq!(
        g.resolve_host("mail.example.com", 993).await,
        Err(EgressError::Denied(AddressClass::Private))
    );
    let g = guard(
        official(),
        vec![Answer::Addrs(vec![
            "2606:4700::1",
            "::ffff:169.254.169.254",
        ])],
    );
    assert_eq!(
        g.resolve_host("mail.example.com", 993).await,
        Err(EgressError::Denied(AddressClass::Metadata))
    );

    // All public: pinned, deduplicated, on the requested port; the resolver saw the normalized name.
    let g = guard(
        official(),
        vec![Answer::Addrs(vec![
            "93.184.215.14",
            "93.184.215.14",
            "2606:4700::1",
        ])],
    );
    let t = g.resolve_host("Mail.Example.com.", 465).await.unwrap();
    assert_eq!(t.host(), "mail.example.com");
    assert_eq!(t.port(), 465);
    assert_eq!(
        t.addrs(),
        &[
            "93.184.215.14:465".parse::<SocketAddr>().unwrap(),
            "[2606:4700::1]:465".parse().unwrap()
        ]
    );
    assert_eq!(g.resolver().calls(), vec!["mail.example.com"]);
}

#[tokio::test]
async fn rebinding_after_the_check_cannot_redirect_a_pinned_target() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            let _ = s.write_all(b"* OK pinned\r\n").await;
        }
    });

    // Self-hosted with loopback opened for the test listener only; the second answer rebinds the name to
    // the metadata endpoint.
    let policy =
        EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.1/32"]).unwrap();
    let g = guard(
        policy,
        vec![
            Answer::Addrs(vec!["127.0.0.1"]),
            Answer::Addrs(vec!["169.254.169.254"]),
        ],
    );
    let pinned = g.resolve_host("imap.example.net", port).await.unwrap();

    // The next resolution (a reconnect or the next delivery) is checked again and refused …
    assert_eq!(
        g.resolve_host("imap.example.net", port).await,
        Err(EgressError::Denied(AddressClass::Metadata))
    );
    // … while the pinned target still connects only to the address that passed.
    let mut stream = g.connect(&pinned).await.unwrap();
    assert_eq!(stream.peer_addr().unwrap(), pinned.addrs()[0]);
    let mut buf = [0u8; 13];
    stream.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"* OK pinned\r\n");

    // A pinned target is re-checked at connect time: a stricter policy refuses it.
    let strict = guard(official(), vec![Answer::Fail]);
    assert_eq!(
        strict.connect(&pinned).await.map(|_| ()),
        Err(EgressError::Denied(AddressClass::Loopback))
    );
}

#[tokio::test]
async fn dns_failures_are_typed() {
    let g = guard(official(), vec![Answer::Fail]);
    assert_eq!(
        g.resolve_host("nx.example.com", 993).await,
        Err(EgressError::DnsFailed)
    );
    let g = guard(official(), vec![Answer::Addrs(vec![])]);
    assert_eq!(
        g.resolve_host("empty.example.com", 993).await,
        Err(EgressError::NoAddress)
    );
    let g = guard(official(), vec![Answer::Pending]);
    assert_eq!(
        g.resolve_host("slow.example.com", 993).await,
        Err(EgressError::DnsTimeout)
    );
}

#[tokio::test]
async fn connect_fails_closed_when_nothing_listens() {
    // Bind and drop: the port is closed. Loopback opened explicitly (self-hosted).
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let policy =
        EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]).unwrap();
    let g = guard(policy, vec![Answer::Fail]);
    let t = g.resolve_host("127.0.0.1", port).await.unwrap();
    assert_eq!(
        g.connect(&t).await.map(|_| ()),
        Err(EgressError::ConnectFailed)
    );
}

/// An address that swallows every connection attempt without a word: its queue of waiting connections is full, so the
/// kernel drops what comes. Linux only.
#[cfg(target_os = "linux")]
fn silent(ip: &str, port: u16) -> (socket2::Socket, Vec<socket2::Socket>) {
    use socket2::{Domain, Socket, Type};
    let addr: SocketAddr = SocketAddr::new(ip.parse().unwrap(), port);
    let listener = Socket::new(Domain::IPV4, Type::STREAM, None).unwrap();
    listener.bind(&addr.into()).unwrap();
    listener.listen(0).unwrap();
    let addr = listener.local_addr().unwrap();
    let waiting = (0..4)
        .map(|_| {
            let s = Socket::new(Domain::IPV4, Type::STREAM, None).unwrap();
            s.set_nonblocking(true).unwrap();
            let _ = s.connect(&addr);
            s
        })
        .collect();
    (listener, waiting)
}

/// P23 review r1: a cut network answers no connection attempt. The silent addresses of one server do not add up, and a
/// working one behind them still gets its turn.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn silent_addresses_share_one_deadline_and_leave_a_turn_for_the_next() {
    let policy =
        || EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]).unwrap();
    let guard = |answers: Vec<&'static str>| {
        EgressGuard::with_resolver(policy(), Scripted::new(vec![Answer::Addrs(answers)]))
            .with_timeouts(Duration::from_secs(1), Duration::from_secs(1))
            .with_connect_total(Duration::from_millis(1_200))
    };
    let first = silent("127.61.0.1", 0);
    let port = first.0.local_addr().unwrap().as_socket().unwrap().port();
    let _more = [silent("127.61.0.2", port), silent("127.61.0.3", port)];
    tokio::time::sleep(Duration::from_millis(50)).await;

    let g = guard(vec!["127.61.0.1", "127.61.0.2", "127.61.0.3"]);
    let target = g.resolve_host("mail.example.com", port).await.unwrap();
    let started = std::time::Instant::now();
    assert_eq!(
        g.connect(&target).await.unwrap_err(),
        EgressError::ConnectFailed
    );
    let took = started.elapsed();
    assert!(took >= Duration::from_secs(1), "nothing answered: {took:?}");
    assert!(took < Duration::from_millis(1_800), "{took:?}");

    let _up = tokio::net::TcpListener::bind(("127.61.0.4", port))
        .await
        .unwrap();
    let g = guard(vec!["127.61.0.1", "127.61.0.2", "127.61.0.4"]);
    let target = g.resolve_host("mail.example.com", port).await.unwrap();
    let stream = g.connect(&target).await.expect("the working address");
    assert_eq!(stream.peer_addr().unwrap().ip(), ip("127.61.0.4"));
}

/// P23 review r2: two addresses, and only the first one answers, late. The silent one behind it takes nothing from its
/// deadline: the first attempt gets no answer, and the kernel's second one, after 1 s, does.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_slow_address_keeps_its_whole_deadline_beside_a_silent_one() {
    let policy = EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]);
    let g = EgressGuard::with_resolver(
        policy.unwrap(),
        Scripted::new(vec![Answer::Addrs(vec!["127.62.0.1", "127.62.0.2"])]),
    )
    .with_timeouts(Duration::from_secs(1), Duration::from_millis(1_500))
    .with_connect_total(Duration::from_millis(1_800));
    let (slow, waiting) = silent("127.62.0.1", 0);
    let port = slow.local_addr().unwrap().as_socket().unwrap().port();
    let _silent = silent("127.62.0.2", port);
    tokio::time::sleep(Duration::from_millis(50)).await;
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        drop(waiting);
        slow.set_nonblocking(true).unwrap();
        let slow = tokio::net::TcpListener::from_std(slow.into()).unwrap();
        let mut taken = Vec::new();
        while let Ok(stream) = slow.accept().await {
            taken.push(stream);
        }
    });

    let target = g.resolve_host("mail.example.com", port).await.unwrap();
    let started = std::time::Instant::now();
    let stream = g.connect(&target).await.expect("the slow address");
    let took = started.elapsed();
    assert_eq!(stream.peer_addr().unwrap().ip(), ip("127.62.0.1"));
    assert!(took >= Duration::from_millis(900), "not slow: {took:?}");
}

/// P23 review r2: however many addresses a name has, only a few connections are opened at once.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn many_silent_addresses_end_with_the_total_deadline() {
    let names: Vec<&'static str> = (1..=40)
        .map(|n| &*Box::leak(format!("127.63.0.{n}").into_boxed_str()))
        .collect();
    let policy = EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]);
    let g = EgressGuard::with_resolver(
        policy.unwrap(),
        Scripted::new(vec![Answer::Addrs(names.clone())]),
    )
    .with_timeouts(Duration::from_secs(1), Duration::from_secs(1))
    .with_connect_total(Duration::from_millis(1_200));
    let first = silent(names[0], 0);
    let port = first.0.local_addr().unwrap().as_socket().unwrap().port();
    let _more: Vec<_> = names[1..].iter().map(|n| silent(n, port)).collect();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let target = g.resolve_host("mail.example.com", port).await.unwrap();
    // state 02 is a connection attempt without an answer; `silent` made some of its own
    let unanswered = || {
        let table = std::fs::read_to_string("/proc/net/tcp").unwrap();
        let to = format!(":{port:04X} 02");
        table.lines().filter(|l| l.contains(&to)).count()
    };
    let before = unanswered();
    let started = std::time::Instant::now();
    let (result, during) = tokio::join!(g.connect(&target), async {
        tokio::time::sleep(Duration::from_millis(900)).await;
        unanswered()
    });
    assert_eq!(result.unwrap_err(), EgressError::ConnectFailed);
    assert!(started.elapsed() < Duration::from_millis(1_800));
    let open = during - before;
    assert!((2..=egress::MAX_CONNECTING).contains(&open), "{open}");
}

/// P23 root cause: accepting TCP proves nothing. The address that gets through what the caller needs wins, and the others,
/// refused, silent or accepting without a word, only cost their turn.
#[tokio::test]
async fn an_address_wins_only_once_the_caller_can_use_it() {
    let first = tokio::net::TcpListener::bind("127.64.0.1:0").await.unwrap();
    let port = first.local_addr().unwrap().port();
    let _others = [
        tokio::net::TcpListener::bind(("127.64.0.2", port)).await,
        tokio::net::TcpListener::bind(("127.64.0.3", port)).await,
    ]
    .map(Result::unwrap);
    let addresses = vec!["127.64.0.1", "127.64.0.2", "127.64.0.3"];
    let policy = EgressPolicy::from_operator_config(Deployment::SelfHosted, &["127.0.0.0/8"]);
    let g = EgressGuard::with_resolver(
        policy.unwrap(),
        Scripted::new(vec![Answer::Addrs(addresses)]),
    );
    let target = g.resolve_host("mail.example.com", port).await.unwrap();
    let last = |tcp: &tokio::net::TcpStream| match tcp.peer_addr().unwrap().ip() {
        IpAddr::V4(v4) => v4.octets()[3],
        IpAddr::V6(_) => unreachable!(),
    };

    // One without a word, one that is refused, one that works.
    let won = g
        .connect_ready(&target, async |tcp| match last(&tcp) {
            1 => std::future::pending().await,
            2 => Err(2),
            n => Ok(n),
        })
        .await;
    assert_eq!(won, Ok(Ok(3)));

    // None works: the caller hears about the first one, also when that one is found out last.
    let lost = g
        .connect_ready(&target, async |tcp| {
            let n = last(&tcp);
            let slow = Duration::from_millis(if n == 1 { 2_500 } else { 0 });
            tokio::time::sleep(slow).await;
            Err::<(), _>(n)
        })
        .await;
    assert_eq!(lost, Ok(Err(1)));
}

/// P23 review r1: the kernel is told to give a silent peer up. That it does so is measured on a cut network by
/// `backend/bin/worker/tests/outage.rs`.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_watched_connection_is_probed_and_must_be_acknowledged() {
    let up = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stream = tokio::net::TcpStream::connect(up.local_addr().unwrap())
        .await
        .unwrap();
    egress::notice_silence(&stream);
    let s = socket2::SockRef::from(&stream);
    assert!(s.keepalive().unwrap());
    let probes = s.tcp_keepalive_interval().unwrap() * s.tcp_keepalive_retries().unwrap();
    assert!(s.tcp_keepalive_time().unwrap() + probes <= egress::SILENT_FOR);
    assert_eq!(s.tcp_user_timeout().unwrap(), Some(egress::SILENT_FOR));
}

// ---------------------------------------------------------------------------------------------------------
// URLs (webhook, BYOK, JMAP, image proxy)

const HTTPS: &[&str] = &["https"];
const WEB: &[&str] = &["https", "http"];

#[tokio::test]
async fn urls_are_checked_by_scheme_credentials_host_and_address() {
    let g = guard(official(), vec![Answer::Addrs(vec!["93.184.215.14"])]);
    let ok = g
        .resolve_url("https://hooks.example.com/t/s3cr3t?x=1", HTTPS)
        .await
        .unwrap();
    assert_eq!(ok.target().port(), 443);
    assert_eq!(ok.target().host(), "hooks.example.com");
    assert_eq!(ok.url().path(), "/t/s3cr3t");

    for (url, err) in [
        ("http://hooks.example.com/", EgressError::SchemeNotAllowed),
        ("file:///etc/passwd", EgressError::SchemeNotAllowed),
        ("gopher://hooks.example.com/", EgressError::SchemeNotAllowed),
        (
            "https://user:pw@hooks.example.com/",
            EgressError::CredentialsInUrl,
        ),
        (
            "https://user@hooks.example.com/",
            EgressError::CredentialsInUrl,
        ),
        ("https://hooks.example.com:0/", EgressError::InvalidPort),
        ("not a url", EgressError::InvalidUrl),
        ("https://", EgressError::InvalidUrl),
        (
            "https://127.0.0.1/",
            EgressError::Denied(AddressClass::Loopback),
        ),
        (
            "https://[::1]:8443/",
            EgressError::Denied(AddressClass::Loopback),
        ),
        (
            "https://[::ffff:a9fe:a9fe]/",
            EgressError::Denied(AddressClass::Metadata),
        ),
        (
            "https://169.254.169.254/latest/meta-data/",
            EgressError::Denied(AddressClass::Metadata),
        ),
        // WHATWG normalizes these to 127.0.0.1 / 10.0.0.1 before the deny rules run.
        (
            "https://0x7f.1/",
            EgressError::Denied(AddressClass::Loopback),
        ),
        (
            "https://2130706433/",
            EgressError::Denied(AddressClass::Loopback),
        ),
        (
            "https://012.0.0.1/",
            EgressError::Denied(AddressClass::Private),
        ),
        ("https://localhost/", EgressError::InvalidHost),
        ("https://api.localhost/", EgressError::InvalidHost),
    ] {
        assert_eq!(
            g.resolve_url(url, HTTPS).await.map(|_| ()),
            Err(err),
            "{url}"
        );
    }
}

#[tokio::test]
async fn redirects_are_bounded_rechecked_and_never_downgrade() {
    let g = guard(
        official(),
        vec![
            Answer::Addrs(vec!["93.184.215.14"]), // start
            Answer::Addrs(vec!["93.184.215.14"]), // relative hop
            Answer::Addrs(vec!["10.0.0.7"]),      // hop to an internal name
        ],
    );
    let start = g
        .resolve_url("https://img.example.com/a/b.png", WEB)
        .await
        .unwrap();
    let hop = g.redirect(&start, "../c.png?s=1", 0, 3, WEB).await.unwrap();
    assert_eq!(hop.url().as_str(), "https://img.example.com/c.png?s=1");
    assert_eq!(
        g.redirect(&hop, "https://internal.example.com/", 1, 3, WEB)
            .await,
        Err(EgressError::Denied(AddressClass::Private))
    );
    assert_eq!(
        g.redirect(&hop, "http://img.example.com/c.png", 1, 3, WEB)
            .await,
        Err(EgressError::RedirectDowngrade)
    );
    assert_eq!(
        g.redirect(&hop, "http://169.254.169.254/", 1, 3, WEB).await,
        Err(EgressError::RedirectDowngrade)
    );
    assert_eq!(
        g.redirect(&hop, "https://127.0.0.1/", 1, 3, WEB).await,
        Err(EgressError::Denied(AddressClass::Loopback))
    );
    assert_eq!(
        g.redirect(&hop, "file:///etc/passwd", 1, 3, WEB).await,
        Err(EgressError::RedirectDowngrade)
    );
    assert_eq!(
        g.redirect(&hop, "/d.png", 3, 3, WEB).await,
        Err(EgressError::TooManyRedirects)
    );
    assert_eq!(
        g.redirect(&hop, "/d.png", 0, 0, WEB).await,
        Err(EgressError::TooManyRedirects)
    );

    // From http, a redirect to an allowed scheme is checked like any URL; to a disallowed one refused.
    let g = guard(official(), vec![Answer::Addrs(vec!["93.184.215.14"])]);
    let plain = g
        .resolve_url("http://img.example.com/x.gif", WEB)
        .await
        .unwrap();
    assert!(
        g.redirect(&plain, "https://img.example.com/y.gif", 0, 3, WEB)
            .await
            .is_ok()
    );
    assert_eq!(
        g.redirect(&plain, "ftp://img.example.com/y.gif", 0, 3, WEB)
            .await,
        Err(EgressError::SchemeNotAllowed)
    );
}

// ---------------------------------------------------------------------------------------------------------
// No leak: errors and Debug never carry the URL, host, path or address.

#[tokio::test]
async fn errors_and_debug_carry_no_target_details() {
    let g = guard(official(), vec![Answer::Addrs(vec!["93.184.215.14"])]);
    let ok = g
        .resolve_url(
            "https://hooks.example.com/t/SECRET-TOKEN?sig=SECRET-SIG",
            HTTPS,
        )
        .await
        .unwrap();
    let dbg = format!("{ok:?}");
    for secret in ["SECRET", "hooks.example.com", "93.184.215.14", "/t/"] {
        assert!(!dbg.contains(secret), "{dbg}");
    }

    let err = g
        .resolve_url("https://169.254.169.254/SECRET-TOKEN", HTTPS)
        .await
        .unwrap_err();
    for text in [format!("{err}"), format!("{err:?}")] {
        assert!(
            !text.contains("169.254") && !text.contains("SECRET"),
            "{text}"
        );
    }
    assert_eq!(err.code(), "egress_denied");
    assert_eq!(err.to_string(), "egress_denied (metadata)");
}
