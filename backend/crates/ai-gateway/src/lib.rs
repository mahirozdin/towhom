// SPDX-License-Identifier: AGPL-3.0-only
//! `ai-gateway`: AI routing, BYOK secrets, policy, budgeting and structured output.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). P13.01 adds the canonical context
//! builder ([`context`]): the one place first-party AI, REST (`POST /v1/context`) and MCP get a token-budgeted
//! representation of a message from (blueprint §11.3, docs/architecture/ai-gateway.md#token-optimized-representations).
//! The gateway interface, registry, router, BYOK and the request lifecycle follow (P13.02–P13.05).

pub mod context;
