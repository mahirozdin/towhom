-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.09 — reverse of 20261209000012_send_state.up.sql. Send rows go first: the restored shape check has no `send`.

DELETE FROM operation_dedupe WHERE action = 'send';
DROP INDEX operation_dedupe_send_due_idx;
DROP INDEX operation_dedupe_one_live_send_idx;
ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_draft_fkey,
    DROP CONSTRAINT operation_dedupe_send_shape_check,
    DROP CONSTRAINT operation_dedupe_action_shape_check,
    DROP CONSTRAINT operation_dedupe_action_check,
    DROP COLUMN attempts,
    DROP COLUMN due_at,
    DROP COLUMN send_state,
    DROP COLUMN draft_id,
    ADD CONSTRAINT operation_dedupe_action_check
        CHECK (action IN ('set_read', 'set_flagged', 'archive', 'move', 'trash')),
    ADD CONSTRAINT operation_dedupe_action_shape_check CHECK (
        action IS NULL OR (
            message_ids IS NOT NULL AND cardinality(message_ids) BETWEEN 1 AND 100
            AND requested_by_membership_id IS NOT NULL
            AND ((action IN ('set_read', 'set_flagged')) = (desired_value IS NOT NULL))
            AND ((action = 'move') = (target_folder_id IS NOT NULL))));
DROP TABLE provider_drafts;
