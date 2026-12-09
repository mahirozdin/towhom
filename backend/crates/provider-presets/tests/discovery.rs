// SPDX-License-Identifier: AGPL-3.0-only
//! P8.02 autodiscovery table tests (blueprint §7.2 "Other: manual host, port and security settings with
//! autodiscovery"): a scripted lookup answers SRV, MX and the JMAP well-known probe, nothing touches the
//! network.
//!
//! Order: known domain → MX of a known host (Workspace, Microsoft 365) → `_jmap._tcp` SRV → JMAP
//! well-known → RFC 6186 / RFC 8314 SRV (`_imaps`, `_imap`, `_submissions`, `_submission`) → a guess that
//! must be confirmed. SRV targets outside the address domain need confirmation (RFC 6186 §6); `.`,
//! port 0, port 25 and invalid hosts are dropped. Manual settings are TLS-only and never port 25.

use std::collections::HashMap;
use std::sync::Mutex;

use provider_imap::{ImapServer, Security, SmtpServer};
use provider_jmap::JmapServer;
use provider_presets::{
    Discovered, DiscoveryLookup, DiscoverySource, ManualSettings, PresetError, PresetId, SrvRecord,
    discover, email_domain, preset_for_domain, preset_for_mx,
};

#[derive(Default)]
struct Script {
    srv: HashMap<String, Vec<SrvRecord>>,
    mx: HashMap<String, Vec<String>>,
    jmap: Vec<String>,
    asked: Mutex<Vec<String>>,
}

impl Script {
    fn srv(mut self, name: &str, records: &[(u16, u16, u16, &str)]) -> Self {
        self.srv.insert(
            name.to_owned(),
            records
                .iter()
                .map(|&(priority, weight, port, target)| SrvRecord {
                    priority,
                    weight,
                    port,
                    target: target.to_owned(),
                })
                .collect(),
        );
        self
    }
    fn mx(mut self, domain: &str, hosts: &[&str]) -> Self {
        self.mx.insert(
            domain.to_owned(),
            hosts.iter().map(|h| (*h).to_owned()).collect(),
        );
        self
    }
    fn jmap(mut self, start_url: &str) -> Self {
        self.jmap.push(start_url.to_owned());
        self
    }
    fn asked(&self) -> Vec<String> {
        self.asked.lock().expect("lock").clone()
    }
}

impl DiscoveryLookup for Script {
    async fn srv(&self, name: &str) -> Vec<SrvRecord> {
        self.asked.lock().expect("lock").push(format!("SRV {name}"));
        self.srv.get(name).cloned().unwrap_or_default()
    }
    async fn mx(&self, domain: &str) -> Vec<String> {
        self.asked
            .lock()
            .expect("lock")
            .push(format!("MX {domain}"));
        self.mx.get(domain).cloned().unwrap_or_default()
    }
    async fn jmap_well_known(&self, server: &JmapServer) -> bool {
        let url = server.start_url();
        self.asked.lock().expect("lock").push(format!("JMAP {url}"));
        self.jmap.contains(&url)
    }
}

fn run(address: &str, script: &Script) -> Result<Discovered, PresetError> {
    tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("runtime")
        .block_on(discover(address, script))
}

#[test]
fn address_domains_are_normalized() {
    let cases: &[(&str, Result<&str, PresetError>)] = &[
        ("Alice@GMail.com", Ok("gmail.com")),
        ("  bob@example.org. ", Ok("example.org")),
        ("\"a@b\"@example.org", Ok("example.org")),
        ("kullanıcı@şirket.com.tr", Ok("xn--irket-idb.com.tr")),
        ("user@bücher.de", Ok("xn--bcher-kva.de")),
        ("no-at-sign", Err(PresetError::InvalidAddress)),
        ("user@", Err(PresetError::InvalidAddress)),
        ("@example.org", Err(PresetError::InvalidAddress)),
        ("user@[192.0.2.1]", Err(PresetError::InvalidAddress)),
        ("user@192.0.2.1", Err(PresetError::InvalidAddress)),
        ("user@localhost", Err(PresetError::InvalidAddress)),
        ("user@exa mple.org", Err(PresetError::InvalidAddress)),
        ("user@example.org\r\nX: y", Err(PresetError::InvalidAddress)),
        ("", Err(PresetError::InvalidAddress)),
    ];
    for (input, want) in cases {
        assert_eq!(email_domain(input).as_deref(), want.as_deref(), "{input:?}");
    }
}

