-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.26 — reverse of 20261227010000_move_also_folders.up.sql.

ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_also_folders_check,
    DROP COLUMN also_folder_ids;
