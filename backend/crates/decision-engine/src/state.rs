// SPDX-License-Identifier: AGPL-3.0-only
//! The serialized decision state (P9.01; docs/architecture/decision-engine.md "Serialized state"): header facts +
//! trusted authentication facts + user-context facts + clean text. Feature extraction only: nothing here decides.
//!
//! Format (one section per line, fixed order; `[BODY]` last and the only multi-line section):
//!
//! ```text
//! [HEADERS] list_unsubscribe: yes | list_id: yes | auto_submitted: no | precedence: bulk | from_domain: … | …
//! [AUTH] spf: unknown | dkim: unknown | dmarc: unknown
//! [USER CONTEXT] sender_is_vip: no | replied_to_sender_before: no | replies_total: 0 | … | account_role: business
//! [TEXT] language: en | truncated: no | omitted: none
//! [SUBJECT] …
//! [BODY] …
//! ```

use std::fmt;

use crate::sender_context::SenderContextFacts;

/// Section markers. Email text that spells one of them is rewritten (`[X]` → `(X)`) so it cannot forge a section.
pub(crate) const SECTIONS: [&str; 6] = [
    "[HEADERS]",
    "[AUTH]",
    "[USER CONTEXT]",
    "[TEXT]",
    "[SUBJECT]",
    "[BODY]",
];

/// `Precedence` header value (RFC 3834 §3.1.8 usage), as written by the sender.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Precedence {
    /// Absent.
    #[default]
    None,
    /// `bulk`.
    Bulk,
    /// `list`.
    List,
    /// `junk`.
    Junk,
    /// Any other value.
    Other,
}

impl Precedence {
    /// State token.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Bulk => "bulk",
            Self::List => "list",
            Self::Junk => "junk",
            Self::Other => "other",
        }
    }
}

/// Header facts. They are features written by the sender (spoofable), never trust decisions.
#[derive(Clone, PartialEq, Eq, Default)]
pub struct HeaderFacts {
    /// `List-Unsubscribe` present.
    pub list_unsubscribe: bool,
    /// `List-Id` present.
    pub list_id: bool,
    /// `Auto-Submitted` present with a value other than `no` (RFC 3834).
    pub auto_submitted: bool,
    /// `Precedence`.
    pub precedence: Precedence,
    /// Domain of the first `From` address, lower case; `None` when absent or malformed.
    pub from_domain: Option<String>,
    /// `Reply-To` names an address that is not a `From` address.
    pub reply_to_differs: bool,
    /// `Sender` names an address that is not a `From` address.
    pub sender_differs: bool,
    /// One of the account's addresses is in `To`.
    pub to_me_direct: bool,
    /// One of the account's addresses is in `Cc` (and not in `To`).
    pub cc_me: bool,
    /// Addresses in `To` + `Cc`.
    pub recipients: usize,
    /// `In-Reply-To` or `References` present.
    pub is_reply: bool,
    /// Top-level attachments (downloads and attached messages; inline images excluded).
    pub attachments: usize,
}

impl fmt::Debug for HeaderFacts {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("HeaderFacts")
            .field("list_unsubscribe", &self.list_unsubscribe)
            .field("list_id", &self.list_id)
            .field("auto_submitted", &self.auto_submitted)
            .field("precedence", &self.precedence)
            .field(
                "from_domain",
                &self.from_domain.as_ref().map(|_| "<redacted>"),
            )
            .field("reply_to_differs", &self.reply_to_differs)
            .field("sender_differs", &self.sender_differs)
            .field("to_me_direct", &self.to_me_direct)
            .field("cc_me", &self.cc_me)
            .field("recipients", &self.recipients)
            .field("is_reply", &self.is_reply)
            .field("attachments", &self.attachments)
            .finish()
    }
}

/// One SPF / DKIM / DMARC verdict.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum AuthResult {
    /// No trusted verdict available.
    #[default]
    Unknown,
    /// `pass`.
    Pass,
    /// `fail` (and `softfail` / `permerror` as reported by the provider).
    Fail,
    /// The provider checked and found no record / signature.
    None,
}

impl AuthResult {
    /// State token.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Pass => "pass",
            Self::Fail => "fail",
            Self::None => "none",
        }
    }
}

/// SPF / DKIM / DMARC verdicts. Only the provider's trusted `Authentication-Results` context may fill them (the
/// caller supplies them); an `Authentication-Results` header inside the message is never read.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct AuthFacts {
    /// SPF.
    pub spf: AuthResult,
    /// DKIM.
    pub dkim: AuthResult,
    /// DMARC.
    pub dmarc: AuthResult,
}

impl AuthFacts {
    /// No trusted verdicts.
    pub fn unknown() -> Self {
        Self::default()
    }
}

