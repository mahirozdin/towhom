-- SPDX-License-Identifier: AGPL-3.0-only
-- P17.03 — the account erase runner (ADR-0015 deletion within 30 days, owner decision KR44; I-06, I-09, I-10).
-- A user's erase crosses organizations, so its cross-tenant steps are SECURITY DEFINER functions owned by the
-- NOLOGIN role `towhom_eraser` (policies `eraser`); `towhom_app` executes them and is not a member of that role.
-- Everything inside one organization runs in the service's normal tenant transaction (RLS active).
--   * towhom_deletion_claim(limit): claims up to `limit` (1–1000) open user deletion requests — `requested`, or
--     `running` untouched for 15 minutes (a runner that died) — oldest first, sets them `running` and returns
--     them. Refuses (22023) a NULL or out-of-range limit.
--   * towhom_erase_memberships(): the request's user's (`towhom.user_id`) memberships that are not tombstoned,
--     with the role and the number of other members that still hold a place there (`invited`, `active` or
--     `suspended`, not tombstoned). The deletion request uses it for KR44 (an owner with other members is
--     refused) and the runner to decide per organization: erase it whole (nobody else: a personal organization
--     always, one code path, I-09) or remove only the membership. Only the caller's own rows, like
--     towhom_user_organizations().
--   * towhom_erase_finish(user): the last step, once no membership of the user is live any more (22023
--     otherwise, and without a running request): deletes the user's consent records (append-only for everybody
--     else), tombstones the user with its OIDC identity replaced (the same identity signs up as a new user
--     later) and completes every open request of the user. Returns the number of consent records deleted.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_eraser') THEN
        CREATE ROLE towhom_eraser NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
END;
$$;
GRANT USAGE ON SCHEMA public TO towhom_eraser;

CREATE POLICY eraser ON deletion_jobs TO towhom_eraser USING (true) WITH CHECK (true);
GRANT SELECT, UPDATE ON deletion_jobs TO towhom_eraser;
CREATE POLICY eraser ON memberships FOR SELECT TO towhom_eraser USING (true);
CREATE POLICY eraser ON organizations FOR SELECT TO towhom_eraser USING (true);
GRANT SELECT ON memberships, organizations TO towhom_eraser;
CREATE POLICY eraser ON consent_records TO towhom_eraser USING (true);
GRANT SELECT, DELETE ON consent_records TO towhom_eraser;
CREATE POLICY eraser ON users TO towhom_eraser USING (true) WITH CHECK (true);
GRANT SELECT, UPDATE ON users TO towhom_eraser;

CREATE INDEX deletion_jobs_target_idx ON deletion_jobs (target_kind, target_id) WHERE state IN ('requested', 'running');

CREATE FUNCTION towhom_deletion_claim(p_limit integer)
RETURNS TABLE (deletion_id uuid, organization_id uuid, user_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN
        RAISE EXCEPTION 'invalid claim limit' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
    WITH picked AS (
        SELECT d.id FROM deletion_jobs d
         WHERE d.target_kind = 'user'
           AND (d.state = 'requested' OR (d.state = 'running' AND d.updated_at < now() - interval '15 minutes'))
         ORDER BY d.requested_at, d.id
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    )
    UPDATE deletion_jobs d SET state = 'running'
      FROM picked p WHERE d.id = p.id
    RETURNING d.id, d.organization_id, d.target_id;
END;
$$;
ALTER FUNCTION towhom_deletion_claim(integer) OWNER TO towhom_eraser;
REVOKE ALL ON FUNCTION towhom_deletion_claim(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_deletion_claim(integer) TO towhom_app;

CREATE FUNCTION towhom_erase_memberships()
RETURNS TABLE (organization_id uuid, membership_id uuid, role text, others bigint)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT o.id, m.id, m.role,
           (SELECT count(*) FROM memberships x
             WHERE x.organization_id = m.organization_id AND x.user_id <> m.user_id
               AND x.status IN ('invited', 'active', 'suspended') AND x.deleted_at IS NULL)
      FROM memberships m
      JOIN organizations o ON o.id = m.organization_id
     WHERE m.user_id = towhom_current_user_id() AND m.deleted_at IS NULL
     ORDER BY o.id
$$;
ALTER FUNCTION towhom_erase_memberships() OWNER TO towhom_eraser;
REVOKE ALL ON FUNCTION towhom_erase_memberships() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_erase_memberships() TO towhom_app;

CREATE FUNCTION towhom_erase_finish(p_user uuid)
RETURNS bigint
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    n_consents bigint;
BEGIN
    IF p_user IS NULL
       OR NOT EXISTS (SELECT 1 FROM deletion_jobs d
                       WHERE d.target_kind = 'user' AND d.target_id = p_user AND d.state = 'running')
       OR EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = p_user AND m.deleted_at IS NULL) THEN
        RAISE EXCEPTION 'erase incomplete' USING ERRCODE = '22023';
    END IF;
    DELETE FROM consent_records WHERE user_id = p_user;
    GET DIAGNOSTICS n_consents = ROW_COUNT;
    UPDATE users
       SET status = 'deleting', deleted_at = now(),
           identity_issuer = 'urn:towhom:erased', identity_subject = id::text
     WHERE id = p_user AND deleted_at IS NULL;
    UPDATE deletion_jobs SET state = 'completed', completed_at = now()
     WHERE target_kind = 'user' AND target_id = p_user AND state IN ('requested', 'running');
    RETURN n_consents;
END;
$$;
ALTER FUNCTION towhom_erase_finish(uuid) OWNER TO towhom_eraser;
REVOKE ALL ON FUNCTION towhom_erase_finish(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_erase_finish(uuid) TO towhom_app;
