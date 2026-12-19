-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.26 — reverse of 20261219090000_webhook_event_commit_order.up.sql (sequences already assigned stay).
DROP TRIGGER towhom_webhook_event_commit_sequence ON webhook_events;
DROP FUNCTION towhom_webhook_event_commit_sequence();
