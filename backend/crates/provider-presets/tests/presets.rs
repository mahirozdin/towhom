// SPDX-License-Identifier: AGPL-3.0-only
//! P8.02 table tests for the blueprint §7.2 preset table (docs/architecture/providers.md#provider-presets):
//!
//! * every row exists once, with its protocol, TLS-only endpoints (never port 25), MVP auth method,
//!   OAuth provider, archive map, limits (with their source) and launch status;
//! * no preset reaches a provider outside IMAP/SMTP and JMAP (I-04: no Gmail REST, no Graph host);
//! * the capability overlay never turns an unsupported capability into a supported one, takes the smaller
//!   attachment bound, and fixes the auth methods and sent-copy behaviour the server cannot advertise;
//! * the archive map follows the preset (Gmail label removal, `\Archive` special use, user choice).

use domain::capability::{
    ArchiveSemantics, AuthMethods, Capabilities, DeltaSupport, MailboxModel, PushSupport, SentCopy,
};
use provider_imap::{
    ArchiveTarget, ImapCapabilities, ImapServer, Mailbox, MailboxName, Security, SmtpServer,
};
use provider_jmap::JmapServer;
use provider_presets::{
    ArchiveMap, AuthPolicy, DEFAULT_IMAP_CONNECTIONS, Endpoint, JmapEndpoint, LaunchStatus,
    LimitSource, OAuthProvider, PresetId, Protocol, Quirk, Transport,
};

const APP_PASSWORD: AuthMethods = AuthMethods {
    password: false,
    app_password: true,
    oauth2: false,
    api_token: false,
};
const OAUTH_ONLY: AuthMethods = AuthMethods {
    password: false,
    app_password: false,
    oauth2: true,
    api_token: false,
};

fn imap(host: &'static str, port: u16, security: Security) -> Endpoint {
    Endpoint::new(host, port, security)
}

/// Blueprint §7.2 row by row: (preset, transports in preference order, auth policy, OAuth provider).
#[test]
fn every_blueprint_row_has_its_protocol_and_auth_method() {
    use Security::{ImplicitTls as Tls, StartTls};
    let gmail = Transport::Imap {
        imap: imap("imap.gmail.com", 993, Tls),
        smtp: imap("smtp.gmail.com", 465, Tls),
    };
    let rows: Vec<(PresetId, Vec<Transport>, AuthPolicy, Option<OAuthProvider>)> = vec![
        (
            PresetId::Gmail,
            vec![gmail],
            AuthPolicy::Fixed(APP_PASSWORD),
            None,
        ),
        (
            PresetId::GoogleWorkspace,
            vec![gmail],
            AuthPolicy::Fixed(APP_PASSWORD),
            None,
        ),
        (
            PresetId::OutlookCom,
            vec![Transport::Imap {
                imap: imap("outlook.office365.com", 993, Tls),
                smtp: imap("smtp-mail.outlook.com", 587, StartTls),
            }],
            AuthPolicy::Fixed(OAUTH_ONLY),
            Some(OAuthProvider::Microsoft),
        ),
        (
            PresetId::Microsoft365,
            vec![Transport::Imap {
                imap: imap("outlook.office365.com", 993, Tls),
                smtp: imap("smtp.office365.com", 587, StartTls),
            }],
            AuthPolicy::Fixed(OAUTH_ONLY),
            Some(OAuthProvider::Microsoft),
        ),
        (
            PresetId::ICloud,
            vec![Transport::Imap {
                imap: imap("imap.mail.me.com", 993, Tls),
                smtp: imap("smtp.mail.me.com", 587, StartTls),
            }],
            AuthPolicy::Fixed(APP_PASSWORD),
            None,
        ),
        (
            PresetId::Yahoo,
            vec![Transport::Imap {
                imap: imap("imap.mail.yahoo.com", 993, Tls),
                smtp: imap("smtp.mail.yahoo.com", 465, Tls),
            }],
            AuthPolicy::Fixed(APP_PASSWORD),
            None,
        ),
        (
            PresetId::Fastmail,
            vec![
                Transport::Jmap(JmapEndpoint::SessionUrl(
                    "https://api.fastmail.com/jmap/session",
                )),
                Transport::Imap {
                    imap: imap("imap.fastmail.com", 993, Tls),
                    smtp: imap("smtp.fastmail.com", 465, Tls),
                },
            ],
            AuthPolicy::Fixed(AuthMethods {
                password: false,
                app_password: true,
                oauth2: false,
                api_token: true,
            }),
            None,
        ),
        (
            PresetId::Stalwart,
            vec![Transport::Jmap(JmapEndpoint::WellKnownPerServer)],
            AuthPolicy::PerServer,
            None,
        ),
        (
            PresetId::Thundermail,
            vec![Transport::Jmap(JmapEndpoint::WellKnownPerServer)],
            AuthPolicy::PerServer,
            None,
        ),
        (PresetId::Other, vec![], AuthPolicy::PerServer, None),
    ];
    assert_eq!(rows.len(), PresetId::ALL.len(), "one row per preset");
    for (id, transports, auth, oauth) in rows {
        let p = id.preset();
        assert_eq!(p.id, id);
        assert_eq!(p.transports, transports.as_slice(), "{id:?} transports");
        assert_eq!(p.auth, auth, "{id:?} auth");
        assert_eq!(p.oauth, oauth, "{id:?} oauth");
    }
    assert_eq!(
        PresetId::Other.preset().protocols(),
        &[Protocol::Jmap, Protocol::Imap]
    );
    assert_eq!(
        PresetId::Fastmail.preset().protocols(),
        &[Protocol::Jmap, Protocol::Imap]
    );
    assert_eq!(PresetId::Gmail.preset().protocols(), &[Protocol::Imap]);
    assert_eq!(PresetId::Stalwart.preset().protocols(), &[Protocol::Jmap]);
}

