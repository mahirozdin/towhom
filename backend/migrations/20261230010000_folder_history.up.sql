-- SPDX-License-Identifier: AGPL-3.0-only
-- P25.04 — who has folder rows older than the history (ADR-0037 "Undo"; docs/architecture/data-model.md; I-06, I-09).
--   * towhom_folder_history_due: crosses tenants like the job claim (SECURITY DEFINER, owned by
--     `towhom_job_scheduler`) but answers only (organization, user) pairs, at most `p_limit` after the given pair, in
--     order: users with an operation, a request key, a deleted folder or a placement of a deleted message that is older
--     than `p_days`. The service then folds or deletes the rows of one user at a time as `towhom_app` inside that
--     tenant, because the payloads are encrypted per organization. The owner role may read the listed columns only.
--   * Indexes for the age scans.
CREATE INDEX folder_operations_created_idx ON folder_operations (created_at);
CREATE INDEX folder_requests_created_idx ON folder_requests (created_at);
CREATE INDEX user_folders_deleted_idx ON user_folders (deleted_at) WHERE deleted_at IS NOT NULL;

CREATE POLICY job_scheduler ON folder_operations FOR SELECT TO towhom_job_scheduler USING (true);
CREATE POLICY job_scheduler ON folder_requests FOR SELECT TO towhom_job_scheduler USING (true);
CREATE POLICY job_scheduler ON user_folders FOR SELECT TO towhom_job_scheduler USING (true);
CREATE POLICY job_scheduler ON folder_placements FOR SELECT TO towhom_job_scheduler USING (true);
CREATE POLICY job_scheduler ON messages FOR SELECT TO towhom_job_scheduler USING (true);
GRANT SELECT (organization_id, user_id, created_at) ON folder_operations TO towhom_job_scheduler;
GRANT SELECT (organization_id, user_id, created_at) ON folder_requests TO towhom_job_scheduler;
GRANT SELECT (organization_id, user_id, deleted_at) ON user_folders TO towhom_job_scheduler;
GRANT SELECT (organization_id, user_id, message_id) ON folder_placements TO towhom_job_scheduler;
GRANT SELECT (id, organization_id, deleted_at) ON messages TO towhom_job_scheduler;

CREATE FUNCTION towhom_folder_history_due(p_days integer, p_after_organization uuid, p_after_user uuid, p_limit integer)
RETURNS TABLE (organization_id uuid, user_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE
    before timestamptz;
BEGIN
    IF p_days IS NULL OR p_days < 1 OR p_days > 3650 OR p_limit IS NULL OR p_limit < 1 OR p_limit > 1000
       OR (p_after_organization IS NULL) <> (p_after_user IS NULL) THEN
        RAISE EXCEPTION 'invalid sweep bounds' USING ERRCODE = '22023';
    END IF;
    before := now() - make_interval(days => p_days);
    RETURN QUERY
        SELECT d.organization_id, d.user_id
          FROM (SELECT o.organization_id, o.user_id FROM folder_operations o WHERE o.created_at <= before
                UNION
                SELECT r.organization_id, r.user_id FROM folder_requests r WHERE r.created_at <= before
                UNION
                SELECT f.organization_id, f.user_id FROM user_folders f WHERE f.deleted_at <= before
                UNION
                SELECT p.organization_id, p.user_id FROM folder_placements p
                  JOIN messages m ON m.id = p.message_id AND m.organization_id = p.organization_id
                 WHERE m.deleted_at <= before) d
         WHERE p_after_user IS NULL OR (d.organization_id, d.user_id) > (p_after_organization, p_after_user)
         ORDER BY d.organization_id, d.user_id
         LIMIT p_limit;
END;
$$;
ALTER FUNCTION towhom_folder_history_due(integer, uuid, uuid, integer) OWNER TO towhom_job_scheduler;
REVOKE ALL ON FUNCTION towhom_folder_history_due(integer, uuid, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_folder_history_due(integer, uuid, uuid, integer) TO towhom_app;
