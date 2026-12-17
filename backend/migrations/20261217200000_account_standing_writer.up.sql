-- SPDX-License-Identifier: AGPL-3.0-only
-- P15.10 — the writer of `account_standing` (blueprint §14.1 verified account and risk checks, §9.3 / §14.3 audited
-- least-privilege operator access; docs/product/commercial-model.md#free-tier-abuse-controls).
--   * `towhom_operator_set_account_standing(operator, user, change, ticket, now)` is the only writer: `verify` sets
--     `verified_at` (keeps the first time), `unverify` clears it, `hold` sets `risk_hold_at` (keeps the first
--     time), `release` clears it. It is SECURITY DEFINER, owned by the NOLOGIN role `towhom_operator_access`, and
--     only `towhom_operator` may execute it (like `towhom_operator_account_health`, P5.15); `towhom_app` cannot, so
--     a user still cannot verify itself or lift its own hold.
--   * Every call writes an audit event into the target user's personal organization (actor `user` = the operator,
--     action `operator.account_verify` / `operator.account_unverify` / `operator.risk_hold` /
--     `operator.risk_release`, target `user:<id>`, the support ticket as `request_id`): `allowed`, or `denied` with
--     nothing changed when the operator is not an active user or targets its own account. An unknown or deleted
--     user, a user without a personal organization, an unknown change or a malformed ticket is an error and
--     nothing is written.
--   * The function returns the standing only (allowed, verified_at, risk_hold_at): no identity, address or content.

CREATE POLICY operator_access ON account_standing FOR ALL TO towhom_operator_access USING (true) WITH CHECK (true);
CREATE POLICY operator_access ON memberships FOR SELECT TO towhom_operator_access USING (true);
GRANT SELECT, INSERT, UPDATE ON account_standing TO towhom_operator_access;
GRANT SELECT (organization_id, user_id) ON memberships TO towhom_operator_access;
GRANT SELECT (kind) ON organizations TO towhom_operator_access;

CREATE FUNCTION towhom_operator_set_account_standing(p_operator uuid, p_user uuid, p_change text, p_ticket text,
                                                     p_now timestamptz)
RETURNS TABLE (allowed boolean, verified_at timestamptz, risk_hold_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE
    v_action   text;
    v_org      uuid;
    v_ok       boolean;
    v_verified timestamptz;
    v_hold     timestamptz;
BEGIN
    IF p_operator IS NULL OR p_user IS NULL OR p_change IS NULL OR p_ticket IS NULL OR p_now IS NULL THEN
        RAISE EXCEPTION 'operator, user, change, ticket and time are required'
            USING ERRCODE = 'null_value_not_allowed';
    END IF;
    v_action := CASE p_change
        WHEN 'verify' THEN 'operator.account_verify'
        WHEN 'unverify' THEN 'operator.account_unverify'
        WHEN 'hold' THEN 'operator.risk_hold'
        WHEN 'release' THEN 'operator.risk_release'
    END;
    IF v_action IS NULL THEN
        RAISE EXCEPTION 'unknown standing change' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    SELECT m.organization_id INTO v_org
      FROM memberships m
      JOIN organizations o ON o.id = m.organization_id
      JOIN users u ON u.id = m.user_id
     WHERE m.user_id = p_user AND o.kind = 'personal' AND o.deleted_at IS NULL AND u.deleted_at IS NULL
     ORDER BY m.organization_id
     LIMIT 1;
    IF v_org IS NULL THEN
        RAISE EXCEPTION 'unknown user' USING ERRCODE = 'no_data_found';
    END IF;
    v_ok := p_operator <> p_user
            AND EXISTS (SELECT 1 FROM users u
                         WHERE u.id = p_operator AND u.status = 'active' AND u.deleted_at IS NULL);
    INSERT INTO audit_events (id, organization_id, actor_type, actor_id, action, target_ref, outcome, request_id, at)
    VALUES (uuidv7(), v_org, 'user', p_operator, v_action, 'user:' || p_user::text,
            CASE WHEN v_ok THEN 'allowed' ELSE 'denied' END, p_ticket, p_now);
    IF NOT v_ok THEN
        RETURN QUERY SELECT false, NULL::timestamptz, NULL::timestamptz;
        RETURN;
    END IF;
    INSERT INTO account_standing AS s (user_id, verified_at, risk_hold_at)
    VALUES (p_user, CASE WHEN p_change = 'verify' THEN p_now END, CASE WHEN p_change = 'hold' THEN p_now END)
    ON CONFLICT (user_id) DO UPDATE SET
        verified_at = CASE p_change WHEN 'verify' THEN coalesce(s.verified_at, p_now)
                                    WHEN 'unverify' THEN NULL ELSE s.verified_at END,
        risk_hold_at = CASE p_change WHEN 'hold' THEN coalesce(s.risk_hold_at, p_now)
                                     WHEN 'release' THEN NULL ELSE s.risk_hold_at END
    RETURNING s.verified_at, s.risk_hold_at INTO v_verified, v_hold;
    RETURN QUERY SELECT true, v_verified, v_hold;
END;
$$;
ALTER FUNCTION towhom_operator_set_account_standing(uuid, uuid, text, text, timestamptz)
    OWNER TO towhom_operator_access;
REVOKE ALL ON FUNCTION towhom_operator_set_account_standing(uuid, uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_operator_set_account_standing(uuid, uuid, text, text, timestamptz)
    TO towhom_operator;
