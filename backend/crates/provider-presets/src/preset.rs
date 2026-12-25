// SPDX-License-Identifier: AGPL-3.0-only
//! The blueprint §7.2 preset table (docs/architecture/providers.md#provider-presets, ADR-0009).
//!
//! Numbers carry their source ([`LimitSource`]): a provider's published limit, a G-05 measurement on the
//! reference server, or the engine's conservative default. Nothing here is a guess presented as a provider
//! policy; live values per preset are recorded by the live contract suites (P8.12) in ADR-0009.

use domain::capability::{AuthMethods, Capabilities, SentCopy};
use provider_imap::{
    ArchiveTarget, ImapCapabilities, ImapServer, Mailbox, MailboxName, Security, SmtpServer,
};
use provider_jmap::JmapServer;

/// One row of the §7.2 table.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum PresetId {
    /// Gmail (personal).
    Gmail,
    /// Google Workspace.
    GoogleWorkspace,
    /// Outlook.com / Hotmail.
    OutlookCom,
    /// Microsoft 365 (work/school).
    Microsoft365,
    /// iCloud Mail.
    ICloud,
    /// Yahoo Mail.
    Yahoo,
    /// Fastmail.
    Fastmail,
    /// Stalwart (also the CI reference server).
    Stalwart,
    /// Thundermail.
    Thundermail,
    /// Any other IMAP + SMTP or JMAP server: manual settings with autodiscovery.
    Other,
}

impl PresetId {
    /// Every preset, in table order.
    pub const ALL: [Self; 10] = [
        Self::Gmail,
        Self::GoogleWorkspace,
        Self::OutlookCom,
        Self::Microsoft365,
        Self::ICloud,
        Self::Yahoo,
        Self::Fastmail,
        Self::Stalwart,
        Self::Thundermail,
        Self::Other,
    ];

    /// Stable key for storage, the API and the client's localized labels.
    pub const fn key(self) -> &'static str {
        match self {
            Self::Gmail => "gmail",
            Self::GoogleWorkspace => "google_workspace",
            Self::OutlookCom => "outlook_com",
            Self::Microsoft365 => "microsoft_365",
            Self::ICloud => "icloud",
            Self::Yahoo => "yahoo",
            Self::Fastmail => "fastmail",
            Self::Stalwart => "stalwart",
            Self::Thundermail => "thundermail",
            Self::Other => "other",
        }
    }

    /// The preset for a stored key (exact match).
    pub fn from_key(key: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|id| id.key() == key)
    }

    /// The table row.
    pub fn preset(self) -> &'static Preset {
        match self {
            Self::Gmail => &GMAIL,
            Self::GoogleWorkspace => &GOOGLE_WORKSPACE,
            Self::OutlookCom => &OUTLOOK_COM,
            Self::Microsoft365 => &MICROSOFT_365,
            Self::ICloud => &ICLOUD,
            Self::Yahoo => &YAHOO,
            Self::Fastmail => &FASTMAIL,
            Self::Stalwart => &STALWART,
            Self::Thundermail => &THUNDERMAIL,
            Self::Other => &OTHER,
        }
    }
}

/// Mail protocol family (I-04: there is no third one).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Protocol {
    /// IMAP + SMTP submission.
    Imap,
    /// JMAP (RFC 8620/8621).
    Jmap,
}

/// A fixed TLS endpoint (IMAP or SMTP submission). TLS only: the security mode has no plaintext variant.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Endpoint {
    /// DNS name.
    pub host: &'static str,
    /// TCP port.
    pub port: u16,
    /// Implicit TLS or STARTTLS.
    pub security: Security,
}

impl Endpoint {
    /// An endpoint.
    pub const fn new(host: &'static str, port: u16, security: Security) -> Self {
        Self {
            host,
            port,
            security,
        }
    }

    /// As an IMAP server for `provider-imap`.
    pub fn imap_server(&self) -> ImapServer {
        ImapServer {
            host: self.host.to_owned(),
            port: self.port,
            security: self.security,
        }
    }

    /// As a submission server for `provider-imap`'s SMTP client.
    pub fn smtp_server(&self) -> SmtpServer {
        SmtpServer {
            host: self.host.to_owned(),
            port: self.port,
            security: self.security,
        }
    }
}

