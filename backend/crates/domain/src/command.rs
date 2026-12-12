// SPDX-License-Identifier: AGPL-3.0-only
//! Mail commands and their state machines (blueprint §8.4–§8.5, ADR-0006 "Offline actions", ADR-0011).
//!
//! Commands are desired-state (`set seen = true`), never toggles, so replaying one is harmless.
//! Humans, agents and automations use the same [`Mutation`] pipeline; moves, deletions and sends by a
//! non-human actor need a recorded human approval (I-08). API acceptance and provider confirmation are
//! separate states: [`ActionState::Accepted`] never means delivered.

use std::fmt;

use crate::capability::{Capabilities, Capability};
use crate::error::DomainError;
use crate::id::{FolderId, MailboxAccountId, MessageId, OperationId, OrganizationId, UserId};
use crate::mail::MessageFlags;

/// A desired-state mail command.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum MailCommand {
    /// Set `\Seen` to the given value.
    SetSeen {
        /// Target message.
        message: MessageId,
        /// Desired value.
        seen: bool,
    },
    /// Set `\Flagged` to the given value.
    SetFlagged {
        /// Target message.
        message: MessageId,
        /// Desired value.
        flagged: bool,
    },
    /// Add or remove a label (label-model providers only).
    SetLabel {
        /// Target message.
        message: MessageId,
        /// The label.
        label: FolderId,
        /// Desired membership.
        present: bool,
    },
    /// Move to a folder.
    Move {
        /// Target message.
        message: MessageId,
        /// Destination folder.
        to: FolderId,
    },
    /// Archive with the provider's archive semantics.
    Archive {
        /// Target message.
        message: MessageId,
    },
    /// Move to Trash (deletion).
    Trash {
        /// Target message.
        message: MessageId,
    },
    /// Submit a provider draft for sending.
    Submit {
        /// The provider-persisted draft.
        draft: MessageId,
    },
}

/// How dangerous a command is (I-08).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Risk {
    /// Reversible flag/label change.
    Low,
    /// Moves or deletes mail: a non-human actor needs a human approval.
    HumanAction,
    /// Sends mail: a non-human actor needs a high-risk scope and a per-action approval.
    HighRisk,
}

impl MailCommand {
    /// The message the command acts on.
    pub fn message(&self) -> MessageId {
        match *self {
            Self::SetSeen { message, .. }
            | Self::SetFlagged { message, .. }
            | Self::SetLabel { message, .. }
            | Self::Move { message, .. }
            | Self::Archive { message }
            | Self::Trash { message } => message,
            Self::Submit { draft } => draft,
        }
    }

    /// The command's risk class.
    pub fn risk(&self) -> Risk {
        match self {
            Self::SetSeen { .. } | Self::SetFlagged { .. } | Self::SetLabel { .. } => Risk::Low,
            Self::Move { .. } | Self::Archive { .. } | Self::Trash { .. } => Risk::HumanAction,
            Self::Submit { .. } => Risk::HighRisk,
        }
    }

    /// The provider capability the command needs; the UI and automation never offer a command
    /// whose capability is missing.
    pub fn required_capability(&self) -> Option<Capability> {
        match self {
            Self::SetSeen { .. }
            | Self::SetFlagged { .. }
            | Self::Move { .. }
            | Self::Trash { .. } => None,
            Self::SetLabel { .. } => Some(Capability::Labels),
            Self::Archive { .. } => Some(Capability::Archive),
            Self::Submit { .. } => Some(Capability::Drafts),
        }
    }

    /// `Err(Unsupported)` when `caps` lacks the command's capability.
    pub fn check_supported(&self, caps: &Capabilities) -> Result<(), DomainError> {
        match self.required_capability() {
            Some(c) if !caps.supports(c) => Err(DomainError::Unsupported(c)),
            _ => Ok(()),
        }
    }

    /// Applies the flag part of the command to `flags` (desired state: applying twice equals once).
    /// Commands without a flag effect leave `flags` unchanged.
    pub fn apply_flags(&self, flags: MessageFlags) -> MessageFlags {
        match *self {
            Self::SetSeen { seen, .. } => MessageFlags { seen, ..flags },
            Self::SetFlagged { flagged, .. } => MessageFlags { flagged, ..flags },
            _ => flags,
        }
    }

