-- SPDX-License-Identifier: AGPL-3.0-only
-- P24.02 — reverse of 20261229010000_folder_path.up.sql.

ALTER TABLE folders
    DROP CONSTRAINT folders_path_check,
    DROP COLUMN path;
