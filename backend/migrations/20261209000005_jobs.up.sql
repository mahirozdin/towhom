-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.10 — leased jobs and the transactional outbox (blueprint §8.3, ADR-0007, I-06, I-09).
--   * jobs: states become the ADR-0007 set `ready / running / retry / done / dead` (+ `cancelled` for disconnect,
--     downgrade and revocation). A running job holds a lease (owner, expiry, fencing token); every completion or
--     failure must present the token, so a worker whose lease expired and was taken over cannot ack.
--     `priority` is the lane: 2 interactive (new mail), 1 catch-up, 0 history backfill / rescoring.
--     `coalesce_key` (IDs and codes only) merges a new hint into the one pending job of the same key (per-account
--     coalescing); a running job never absorbs a hint, and a pending job is not claimed while another job with
--     its key runs. `cursor_hint_enc` is a field-encrypted provider cursor hint. No body, ever (I-06).
--   * job_dead_letters: one row per dead job with IDs, attempts and a machine error code only (never a message).
-- Enqueue is a plain INSERT inside the caller's tenant transaction (transactional outbox, RLS applies). Claiming
-- crosses tenants, so it and the state changes of a leased job are SECURITY DEFINER functions owned by the NOLOGIN
-- role `towhom_job_scheduler` (policy `job_scheduler` on the two tables); `towhom_app` executes them and is not a
-- member of that role. Times come from the caller (`p_now`) so tests are deterministic.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_job_scheduler') THEN
        CREATE ROLE towhom_job_scheduler NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
END;
$$;

-- ---------------------------------------------------------------- jobs: states, lease token, lanes, coalescing

DROP INDEX jobs_active_idx;
ALTER TABLE jobs DROP CONSTRAINT jobs_lease_check;
ALTER TABLE jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE jobs ALTER COLUMN status DROP DEFAULT;

ALTER TABLE jobs
    ADD COLUMN lease_token     uuid,
    ADD COLUMN max_attempts    integer NOT NULL DEFAULT 8 CHECK (max_attempts BETWEEN 1 AND 100),
    ADD COLUMN coalesce_key    text CHECK (coalesce_key ~ '^[a-z0-9_.:-]{1,200}$'),
    ADD COLUMN cursor_hint_enc bytea CHECK (towhom_is_field_ciphertext(cursor_hint_enc)),
    ADD COLUMN finished_at     timestamptz;

-- Existing rows: a lease from before the upgrade is void (at-least-once: the job runs again).
UPDATE jobs SET
    status = CASE status
        WHEN 'queued' THEN CASE WHEN attempts > 0 THEN 'retry' ELSE 'ready' END
        WHEN 'leased' THEN CASE WHEN attempts > 0 THEN 'retry' ELSE 'ready' END
        WHEN 'succeeded' THEN 'done'
        WHEN 'failed' THEN 'dead'
        ELSE status END,
    error_code = CASE WHEN error_code ~ '^[a-z0-9_.-]{1,64}$' THEN error_code ELSE 'legacy_error' END,
    lease_owner = NULL,
    lease_expires_at = NULL;

ALTER TABLE jobs ALTER COLUMN status SET DEFAULT 'ready';
ALTER TABLE jobs ADD CONSTRAINT jobs_status_check
    CHECK (status IN ('ready', 'running', 'retry', 'done', 'dead', 'cancelled'));
ALTER TABLE jobs ADD CONSTRAINT jobs_lease_check
    CHECK ((status = 'running') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_token IS NOT NULL));
ALTER TABLE jobs ADD CONSTRAINT jobs_priority_lane_check CHECK (priority BETWEEN 0 AND 2);
-- Codes only: a job type or error code can never carry free text (redacted errors, I-06).
ALTER TABLE jobs ADD CONSTRAINT jobs_type_format_check CHECK (type ~ '^[a-z0-9_.-]{1,64}$');
ALTER TABLE jobs ADD CONSTRAINT jobs_error_code_format_check CHECK (error_code ~ '^[a-z0-9_.-]{1,64}$');

-- Index plan: claimable jobs per lane, expiring leases, one pending job per coalescing key, running keys.
CREATE INDEX jobs_claim_idx ON jobs (priority DESC, next_run_at, id) WHERE status IN ('ready', 'retry');
CREATE INDEX jobs_lease_expiry_idx ON jobs (lease_expires_at) WHERE status = 'running';
CREATE UNIQUE INDEX jobs_pending_coalesce_key ON jobs (organization_id, coalesce_key)
    WHERE status IN ('ready', 'retry') AND coalesce_key IS NOT NULL;
CREATE INDEX jobs_running_coalesce_idx ON jobs (organization_id, coalesce_key)
    WHERE status = 'running' AND coalesce_key IS NOT NULL;

-- ---------------------------------------------------------------- dead letters (IDs and error codes only)

