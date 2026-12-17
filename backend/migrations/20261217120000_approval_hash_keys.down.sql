-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.16 — reverse of 20261217120000_approval_hash_keys.up.sql: the key version is dropped. Keyed rows then no
-- longer verify (the previous code recomputes the unkeyed hash), so they read as changed and are refused; no row
-- is deleted.
ALTER TABLE approvals DROP COLUMN hash_key_version;
