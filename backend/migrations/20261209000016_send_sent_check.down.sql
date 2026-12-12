-- SPDX-License-Identifier: AGPL-3.0-only
-- P8 review r3 — reverse of 20261209000016_send_sent_check.up.sql: back to the 20261209000015_send_reconcile shape.
-- A recorded hash stays; the check time becomes `submitted_at` (the check ran right before the submission claim).
-- As in the up, FORCE is lifted for the data step only, so a non-superuser migration role updates every tenant.

ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_send_reconcile_shape_check,
    ADD COLUMN submitted_at timestamptz;
ALTER TABLE operation_dedupe NO FORCE ROW LEVEL SECURITY;
UPDATE operation_dedupe SET submitted_at = sent_checked_at WHERE sent_checked_at IS NOT NULL;
ALTER TABLE operation_dedupe FORCE ROW LEVEL SECURITY;
ALTER TABLE operation_dedupe
    DROP COLUMN sent_checked_folders,
    DROP COLUMN sent_checked_at,
    ADD CONSTRAINT operation_dedupe_send_reconcile_shape_check CHECK (
        (message_id_hash IS NULL) = (message_id_key_version IS NULL)
        AND (message_id_hash IS NULL OR action = 'send')
        AND (submitted_at IS NULL OR action = 'send'));
