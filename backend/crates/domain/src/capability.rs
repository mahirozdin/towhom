// SPDX-License-Identifier: AGPL-3.0-only
//! Provider capability model (blueprint §7.1, docs/architecture/providers.md).
//!
//! Adapters report what an account really supports; the UI and automation never pretend an
//! unsupported capability exists ([`crate::command::MailCommand::check_supported`]).

/// Folder model of the account.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum MailboxModel {
    /// One folder per message (classic IMAP).
    #[default]
    Folders,
    /// Many labels per message (Gmail `X-GM-LABELS`, JMAP `mailboxIds`).
    Labels,
}

/// Incremental sync support.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DeltaSupport {
    /// Full folder scans only.
    #[default]
    None,
    /// IMAP CONDSTORE (RFC 7162) MODSEQ.
    Condstore,
    /// IMAP QRESYNC (RFC 7162) including vanished UIDs.
    Qresync,
    /// JMAP `*/changes` state strings.
    JmapState,
}

/// Server push support (a push is a hint; the cursor is the truth).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum PushSupport {
    /// Polling only.
    #[default]
    None,
    /// IMAP IDLE.
    Idle,
    /// JMAP EventSource.
    JmapEventSource,
}

/// What "archive" means for the account.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum ArchiveSemantics {
    /// No archive target is known.
    #[default]
    None,
    /// Move to a folder with the `\Archive` special use (RFC 6154).
    ArchiveFolder,
    /// The message leaves the inbox and stays in "All Mail" (Gmail; over IMAP a move from INBOX to `\All`).
    RemoveInboxLabel,
}

/// Who stores the copy of a sent message.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum SentCopy {
    /// The provider saves submissions to Sent itself.
    ProviderSaves,
    /// ToWhom appends to Sent exactly once after a definite accept.
    #[default]
    ClientAppends,
}

/// Authentication methods an account accepts.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct AuthMethods {
    /// Account password.
    pub password: bool,
    /// App-specific password.
    pub app_password: bool,
    /// OAuth 2.0 (XOAUTH2 / OAUTHBEARER).
    pub oauth2: bool,
    /// Provider API token (e.g. JMAP bearer token).
    pub api_token: bool,
}

/// A yes/no capability a command or feature can require.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Capability {
    /// Label model (many labels per message).
    Labels,
    /// Provider thread ids.
    NativeThreadIds,
    /// Any incremental sync.
    Delta,
    /// Server-side search.
    ServerSearch,
    /// Any server push.
    Push,
    /// Provider drafts (required before any send).
    Drafts,
    /// Native scheduled submission.
    NativeScheduledSend,
    /// Send-as other identities.
    SendAs,
    /// Shared mailboxes.
    SharedMailboxes,
    /// Atomic IMAP MOVE (RFC 6851) or JMAP equivalent.
    AtomicMove,
    /// IMAP UIDPLUS (RFC 4315) or JMAP equivalent (new ids returned).
    UidPlus,
    /// A known archive target.
    Archive,
}

/// Everything an adapter reports for one account.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Capabilities {
    /// Folders or labels.
    pub mailbox_model: MailboxModel,
    /// Provider thread ids available.
    pub native_thread_ids: bool,
    /// Incremental sync.
    pub delta: DeltaSupport,
    /// Server-side search.
    pub server_search: bool,
    /// Server push.
    pub push: PushSupport,
    /// Provider drafts.
    pub drafts: bool,
    /// Native scheduled submission.
    pub native_scheduled_send: bool,
    /// Send-as.
    pub send_as: bool,
    /// Shared mailboxes.
    pub shared_mailboxes: bool,
    /// Atomic move.
    pub atomic_move: bool,
    /// UIDPLUS.
    pub uidplus: bool,
    /// Largest attachment the provider accepts, in octets, when known.
    pub attachment_size_limit: Option<u64>,
    /// Archive meaning.
    pub archive: ArchiveSemantics,
    /// Sent-copy behavior.
    pub sent_copy: SentCopy,
    /// Accepted auth methods.
    pub auth_methods: AuthMethods,
}

impl Capabilities {
    /// Whether the account has the capability.
    pub fn supports(&self, capability: Capability) -> bool {
        match capability {
            Capability::Labels => self.mailbox_model == MailboxModel::Labels,
            Capability::NativeThreadIds => self.native_thread_ids,
            Capability::Delta => self.delta != DeltaSupport::None,
            Capability::ServerSearch => self.server_search,
            Capability::Push => self.push != PushSupport::None,
            Capability::Drafts => self.drafts,
            Capability::NativeScheduledSend => self.native_scheduled_send,
            Capability::SendAs => self.send_as,
            Capability::SharedMailboxes => self.shared_mailboxes,
            Capability::AtomicMove => self.atomic_move,
            Capability::UidPlus => self.uidplus,
            Capability::Archive => self.archive != ArchiveSemantics::None,
        }
    }

    /// Whether an attachment of `size` octets fits the provider limit (unknown limit → `true`; the
    /// provider's answer then decides).
    pub fn attachment_fits(&self, size: u64) -> bool {
        self.attachment_size_limit.is_none_or(|limit| size <= limit)
    }
}
