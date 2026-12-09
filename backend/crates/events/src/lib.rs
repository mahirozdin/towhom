// SPDX-License-Identifier: AGPL-3.0-only
//! `events`: Transactional outbox, dispatcher, WebSocket, push and webhook delivery.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md).
//!
//! P5.11: [`cursor`] signs and verifies the opaque, tenant- and account-bound change-feed cursors over the
//! `change_seq` of `storage::changes`; [`live`] is the `WS /v1/live` invalidation channel (subscribe with a
//! reconnect cursor, deduped wake-ups from the commit-time `NOTIFY`, access re-checked before each invalidation).

pub mod cursor;
pub mod live;
