-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.20 — reverse of 20261225020000_sent_copy_attempts.up.sql.

ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_sent_copy_shape_check,
    DROP COLUMN sent_copy_attempts;