/// Where a preset's JMAP session lives.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum JmapEndpoint {
    /// A published session URL (e.g. Fastmail, whose well-known lives on another origin).
    SessionUrl(&'static str),
    /// `https://<server>/.well-known/jmap` on the server the user names (or autodiscovery finds).
    WellKnownPerServer,
}

impl JmapEndpoint {
    /// The `provider-jmap` start point; a per-server endpoint needs `host`.
    pub fn server(&self, host: Option<&str>) -> Option<JmapServer> {
        match self {
            Self::SessionUrl(url) => Some(JmapServer::SessionUrl((*url).to_owned())),
            Self::WellKnownPerServer => host.map(|h| JmapServer::WellKnown {
                host: h.to_owned(),
                port: None,
            }),
        }
    }
}

/// One way to reach a preset's mailboxes.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Transport {
    /// IMAP plus SMTP submission.
    Imap {
        /// IMAP server.
        imap: Endpoint,
        /// Submission server (465 implicit TLS or 587 STARTTLS; never 25).
        smtp: Endpoint,
    },
    /// JMAP.
    Jmap(JmapEndpoint),
}

/// Which authentication methods ToWhom offers for the preset in MVP.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum AuthPolicy {
    /// Exactly these, whatever the server advertises (e.g. Microsoft: OAuth only; Gmail: app password).
    Fixed(AuthMethods),
    /// What the server offers.
    PerServer,
}

/// OAuth authorization servers ToWhom integrates (flow: P8.05).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum OAuthProvider {
    /// Microsoft identity platform (Entra ID multi-tenant app, M05).
    Microsoft,
}

impl OAuthProvider {
    /// Delegated scopes requested (ADR-0009): IMAP, SMTP submission and a refresh token.
    pub const fn scopes(self) -> &'static [&'static str] {
        match self {
            Self::Microsoft => &[
                "https://outlook.office.com/IMAP.AccessAsUser.All",
                "https://outlook.office.com/SMTP.Send",
                "offline_access",
            ],
        }
    }
}

/// Where a limit comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LimitSource {
    /// Published by the provider.
    ProviderDocumented,
    /// Measured on the reference server in feasibility gate G-05 (ADR-0009).
    MeasuredG05,
    /// The engine's conservative default where nothing is published or measured yet.
    EngineDefault,
}

/// A numeric bound and its source.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Limit<T> {
    /// The bound.
    pub value: T,
    /// Its source.
    pub source: LimitSource,
}

/// IMAP connections per account the engine opens when nothing is published or measured.
pub const DEFAULT_IMAP_CONNECTIONS: u16 = 4;

/// Per-account bounds the connection manager (P8.03) and the send path respect.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PresetLimits {
    /// Concurrent IMAP connections per account.
    pub imap_connections: Limit<u16>,
    /// Concurrent JMAP requests (an EventSource open counts); `None` → the session's
    /// `maxConcurrentRequests`.
    pub jmap_concurrent_requests: Option<Limit<u16>>,
    /// HTTP requests per minute; `None` → unknown (rate-limit answers decide).
    pub requests_per_minute: Option<Limit<u32>>,
    /// Largest message the provider accepts, in octets; `None` → the server's advertised bound decides.
    pub message_bytes: Option<Limit<u64>>,
}

const DEFAULT_LIMITS: PresetLimits = PresetLimits {
    imap_connections: Limit {
        value: DEFAULT_IMAP_CONNECTIONS,
        source: LimitSource::EngineDefault,
    },
    jmap_concurrent_requests: None,
    requests_per_minute: None,
    message_bytes: None,
};

/// Google: at most 15 simultaneous IMAP connections per account and 25 MB per sent message.
const GOOGLE_LIMITS: PresetLimits = PresetLimits {
    imap_connections: Limit {
        value: 15,
        source: LimitSource::ProviderDocumented,
    },
    jmap_concurrent_requests: None,
    requests_per_minute: None,
    message_bytes: Some(Limit {
        value: 25_000_000,
        source: LimitSource::ProviderDocumented,
    }),
};