/// Account role of the mailbox account.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum AccountRole {
    /// Not set.
    #[default]
    Unknown,
    /// Personal.
    Personal,
    /// Business.
    Business,
}

impl AccountRole {
    /// State token.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Personal => "personal",
            Self::Business => "business",
        }
    }
}

/// Per-user context facts (blueprint §10.4). They enter the state as facts; the model decides.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct UserContext {
    /// Decayed sender statistics ([`crate::SenderContext::facts`]).
    pub sender: SenderContextFacts,
    /// The user marked the sender VIP (a `user_overrides` row).
    pub sender_is_vip: bool,
    /// The user started the thread.
    pub thread_started_by_user: bool,
    /// Account role.
    pub account_role: AccountRole,
}

/// How the body was cut.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Truncation {
    /// Head + tail truncation applied, or a MIME text limit cut a part. Downstream (calibration, P9.04) raises
    /// uncertainty on it, never certainty.
    pub truncated: bool,
    /// Characters of clean text left out by head + tail truncation.
    pub omitted_chars: usize,
}

/// The deterministic decision state of one message. Lives in RAM for one classification; never persisted (I-06).
#[derive(Clone, PartialEq, Eq)]
pub struct DecisionState {
    /// Header facts.
    pub headers: HeaderFacts,
    /// Trusted authentication facts.
    pub auth: AuthFacts,
    /// User-context facts.
    pub user: UserContext,
    /// BCP 47 language tag of the body, if known.
    pub language: Option<String>,
    /// Truncation.
    pub truncation: Truncation,
    /// Non-body segment kinds left out (`quoted_history`, `forwarded`, `signature`), in first-seen order.
    pub omitted: Vec<&'static str>,
    /// Clean single-line subject.
    pub subject: String,
    /// Clean body text (author's text and forwarded content).
    pub body: String,
}

impl fmt::Debug for DecisionState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DecisionState")
            .field("headers", &self.headers)
            .field("auth", &self.auth)
            .field("user", &self.user)
            .field("language", &self.language)
            .field("truncation", &self.truncation)
            .field("omitted", &self.omitted)
            .field("subject", &format_args!("<{} bytes>", self.subject.len()))
            .field("body", &format_args!("<{} bytes>", self.body.len()))
            .finish()
    }
}

fn yn(v: bool) -> &'static str {
    if v { "yes" } else { "no" }
}

impl DecisionState {
    /// The serialized state the decision model reads.
    pub fn serialize(&self) -> String {
        let h = &self.headers;
        let a = &self.auth;
        let u = &self.user;
        let s = &u.sender;
        let recipients = if h.recipients > 100 {
            "100+".to_string()
        } else {
            h.recipients.to_string()
        };
        let attachments = if h.attachments > 20 {
            "20+".to_string()
        } else {
            h.attachments.to_string()
        };
        let truncated = if self.truncation.truncated {
            if self.truncation.omitted_chars > 0 {
                format!("yes ({} chars omitted)", self.truncation.omitted_chars)
            } else {
                "yes".to_string()
            }
        } else {
            "no".to_string()
        };
        let omitted = if self.omitted.is_empty() {
            "none".to_string()
        } else {
            self.omitted.join(", ")
        };
        format!(
            "[HEADERS] list_unsubscribe: {} | list_id: {} | auto_submitted: {} | precedence: {} | from_domain: {} | \
reply_to_differs: {} | sender_differs: {} | to_me_direct: {} | cc_me: {} | recipients: {} | is_reply: {} | \
attachments: {}\n\
[AUTH] spf: {} | dkim: {} | dmarc: {}\n\
[USER CONTEXT] sender_is_vip: {} | replied_to_sender_before: {} | replies_total: {} | recent_replies: {} | \
recent_received: {} | last_contact: {} | thread_started_by_user: {} | account_role: {}\n\
[TEXT] language: {} | truncated: {} | omitted: {}\n\
[SUBJECT] {}\n\
[BODY] {}",
            yn(h.list_unsubscribe),
            yn(h.list_id),
            yn(h.auto_submitted),
            h.precedence.as_str(),
            h.from_domain.as_deref().unwrap_or("none"),
            yn(h.reply_to_differs),
            yn(h.sender_differs),
            yn(h.to_me_direct),
            yn(h.cc_me),
            recipients,
            yn(h.is_reply),
            attachments,
            a.spf.as_str(),
            a.dkim.as_str(),
            a.dmarc.as_str(),
            yn(u.sender_is_vip),
            yn(s.replied_before),
            s.replies_total.as_str(),
            s.recent_replies.as_str(),
            s.recent_received.as_str(),
            s.last_contact.as_str(),
            yn(u.thread_started_by_user),
            u.account_role.as_str(),
            self.language.as_deref().unwrap_or("unknown"),
            truncated,
            omitted,
            self.subject,
            self.body,
        )
    }
}
