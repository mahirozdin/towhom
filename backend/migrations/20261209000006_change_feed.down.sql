-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P5.11: drops the change feed heads (change_log rows stay; their sequence numbers are kept).
DROP TABLE change_feed_heads;
