-- SPDX-License-Identifier: AGPL-3.0-only
-- P21.17 — reverse of 20261225030000_feed_watched_until.up.sql.

ALTER TABLE change_feed_heads DROP COLUMN watched_until;