/// G-05 on Stalwart v1.2.4: 16 IMAP connections, 4 concurrent JMAP requests, 1000 HTTP requests/min.
const STALWART_LIMITS: PresetLimits = PresetLimits {
    imap_connections: Limit {
        value: 16,
        source: LimitSource::MeasuredG05,
    },
    jmap_concurrent_requests: Some(Limit {
        value: 4,
        source: LimitSource::MeasuredG05,
    }),
    requests_per_minute: Some(Limit {
        value: 1000,
        source: LimitSource::MeasuredG05,
    }),
    message_bytes: None,
};

/// What "archive" maps to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ArchiveMap {
    /// Gmail: move from INBOX to the `\All` folder when the server has the Gmail extensions (or to the user's
    /// chosen folder).
    GmailAllMail,
    /// The RFC 6154 `\Archive` special-use folder (or the user's chosen folder).
    SpecialUse,
    /// The JMAP mailbox with role `archive` (or the user's chosen mailbox).
    JmapRole,
}

/// Whether a preset can be offered at launch.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum LaunchStatus {
    /// The reference server: contract suites run against it (G-05, P7/P8.01).
    ReferenceServer,
    /// Built; the live contract suite (P8.12) waits on these manual items. An unusable preset is removed
    /// from launch by ADR.
    PendingLiveSuite(&'static [&'static str]),
    /// Does not ship until these manual items exist and live sign-in is verified (ADR-0009 `[GATE]`).
    Gated(&'static [&'static str]),
    /// User-entered or discovered settings.
    Manual,
}

/// The §7.2 notes column as stable codes (the client maps them to localized guidance).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Quirk {
    /// `X-GM-MSGID`, `X-GM-THRID`, `X-GM-LABELS`: stable ids, native threads, labels, All Mail.
    GmailExtensions,
    /// Connect through the guided app-password screen (2-Step Verification needed; not under Advanced
    /// Protection).
    GuidedAppPassword,
    /// A Workspace admin may disable IMAP or app passwords.
    AdminMayDisableImapOrAppPasswords,
    /// Password sign-in for IMAP/SMTP is switched off by the provider.
    PasswordSignInDisabled,
    /// The tenant may require admin consent.
    TenantAdminConsent,
    /// IMAP or SMTP AUTH can be disabled per tenant or mailbox (`send: unavailable` without SMTP AUTH).
    SmtpAuthMayBeDisabled,
    /// Native scheduled send via JMAP submission where the server offers it.
    NativeScheduledSendViaJmap,
    /// Settings come from the user or from autodiscovery.
    Autodiscovery,
}

/// One preset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Preset {
    /// Row id.
    pub id: PresetId,
    /// Ways to connect, preferred first; empty when the user or autodiscovery supplies them.
    pub transports: &'static [Transport],
    protocols: &'static [Protocol],
    /// MVP authentication.
    pub auth: AuthPolicy,
    /// OAuth authorization server, when the preset signs in with OAuth.
    pub oauth: Option<OAuthProvider>,
    /// Per-account bounds.
    pub limits: PresetLimits,
    /// Archive mapping.
    pub archive: ArchiveMap,
    /// Who stores sent mail, when known for the provider; `None` → the adapter's default, and the send
    /// path reconciles against Sent by Message-ID before appending (append exactly once).
    pub sent_copy: Option<SentCopy>,
    /// Launch availability.
    pub launch: LaunchStatus,
    /// Notes.
    pub quirks: &'static [Quirk],
    /// Address domains that select this preset directly.
    pub domains: &'static [&'static str],
}

impl Preset {
    /// The user names the servers of this preset (P8.25): it has no fixed endpoint (`Other`) or its JMAP
    /// endpoint is the well-known URL on the user's server (Stalwart, Thundermail). Such an account stores
    /// its servers with the account ([`crate::ManualSettings::to_stored`]); every other preset refuses them.
    pub fn takes_servers(&self) -> bool {
        self.transports.is_empty()
            || self
                .transports
                .iter()
                .any(|t| matches!(t, Transport::Jmap(JmapEndpoint::WellKnownPerServer)))
    }

    /// Servers must be given at connect: nothing is known without them (`Other`). A well-known per-server
    /// preset without stored servers uses `https://<address domain>/.well-known/jmap` (RFC 8620 §2.2).
    pub fn requires_servers(&self) -> bool {
        self.transports.is_empty()
    }

