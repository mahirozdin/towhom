-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.15 — audit writer and audited least-privilege operator access (blueprint §9.3, §14.3; ADR-0010; I-06, I-09).
--   * audit_events holds codes and references only: `action` is a lowercase code, `target_ref` is `<kind>:<uuid>`,
--     `request_id` is a token without spaces. No column can carry a subject, address, body or prompt (I-06); the
--     table stays append-only (trigger `towhom_append_only` + SELECT, INSERT for `towhom_app`).
--   * Operator (support) access: the NOLOGIN role `towhom_operator` is the only grantee of the support function;
--     support tooling logs in with a role that is a member of it. It holds no table privilege at all. The function
--     `towhom_operator_account_health` is SECURITY DEFINER, owned by the NOLOGIN role `towhom_operator_access`
--     (SELECT-only policies on the metadata it reads, INSERT-only on audit_events), and returns account health
--     metadata only: never the address, capabilities, cursors, credentials or any message metadata. Every call
--     writes an audit event into the organization's trail in the same transaction (actor `user` = the operator's
--     ToWhom user, action `operator.account_health`, the support ticket as `request_id`); an operator that is not
--     an active user is refused and the refusal is audited (`denied`) too. `towhom_app` cannot call it.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_operator') THEN
        CREATE ROLE towhom_operator NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_operator_access') THEN
        CREATE ROLE towhom_operator_access NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
END;
$$;

-- ---------------------------------------------------------------- audit_events: codes and references only

ALTER TABLE audit_events
    ADD CONSTRAINT audit_events_action_format_check CHECK (action ~ '^[a-z][a-z0-9_.-]{0,127}$'),
    ADD CONSTRAINT audit_events_target_ref_format_check CHECK (
        target_ref ~ '^[a-z][a-z0-9_]{0,63}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    ADD CONSTRAINT audit_events_request_id_format_check CHECK (request_id ~ '^[A-Za-z0-9._:-]{1,128}$');

-- ---------------------------------------------------------------- operator access

CREATE POLICY operator_access ON organizations FOR SELECT TO towhom_operator_access USING (true);
CREATE POLICY operator_access ON users FOR SELECT TO towhom_operator_access USING (true);
CREATE POLICY operator_access ON mailbox_accounts FOR SELECT TO towhom_operator_access USING (true);
CREATE POLICY operator_access ON sync_states FOR SELECT TO towhom_operator_access USING (true);
CREATE POLICY operator_access ON job_dead_letters FOR SELECT TO towhom_operator_access USING (true);
CREATE POLICY operator_access ON audit_events FOR INSERT TO towhom_operator_access WITH CHECK (true);
GRANT USAGE ON SCHEMA public TO towhom_operator_access;
-- Column grants: the function cannot read an address, capability set, cursor or anything else by mistake.
GRANT SELECT (id, deleted_at) ON organizations TO towhom_operator_access;
GRANT SELECT (id, status, deleted_at) ON users TO towhom_operator_access;
GRANT SELECT (id, organization_id, provider_preset, protocol, connection_state, disabled_at)
    ON mailbox_accounts TO towhom_operator_access;
GRANT SELECT (organization_id, mailbox_account_id, last_ok_at) ON sync_states TO towhom_operator_access;
GRANT SELECT (organization_id, mailbox_account_id) ON job_dead_letters TO towhom_operator_access;
GRANT INSERT ON audit_events TO towhom_operator_access;

-- One row per mailbox account of the organization (`allowed` = true), or exactly one row with `allowed` = false
-- and NULLs when the operator is not an active user. Unknown organization or a malformed ticket → error, nothing
-- returned and nothing written.
CREATE FUNCTION towhom_operator_account_health(p_operator uuid, p_organization uuid, p_ticket text,
                                               p_now timestamptz)
RETURNS TABLE (allowed boolean, mailbox_account_id uuid, provider_preset text, protocol text,
               connection_state text, disabled_at timestamptz, last_ok_at timestamptz, dead_letters bigint)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE
    v_ok boolean;
BEGIN
    IF p_operator IS NULL OR p_ticket IS NULL OR p_now IS NULL THEN
        RAISE EXCEPTION 'operator, ticket and time are required' USING ERRCODE = 'null_value_not_allowed';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = p_organization) THEN
        RAISE EXCEPTION 'unknown organization' USING ERRCODE = 'no_data_found';
    END IF;
    v_ok := EXISTS (SELECT 1 FROM users u
                     WHERE u.id = p_operator AND u.status = 'active' AND u.deleted_at IS NULL);
    INSERT INTO audit_events (id, organization_id, actor_type, actor_id, action, target_ref, outcome, request_id, at)
    VALUES (uuidv7(), p_organization, 'user', p_operator, 'operator.account_health',
            'organization:' || p_organization::text, CASE WHEN v_ok THEN 'allowed' ELSE 'denied' END, p_ticket,
            p_now);
    IF NOT v_ok THEN
        RETURN QUERY SELECT false, NULL::uuid, NULL::text, NULL::text, NULL::text, NULL::timestamptz,
                            NULL::timestamptz, NULL::bigint;
        RETURN;
    END IF;
    RETURN QUERY
    SELECT true, a.id, a.provider_preset, a.protocol, a.connection_state, a.disabled_at,
           (SELECT max(s.last_ok_at) FROM sync_states s
             WHERE s.organization_id = a.organization_id AND s.mailbox_account_id = a.id),
           (SELECT count(*) FROM job_dead_letters d
             WHERE d.organization_id = a.organization_id AND d.mailbox_account_id = a.id)
      FROM mailbox_accounts a
     WHERE a.organization_id = p_organization
     ORDER BY a.id;
END;
$$;
ALTER FUNCTION towhom_operator_account_health(uuid, uuid, text, timestamptz) OWNER TO towhom_operator_access;
REVOKE ALL ON FUNCTION towhom_operator_account_health(uuid, uuid, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_operator_account_health(uuid, uuid, text, timestamptz) TO towhom_operator;
