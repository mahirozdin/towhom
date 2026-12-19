-- SPDX-License-Identifier: AGPL-3.0-only
-- P17.15 — queue depth and age for the worker's metrics (docs/operations/observability.md#metrics; blueprint §18.3
-- "queue age/depth"; ADR-0007; I-09).
--   * towhom_queue_stats: crosses tenants like the job claim (SECURITY DEFINER, owned by `towhom_job_scheduler`) but
--     answers aggregates only: per job type, the number of due jobs (`ready`/`retry`, `next_run_at <= p_now`) and the
--     age in whole seconds of the oldest of them. No organization, account, job or reference ID leaves it.
--     `towhom_app` executes it and still reads only its own tenant's jobs directly.
CREATE FUNCTION towhom_queue_stats(p_now timestamptz)
RETURNS TABLE (queue text, depth bigint, oldest_age_s bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT j.type,
           count(*),
           greatest(0, floor(extract(epoch FROM (p_now - min(j.next_run_at)))))::bigint
      FROM jobs j
     WHERE j.status IN ('ready', 'retry') AND j.next_run_at <= p_now
     GROUP BY j.type
     ORDER BY j.type
     LIMIT 1000;
$$;
ALTER FUNCTION towhom_queue_stats(timestamptz) OWNER TO towhom_job_scheduler;
REVOKE ALL ON FUNCTION towhom_queue_stats(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_queue_stats(timestamptz) TO towhom_app;
