-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.13 — API core (blueprint §8.4, §13.2; ADR-0010, ADR-0011; I-06, I-09).
--   * operation_dedupe records the action of `POST /v1/actions`: kind, message IDs (IDs only, never content,
--     I-06), destination folder, desired flag value and the requesting membership. The worker applies it at the
--     provider from these columns; the idempotency key + payload digest stay the dedupe rule (same key, other
--     digest → 409). Rows written before P5.13 keep NULLs.
--   * towhom_user_organizations(): the active memberships of the request's user (`towhom.user_id`) across
--     organizations, for `GET /v1/me` and the personal-organization default of a request. Memberships are
--     tenant-isolated by RLS, so this is a SECURITY DEFINER function owned by the NOLOGIN role
--     `towhom_directory` (SELECT-only policies `directory` on organizations, memberships and users). It returns
--     only the calling user's own memberships; `towhom_app` executes it and is not a member of that role.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_directory') THEN
        CREATE ROLE towhom_directory NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
END;
$$;

-- ---------------------------------------------------------------- recorded actions

ALTER TABLE operation_dedupe
    ADD COLUMN action                     text
        CHECK (action IN ('set_read', 'set_flagged', 'archive', 'move', 'trash')),
    ADD COLUMN message_ids                uuid[],
    ADD COLUMN target_folder_id           uuid,
    ADD COLUMN desired_value              boolean,
    ADD COLUMN requested_by_membership_id uuid,
    ADD CONSTRAINT operation_dedupe_action_shape_check CHECK (
        action IS NULL OR (
            message_ids IS NOT NULL AND cardinality(message_ids) BETWEEN 1 AND 100
            AND requested_by_membership_id IS NOT NULL
            AND ((action IN ('set_read', 'set_flagged')) = (desired_value IS NOT NULL))
            AND ((action = 'move') = (target_folder_id IS NOT NULL)))),
    ADD CONSTRAINT operation_dedupe_requested_by_fkey FOREIGN KEY (organization_id, requested_by_membership_id)
        REFERENCES memberships (organization_id, id),
    ADD CONSTRAINT operation_dedupe_target_folder_fkey
        FOREIGN KEY (organization_id, mailbox_account_id, target_folder_id)
        REFERENCES folders (organization_id, mailbox_account_id, id);

-- ---------------------------------------------------------------- the caller's organizations

CREATE POLICY directory ON organizations FOR SELECT TO towhom_directory USING (true);
CREATE POLICY directory ON memberships FOR SELECT TO towhom_directory USING (true);
CREATE POLICY directory ON users FOR SELECT TO towhom_directory USING (true);
GRANT USAGE ON SCHEMA public TO towhom_directory;
GRANT SELECT ON organizations, memberships, users TO towhom_directory;

-- Personal organization first, then by name.
CREATE FUNCTION towhom_user_organizations()
RETURNS TABLE (organization_id uuid, kind text, name text, role text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT o.id, o.kind, o.name, m.role
      FROM memberships m
      JOIN organizations o ON o.id = m.organization_id
      JOIN users u ON u.id = m.user_id
     WHERE m.user_id = towhom_current_user_id()
       AND m.status = 'active' AND m.deleted_at IS NULL
       AND o.deleted_at IS NULL
       AND u.status = 'active' AND u.deleted_at IS NULL
     ORDER BY o.kind = 'personal' DESC, o.name, o.id
$$;
ALTER FUNCTION towhom_user_organizations() OWNER TO towhom_directory;
REVOKE ALL ON FUNCTION towhom_user_organizations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_user_organizations() TO towhom_app;
