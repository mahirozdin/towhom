-- SPDX-License-Identifier: AGPL-3.0-only
-- P21.17 — somebody has the app open on this account (I-06, I-09).
--   * change_feed_heads.watched_until: an API process with a live subscription of the account (`WS /v1/live`) moves it
--     ahead every few seconds; the sync worker asks the provider more often until then. It ends by itself, so an API
--     process that died keeps nothing awake. NULL = never watched.
--   No content: one time per account, no user and no device. The existing policy and grants cover the column.

ALTER TABLE change_feed_heads ADD COLUMN watched_until timestamptz;
