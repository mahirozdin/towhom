// SPDX-License-Identifier: AGPL-3.0-only
//! P8.25 servers the user names (blueprint §7.2: "Stalwart, Thundermail, other JMAP — per server; Other — manual
//! host/port/security"; ADR-0009).
//!
//! Expected from the preset table, not from the code: exactly the per-server presets (Stalwart, Thundermail,
//! Other) take servers and only Other cannot work without them; the servers must fit the account's protocol
//! (IMAP needs IMAP + submission, JMAP needs JMAP only); the stored form reads back to the same servers and a
//! stored value is validated again (an unreadable, unknown-version or policy-breaking value is refused).

use provider_imap::{ImapServer, Security, SmtpServer};
use provider_jmap::JmapServer;
use provider_presets::{ManualSettings, PresetError, PresetId, Protocol};

fn imap() -> ManualSettings {
    ManualSettings {
        imap: Some(ImapServer {
            host: "imap.posta.example.test".to_owned(),
            port: 993,
            security: Security::ImplicitTls,
        }),
        smtp: Some(SmtpServer {
            host: "smtp.example.test".to_owned(),
            port: 587,
            security: Security::StartTls,
        }),
        jmap: None,
    }
}

fn jmap(server: JmapServer) -> ManualSettings {
    ManualSettings {
        imap: None,
        smtp: None,
        jmap: Some(server),
    }
}

#[test]
fn only_the_per_server_presets_take_servers_and_only_other_needs_them() {
    for id in PresetId::ALL {
        let p = id.preset();
        let per_server = matches!(
            id,
            PresetId::Stalwart | PresetId::Thundermail | PresetId::Other
        );
        assert_eq!(p.takes_servers(), per_server, "{id:?}");
        assert_eq!(p.requires_servers(), id == PresetId::Other, "{id:?}");
    }
}

#[test]
fn servers_must_fit_the_protocol() {
    assert_eq!(imap().validate_for(Protocol::Imap), Ok(()));
    let url = jmap(JmapServer::SessionUrl(
        "https://mail.example.test/jmap/session".to_owned(),
    ));
    assert_eq!(url.validate_for(Protocol::Jmap), Ok(()));
    assert_eq!(
        jmap(JmapServer::WellKnown {
            host: "mail.example.test".to_owned(),
            port: Some(8443)
        })
        .validate_for(Protocol::Jmap),
        Ok(())
    );
    // IMAP settings for a JMAP account and the other way round.
    assert_eq!(
        imap().validate_for(Protocol::Jmap),
        Err(PresetError::ProtocolMismatch)
    );
    assert_eq!(
        url.validate_for(Protocol::Imap),
        Err(PresetError::ProtocolMismatch)
    );
    // IMAP without a submission server cannot send.
    let mut no_smtp = imap();
    no_smtp.smtp = None;
    assert_eq!(
        no_smtp.validate_for(Protocol::Imap),
        Err(PresetError::ProtocolMismatch)
    );
    // Both at once is ambiguous.
    let mut both = imap();
    both.jmap = url.jmap.clone();
    assert_eq!(
        both.validate_for(Protocol::Imap),
        Err(PresetError::ProtocolMismatch)
    );
    // Policy still applies first: relay port, plain http, empty, oversized URL.
    let mut relay = imap();
    relay.smtp.as_mut().unwrap().port = 25;
    assert_eq!(
        relay.validate_for(Protocol::Imap),
        Err(PresetError::RelayPortRefused)
    );
    assert_eq!(
        jmap(JmapServer::SessionUrl(
            "http://mail.example.test/jmap".to_owned()
        ))
        .validate_for(Protocol::Jmap),
        Err(PresetError::InvalidUrl)
    );
    let long = format!("https://mail.example.test/{}", "a".repeat(2100));
    assert_eq!(
        jmap(JmapServer::SessionUrl(long)).validate_for(Protocol::Jmap),
        Err(PresetError::InvalidUrl)
    );
    // A host in Unicode form is not a DNS name on the wire (the client sends the A-label form).
    let mut unicode = imap();
    unicode.imap.as_mut().unwrap().host = "imap.posta.örnek.test".to_owned();
    assert_eq!(
        unicode.validate_for(Protocol::Imap),
        Err(PresetError::InvalidHost)
    );
    let none = ManualSettings {
        imap: None,
        smtp: None,
        jmap: None,
    };
    assert_eq!(
        none.validate_for(Protocol::Imap),
        Err(PresetError::Incomplete)
    );
}

#[test]
fn stored_servers_read_back_and_are_validated_again() {
    for (settings, protocol) in [
        (imap(), Protocol::Imap),
        (
            jmap(JmapServer::SessionUrl(
                "https://mail.example.test/jmap/session".to_owned(),
            )),
            Protocol::Jmap,
        ),
        (
            jmap(JmapServer::WellKnown {
                host: "mail.example.test".to_owned(),
                port: None,
            }),
            Protocol::Jmap,
        ),
    ] {
        let text = settings.to_stored();
        assert_eq!(
            ManualSettings::from_stored(&text, protocol),
            Ok(settings.clone())
        );
        // Canonical: the same servers give the same text.
        assert_eq!(text, settings.clone().to_stored());
    }
    assert!(imap().to_stored().contains(r#""security":"implicit_tls""#));
    assert!(imap().to_stored().contains(r#""security":"starttls""#));
    // Stored for the other protocol, unreadable, unknown version or field, or breaking policy → refused.
    assert_eq!(
        ManualSettings::from_stored(&imap().to_stored(), Protocol::Jmap),
        Err(PresetError::ProtocolMismatch)
    );
    for bad in [
        "",
        "null",
        "{}",
        r#"{"v":2,"jmap":{"host":"mail.example.test"}}"#,
        r#"{"v":1,"jmap":{"host":"mail.example.test"},"extra":1}"#,
        r#"{"v":1,"imap":{"host":"a.test","port":993,"security":"plain"},"smtp":{"host":"a.test","port":465,"security":"implicit_tls"}}"#,
    ] {
        assert!(
            ManualSettings::from_stored(bad, Protocol::Jmap).is_err()
                && ManualSettings::from_stored(bad, Protocol::Imap).is_err(),
            "{bad}"
        );
    }
    assert_eq!(
        ManualSettings::from_stored(
            r#"{"v":1,"imap":{"host":"a.test","port":993,"security":"implicit_tls"},"smtp":{"host":"a.test","port":25,"security":"starttls"}}"#,
            Protocol::Imap
        ),
        Err(PresetError::RelayPortRefused)
    );
}