#[test]
fn keys_are_unique_and_round_trip() {
    let mut keys: Vec<&str> = PresetId::ALL.iter().map(|id| id.key()).collect();
    for id in PresetId::ALL {
        assert_eq!(PresetId::from_key(id.key()), Some(id));
        assert!(
            id.key()
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        );
    }
    keys.sort_unstable();
    keys.dedup();
    assert_eq!(keys.len(), PresetId::ALL.len());
    assert_eq!(PresetId::from_key("GMAIL"), None);
    assert_eq!(PresetId::from_key(""), None);
    assert_eq!(PresetId::from_key("gmail_rest"), None);
}

#[test]
fn endpoints_are_tls_only_never_port_25_and_never_rest_or_graph() {
    for id in PresetId::ALL {
        for t in id.preset().transports {
            match t {
                Transport::Imap { imap, smtp } => {
                    assert_ne!(smtp.port, 25, "{id:?}: no port 25 relay");
                    assert!(matches!(imap.port, 993 | 143), "{id:?}");
                    assert!(matches!(smtp.port, 465 | 587), "{id:?}");
                    // Implicit TLS on the TLS ports, STARTTLS on the submission/IMAP ports.
                    assert_eq!(
                        imap.security == Security::ImplicitTls,
                        imap.port == 993,
                        "{id:?}"
                    );
                    assert_eq!(
                        smtp.security == Security::ImplicitTls,
                        smtp.port == 465,
                        "{id:?}"
                    );
                    for h in [imap.host, smtp.host] {
                        assert!(egress::parse_host(h).is_ok(), "{id:?} {h}");
                    }
                    let server: ImapServer = imap.imap_server();
                    assert_eq!((server.host.as_str(), server.port), (imap.host, imap.port));
                    let sub: SmtpServer = smtp.smtp_server();
                    assert_eq!(
                        (sub.host.as_str(), sub.port, sub.security),
                        (smtp.host, smtp.port, smtp.security)
                    );
                }
                Transport::Jmap(JmapEndpoint::SessionUrl(url)) => {
                    assert!(url.starts_with("https://"), "{id:?}");
                    assert_eq!(
                        JmapEndpoint::SessionUrl(url).server(None),
                        Some(JmapServer::SessionUrl((*url).to_owned()))
                    );
                }
                Transport::Jmap(JmapEndpoint::WellKnownPerServer) => {
                    assert_eq!(JmapEndpoint::WellKnownPerServer.server(None), None);
                    assert_eq!(
                        JmapEndpoint::WellKnownPerServer
                            .server(Some("mail.example.org"))
                            .map(|s| s.start_url()),
                        Some("https://mail.example.org/.well-known/jmap".to_owned())
                    );
                }
            }
            let text = format!("{t:?}").to_ascii_lowercase();
            for banned in ["googleapis", "graph.microsoft", "gmail/v1", "/me/messages"] {
                assert!(!text.contains(banned), "{id:?} reaches {banned} (I-04)");
            }
        }
    }
}