#[test]
fn known_domains_and_mx_hosts_map_to_presets() {
    let domains = [
        ("gmail.com", Some(PresetId::Gmail)),
        ("googlemail.com", Some(PresetId::Gmail)),
        ("outlook.com", Some(PresetId::OutlookCom)),
        ("hotmail.com", Some(PresetId::OutlookCom)),
        ("live.com", Some(PresetId::OutlookCom)),
        ("msn.com", Some(PresetId::OutlookCom)),
        ("icloud.com", Some(PresetId::ICloud)),
        ("me.com", Some(PresetId::ICloud)),
        ("mac.com", Some(PresetId::ICloud)),
        ("yahoo.com", Some(PresetId::Yahoo)),
        ("ymail.com", Some(PresetId::Yahoo)),
        ("fastmail.com", Some(PresetId::Fastmail)),
        ("fastmail.fm", Some(PresetId::Fastmail)),
        ("thundermail.com", Some(PresetId::Thundermail)),
        ("example.org", None),
        ("notgmail.com", None),
        ("gmail.com.evil.example", None),
        ("mail.gmail.com", None),
    ];
    for (d, want) in domains {
        assert_eq!(preset_for_domain(d), want, "{d}");
    }
    // Every preset's domain list is matched back to it.
    for id in PresetId::ALL {
        for d in id.preset().domains {
            assert_eq!(preset_for_domain(d), Some(id), "{d}");
        }
    }
    let mx =
        |hosts: &[&str]| preset_for_mx(&hosts.iter().map(|h| (*h).to_owned()).collect::<Vec<_>>());
    assert_eq!(
        mx(&["aspmx.l.google.com", "alt1.aspmx.l.google.com"]),
        Some(PresetId::GoogleWorkspace)
    );
    assert_eq!(mx(&["SMTP.GOOGLE.COM."]), Some(PresetId::GoogleWorkspace));
    assert_eq!(
        mx(&["contoso-com.mail.protection.outlook.com"]),
        Some(PresetId::Microsoft365)
    );
    assert_eq!(mx(&["mx.example.org"]), None);
    assert_eq!(mx(&["google.com.evil.example"]), None);
    assert_eq!(mx(&["evilgoogle.com"]), None);
    assert_eq!(mx(&[]), None);
}

#[test]
fn known_domain_needs_no_lookup() {
    let s = Script::default();
    assert_eq!(
        run("a@gmail.com", &s),
        Ok(Discovered::Preset {
            id: PresetId::Gmail,
            source: DiscoverySource::KnownDomain
        })
    );
    assert!(s.asked().is_empty(), "no DNS or HTTP for a known domain");
}

#[test]
fn custom_domain_on_workspace_or_m365_is_found_by_mx() {
    let s = Script::default().mx("acme.example", &["aspmx.l.google.com"]);
    assert_eq!(
        run("ceo@acme.example", &s),
        Ok(Discovered::Preset {
            id: PresetId::GoogleWorkspace,
            source: DiscoverySource::MxRecord
        })
    );
    let s = Script::default().mx(
        "contoso.example",
        &["contoso-example.mail.protection.outlook.com"],
    );
    assert_eq!(
        run("it@contoso.example", &s),
        Ok(Discovered::Preset {
            id: PresetId::Microsoft365,
            source: DiscoverySource::MxRecord
        })
    );
}

#[test]
fn jmap_is_preferred_srv_then_well_known() {
    let s = Script::default()
        .srv(
            "_jmap._tcp.example.org",
            &[(10, 0, 8443, "jmap.example.org.")],
        )
        .srv(
            "_imaps._tcp.example.org",
            &[(0, 0, 993, "imap.example.org")],
        );
    assert_eq!(
        run("a@example.org", &s),
        Ok(Discovered::Jmap {
            server: JmapServer::WellKnown {
                host: "jmap.example.org".into(),
                port: Some(8443)
            },
            source: DiscoverySource::Srv,
            confirm: false,
        })
    );
    let s = Script::default().jmap("https://example.org/.well-known/jmap");
    assert_eq!(
        run("a@example.org", &s),
        Ok(Discovered::Jmap {
            server: JmapServer::WellKnown {
                host: "example.org".into(),
                port: None
            },
            source: DiscoverySource::WellKnown,
            confirm: false,
        })
    );
    // A JMAP SRV pointing to another domain must be confirmed by the user (RFC 6186 §6).
    let s = Script::default().srv(
        "_jmap._tcp.example.org",
        &[(0, 0, 443, "mail.hoster.example")],
    );
    assert!(matches!(
        run("a@example.org", &s),
        Ok(Discovered::Jmap { confirm: true, .. })
    ));
}