CREATE TABLE job_dead_letters (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    job_id             uuid NOT NULL,
    mailbox_account_id uuid,
    type               text NOT NULL CHECK (type ~ '^[a-z0-9_.-]{1,64}$'),
    ref_id             uuid,
    attempts           integer NOT NULL CHECK (attempts >= 0),
    error_code         text NOT NULL CHECK (error_code ~ '^[a-z0-9_.-]{1,64}$'),
    dead_at            timestamptz NOT NULL,
    created_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT job_dead_letters_job_key UNIQUE (job_id),
    CONSTRAINT job_dead_letters_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX job_dead_letters_org_dead_idx ON job_dead_letters (organization_id, dead_at);

-- Rows that were already dead or failed get their dead letter.
INSERT INTO job_dead_letters (id, organization_id, job_id, mailbox_account_id, type, ref_id, attempts, error_code,
                              dead_at)
SELECT uuidv7(), j.organization_id, j.id, j.mailbox_account_id, j.type, j.ref_id, j.attempts,
       coalesce(j.error_code, 'unknown'), j.updated_at
  FROM jobs j WHERE j.status = 'dead';

ALTER TABLE job_dead_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE job_dead_letters FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON job_dead_letters
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());

-- ---------------------------------------------------------------- scheduler role and grants

CREATE POLICY job_scheduler ON jobs TO towhom_job_scheduler USING (true) WITH CHECK (true);
CREATE POLICY job_scheduler ON job_dead_letters TO towhom_job_scheduler USING (true) WITH CHECK (true);

GRANT USAGE ON SCHEMA public TO towhom_job_scheduler;
GRANT SELECT, UPDATE ON jobs TO towhom_job_scheduler;
GRANT SELECT, INSERT ON job_dead_letters TO towhom_job_scheduler;
-- The application reads and removes its tenant's dead letters; only the scheduler functions create them.
GRANT SELECT, DELETE ON job_dead_letters TO towhom_app;