#[test]
fn archive_map_limits_and_launch_status_per_preset() {
    use ArchiveMap::{GmailAllMail, JmapRole, SpecialUse};
    let rows = [
        (
            PresetId::Gmail,
            GmailAllMail,
            Some(15),
            LimitSource::ProviderDocumented,
        ),
        (
            PresetId::GoogleWorkspace,
            GmailAllMail,
            Some(15),
            LimitSource::ProviderDocumented,
        ),
        (
            PresetId::OutlookCom,
            SpecialUse,
            None,
            LimitSource::EngineDefault,
        ),
        (
            PresetId::Microsoft365,
            SpecialUse,
            None,
            LimitSource::EngineDefault,
        ),
        (
            PresetId::ICloud,
            SpecialUse,
            None,
            LimitSource::EngineDefault,
        ),
        (
            PresetId::Yahoo,
            SpecialUse,
            None,
            LimitSource::EngineDefault,
        ),
        (
            PresetId::Fastmail,
            JmapRole,
            None,
            LimitSource::EngineDefault,
        ),
        (
            PresetId::Stalwart,
            JmapRole,
            Some(16),
            LimitSource::MeasuredG05,
        ),
        (
            PresetId::Thundermail,
            JmapRole,
            None,
            LimitSource::EngineDefault,
        ),
        (
            PresetId::Other,
            SpecialUse,
            None,
            LimitSource::EngineDefault,
        ),
    ];
    for (id, archive, connections, source) in rows {
        let p = id.preset();
        assert_eq!(p.archive, archive, "{id:?}");
        assert_eq!(p.limits.imap_connections.source, source, "{id:?}");
        assert_eq!(
            p.limits.imap_connections.value,
            connections.unwrap_or(DEFAULT_IMAP_CONNECTIONS),
            "{id:?}"
        );
        assert!(p.limits.imap_connections.value >= 1);
    }
    // Stalwart: G-05 measurements (ADR-0009).
    let s = PresetId::Stalwart.preset().limits;
    assert_eq!(
        s.jmap_concurrent_requests.map(|l| (l.value, l.source)),
        Some((4, LimitSource::MeasuredG05))
    );
    assert_eq!(
        s.requests_per_minute.map(|l| (l.value, l.source)),
        Some((1000, LimitSource::MeasuredG05))
    );
    // Gmail: the documented 25 MB message bound; unknown elsewhere (the server's own bound decides).
    for id in [PresetId::Gmail, PresetId::GoogleWorkspace] {
        assert_eq!(
            id.preset()
                .limits
                .message_bytes
                .map(|l| (l.value, l.source)),
            Some((25_000_000, LimitSource::ProviderDocumented))
        );
    }
    for id in [
        PresetId::OutlookCom,
        PresetId::ICloud,
        PresetId::Other,
        PresetId::Fastmail,
    ] {
        assert_eq!(
            id.preset().limits.message_bytes,
            None,
            "{id:?}: no invented bound"
        );
    }

    // Launch: Microsoft is gated on the Entra registration (M05) and live sign-in; the others wait for the
    // live suites (P8.12, M06); Stalwart is the reference server; Other is manual.
    for id in [PresetId::OutlookCom, PresetId::Microsoft365] {
        assert_eq!(id.preset().launch, LaunchStatus::Gated(&["M05", "M06"]));
        assert_eq!(id.preset().blocked_by(), &["M05", "M06"]);
    }
    for id in [
        PresetId::Gmail,
        PresetId::GoogleWorkspace,
        PresetId::ICloud,
        PresetId::Yahoo,
        PresetId::Fastmail,
        PresetId::Thundermail,
    ] {
        assert_eq!(
            id.preset().launch,
            LaunchStatus::PendingLiveSuite(&["M06"]),
            "{id:?}"
        );
    }
    assert_eq!(
        PresetId::Stalwart.preset().launch,
        LaunchStatus::ReferenceServer
    );
    assert_eq!(PresetId::Other.preset().launch, LaunchStatus::Manual);
    assert!(PresetId::Other.preset().blocked_by().is_empty());

    // Notes column as machine-readable quirks.
    assert!(
        PresetId::Gmail
            .preset()
            .quirks
            .contains(&Quirk::GmailExtensions)
    );
    assert!(
        PresetId::Gmail
            .preset()
            .quirks
            .contains(&Quirk::GuidedAppPassword)
    );
    assert!(
        PresetId::GoogleWorkspace
            .preset()
            .quirks
            .contains(&Quirk::AdminMayDisableImapOrAppPasswords)
    );
    assert!(
        PresetId::OutlookCom
            .preset()
            .quirks
            .contains(&Quirk::PasswordSignInDisabled)
    );
    assert!(
        PresetId::Microsoft365
            .preset()
            .quirks
            .contains(&Quirk::TenantAdminConsent)
    );
    assert!(
        PresetId::Microsoft365
            .preset()
            .quirks
            .contains(&Quirk::SmtpAuthMayBeDisabled)
    );
    assert!(
        PresetId::Fastmail
            .preset()
            .quirks
            .contains(&Quirk::NativeScheduledSendViaJmap)
    );
    assert!(
        PresetId::Other
            .preset()
            .quirks
            .contains(&Quirk::Autodiscovery)
    );
}