    /// Protocols the preset can use, preferred first.
    pub fn protocols(&self) -> &'static [Protocol] {
        self.protocols
    }

    /// Manual items that must be done before the preset is offered or verified live.
    pub fn blocked_by(&self) -> &'static [&'static str] {
        match self.launch {
            LaunchStatus::PendingLiveSuite(m) | LaunchStatus::Gated(m) => m,
            LaunchStatus::ReferenceServer | LaunchStatus::Manual => &[],
        }
    }

    /// Refines what an adapter detected with what the preset knows and a server cannot advertise. It never
    /// turns an unsupported capability into a supported one: only the auth methods (per [`AuthPolicy`]),
    /// the sent-copy behaviour (when known) and a smaller message bound change.
    pub fn refine(&self, detected: Capabilities) -> Capabilities {
        let mut c = detected;
        if let AuthPolicy::Fixed(methods) = self.auth {
            c.auth_methods = methods;
        }
        if let Some(sent) = self.sent_copy {
            c.sent_copy = sent;
        }
        if let Some(bound) = self.limits.message_bytes {
            c.attachment_size_limit = Some(
                c.attachment_size_limit
                    .map_or(bound.value, |d| d.min(bound.value)),
            );
        }
        c
    }

    /// The IMAP archive target under this preset: the user's choice when it exists (a missing choice is
    /// unavailable, never replaced), else the `\All` folder when the server has the Gmail extensions
    /// ([`ArchiveMap::GmailAllMail`]; unavailable without `MOVE`), else the `\Archive` special-use folder, else unavailable.
    pub fn imap_archive_target(
        &self,
        caps: &ImapCapabilities,
        mailboxes: &[Mailbox],
        user_choice: Option<&MailboxName>,
    ) -> ArchiveTarget {
        provider_imap::archive_target(caps, mailboxes, user_choice)
    }
}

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

const IMAP: &[Protocol] = &[Protocol::Imap];
const JMAP: &[Protocol] = &[Protocol::Jmap];
const JMAP_IMAP: &[Protocol] = &[Protocol::Jmap, Protocol::Imap];

const GOOGLE: &[Transport] = &[Transport::Imap {
    imap: Endpoint::new("imap.gmail.com", 993, Security::ImplicitTls),
    smtp: Endpoint::new("smtp.gmail.com", 465, Security::ImplicitTls),
}];
const PER_SERVER_JMAP: &[Transport] = &[Transport::Jmap(JmapEndpoint::WellKnownPerServer)];
const MICROSOFT_GATE: LaunchStatus = LaunchStatus::Gated(&["M05", "M06"]);
const LIVE_PENDING: LaunchStatus = LaunchStatus::PendingLiveSuite(&["M06"]);

static GMAIL: Preset = Preset {
    id: PresetId::Gmail,
    transports: GOOGLE,
    protocols: IMAP,
    auth: AuthPolicy::Fixed(APP_PASSWORD),
    oauth: None,
    limits: GOOGLE_LIMITS,
    archive: ArchiveMap::GmailAllMail,
    sent_copy: Some(SentCopy::ProviderSaves),
    launch: LIVE_PENDING,
    quirks: &[Quirk::GmailExtensions, Quirk::GuidedAppPassword],
    domains: &["gmail.com", "googlemail.com"],
};

static GOOGLE_WORKSPACE: Preset = Preset {
    id: PresetId::GoogleWorkspace,
    quirks: &[
        Quirk::GmailExtensions,
        Quirk::GuidedAppPassword,
        Quirk::AdminMayDisableImapOrAppPasswords,
    ],
    // Workspace runs on customer domains: found through MX, never by address domain.
    domains: &[],
    ..GMAIL
};

static OUTLOOK_COM: Preset = Preset {
    id: PresetId::OutlookCom,
    transports: &[Transport::Imap {
        imap: Endpoint::new("outlook.office365.com", 993, Security::ImplicitTls),
        smtp: Endpoint::new("smtp-mail.outlook.com", 587, Security::StartTls),
    }],
    protocols: IMAP,
    auth: AuthPolicy::Fixed(OAUTH_ONLY),
    oauth: Some(OAuthProvider::Microsoft),
    limits: DEFAULT_LIMITS,
    archive: ArchiveMap::SpecialUse,
    sent_copy: None,
    launch: MICROSOFT_GATE,
    quirks: &[Quirk::PasswordSignInDisabled],
    domains: &["outlook.com", "hotmail.com", "live.com", "msn.com"],
};

