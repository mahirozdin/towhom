// SPDX-License-Identifier: AGPL-3.0-only
//! Agent scopes and token audiences (P14.02; blueprint §13.2–13.3, ADR-0011, I-08, I-11).
//!
//! Every REST operation names its scope in the contract (`x-scope`, generated as `OperationSpec::scope`) and every
//! MCP tool will name one too. A first-party session (the signed-in user's own client) is limited by its role and
//! mailbox grants only; an **agent** token is additionally limited to the scopes its grant lists. This module is
//! the one scope rule both surfaces use ([`check_agent_scope`]):
//!
//! * **Grantable** scopes ([`AGENT_SCOPES`]) are the read, draft and non-destructive scopes an agent grant may
//!   carry. Nothing is granted by default: a grant lists every scope explicitly.
//! * **High-risk** scopes ([`HIGH_RISK_SCOPES`]: send, destructive delete, forwarding attachments, new recipients,
//!   bulk send) are separate and only granted when asked for by name. An operation that needs one is never run on
//!   the scope alone: it needs a per-action approval (UX-16, P14.03). The check refuses it
//!   ([`check_agent_scope`]) except for the operations that verify an approval themselves
//!   ([`APPROVAL_GATED_OPERATIONS`], [`check_agent_operation`]): asking for one and sending with an approved one
//!   (I-08, draft-only).
//! * Everything else is **first-party only** (connecting or disconnecting mailboxes, profile changes, issuing
//!   agent grants, deciding approvals, organization, policy, privacy, audit): no agent grant can hold it.

/// The surface an agent token is valid on. A token presented to another surface is refused like an unknown one.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Audience {
    /// The REST API (`/v1/...`).
    Rest,
    /// The remote MCP server (TODO P14.04).
    Mcp,
}

impl Audience {
    /// The stored and wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rest => "rest",
            Self::Mcp => "mcp",
        }
    }

    /// Parses a stored or wire name.
    pub fn parse(name: &str) -> Option<Self> {
        [Self::Rest, Self::Mcp]
            .into_iter()
            .find(|a| a.as_str() == name)
    }
}

/// Scopes an agent grant may carry without approval: reads, drafts and non-destructive changes.
pub const AGENT_SCOPES: &[&str] = &[
    "profile:read",
    "accounts:read",
    "sync:read",
    "mail:metadata",
    "mail:body",
    "mail:raw",
    "mail:attachments",
    "mail:search",
    "mail:context",
    "mail:draft",
    "mail:modify",
    "boxes:read",
    "boxes:write",
    "operation:read",
    "ai:read",
    "ai:invoke",
    "events:read",
    "approvals:read",
    // P14.05: an agent registers its own webhook endpoints (it receives events only with `events:read` too).
    "webhooks:manage",
];

/// High-risk scopes (ADR-0011): granted only by name, and an operation under one also needs a per-action approval.
pub const HIGH_RISK_SCOPES: &[&str] = &[
    "mail:send",
    "mail:delete",
    "mail:attachments:forward",
    "mail:recipients:new",
    "mail:send:bulk",
];

/// The scope of operations that need no token.
pub const PUBLIC_SCOPE: &str = "public";

/// Most scopes one grant may list (`agent_grants.scopes`).
pub const MAX_GRANT_SCOPES: usize = 64;

/// Whether an agent grant may carry `scope`.
pub fn is_grantable(scope: &str) -> bool {
    AGENT_SCOPES.contains(&scope) || HIGH_RISK_SCOPES.contains(&scope)
}

/// Whether `scope` is high-risk.
pub fn is_high_risk(scope: &str) -> bool {
    HIGH_RISK_SCOPES.contains(&scope)
}

/// Why an agent may not run an operation. Each maps to `403 scope_required`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScopeDenial {
    /// The grant does not list the operation's scope.
    NotGranted,
    /// The scope is high-risk: the operation needs a per-action approval, never the scope alone (I-08).
    NeedsApproval,
    /// The operation is first-party only: no agent grant can hold its scope.
    FirstPartyOnly,
}

impl ScopeDenial {
    /// Stable code (logs, audit detail).
    pub fn code(self) -> &'static str {
        match self {
            Self::NotGranted => "scope_not_granted",
            Self::NeedsApproval => "approval_required",
            Self::FirstPartyOnly => "first_party_only",
        }
    }
}

