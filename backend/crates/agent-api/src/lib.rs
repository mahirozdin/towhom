// SPDX-License-Identifier: AGPL-3.0-only
//! `agent-api`: REST/MCP facade for agents: scopes, approvals and webhook management (I-08, I-11).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Workspace skeleton
//! (P4.03). P5.04: [`tools`] declares the authorization of every MCP tool (cross-tenant harness, I-09). P14.04:
//! [`mcp`] is the remote MCP server (Streamable HTTP, audience-bound bearer tokens, per-call scope checks, a
//! read-only profile and the local stdio bridge) over the shared service layer. P14.12: [`oauth`] is the
//! authorization-code flow MCP clients use to obtain an `mcp` agent token after a member's consent.

pub mod mcp;
pub mod oauth;
pub mod tools;
