// SPDX-License-Identifier: AGPL-3.0-only
//! The REST route table (P5.04, I-09): every operation of `contracts/openapi.yaml` declares its
//! authorization here. There is no "unchecked" entry — an operation is either public (no token, no tenant
//! data) or names the permission [`tenancy::authz::authorize`] checks before the handler runs. The
//! cross-tenant harness (`tests/authorization.rs`) fails when a contract operation is missing from this table.

use tenancy::authz::{Access, Declared};

/// Declared authorization of every REST operation, by `operationId`.
pub const ROUTES: &[Declared] = &[
    Declared {
        id: "getHealth",
        access: Access::Public,
    },
    Declared {
        id: "getCapabilities",
        access: Access::Public,
    },
];
