-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.05 — reverse of 20261213190500_webhooks.up.sql. Skipped deliveries become dead (the older state set has no
-- `skipped`); stored events go with their table.
DROP FUNCTION towhom_webhook_claim(integer, integer, timestamptz);
REVOKE ALL ON webhook_deliveries FROM towhom_job_scheduler;
DROP POLICY job_scheduler ON webhook_deliveries;
DROP INDEX webhook_deliveries_endpoint_idx;
DROP INDEX webhook_deliveries_due_idx;
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_run_at) WHERE status IN ('pending', 'failed');
UPDATE webhook_deliveries SET status = 'dead' WHERE status = 'skipped';
ALTER TABLE webhook_deliveries
    DROP COLUMN delivered_at,
    DROP COLUMN last_status_code,
    DROP CONSTRAINT webhook_deliveries_status_check;
ALTER TABLE webhook_deliveries ADD CONSTRAINT webhook_deliveries_status_check
    CHECK (status IN ('pending', 'delivering', 'delivered', 'failed', 'dead'));
DROP INDEX webhook_endpoints_membership_idx;
DROP INDEX webhook_endpoints_idempotency_key;
ALTER TABLE webhook_endpoints
    DROP CONSTRAINT webhook_endpoints_agent_grant_fkey,
    DROP CONSTRAINT webhook_endpoints_previous_secret_check,
    DROP COLUMN verified_at,
    DROP COLUMN secret_rotated_at,
    DROP COLUMN previous_secret_expires_at,
    DROP COLUMN previous_secret_ref,
    DROP COLUMN idempotency_key,
    DROP COLUMN agent_grant_id;
ALTER TABLE agent_grants DROP CONSTRAINT agent_grants_org_id_key;
DROP TABLE webhook_events;
