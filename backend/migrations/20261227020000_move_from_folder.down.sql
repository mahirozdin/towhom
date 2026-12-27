-- SPDX-License-Identifier: AGPL-3.0-only
-- P22.33 — reverse of 20261227020000_move_from_folder.up.sql.

ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_from_folder_fkey,
    DROP CONSTRAINT operation_dedupe_from_folder_check,
    DROP COLUMN from_folder_id;