    /// A canonical, injective byte encoding of the command: the payload whose digest backs
    /// idempotency (same key + different payload → `409 conflict`).
    pub fn canonical_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(1 + 16 * 2 + 1);
        let mut push =
            |tag: u8, message: MessageId, folder: Option<FolderId>, value: Option<bool>| {
                out.push(tag);
                out.extend_from_slice(message.uuid().as_bytes());
                if let Some(f) = folder {
                    out.extend_from_slice(f.uuid().as_bytes());
                }
                if let Some(v) = value {
                    out.push(u8::from(v));
                }
            };
        match *self {
            Self::SetSeen { message, seen } => push(1, message, None, Some(seen)),
            Self::SetFlagged { message, flagged } => push(2, message, None, Some(flagged)),
            Self::SetLabel {
                message,
                label,
                present,
            } => push(3, message, Some(label), Some(present)),
            Self::Move { message, to } => push(4, message, Some(to), None),
            Self::Archive { message } => push(5, message, None, None),
            Self::Trash { message } => push(6, message, None, None),
            Self::Submit { draft } => push(7, draft, None, None),
        }
        out
    }
}

/// Who issued a mutation (also the audit `actor`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Actor {
    /// A signed-in human.
    User(UserId),
    /// An external agent acting through ToWhom's MCP/REST under a grant.
    Agent(UserId),
    /// A saved automation policy.
    Automation,
    /// ToWhom itself (reconcile, retention).
    System,
}

impl Actor {
    /// `true` for a human acting directly.
    pub fn is_human(&self) -> bool {
        matches!(self, Self::User(_))
    }
}

/// A recorded human approval of one specific action.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Approval {
    /// The approving human.
    pub approved_by: UserId,
    /// The operation the approval is bound to (never reusable for another).
    pub operation: OperationId,
}

/// Why an idempotency key is rejected.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdempotencyKeyError {
    /// Empty or longer than 255 characters (`Idempotency-Key` contract).
    Length,
    /// Contains whitespace or a control character.
    Character,
}

impl fmt::Display for IdempotencyKeyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Length => "idempotency key must be 1 to 255 characters",
            Self::Character => "idempotency key contains whitespace or a control character",
        })
    }
}

impl std::error::Error for IdempotencyKeyError {}

/// A client-chosen `Idempotency-Key`, scoped per tenant and account.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct IdempotencyKey(String);

impl IdempotencyKey {
    /// Validates a key (1–255 characters, no whitespace or control characters).
    pub fn new(value: impl Into<String>) -> Result<Self, IdempotencyKeyError> {
        let value = value.into();
        let len = value.chars().count();
        if len == 0 || len > 255 {
            return Err(IdempotencyKeyError::Length);
        }
        if value.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(IdempotencyKeyError::Character);
        }
        Ok(Self(value))
    }

    /// The key text.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// One mutation request through the shared pipeline.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Mutation {
    /// Tenant.
    pub organization: OrganizationId,
    /// Mailbox account (per-account ordering and idempotency scope).
    pub account: MailboxAccountId,
    /// The operation this mutation creates.
    pub operation: OperationId,
    /// Client idempotency key.
    pub idempotency_key: IdempotencyKey,
    /// Issuer.
    pub actor: Actor,
    /// The command.
    pub command: MailCommand,
    /// Human approval, required for risky commands from non-human actors.
    pub approval: Option<Approval>,
}

impl Mutation {
    /// Enforces I-08: a non-human actor may not move, delete or send without a human approval bound
    /// to this operation. (The agent's high-risk send scope is checked by the authorization layer.)
    pub fn check_human_gate(&self) -> Result<(), DomainError> {
        if self.actor.is_human() || self.command.risk() == Risk::Low {
            return Ok(());
        }
        match self.approval {
            Some(a) if a.operation == self.operation => Ok(()),
            _ => Err(DomainError::ApprovalRequired),
        }
    }

    /// Decides a replay of the same idempotency key: `Ok(true)` when `previous` is the same payload
    /// (replay the first result), `Err(IdempotencyConflict)` when the payload differs.
    pub fn is_replay_of(&self, previous: &Self) -> Result<bool, DomainError> {
        if self.organization != previous.organization
            || self.account != previous.account
            || self.idempotency_key != previous.idempotency_key
        {
            return Ok(false);
        }
        if self.command.canonical_bytes() == previous.command.canonical_bytes() {
            Ok(true)
        } else {
            Err(DomainError::IdempotencyConflict)
        }
    }
}

/// Offline/outbox action state (ADR-0006): `Created → Queued → InFlight → Accepted → Reconciled`,
/// with `RetryWait`, `Conflict`, `Failed` and `UnknownOutcome`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ActionState {
    /// Recorded locally with its optimistic projection.
    Created,
    /// In the outbox, waiting for its account's turn.
    Queued,
    /// Sent to the backend/provider.
    InFlight,
    /// Waiting for a retry after a transient failure.
    RetryWait,
    /// Accepted by the API; not yet confirmed by the provider.
    Accepted,
    /// Confirmed against provider truth (terminal).
    Reconciled,
    /// Lost to a newer server version (terminal; visibly rolled back).
    Conflict,
    /// Permanently failed (terminal; visibly rolled back with a retry option).
    Failed,
    /// Outcome cannot be known (e.g. ambiguous SMTP submission): never retried automatically (terminal).
    UnknownOutcome,
}