#[test]
fn microsoft_oauth_scopes_are_the_delegated_imap_smtp_set() {
    assert_eq!(
        OAuthProvider::Microsoft.scopes(),
        &[
            "https://outlook.office.com/IMAP.AccessAsUser.All",
            "https://outlook.office.com/SMTP.Send",
            "offline_access",
        ]
    );
}

fn all(on: bool) -> Capabilities {
    Capabilities {
        mailbox_model: if on {
            MailboxModel::Labels
        } else {
            MailboxModel::Folders
        },
        native_thread_ids: on,
        delta: if on {
            DeltaSupport::Qresync
        } else {
            DeltaSupport::None
        },
        server_search: on,
        push: if on {
            PushSupport::Idle
        } else {
            PushSupport::None
        },
        drafts: on,
        native_scheduled_send: on,
        send_as: on,
        shared_mailboxes: on,
        atomic_move: on,
        uidplus: on,
        attachment_size_limit: None,
        archive: if on {
            ArchiveSemantics::ArchiveFolder
        } else {
            ArchiveSemantics::None
        },
        sent_copy: SentCopy::ClientAppends,
        auth_methods: AuthMethods {
            password: on,
            app_password: false,
            oauth2: on,
            api_token: false,
        },
    }
}

fn without_auth_and_sent(mut c: Capabilities) -> Capabilities {
    c.auth_methods = AuthMethods::default();
    c.sent_copy = SentCopy::ClientAppends;
    c.attachment_size_limit = None;
    c
}

#[test]
fn overlay_never_invents_a_capability() {
    for id in PresetId::ALL {
        let p = id.preset();
        for on in [false, true] {
            let detected = all(on);
            let refined = p.refine(detected);
            assert_eq!(
                without_auth_and_sent(refined),
                without_auth_and_sent(detected),
                "{id:?} on={on}"
            );
        }
    }
}

