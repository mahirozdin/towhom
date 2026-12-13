// SPDX-License-Identifier: AGPL-3.0-only
//! `server-api`: HTTP API layer: auth, validation, pagination and OpenAPI (I-16).
//!
//! Module boundary from blueprint §5.5 / §18.1 (docs/architecture/overview.md). P4.06: the wire types and
//! the sans-IO Rust client generated from `contracts/openapi.yaml` live in [`generated`] (never hand-edited;
//! `npm run contracts:gen`). P5.04: [`routes`] declares the authorization of every contract operation
//! (cross-tenant harness, I-09). P5.13: [`http`] is the Axum transport — every operation (and `WS /v1/live`)
//! is one call into the shared service layer (`service`, I-11). P16.01: [`web`] serves the built web client
//! bundle for paths no route answers. P16.03: [`cors`] — the CORS allowlist and the API compatibility window
//! for official apps on a custom server address (I-12).

pub mod cors;
pub mod generated;
pub mod http;
pub mod routes;
pub mod web;
