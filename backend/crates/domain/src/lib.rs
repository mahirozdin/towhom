// SPDX-License-Identifier: AGPL-3.0-only
//! `domain`: Canonical IDs, mail/thread model, commands and capabilities. No HTTP or database dependency (architecture test: tests/architecture.rs).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). Implemented in P5.01:
//!
//! * [`id`] — UUIDv7 canonical IDs, typed per entity, with an injectable monotonic generator.
//! * [`provider`] — opaque provider identity (IMAP `(account, folder, UIDVALIDITY, UID)`, JMAP ids,
//!   redacted provider cursors).
//! * [`mail`] — message metadata (no body, I-06), threads and the threading order (ADR-0006).
//! * [`command`] — desired-state commands, the I-08 human gate, idempotency and the action/send state
//!   machines.
//! * [`capability`] — the provider capability model.
//! * [`error`] — the §7.1 provider error taxonomy, recovery policies and the §13.2 API mapping.
//! * [`log`] — the allowlisted log and telemetry schema and its leak scanner (P5.09; I-10, I-15).
//! * [`smart_box`] — the custom smart box definition contract: strict bounded JSON, allowlisted filter AST,
//!   tenant-scoped accounts, `view_only` (P10.03; `contracts/box-schema/`).
//! * [`folder`] — a user's folder: the filter contract, which message it lets in, and the operations that change
//!   folders and placements, with undo (P25.01; ADR-0037, `contracts/folder-schema/`).
//! * [`metrics`] — the closed §18.3 metric catalogue, hashed-tenant labels, OpenMetrics export and its leak scan;
//!   [`telemetry`] — the opt-in §1.6 product telemetry allowlist; [`cost_guard`] — latched managed-AI cost kill
//!   switches (P17.06; I-15).
//!
//! The crate is pure: clocks and randomness are inputs. Its only dependencies are the Unicode tables of `idna` and
//! `unicode-normalization` ([`folder`]). Property tests: `tests/properties.rs`.

pub mod capability;
pub mod command;
pub mod cost_guard;
pub mod error;
pub mod folder;
pub mod id;
pub mod log;
pub mod mail;
pub mod metrics;
pub mod provider;
pub mod smart_box;
mod strict_json;
pub mod telemetry;
