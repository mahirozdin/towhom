// SPDX-License-Identifier: AGPL-3.0-only
//! `auth`: Backend authentication (blueprint §14.3, §18.1; ADR-0005, I-10).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md).
//!
//! P5.07: product-account login and sessions (docs/security/threat-model.md#auth-and-access).
//! * [`oidc`] — the backend as OpenID Connect relying party: system-browser authorization-code flow with PKCE
//!   S256, `state`, `nonce`, exact redirect URI, RFC 9207 `iss`, ID-token signature/issuer/audience/expiry
//!   validation and the step-up re-authentication of the same identity. Sans-IO.
//! * [`session`] — the backend as OAuth 2.1 server of its own clients: one-time codes bound to the client's PKCE
//!   challenge and exact redirect URI, short-lived access tokens, rotating refresh tokens with reuse detection,
//!   recent-authentication step-up, session and device revocation (migration `20261209000004_auth_sessions`).
//! * [`pkce`], [`secret`] — S256 and redacted, zeroized bearer secrets stored only as SHA-256 hashes.
//!
//! P8.05: [`mailbox_oauth`] — the backend as OAuth client of a mail provider (Microsoft) for SASL XOAUTH2: PKCE
//! S256, state + nonce, exact redirect, ID-token proof of the mailbox, token set for the vault, refresh with
//! rotation, reconnect, and the admin-consent / reconnect / transient error classes. Sans-IO.
//!
//! Product-account identity (OIDC issuer + subject on `users`) is separate from mailbox credentials, which live
//! only in the vault (`provider_secrets`).

pub mod mailbox_oauth;
pub mod oidc;
pub mod pkce;
pub mod secret;
pub mod session;
