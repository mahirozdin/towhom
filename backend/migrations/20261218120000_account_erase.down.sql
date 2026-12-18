-- SPDX-License-Identifier: AGPL-3.0-only
-- P17.03 — reverse of 20261218120000_account_erase.up.sql (the role stays: roles are cluster-wide).
DROP FUNCTION towhom_erase_finish(uuid);
DROP FUNCTION towhom_erase_memberships();
DROP FUNCTION towhom_deletion_claim(integer);
DROP INDEX deletion_jobs_target_idx;
REVOKE SELECT, UPDATE ON users FROM towhom_eraser;
DROP POLICY eraser ON users;
REVOKE SELECT, DELETE ON consent_records FROM towhom_eraser;
DROP POLICY eraser ON consent_records;
REVOKE SELECT ON memberships, organizations FROM towhom_eraser;
DROP POLICY eraser ON organizations;
DROP POLICY eraser ON memberships;
REVOKE SELECT, UPDATE ON deletion_jobs FROM towhom_eraser;
DROP POLICY eraser ON deletion_jobs;
REVOKE USAGE ON SCHEMA public FROM towhom_eraser;
