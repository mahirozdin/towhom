// SPDX-License-Identifier: AGPL-3.0-only
//! Field keys of the worker (P8.14; `.claude/rules/credentials.md`).
//!
//! The deployment's field-encryption root secrets come from the secret store (never the database); each
//! organization's [`FieldKeyring`] is derived from them on demand. `Debug` never shows a secret and the roots
//! are zeroized on drop.

use std::fmt;

use domain::id::OrganizationId;
use storage::field::{FieldError, FieldKeyring};
use zeroize::Zeroizing;

/// The field-encryption root secrets `(version, secret)` and the version new writes use.
pub struct FieldRoots {
    roots: Vec<(u32, Zeroizing<Vec<u8>>)>,
    current: u32,
}

impl fmt::Debug for FieldRoots {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FieldRoots")
            .field(
                "versions",
                &self.roots.iter().map(|(v, _)| *v).collect::<Vec<_>>(),
            )
            .field("current", &self.current)
            .finish()
    }
}

impl FieldRoots {
    /// Roots as read from the secret store; checked once by deriving a keyring.
    pub fn new(roots: Vec<(u32, Vec<u8>)>, current: u32) -> Result<Self, FieldError> {
        let roots = Self {
            roots: roots
                .into_iter()
                .map(|(v, r)| (v, Zeroizing::new(r)))
                .collect(),
            current,
        };
        roots.keyring(OrganizationId::from_uuid(domain::id::Uuid::v7(0, 1)))?;
        Ok(roots)
    }

    /// The field keys of `organization`.
    pub fn keyring(&self, organization: OrganizationId) -> Result<FieldKeyring, FieldError> {
        let roots: Vec<(u32, &[u8])> = self.roots.iter().map(|(v, r)| (*v, r.as_slice())).collect();
        FieldKeyring::derive(organization, &roots, self.current)
    }
}
