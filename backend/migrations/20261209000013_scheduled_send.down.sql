-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.10 — reverse of 20261209000013_scheduled_send.up.sql. Scheduled sends go first: without `scheduled_for`
-- nothing would tell them from immediate sends.

DELETE FROM operation_dedupe WHERE action = 'send' AND scheduled_for IS NOT NULL;
DROP INDEX operation_dedupe_send_due_idx;
CREATE INDEX operation_dedupe_send_due_idx ON operation_dedupe (mailbox_account_id, due_at)
    WHERE send_state IN ('pending_undo', 'retry_wait');
ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_scheduled_shape_check,
    DROP COLUMN scheduled_for;
