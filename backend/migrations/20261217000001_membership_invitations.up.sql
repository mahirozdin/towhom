-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.01 — membership invitations (owner decision KR40, ADR-0026; I-09).
--   * memberships.invited_by_membership_id: the admin who invited the member (composite, tenant-inclusive foreign
--     key; NULL for memberships created before this migration and for owners of new organizations);
--   * towhom_user_invitations(): the pending (`invited`) memberships of the request's user (`towhom.user_id`)
--     across organizations, so the invitee can see and accept an invitation of an organization it is not an active
--     member of yet. Memberships are tenant-isolated by RLS, so like towhom_user_organizations() it is a SECURITY
--     DEFINER function owned by the NOLOGIN role `towhom_directory` and returns only the calling user's own rows.
--     Accepting itself runs in a transaction scoped to the inviting organization (RLS active).
ALTER TABLE memberships
    ADD COLUMN invited_by_membership_id uuid,
    ADD CONSTRAINT memberships_invited_by_fkey FOREIGN KEY (organization_id, invited_by_membership_id)
        REFERENCES memberships (organization_id, id);

-- Newest invitation first.
CREATE FUNCTION towhom_user_invitations()
RETURNS TABLE (membership_id uuid, organization_id uuid, name text, role text, invited_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT m.id, o.id, o.name, m.role, m.created_at
      FROM memberships m
      JOIN organizations o ON o.id = m.organization_id
      JOIN users u ON u.id = m.user_id
     WHERE m.user_id = towhom_current_user_id()
       AND m.status = 'invited' AND m.deleted_at IS NULL
       AND o.deleted_at IS NULL AND o.status = 'active'
       AND u.status = 'active' AND u.deleted_at IS NULL
     ORDER BY m.created_at DESC, m.id
$$;
ALTER FUNCTION towhom_user_invitations() OWNER TO towhom_directory;
REVOKE ALL ON FUNCTION towhom_user_invitations() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_user_invitations() TO towhom_app;
