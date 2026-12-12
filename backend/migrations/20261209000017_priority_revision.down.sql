-- SPDX-License-Identifier: AGPL-3.0-only
-- P9.12 — reverse of 20261209000017_priority_revision.up.sql: priorities no longer record their message revision.

ALTER TABLE priorities DROP COLUMN message_revision;
