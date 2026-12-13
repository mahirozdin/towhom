-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.03 — reverse of 20261213170000_approval_binding.up.sql.
DROP INDEX approvals_draft_idx;
DROP INDEX approvals_operation_key;
DROP INDEX approvals_idempotency_key;
ALTER TABLE approvals
    DROP CONSTRAINT approvals_draft_fkey,
    DROP CONSTRAINT approvals_used_check,
    DROP CONSTRAINT approvals_draft_shape_check,
    DROP COLUMN operation_id,
    DROP COLUMN idempotency_key,
    DROP COLUMN draft_revision,
    DROP COLUMN draft_id;
