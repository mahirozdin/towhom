-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.22 — webhook outbox retention (docs/api/webhooks.md#retention; data-model retention defaults: event replay
-- 7–30 days; ADR-0007, ADR-0015; I-06, I-09).
--   * towhom_webhook_prune: crosses tenants like the delivery claim (SECURITY DEFINER, owned by
--     `towhom_job_scheduler`): deletes up to `p_limit` finished deliveries (`delivered`, `dead`, `skipped`) created
--     before `p_before`, then up to `p_limit` events created before it that no delivery points at any more. An
--     event with an unfinished delivery (`pending`, `failed`, `delivering`) stays with it. Returns the counts.
--     Refuses (22023) a NULL or out-of-range limit and a NULL cutoff or one inside the 30-day replay window.
--     `towhom_app` executes it and still holds no `DELETE` on either table.
--   * Indexes for the age scans and the delivery-per-event lookup.
CREATE POLICY job_scheduler ON webhook_events TO towhom_job_scheduler USING (true) WITH CHECK (true);
GRANT SELECT, DELETE ON webhook_events TO towhom_job_scheduler;
GRANT DELETE ON webhook_deliveries TO towhom_job_scheduler;

CREATE INDEX webhook_events_created_idx ON webhook_events (created_at);
CREATE INDEX webhook_deliveries_event_idx ON webhook_deliveries (event_id);
CREATE INDEX webhook_deliveries_finished_idx ON webhook_deliveries (created_at)
    WHERE status IN ('delivered', 'dead', 'skipped');

CREATE FUNCTION towhom_webhook_prune(p_before timestamptz, p_limit integer)
RETURNS TABLE (events bigint, deliveries bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    n_events bigint;
    n_deliveries bigint;
BEGIN
    -- The function crosses tenants for a role that holds no DELETE itself, so it enforces its own bounds: a cutoff
    -- at or before the start of the 30-day replay window (never inside it, never in the future) and a batch size of
    -- 1–100000; NULL fails both checks.
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100000
       OR p_before IS NULL OR p_before > now() - interval '30 days' THEN
        RAISE EXCEPTION 'invalid prune bounds' USING ERRCODE = '22023';
    END IF;
    WITH picked AS (
        SELECT d.id FROM webhook_deliveries d
         WHERE d.status IN ('delivered', 'dead', 'skipped') AND d.created_at < p_before
         ORDER BY d.created_at, d.id
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    )
    DELETE FROM webhook_deliveries d USING picked p WHERE d.id = p.id;
    GET DIAGNOSTICS n_deliveries = ROW_COUNT;
    WITH picked AS (
        SELECT e.id FROM webhook_events e
         WHERE e.created_at < p_before
           AND NOT EXISTS (SELECT 1 FROM webhook_deliveries d WHERE d.event_id = e.id)
         ORDER BY e.created_at, e.id
         LIMIT p_limit
    )
    DELETE FROM webhook_events e USING picked p WHERE e.id = p.id;
    GET DIAGNOSTICS n_events = ROW_COUNT;
    RETURN QUERY SELECT n_events, n_deliveries;
END;
$$;
ALTER FUNCTION towhom_webhook_prune(timestamptz, integer) OWNER TO towhom_job_scheduler;
REVOKE ALL ON FUNCTION towhom_webhook_prune(timestamptz, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_webhook_prune(timestamptz, integer) TO towhom_app;