/// Whether an agent holding `granted` may run an operation that requires `required` (its contract scope).
pub fn check_agent_scope(granted: &[String], required: &str) -> Result<(), ScopeDenial> {
    if required == PUBLIC_SCOPE {
        return Ok(());
    }
    if !is_grantable(required) {
        return Err(ScopeDenial::FirstPartyOnly);
    }
    if !granted.iter().any(|s| s == required) {
        return Err(ScopeDenial::NotGranted);
    }
    if is_high_risk(required) {
        return Err(ScopeDenial::NeedsApproval);
    }
    Ok(())
}

/// The scope of agent context itself (`POST /v1/context`, `mail.context.get`); each representation also needs its
/// own data scope ([`representation_scope`]).
pub const CONTEXT_SCOPE: &str = "mail:context";
/// The scope of message body text: every body representation and every AI call that reads mail needs it.
pub const BODY_SCOPE: &str = "mail:body";
/// The data scopes of a message's source (P21.12): it holds the raw MIME, the body text and every attachment, and one
/// scope never stands in for another.
pub const SOURCE_SCOPES: &[&str] = &["mail:raw", BODY_SCOPE, "mail:attachments"];
/// The high-risk scope of destroying or relocating mail (P14.15, I-08): an agent's trash or move needs it plus a
/// per-action approval, never `mail:modify` alone.
pub const DELETE_SCOPE: &str = "mail:delete";

/// The data scope a context representation needs on top of [`CONTEXT_SCOPE`] (P14.14): `metadata` →
/// `mail:metadata`, `clean_text` and `relevant_text` → `mail:body`, `raw` → `mail:raw`. An unknown name has none
/// (and is refused by the caller). One scope never stands in for another: `mail:raw` does not grant body text.
pub fn representation_scope(representation: &str) -> Option<&'static str> {
    match representation {
        "metadata" => Some("mail:metadata"),
        "clean_text" | "relevant_text" => Some(BODY_SCOPE),
        "raw" => Some("mail:raw"),
        _ => None,
    }
}

/// [`check_agent_scope`] for every scope of `required`: the first denial stands.
pub fn check_agent_scopes(granted: &[String], required: &[&str]) -> Result<(), ScopeDenial> {
    required
        .iter()
        .try_for_each(|r| check_agent_scope(granted, r))
}

/// Contract operations that check a per-action approval themselves (P14.03): `requestApproval` creates a pending
/// approval (nothing is sent) and `sendDraft` refuses an agent without an approved, unused approval bound to the
/// exact draft. Only these may run under a granted high-risk scope.
pub const APPROVAL_GATED_OPERATIONS: &[&str] = &["requestApproval", "sendDraft"];