/// All action states, for exhaustive tests.
pub const ACTION_STATES: [ActionState; 9] = [
    ActionState::Created,
    ActionState::Queued,
    ActionState::InFlight,
    ActionState::RetryWait,
    ActionState::Accepted,
    ActionState::Reconciled,
    ActionState::Conflict,
    ActionState::Failed,
    ActionState::UnknownOutcome,
];

impl ActionState {
    /// `true` for states with no outgoing transition.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Reconciled | Self::Conflict | Self::Failed | Self::UnknownOutcome
        )
    }

    /// Whether `self → to` is a legal transition.
    pub fn can_transition(self, to: Self) -> bool {
        use ActionState::*;
        matches!(
            (self, to),
            (Created, Queued)
                | (Queued, InFlight)
                | (
                    InFlight,
                    Accepted | RetryWait | Conflict | Failed | UnknownOutcome
                )
                | (RetryWait, Queued | Failed)
                | (Accepted, Reconciled | Conflict | Failed)
        )
    }

    /// The transition, or `Err(InvalidTransition)`.
    pub fn transition(self, to: Self) -> Result<Self, DomainError> {
        if self.can_transition(to) {
            Ok(to)
        } else {
            Err(DomainError::InvalidTransition)
        }
    }
}

/// Send state chain (blueprint §8.5): `LocalDraft → ProviderDraft → Scheduled / PendingUndo →
/// Submitting → Accepted → SentReconciled`; failures `RetryWait`, `Permanent`, `UnknownOutcome`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SendState {
    /// Encrypted on the client only.
    LocalDraft,
    /// Persisted at the provider (IMAP `APPEND` / JMAP `Email/set`).
    ProviderDraft,
    /// Due at a later time.
    Scheduled,
    /// In the undo window.
    PendingUndo,
    /// Claimed for submission (cancel is no longer possible).
    Submitting,
    /// The provider gave a definite accept (SMTP `250` / JMAP submission created).
    Accepted,
    /// Found in Sent (terminal).
    SentReconciled,
    /// Retryable failure before `DATA` completed.
    RetryWait,
    /// Permanent failure (terminal).
    Permanent,
    /// No final reply after `DATA`: reconcile against Sent, never resend automatically (terminal).
    UnknownOutcome,
    /// Cancelled before submission started (terminal).
    Cancelled,
}

/// All send states, for exhaustive tests.
pub const SEND_STATES: [SendState; 11] = [
    SendState::LocalDraft,
    SendState::ProviderDraft,
    SendState::Scheduled,
    SendState::PendingUndo,
    SendState::Submitting,
    SendState::Accepted,
    SendState::SentReconciled,
    SendState::RetryWait,
    SendState::Permanent,
    SendState::UnknownOutcome,
    SendState::Cancelled,
];

impl SendState {
    /// `true` for states with no outgoing transition.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::SentReconciled | Self::Permanent | Self::Cancelled
        )
    }

    /// Whether `self → to` is legal. Cancel is only possible before `Submitting` (atomic claim);
    /// nothing leaves `UnknownOutcome` towards another submission: its only exit is `SentReconciled`, once its copy
    /// shows up in Sent (the ambiguous submission was delivered after all). A send waiting to retry has submitted
    /// nothing, so an externally changed draft pauses it back to `ProviderDraft` like a scheduled one.
    pub fn can_transition(self, to: Self) -> bool {
        use SendState::*;
        matches!(
            (self, to),
            (LocalDraft, ProviderDraft | Cancelled)
                | (ProviderDraft, Scheduled | PendingUndo | Cancelled)
                | (
                    Scheduled | PendingUndo,
                    Submitting | Cancelled | ProviderDraft
                )
                | (
                    Submitting,
                    Accepted | RetryWait | Permanent | UnknownOutcome
                )
                | (
                    RetryWait,
                    Submitting | Permanent | Cancelled | ProviderDraft
                )
                | (Accepted | UnknownOutcome, SentReconciled)
        )
    }

    /// The transition, or `Err(InvalidTransition)`.
    pub fn transition(self, to: Self) -> Result<Self, DomainError> {
        if self.can_transition(to) {
            Ok(to)
        } else {
            Err(DomainError::InvalidTransition)
        }
    }
}
