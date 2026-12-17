// SPDX-License-Identifier: AGPL-3.0-only
//! The MCP tool table (P5.04, P14.04; I-09, I-11): every tool contract of `contracts/mcp/` (file stem = tool name)
//! is compiled in here ([`contracts`]) and declares the authorization it runs through ([`TOOLS`]) — the same
//! [`tenancy::authz::authorize`] as the REST operation it calls. An MCP tool is never public; the harness
//! (`tests/authorization.rs`) enforces both directions, and `tests/contracts.rs` checks that each tool names a REST
//! contract operation with the same scope and permission (one scope rule, one authorization, one service call).

use std::sync::OnceLock;

use serde::Deserialize;
use tenancy::authz::{Access, Declared, Permission};

/// One tool contract (`contracts/mcp/<name>.json`).
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ToolContract {
    /// Tool name (`mail.search`, …), equal to the file stem.
    pub name: String,
    /// Short human title.
    pub title: String,
    /// The REST contract operation whose service method, permission and scope the tool shares (I-11).
    pub operation: String,
    /// The agent scope the tool needs (the operation's `x-scope`).
    pub scope: String,
    /// Whether the tool changes anything (drafts, approvals, flags, ToWhom state). The read-only endpoint profile
    /// serves only tools where this is `false`.
    pub write: bool,
    /// Whether the output carries email-derived content, returned labelled as untrusted data.
    pub untrusted_output: bool,
    /// Side effects, limits, failure modes and approval behavior.
    pub description: String,
    /// JSON Schema of the arguments.
    #[serde(rename = "inputSchema")]
    pub input_schema: serde_json::Value,
}

/// The tool contract sources, by tool name (each file of `contracts/mcp/`, checked by `tests/contracts.rs`).
pub const SOURCES: &[(&str, &str)] = &[
    (
        "mail.accounts.list",
        include_str!("../../../../contracts/mcp/mail.accounts.list.json"),
    ),
    (
        "mail.attachments.get",
        include_str!("../../../../contracts/mcp/mail.attachments.get.json"),
    ),
    (
        "mail.boxes.list",
        include_str!("../../../../contracts/mcp/mail.boxes.list.json"),
    ),
    (
        "mail.boxes.query",
        include_str!("../../../../contracts/mcp/mail.boxes.query.json"),
    ),
    (
        "mail.context.get",
        include_str!("../../../../contracts/mcp/mail.context.get.json"),
    ),
    (
        "mail.drafts.create",
        include_str!("../../../../contracts/mcp/mail.drafts.create.json"),
    ),
    (
        "mail.drafts.update",
        include_str!("../../../../contracts/mcp/mail.drafts.update.json"),
    ),
    (
        "mail.events.list",
        include_str!("../../../../contracts/mcp/mail.events.list.json"),
    ),
    (
        "mail.followup.set",
        include_str!("../../../../contracts/mcp/mail.followup.set.json"),
    ),
    (
        "mail.messages.archive",
        include_str!("../../../../contracts/mcp/mail.messages.archive.json"),
    ),
    (
        "mail.messages.get",
        include_str!("../../../../contracts/mcp/mail.messages.get.json"),
    ),
    (
        "mail.messages.list",
        include_str!("../../../../contracts/mcp/mail.messages.list.json"),
    ),
    (
        "mail.messages.reply",
        include_str!("../../../../contracts/mcp/mail.messages.reply.json"),
    ),
    (
        "mail.messages.send",
        include_str!("../../../../contracts/mcp/mail.messages.send.json"),
    ),
    (
        "mail.messages.set_flags",
        include_str!("../../../../contracts/mcp/mail.messages.set_flags.json"),
    ),
    (
        "mail.search",
        include_str!("../../../../contracts/mcp/mail.search.json"),
    ),
    (
        "mail.snooze.set",
        include_str!("../../../../contracts/mcp/mail.snooze.set.json"),
    ),
    (
        "mail.threads.get",
        include_str!("../../../../contracts/mcp/mail.threads.get.json"),
    ),
    (
        "mail.webhooks.create",
        include_str!("../../../../contracts/mcp/mail.webhooks.create.json"),
    ),
];

/// Every tool contract, parsed once. A malformed contract is a build defect caught by `tests/contracts.rs`; it is
/// left out here rather than taking the server down.
pub fn contracts() -> &'static [ToolContract] {
    static PARSED: OnceLock<Vec<ToolContract>> = OnceLock::new();
    PARSED.get_or_init(|| {
        SOURCES
            .iter()
            .filter_map(|(_, src)| serde_json::from_str::<ToolContract>(src).ok())
            .collect()
    })
}

/// The contract of the tool `name`.
pub fn contract(name: &str) -> Option<&'static ToolContract> {
    contracts().iter().find(|c| c.name == name)
}

const fn member(id: &'static str, permission: Permission) -> Declared {
    Declared {
        id,
        access: Access::Member(permission),
    }
}

/// Declared authorization of every MCP tool, by tool name: the permission of the REST operation it calls
/// (`server_api::routes::ROUTES`), checked again by the service method itself.
pub const TOOLS: &[Declared] = &[
    member("mail.accounts.list", Permission::MailboxRead),
    member("mail.attachments.get", Permission::MailboxRead),
    member("mail.boxes.list", Permission::MailboxRead),
    member("mail.boxes.query", Permission::MailboxRead),
    member("mail.context.get", Permission::MailboxRead),
    member("mail.drafts.create", Permission::MailboxModify),
    member("mail.drafts.update", Permission::MailboxModify),
    member("mail.events.list", Permission::MailboxRead),
    member("mail.followup.set", Permission::MailboxRead),
    member("mail.messages.archive", Permission::MailboxModify),
    member("mail.messages.get", Permission::MailboxRead),
    member("mail.messages.list", Permission::MailboxRead),
    member("mail.messages.reply", Permission::MailboxModify),
    member("mail.messages.send", Permission::MailboxModify),
    member("mail.messages.set_flags", Permission::MailboxModify),
    member("mail.search", Permission::MailboxRead),
    member("mail.snooze.set", Permission::MailboxRead),
    member("mail.threads.get", Permission::MailboxRead),
    member("mail.webhooks.create", Permission::MailboxRead),
];
