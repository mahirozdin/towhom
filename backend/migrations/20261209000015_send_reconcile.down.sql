-- SPDX-License-Identifier: AGPL-3.0-only
-- P8 review r2 — reverse of 20261209000015_send_reconcile.up.sql. A send reconciled from `unknown_outcome` stays
-- `sent_reconciled` (a state the earlier schema already has).

DROP INDEX operation_dedupe_send_reconcile_idx;
ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_send_reconcile_shape_check,
    DROP COLUMN sent_checked_folders,
    DROP COLUMN sent_checked_at,
    DROP COLUMN message_id_key_version,
    DROP COLUMN message_id_hash;