static MICROSOFT_365: Preset = Preset {
    id: PresetId::Microsoft365,
    transports: &[Transport::Imap {
        imap: Endpoint::new("outlook.office365.com", 993, Security::ImplicitTls),
        smtp: Endpoint::new("smtp.office365.com", 587, Security::StartTls),
    }],
    quirks: &[
        Quirk::PasswordSignInDisabled,
        Quirk::TenantAdminConsent,
        Quirk::SmtpAuthMayBeDisabled,
    ],
    domains: &[],
    ..OUTLOOK_COM
};

static ICLOUD: Preset = Preset {
    id: PresetId::ICloud,
    transports: &[Transport::Imap {
        imap: Endpoint::new("imap.mail.me.com", 993, Security::ImplicitTls),
        smtp: Endpoint::new("smtp.mail.me.com", 587, Security::StartTls),
    }],
    protocols: IMAP,
    auth: AuthPolicy::Fixed(APP_PASSWORD),
    oauth: None,
    limits: DEFAULT_LIMITS,
    archive: ArchiveMap::SpecialUse,
    sent_copy: None,
    launch: LIVE_PENDING,
    quirks: &[],
    domains: &["icloud.com", "me.com", "mac.com"],
};

static YAHOO: Preset = Preset {
    id: PresetId::Yahoo,
    transports: &[Transport::Imap {
        imap: Endpoint::new("imap.mail.yahoo.com", 993, Security::ImplicitTls),
        smtp: Endpoint::new("smtp.mail.yahoo.com", 465, Security::ImplicitTls),
    }],
    domains: &["yahoo.com", "ymail.com", "rocketmail.com"],
    ..ICLOUD
};

static FASTMAIL: Preset = Preset {
    id: PresetId::Fastmail,
    transports: &[
        Transport::Jmap(JmapEndpoint::SessionUrl(
            "https://api.fastmail.com/jmap/session",
        )),
        Transport::Imap {
            imap: Endpoint::new("imap.fastmail.com", 993, Security::ImplicitTls),
            smtp: Endpoint::new("smtp.fastmail.com", 465, Security::ImplicitTls),
        },
    ],
    protocols: JMAP_IMAP,
    // JMAP with an API token (bearer); IMAP/SMTP with an app password.
    auth: AuthPolicy::Fixed(AuthMethods {
        password: false,
        app_password: true,
        oauth2: false,
        api_token: true,
    }),
    oauth: None,
    limits: DEFAULT_LIMITS,
    archive: ArchiveMap::JmapRole,
    sent_copy: None,
    launch: LIVE_PENDING,
    quirks: &[Quirk::NativeScheduledSendViaJmap],
    domains: &["fastmail.com", "fastmail.fm"],
};

static STALWART: Preset = Preset {
    id: PresetId::Stalwart,
    transports: PER_SERVER_JMAP,
    protocols: JMAP,
    auth: AuthPolicy::PerServer,
    oauth: None,
    limits: STALWART_LIMITS,
    archive: ArchiveMap::JmapRole,
    // G-05: SMTP submissions are not saved to Sent.
    sent_copy: Some(SentCopy::ClientAppends),
    launch: LaunchStatus::ReferenceServer,
    quirks: &[],
    domains: &[],
};

static THUNDERMAIL: Preset = Preset {
    id: PresetId::Thundermail,
    limits: DEFAULT_LIMITS,
    sent_copy: None,
    launch: LIVE_PENDING,
    domains: &["thundermail.com"],
    ..STALWART
};

static OTHER: Preset = Preset {
    id: PresetId::Other,
    transports: &[],
    protocols: JMAP_IMAP,
    auth: AuthPolicy::PerServer,
    oauth: None,
    limits: DEFAULT_LIMITS,
    archive: ArchiveMap::SpecialUse,
    sent_copy: None,
    launch: LaunchStatus::Manual,
    quirks: &[Quirk::Autodiscovery],
    domains: &[],
};
