-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.07 — reverse of 20261209000010_sync_generation.up.sql.

DROP INDEX messages_account_generation_idx;
ALTER TABLE messages DROP COLUMN sync_generation;
