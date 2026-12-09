// SPDX-License-Identifier: AGPL-3.0-only
//! The MCP tool table (P5.04, I-09): every tool of `contracts/mcp/` declares the authorization it runs through
//! the same [`tenancy::authz::authorize`] as REST (I-11). An MCP tool is never public. Empty until the tool
//! contracts land (docs/api/mcp.md, TODO P14); the harness (`tests/authorization.rs`) already enforces both
//! directions.

use tenancy::authz::Declared;

/// Declared authorization of every MCP tool, by tool name.
pub const TOOLS: &[Declared] = &[];
