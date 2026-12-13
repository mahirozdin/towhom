-- SPDX-License-Identifier: AGPL-3.0-only
-- P12.04 — reverse of 20261213120400_reminders.up.sql.
DROP TABLE working_hours;
DROP INDEX followups_unnotified_idx;
DROP INDEX snoozes_unnotified_idx;
ALTER TABLE followups DROP COLUMN notified_at;
ALTER TABLE snoozes DROP COLUMN notified_at;