#[test]
fn overlay_fixes_auth_sent_copy_and_the_smaller_attachment_bound() {
    // Gmail advertises AUTH=XOAUTH2 and a plain LOGIN, but MVP connects with an app password only.
    let mut detected = all(true);
    detected.attachment_size_limit = Some(35_000_000);
    let g = PresetId::Gmail.preset().refine(detected);
    assert_eq!(g.auth_methods, APP_PASSWORD);
    assert_eq!(
        g.sent_copy,
        SentCopy::ProviderSaves,
        "Gmail stores SMTP submissions in Sent"
    );
    assert_eq!(g.attachment_size_limit, Some(25_000_000));
    detected.attachment_size_limit = Some(10);
    assert_eq!(
        PresetId::Gmail
            .preset()
            .refine(detected)
            .attachment_size_limit,
        Some(10)
    );

    // Microsoft: password sign-in is off whatever the server advertises.
    let m = PresetId::Microsoft365.preset().refine(all(true));
    assert_eq!(m.auth_methods, OAUTH_ONLY);
    assert_eq!(
        m.sent_copy,
        SentCopy::ClientAppends,
        "unknown: kept, reconciled by Message-ID"
    );

    // Stalwart (G-05): SMTP submissions are not saved to Sent; auth is whatever the server offers.
    let s = PresetId::Stalwart.preset().refine(all(true));
    assert_eq!(s.sent_copy, SentCopy::ClientAppends);
    assert_eq!(s.auth_methods, all(true).auth_methods);
    let other = PresetId::Other.preset().refine(all(false));
    assert_eq!(other.auth_methods, all(false).auth_methods);
}

fn mailbox(name: &str, attrs: &[&str]) -> Mailbox {
    Mailbox::new_for_test(MailboxName::new(name), attrs)
}

#[test]
fn archive_target_follows_the_preset_map() {
    let gmail_caps = ImapCapabilities::from_atoms(["IMAP4rev1", "X-GM-EXT-1", "UIDPLUS", "MOVE"]);
    let plain = ImapCapabilities::from_atoms(["IMAP4rev1", "UIDPLUS", "MOVE"]);
    let boxes = vec![
        mailbox("INBOX", &[]),
        mailbox("Archive", &["\\Archive"]),
        mailbox("Projects", &[]),
        mailbox("[Gmail]/All Mail", &["\\All"]),
    ];
    let gmail = PresetId::Gmail.preset();
    assert_eq!(
        gmail.imap_archive_target(&gmail_caps, &boxes, None),
        ArchiveTarget::AllMail(MailboxName::new("[Gmail]/All Mail"))
    );
    // `\All` hidden from IMAP: another folder is never taken instead.
    assert_eq!(
        gmail.imap_archive_target(&gmail_caps, &boxes[..3], None),
        ArchiveTarget::Unavailable
    );
    // A preset expecting Gmail's labels on a server without them falls back to the special-use folder.
    assert_eq!(
        gmail.imap_archive_target(&plain, &boxes, None),
        ArchiveTarget::Folder(MailboxName::new("Archive"))
    );
    let icloud = PresetId::ICloud.preset();
    assert_eq!(
        icloud.imap_archive_target(&plain, &boxes, None),
        ArchiveTarget::Folder(MailboxName::new("Archive"))
    );
    // The user's choice wins; a missing choice is unavailable, never replaced.
    assert_eq!(
        icloud.imap_archive_target(&plain, &boxes, Some(&MailboxName::new("Projects"))),
        ArchiveTarget::Folder(MailboxName::new("Projects"))
    );
    assert_eq!(
        icloud.imap_archive_target(&plain, &boxes, Some(&MailboxName::new("Gone"))),
        ArchiveTarget::Unavailable
    );
    assert_eq!(
        icloud.imap_archive_target(&plain, &boxes[..1], None),
        ArchiveTarget::Unavailable
    );
}
