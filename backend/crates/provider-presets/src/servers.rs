// SPDX-License-Identifier: AGPL-3.0-only
//! Servers the user names for a per-server preset (P8.25; blueprint §7.2, ADR-0009,
//! docs/architecture/sync.md "Production connector").
//!
//! A Stalwart, Thundermail or Other account keeps its servers with the account: the connect request names
//! them, [`ManualSettings::validate_for`] checks syntax, policy and fit with the account's protocol, and
//! [`ManualSettings::to_stored`] gives the text the backend stores field-encrypted next to the login address.
//! The worker reads it back with [`ManualSettings::from_stored`], which validates again (a stored value is
//! never trusted more than a typed one). Hosts still pass the `egress` SSRF guard at every connect.
//!
//! The stored form is versioned JSON: `{"v":1,"imap":{"host","port","security"},"smtp":{…},"jmap":{"session_url"}
//! | {"host","port"}}` with `security` `implicit_tls` or `starttls` (no plaintext mode exists).

use provider_imap::{ImapServer, Security, SmtpServer};
use provider_jmap::JmapServer;
use serde::{Deserialize, Serialize};

use crate::discovery::{ManualSettings, PresetError};
use crate::preset::Protocol;

const STORED_VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    imap: Option<StoredServer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    smtp: Option<StoredServer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    jmap: Option<StoredJmap>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredServer {
    host: String,
    port: u16,
    security: StoredSecurity,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum StoredSecurity {
    ImplicitTls,
    Starttls,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields, untagged)]
enum StoredJmap {
    SessionUrl {
        session_url: String,
    },
    WellKnown {
        host: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        port: Option<u16>,
    },
}

impl From<Security> for StoredSecurity {
    fn from(s: Security) -> Self {
        match s {
            Security::ImplicitTls => Self::ImplicitTls,
            Security::StartTls => Self::Starttls,
        }
    }
}

impl From<StoredSecurity> for Security {
    fn from(s: StoredSecurity) -> Self {
        match s {
            StoredSecurity::ImplicitTls => Self::ImplicitTls,
            StoredSecurity::Starttls => Self::StartTls,
        }
    }
}

impl ManualSettings {
    /// [`ManualSettings::validate`], then the fit with `protocol`: IMAP takes an IMAP and a submission
    /// server and no JMAP; JMAP takes a JMAP server only.
    pub fn validate_for(&self, protocol: Protocol) -> Result<(), PresetError> {
        self.validate()?;
        let fits = match protocol {
            Protocol::Imap => self.imap.is_some() && self.smtp.is_some() && self.jmap.is_none(),
            Protocol::Jmap => self.jmap.is_some() && self.imap.is_none() && self.smtp.is_none(),
        };
        if fits {
            Ok(())
        } else {
            Err(PresetError::ProtocolMismatch)
        }
    }

    /// The canonical stored text (also what the connect payload digest compares).
    pub fn to_stored(&self) -> String {
        let server = |host: &str, port: u16, security: Security| StoredServer {
            host: host.to_owned(),
            port,
            security: security.into(),
        };
        let stored = Stored {
            v: STORED_VERSION,
            imap: self
                .imap
                .as_ref()
                .map(|i| server(&i.host, i.port, i.security)),
            smtp: self
                .smtp
                .as_ref()
                .map(|s| server(&s.host, s.port, s.security)),
            jmap: self.jmap.as_ref().map(|j| match j {
                JmapServer::SessionUrl(url) => StoredJmap::SessionUrl {
                    session_url: url.clone(),
                },
                JmapServer::WellKnown { host, port } => StoredJmap::WellKnown {
                    host: host.clone(),
                    port: *port,
                },
            }),
        };
        // Serializing plain strings and integers cannot fail.
        serde_json::to_string(&stored).unwrap_or_default()
    }

    /// Reads [`ManualSettings::to_stored`] text back and validates it for `protocol`.
    pub fn from_stored(text: &str, protocol: Protocol) -> Result<Self, PresetError> {
        let stored: Stored = serde_json::from_str(text).map_err(|_| PresetError::Malformed)?;
        if stored.v != STORED_VERSION {
            return Err(PresetError::Malformed);
        }
        let settings = ManualSettings {
            imap: stored.imap.map(|s| ImapServer {
                host: s.host,
                port: s.port,
                security: s.security.into(),
            }),
            smtp: stored.smtp.map(|s| SmtpServer {
                host: s.host,
                port: s.port,
                security: s.security.into(),
            }),
            jmap: stored.jmap.map(|j| match j {
                StoredJmap::SessionUrl { session_url } => JmapServer::SessionUrl(session_url),
                StoredJmap::WellKnown { host, port } => JmapServer::WellKnown { host, port },
            }),
        };
        settings.validate_for(protocol)?;
        Ok(settings)
    }
}