#[test]
fn imap_srv_selection_is_tls_only_and_ordered() {
    // Lowest priority wins, then highest weight; `_imaps` (implicit TLS) before `_imap` (STARTTLS),
    // `_submissions` (465) before `_submission` (587).
    let s = Script::default()
        .srv(
            "_imaps._tcp.example.org",
            &[
                (20, 100, 993, "backup.example.org"),
                (10, 5, 993, "b.example.org"),
                (10, 50, 993, "a.example.org"),
            ],
        )
        .srv(
            "_imap._tcp.example.org",
            &[(0, 0, 143, "plain.example.org")],
        )
        .srv(
            "_submission._tcp.example.org",
            &[(0, 0, 587, "smtp.example.org")],
        );
    assert_eq!(
        run("a@example.org", &s),
        Ok(Discovered::Imap {
            imap: ImapServer {
                host: "a.example.org".into(),
                port: 993,
                security: Security::ImplicitTls
            },
            smtp: Some(SmtpServer {
                host: "smtp.example.org".into(),
                port: 587,
                security: Security::StartTls
            }),
            source: DiscoverySource::Srv,
            confirm: false,
        })
    );
    // STARTTLS IMAP only when there is no `_imaps`; port 25 submission is dropped.
    let s = Script::default()
        .srv("_imap._tcp.example.org", &[(0, 0, 143, "imap.example.org")])
        .srv(
            "_submission._tcp.example.org",
            &[(0, 0, 25, "relay.example.org")],
        );
    assert_eq!(
        run("a@example.org", &s),
        Ok(Discovered::Imap {
            imap: ImapServer {
                host: "imap.example.org".into(),
                port: 143,
                security: Security::StartTls
            },
            smtp: None,
            source: DiscoverySource::Srv,
            confirm: false,
        })
    );
    // An IMAP SRV target on another domain needs confirmation.
    let s = Script::default().srv(
        "_imaps._tcp.example.org",
        &[(0, 0, 993, "imap.provider.example")],
    );
    assert!(matches!(
        run("a@example.org", &s),
        Ok(Discovered::Imap { confirm: true, .. })
    ));
}

#[test]
fn unusable_srv_records_are_dropped_and_a_guess_must_be_confirmed() {
    // `.` = service explicitly not offered; port 0, IP literals and junk targets are dropped.
    let s = Script::default()
        .srv("_jmap._tcp.example.org", &[(0, 0, 443, ".")])
        .srv(
            "_imaps._tcp.example.org",
            &[
                (0, 0, 0, "imap.example.org"),
                (1, 0, 993, "127.0.0.1"),
                (2, 0, 993, "bad host"),
            ],
        )
        .srv("_submissions._tcp.example.org", &[(0, 0, 465, "localhost")]);
    assert_eq!(
        run("a@example.org", &s),
        Ok(Discovered::Imap {
            imap: ImapServer::imaps("imap.example.org"),
            smtp: Some(SmtpServer::submissions("smtp.example.org")),
            source: DiscoverySource::Guess,
            confirm: true,
        })
    );
    // The lookups ran in the documented order.
    assert_eq!(
        s.asked(),
        [
            "MX example.org",
            "SRV _jmap._tcp.example.org",
            "JMAP https://example.org/.well-known/jmap",
            "SRV _imaps._tcp.example.org",
            "SRV _imap._tcp.example.org",
            "SRV _submissions._tcp.example.org",
            "SRV _submission._tcp.example.org",
        ]
    );
    assert_eq!(run("broken", &s), Err(PresetError::InvalidAddress));
}

#[test]
fn manual_settings_are_validated() {
    let ok = ManualSettings {
        imap: Some(ImapServer::imaps("mail.example.org")),
        smtp: Some(SmtpServer::submission("mail.example.org")),
        jmap: None,
    };
    assert_eq!(ok.validate(), Ok(()));
    let jmap = ManualSettings {
        imap: None,
        smtp: None,
        jmap: Some(JmapServer::SessionUrl(
            "https://jmap.example.org/session".into(),
        )),
    };
    assert_eq!(jmap.validate(), Ok(()));
    let cases = [
        (
            ManualSettings {
                imap: None,
                smtp: None,
                jmap: None,
            },
            PresetError::Incomplete,
        ),
        (
            ManualSettings {
                imap: None,
                smtp: Some(SmtpServer::submission("m.example.org")),
                jmap: None,
            },
            PresetError::Incomplete,
        ),
        (
            ManualSettings {
                imap: Some(ImapServer::imaps("m.example.org")),
                smtp: Some(SmtpServer {
                    host: "m.example.org".into(),
                    port: 25,
                    security: Security::StartTls,
                }),
                jmap: None,
            },
            PresetError::RelayPortRefused,
        ),
        (
            ManualSettings {
                imap: Some(ImapServer {
                    host: "m.example.org".into(),
                    port: 0,
                    security: Security::ImplicitTls,
                }),
                smtp: None,
                jmap: None,
            },
            PresetError::InvalidPort,
        ),
        (
            ManualSettings {
                imap: Some(ImapServer::imaps("bad host")),
                smtp: None,
                jmap: None,
            },
            PresetError::InvalidHost,
        ),
        (
            ManualSettings {
                imap: None,
                smtp: None,
                jmap: Some(JmapServer::SessionUrl(
                    "http://jmap.example.org/session".into(),
                )),
            },
            PresetError::InvalidUrl,
        ),
        (
            ManualSettings {
                imap: None,
                smtp: None,
                jmap: Some(JmapServer::SessionUrl(
                    "https://user:pw@jmap.example.org/".into(),
                )),
            },
            PresetError::InvalidUrl,
        ),
        (
            ManualSettings {
                imap: None,
                smtp: None,
                jmap: Some(JmapServer::WellKnown {
                    host: "-x.example.org".into(),
                    port: None,
                }),
            },
            PresetError::InvalidHost,
        ),
    ];
    for (settings, want) in cases {
        assert_eq!(settings.validate(), Err(want), "{settings:?}");
    }
    assert!(PresetError::RelayPortRefused.code().starts_with("preset_"));
}
