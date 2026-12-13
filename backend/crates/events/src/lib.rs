// SPDX-License-Identifier: AGPL-3.0-only
//! `events`: Transactional outbox, dispatcher, WebSocket, push and webhook delivery.
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md).
//!
//! P5.11: [`cursor`] signs and verifies the opaque, tenant- and account-bound change-feed cursors over the
//! `change_seq` of `storage::changes`; [`live`] is the `WS /v1/live` invalidation channel (subscribe with a
//! reconnect cursor, deduped wake-ups from the commit-time `NOTIFY`, access re-checked before each invalidation).
//!
//! P10.08: [`push`] delivers opaque wake-ups (Web Push, APNs, FCM) for important mail to every device of each
//! recipient, with opt-in previews, encrypted subscriptions and pluggable gateways (mock until credentials exist).
//!
//! P14.05: [`webhooks`] holds the webhook event envelope, HMAC-SHA256 signatures, derived per-endpoint secrets,
//! the validation challenge, the retry schedule and the transport port (delivery itself: `service::webhooks`).

pub mod cursor;
pub mod live;
pub mod push;
pub mod webhooks;