/// [`check_agent_scope`] for the contract operation `operation`: a granted high-risk scope is admitted only for an
/// [`APPROVAL_GATED_OPERATIONS`] entry, which then needs the approval; every other denial stands.
pub fn check_agent_operation(
    granted: &[String],
    operation: &str,
    required: &str,
) -> Result<(), ScopeDenial> {
    match check_agent_scope(granted, required) {
        Err(ScopeDenial::NeedsApproval) if APPROVAL_GATED_OPERATIONS.contains(&operation) => Ok(()),
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn held(s: &[&str]) -> Vec<String> {
        s.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn a_listed_scope_passes_and_an_unlisted_one_is_refused() {
        let g = held(&["mail:metadata", "mail:draft"]);
        assert_eq!(check_agent_scope(&g, "mail:draft"), Ok(()));
        assert_eq!(check_agent_scope(&g, "public"), Ok(()));
        assert_eq!(
            check_agent_scope(&g, "mail:body"),
            Err(ScopeDenial::NotGranted)
        );
        // Prefix or case variants are not the scope.
        assert_eq!(
            check_agent_scope(&held(&["mail"]), "mail:metadata"),
            Err(ScopeDenial::NotGranted)
        );
        assert_eq!(
            check_agent_scope(&held(&["MAIL:DRAFT"]), "mail:draft"),
            Err(ScopeDenial::NotGranted)
        );
    }

    #[test]
    fn high_risk_needs_approval_even_when_granted() {
        for s in HIGH_RISK_SCOPES {
            assert!(is_grantable(s) && is_high_risk(s));
            assert_eq!(
                check_agent_scope(&held(&[s]), s),
                Err(ScopeDenial::NeedsApproval)
            );
        }
        assert!(!AGENT_SCOPES.iter().any(|s| is_high_risk(s)));
    }

    #[test]
    fn only_approval_gated_operations_run_under_a_granted_high_risk_scope() {
        let g = held(&["mail:send", "mail:draft"]);
        assert_eq!(check_agent_operation(&g, "sendDraft", "mail:send"), Ok(()));
        assert_eq!(
            check_agent_operation(&g, "requestApproval", "mail:send"),
            Ok(())
        );
        // Another operation under the same scope (cancel) still needs an approval it cannot carry.
        assert_eq!(
            check_agent_operation(&g, "cancelOperation", "mail:send"),
            Err(ScopeDenial::NeedsApproval)
        );
        // A gated operation without the high-risk scope granted is refused.
        assert_eq!(
            check_agent_operation(&held(&["mail:draft"]), "sendDraft", "mail:send"),
            Err(ScopeDenial::NotGranted)
        );
        // Deciding stays first-party whatever the operation.
        assert_eq!(
            check_agent_operation(&g, "decideApproval", "approvals:decide"),
            Err(ScopeDenial::FirstPartyOnly)
        );
        assert_eq!(
            check_agent_operation(&g, "createDraft", "mail:draft"),
            Ok(())
        );
    }

    #[test]
    fn first_party_scopes_are_never_grantable() {
        for s in [
            "grants:manage",
            "approvals:decide",
            "accounts:write",
            "accounts:manage",
            "profile:write",
            "privacy:manage",
            "org:manage",
            "policy:manage",
            "audit:read",
            "",
        ] {
            assert!(!is_grantable(s), "{s}");
            assert_eq!(
                check_agent_scope(&held(&[s]), s),
                Err(ScopeDenial::FirstPartyOnly),
                "{s}"
            );
        }
    }

    #[test]
    fn audiences_round_trip() {
        for a in [Audience::Rest, Audience::Mcp] {
            assert_eq!(Audience::parse(a.as_str()), Some(a));
        }
        assert_eq!(Audience::parse("REST"), None);
        assert_eq!(Audience::parse(""), None);
    }

    #[test]
    fn each_context_representation_needs_context_and_its_own_data_scope() {
        assert_eq!(representation_scope("metadata"), Some("mail:metadata"));
        assert_eq!(representation_scope("clean_text"), Some("mail:body"));
        assert_eq!(representation_scope("relevant_text"), Some("mail:body"));
        assert_eq!(representation_scope("raw"), Some("mail:raw"));
        assert_eq!(representation_scope("structured"), None);
        assert_eq!(representation_scope("RAW"), None);
        let need = |r: &str| [CONTEXT_SCOPE, representation_scope(r).expect("known")];
        let all = held(&["mail:context", "mail:metadata", "mail:body", "mail:raw"]);
        for r in ["metadata", "clean_text", "relevant_text", "raw"] {
            assert_eq!(check_agent_scopes(&all, &need(r)), Ok(()), "{r}");
            // The data scope alone, or context alone, is not enough.
            let data = held(&[representation_scope(r).expect("known")]);
            assert_eq!(
                check_agent_scopes(&data, &need(r)),
                Err(ScopeDenial::NotGranted),
                "{r}"
            );
            assert_eq!(
                check_agent_scopes(&held(&["mail:context"]), &need(r)),
                Err(ScopeDenial::NotGranted),
                "{r}"
            );
        }
        // Raw does not stand in for body text, nor body for raw or metadata.
        let raw_only = held(&["mail:context", "mail:raw"]);
        assert_eq!(
            check_agent_scopes(&raw_only, &need("relevant_text")),
            Err(ScopeDenial::NotGranted)
        );
        let body_only = held(&["mail:context", "mail:body"]);
        assert_eq!(
            check_agent_scopes(&body_only, &need("raw")),
            Err(ScopeDenial::NotGranted)
        );
        assert_eq!(
            check_agent_scopes(&body_only, &need("metadata")),
            Err(ScopeDenial::NotGranted)
        );
        assert_eq!(check_agent_scopes(&body_only, &[]), Ok(()));
    }
}
