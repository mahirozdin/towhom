-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P5.10 leased jobs. The cluster-wide role towhom_job_scheduler stays (other databases on the server may
-- use it); only its objects and privileges in this database are removed. Dead letters are dropped; job states map
-- back (ready/retry → queued, running → leased, done → succeeded).
DROP FUNCTION towhom_jobs_fail(uuid, uuid, text, timestamptz, timestamptz);
DROP FUNCTION towhom_jobs_complete(uuid, uuid, timestamptz);
DROP FUNCTION towhom_jobs_heartbeat(uuid, uuid, integer, timestamptz);
DROP FUNCTION towhom_jobs_claim(text, smallint[], integer, integer, timestamptz);
DROP FUNCTION towhom_jobs_reap(timestamptz);
DROP TABLE job_dead_letters;
DROP POLICY job_scheduler ON jobs;
REVOKE ALL ON jobs FROM towhom_job_scheduler;
REVOKE USAGE ON SCHEMA public FROM towhom_job_scheduler;

DROP INDEX jobs_running_coalesce_idx;
DROP INDEX jobs_pending_coalesce_key;
DROP INDEX jobs_lease_expiry_idx;
DROP INDEX jobs_claim_idx;
ALTER TABLE jobs DROP CONSTRAINT jobs_error_code_format_check;
ALTER TABLE jobs DROP CONSTRAINT jobs_type_format_check;
ALTER TABLE jobs DROP CONSTRAINT jobs_priority_lane_check;
ALTER TABLE jobs DROP CONSTRAINT jobs_lease_check;
ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE jobs ALTER COLUMN status DROP DEFAULT;

UPDATE jobs SET status = CASE status
    WHEN 'ready' THEN 'queued'
    WHEN 'retry' THEN 'queued'
    WHEN 'running' THEN 'leased'
    WHEN 'done' THEN 'succeeded'
    ELSE status END;

ALTER TABLE jobs
    DROP COLUMN finished_at,
    DROP COLUMN cursor_hint_enc,
    DROP COLUMN coalesce_key,
    DROP COLUMN max_attempts,
    DROP COLUMN lease_token;

ALTER TABLE jobs ALTER COLUMN status SET DEFAULT 'queued';
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
    CHECK (status IN ('queued', 'leased', 'succeeded', 'failed', 'dead', 'cancelled'));
ALTER TABLE jobs ADD CONSTRAINT jobs_lease_check
    CHECK ((status = 'leased') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL));
CREATE INDEX jobs_active_idx ON jobs (priority DESC, next_run_at) WHERE status IN ('queued', 'leased');
