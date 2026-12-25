// SPDX-License-Identifier: AGPL-3.0-only
//! The server's `CAPABILITY` set and its mapping onto the domain capability model (blueprint §7.1).

use std::collections::BTreeSet;

use domain::capability::{
    ArchiveSemantics, AuthMethods, Capabilities, DeltaSupport, MailboxModel, PushSupport,
};

use crate::mailbox::{Mailbox, SpecialUse};

/// The capability atoms a server advertised, upper-cased.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ImapCapabilities {
    atoms: BTreeSet<String>,
}

impl ImapCapabilities {
    /// A set from advertised atoms (any case).
    pub fn from_atoms<I: IntoIterator<Item = S>, S: AsRef<str>>(atoms: I) -> Self {
        Self {
            atoms: atoms
                .into_iter()
                .map(|a| a.as_ref().to_ascii_uppercase())
                .collect(),
        }
    }

    /// Whether `atom` (any case) is advertised.
    pub fn has(&self, atom: &str) -> bool {
        self.atoms.contains(&atom.to_ascii_uppercase())
    }

    /// Every advertised atom, upper-cased.
    pub fn atoms(&self) -> impl Iterator<Item = &str> {
        self.atoms.iter().map(String::as_str)
    }

    /// IMAP4rev1 (RFC 3501) or IMAP4rev2 (RFC 9051): the only protocol versions the adapter speaks.
    pub fn is_imap4(&self) -> bool {
        self.has("IMAP4REV1") || self.has("IMAP4REV2")
    }

    /// Gmail's extensions (`X-GM-MSGID`, `X-GM-THRID`, `X-GM-LABELS`).
    pub fn gmail(&self) -> bool {
        self.has("X-GM-EXT-1")
    }

    /// RFC 6154 `LIST … RETURN (SPECIAL-USE)` needs SPECIAL-USE and LIST-EXTENDED (RFC 5258); IMAP4rev2
    /// includes both.
    pub fn list_special_use(&self) -> bool {
        self.has("SPECIAL-USE") && (self.has("LIST-EXTENDED") || self.has("IMAP4REV2"))
    }

    /// Non-synchronizing literals (`LITERAL+`, RFC 7888). `LITERAL-` allows them only up to 4096 octets, so
    /// it is not used.
    pub fn literal_plus(&self) -> bool {
        self.has("LITERAL+")
    }

    /// `APPENDLIMIT=n` (RFC 7889), the largest message the server accepts.
    pub fn append_limit(&self) -> Option<u64> {
        self.atoms
            .iter()
            .find_map(|a| a.strip_prefix("APPENDLIMIT="))
            .and_then(|n| n.parse().ok())
    }

    /// Maps the set (and the special-use folders, when the mailbox list is known) to the domain model.
    /// Presets (P8.02) may refine what a server cannot advertise (who saves sent mail, send-as).
    pub fn to_domain(&self, mailboxes: Option<&[Mailbox]>) -> Capabilities {
        let gmail = self.gmail();
        let visible = |wanted: SpecialUse| {
            mailboxes.is_some_and(|m| {
                m.iter()
                    .any(|b| b.selectable() && b.special_use() == Some(wanted))
            })
        };
        Capabilities {
            mailbox_model: if gmail {
                MailboxModel::Labels
            } else {
                MailboxModel::Folders
            },
            native_thread_ids: gmail,
            delta: if self.has("QRESYNC") {
                DeltaSupport::Qresync
            } else if self.has("CONDSTORE") {
                DeltaSupport::Condstore
            } else {
                DeltaSupport::None
            },
            // `UID SEARCH` is part of the base protocol.
            server_search: true,
            push: if self.has("IDLE") {
                PushSupport::Idle
            } else {
                PushSupport::None
            },
            // `APPEND` to the Drafts folder is part of the base protocol.
            drafts: true,
            native_scheduled_send: false,
            send_as: false,
            shared_mailboxes: false,
            atomic_move: self.has("MOVE"),
            uidplus: self.has("UIDPLUS"),
            attachment_size_limit: self.append_limit(),
            // Gmail: a `UID MOVE` out of INBOX to a visible `\All` folder, nothing else (ADR-0031).
            archive: if gmail && self.has("MOVE") && visible(SpecialUse::All) {
                ArchiveSemantics::RemoveInboxLabel
            } else if !gmail && visible(SpecialUse::Archive) {
                ArchiveSemantics::ArchiveFolder
            } else {
                ArchiveSemantics::None
            },
            sent_copy: Default::default(),
            auth_methods: AuthMethods {
                password: !self.has("LOGINDISABLED") || self.has("AUTH=PLAIN"),
                app_password: false,
                oauth2: self.has("AUTH=XOAUTH2") || self.has("AUTH=OAUTHBEARER"),
                api_token: false,
            },
        }
    }
}