-- Expired leases: the job goes back to `retry` (runs again at once) or, with its attempts used up, dies with
-- `lease_expired`. Returns the affected jobs and the new status.
CREATE FUNCTION towhom_jobs_reap(p_now timestamptz)
RETURNS TABLE (job_id uuid, organization_id uuid, mailbox_account_id uuid, status text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
BEGIN
    RETURN QUERY
    WITH expired AS (
        SELECT j.id FROM jobs j
         WHERE j.status = 'running' AND j.lease_expires_at <= p_now
         ORDER BY j.lease_expires_at
         FOR UPDATE SKIP LOCKED
    ), moved AS (
        UPDATE jobs j SET
            status = CASE WHEN j.attempts >= j.max_attempts THEN 'dead' ELSE 'retry' END,
            error_code = 'lease_expired',
            lease_owner = NULL, lease_expires_at = NULL, lease_token = NULL,
            next_run_at = p_now,
            finished_at = CASE WHEN j.attempts >= j.max_attempts THEN p_now END
          FROM expired e WHERE j.id = e.id
        RETURNING j.id, j.organization_id, j.mailbox_account_id, j.type, j.ref_id, j.attempts, j.status
    ), dead AS (
        INSERT INTO job_dead_letters (id, organization_id, job_id, mailbox_account_id, type, ref_id, attempts,
                                      error_code, dead_at)
        SELECT uuidv7(), m.organization_id, m.id, m.mailbox_account_id, m.type, m.ref_id, m.attempts,
               'lease_expired', p_now
          FROM moved m WHERE m.status = 'dead'
    )
    SELECT m.id, m.organization_id, m.mailbox_account_id, m.status FROM moved m;
END;
$$;

-- Leases up to `p_limit` due jobs of the given lanes to `p_owner` for `p_lease_seconds`. Order: lane (higher
-- first), then fair share across organizations inside a lane (each organization's oldest job before any
-- organization's second), then due time. A job whose coalescing key is already running is skipped. Each claim
-- counts an attempt and issues a fresh fencing token.
CREATE FUNCTION towhom_jobs_claim(p_owner text, p_lanes smallint[], p_limit integer, p_lease_seconds integer,
                                  p_now timestamptz)
RETURNS TABLE (job_id uuid, organization_id uuid, mailbox_account_id uuid, type text, ref_id uuid,
               cursor_hint_enc bytea, priority smallint, attempts integer, max_attempts integer, lease_token uuid,
               lease_expires_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
BEGIN
    IF p_limit < 1 OR p_limit > 1000 OR p_lease_seconds < 1 OR p_lease_seconds > 86400 THEN
        RAISE EXCEPTION 'invalid claim bounds' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
    WITH candidates AS (
        SELECT j.id, j.organization_id, j.priority, j.next_run_at FROM jobs j
         WHERE j.status IN ('ready', 'retry') AND j.next_run_at <= p_now AND j.priority = ANY (p_lanes)
           AND NOT (j.coalesce_key IS NOT NULL AND EXISTS (
                   SELECT 1 FROM jobs r
                    WHERE r.organization_id = j.organization_id AND r.coalesce_key = j.coalesce_key
                      AND r.status = 'running'))
         ORDER BY j.priority DESC, j.next_run_at, j.id
         LIMIT p_limit * 20
    ), ranked AS (
        SELECT c.id, c.priority, c.next_run_at,
               row_number() OVER (PARTITION BY c.priority, c.organization_id ORDER BY c.next_run_at, c.id) AS rn
          FROM candidates c
    ), picked AS (
        SELECT j.id FROM jobs j JOIN ranked r ON r.id = j.id
         WHERE j.status IN ('ready', 'retry') AND j.next_run_at <= p_now
         ORDER BY r.priority DESC, r.rn, r.next_run_at, j.id
         LIMIT p_limit
         FOR UPDATE OF j SKIP LOCKED
    )
    UPDATE jobs j SET
        status = 'running',
        attempts = j.attempts + 1,
        lease_owner = p_owner,
        lease_token = uuidv7(),
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds)
      FROM picked p WHERE j.id = p.id
    RETURNING j.id, j.organization_id, j.mailbox_account_id, j.type, j.ref_id, j.cursor_hint_enc, j.priority,
              j.attempts, j.max_attempts, j.lease_token, j.lease_expires_at;
END;
$$;

-- Extends a held lease. False when the token no longer holds the job.
CREATE FUNCTION towhom_jobs_heartbeat(p_job uuid, p_token uuid, p_lease_seconds integer, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    IF p_lease_seconds < 1 OR p_lease_seconds > 86400 THEN
        RAISE EXCEPTION 'invalid lease' USING ERRCODE = '22023';
    END IF;
    UPDATE jobs SET lease_expires_at = p_now + make_interval(secs => p_lease_seconds)
     WHERE id = p_job AND status = 'running' AND lease_token = p_token;
    RETURN FOUND;
END;
$$;

-- Acks a held job as done. False (nothing changed) when the token no longer holds it: stale worker.
CREATE FUNCTION towhom_jobs_complete(p_job uuid, p_token uuid, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    UPDATE jobs SET status = 'done', lease_owner = NULL, lease_expires_at = NULL, lease_token = NULL,
                    error_code = NULL, finished_at = p_now
     WHERE id = p_job AND status = 'running' AND lease_token = p_token;
    RETURN FOUND;
END;
$$;

-- Records a failure of a held job. `p_retry_at` NULL = permanent. Outcomes: 'retry' (due again at `p_retry_at`),
-- 'dead' (permanent or attempts used up: dead letter written), 'stale' (the token no longer holds the job).
CREATE FUNCTION towhom_jobs_fail(p_job uuid, p_token uuid, p_error_code text, p_retry_at timestamptz,
                                 p_now timestamptz)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    j jobs%ROWTYPE;
BEGIN
    SELECT * INTO j FROM jobs WHERE id = p_job AND status = 'running' AND lease_token = p_token FOR UPDATE;
    IF NOT FOUND THEN
        RETURN 'stale';
    END IF;
    IF p_retry_at IS NOT NULL AND j.attempts < j.max_attempts THEN
        UPDATE jobs SET status = 'retry', lease_owner = NULL, lease_expires_at = NULL, lease_token = NULL,
                        error_code = p_error_code, next_run_at = greatest(p_retry_at, p_now)
         WHERE id = j.id;
        RETURN 'retry';
    END IF;
    UPDATE jobs SET status = 'dead', lease_owner = NULL, lease_expires_at = NULL, lease_token = NULL,
                    error_code = p_error_code, finished_at = p_now
     WHERE id = j.id;
    INSERT INTO job_dead_letters (id, organization_id, job_id, mailbox_account_id, type, ref_id, attempts,
                                  error_code, dead_at)
    VALUES (uuidv7(), j.organization_id, j.id, j.mailbox_account_id, j.type, j.ref_id, j.attempts,
            p_error_code, p_now);
    RETURN 'dead';
END;
$$;

DO $$
DECLARE
    f text;
BEGIN
    FOREACH f IN ARRAY ARRAY['towhom_jobs_reap(timestamptz)',
                             'towhom_jobs_claim(text, smallint[], integer, integer, timestamptz)',
                             'towhom_jobs_heartbeat(uuid, uuid, integer, timestamptz)',
                             'towhom_jobs_complete(uuid, uuid, timestamptz)',
                             'towhom_jobs_fail(uuid, uuid, text, timestamptz, timestamptz)']
    LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO towhom_job_scheduler', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO towhom_app', f);
    END LOOP;
END;
$$;
