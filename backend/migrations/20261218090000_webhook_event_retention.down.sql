-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.22 — reverse of 20261218090000_webhook_event_retention.up.sql.
DROP FUNCTION towhom_webhook_prune(timestamptz, integer);
DROP INDEX webhook_deliveries_finished_idx;
DROP INDEX webhook_deliveries_event_idx;
DROP INDEX webhook_events_created_idx;
REVOKE DELETE ON webhook_deliveries FROM towhom_job_scheduler;
REVOKE SELECT, DELETE ON webhook_events FROM towhom_job_scheduler;
DROP POLICY job_scheduler ON webhook_events;
