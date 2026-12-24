-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.04 — reverse of 20261224020000_sent_draft_removal.up.sql.

DROP INDEX operation_dedupe_draft_removal_idx;
ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_draft_removal_shape_check,
    DROP COLUMN draft_remove_attempts,
    DROP COLUMN draft_removed_at,
    DROP COLUMN draft_message_id_hash;
