-- SPDX-License-Identifier: AGPL-3.0-only
-- P6 review r1 — reverse of 20261209000014_token_retry.up.sql: the resolver functions without the retry and the
-- columns that recorded it (a later reuse of a retried token is then plain reuse again).

DROP FUNCTION towhom_auth_rotate_refresh(bytea, uuid, bytea, timestamptz, bytea, timestamptz, timestamptz, bytea);
DROP FUNCTION towhom_auth_redeem_code(bytea, text, text, uuid, timestamptz, bytea);
DROP INDEX auth_tokens_parent_idx;
ALTER TABLE auth_tokens DROP COLUMN superseded_use_at, DROP COLUMN superseded_at, DROP COLUMN rotation_key_hash,
    DROP COLUMN parent_id;
ALTER TABLE auth_codes DROP COLUMN redeem_key_hash;

-- Redeems a one-time code. Outcomes: 'ok' (code burned, `p_session_id` linked; the caller creates that session in
-- the same transaction), 'invalid' (unknown or burned code), 'reused' (already redeemed: the session it created is revoked),
-- 'expired' / 'mismatch' (wrong redirect URI or PKCE challenge): the code is burned either way.
CREATE FUNCTION towhom_auth_redeem_code(p_code_hash bytea, p_redirect_uri text, p_challenge text,
                                        p_session_id uuid, p_at timestamptz)
RETURNS TABLE (outcome text, user_id uuid, device_id text, platform text, authenticated_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE
    c auth_codes%ROWTYPE;
BEGIN
    SELECT * INTO c FROM auth_codes WHERE code_hash = p_code_hash FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;
    IF c.redeemed_at IS NOT NULL AND c.session_id IS NULL THEN
        -- Burned by a failed redemption: stays dead.
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;
    IF c.redeemed_at IS NOT NULL THEN
        UPDATE auth_sessions SET revoked_at = p_at, revoke_reason = 'code_reuse'
         WHERE id = c.session_id AND revoked_at IS NULL;
        RETURN QUERY SELECT 'reused'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;
    IF c.expires_at <= p_at THEN
        UPDATE auth_codes SET redeemed_at = p_at WHERE id = c.id;
        RETURN QUERY SELECT 'expired'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;
    IF c.redirect_uri <> p_redirect_uri OR c.code_challenge <> p_challenge THEN
        UPDATE auth_codes SET redeemed_at = p_at WHERE id = c.id;
        RETURN QUERY SELECT 'mismatch'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz;
        RETURN;
    END IF;
    UPDATE auth_codes SET redeemed_at = p_at, session_id = p_session_id WHERE id = c.id;
    RETURN QUERY SELECT 'ok'::text, c.user_id, c.device_id, c.platform, c.authenticated_at;
END;
$$;

-- Rotates a refresh token: the presented pair dies and a new pair is issued (refresh expiry capped by the
-- session's). Outcomes: 'rotated', 'invalid' (unknown, expired, revoked session, inactive user), 'reused' (an
-- already-rotated refresh token: the whole session is revoked). The row lock serializes concurrent rotations.
CREATE FUNCTION towhom_auth_rotate_refresh(p_refresh_hash bytea, p_token_id uuid, p_new_access_hash bytea,
                                           p_access_expires_at timestamptz, p_new_refresh_hash bytea,
                                           p_refresh_expires_at timestamptz, p_at timestamptz)
RETURNS TABLE (outcome text, session_id uuid, user_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE
    t auth_tokens%ROWTYPE;
    s auth_sessions%ROWTYPE;
    active boolean;
BEGIN
    SELECT * INTO t FROM auth_tokens WHERE refresh_hash = p_refresh_hash FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid;
        RETURN;
    END IF;
    SELECT * INTO s FROM auth_sessions WHERE id = t.session_id FOR UPDATE;
    IF t.rotated_at IS NOT NULL THEN
        UPDATE auth_sessions SET revoked_at = p_at, revoke_reason = 'refresh_reuse'
         WHERE id = s.id AND revoked_at IS NULL;
        RETURN QUERY SELECT 'reused'::text, s.id, s.user_id;
        RETURN;
    END IF;
    SELECT u.status = 'active' AND u.deleted_at IS NULL INTO active FROM users u WHERE u.id = s.user_id;
    IF s.revoked_at IS NOT NULL OR s.expires_at <= p_at OR t.refresh_expires_at <= p_at OR NOT coalesce(active, false)
    THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid;
        RETURN;
    END IF;
    UPDATE auth_tokens SET rotated_at = p_at WHERE id = t.id;
    INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash,
                             refresh_expires_at, created_at)
    VALUES (p_token_id, s.id, s.user_id, p_new_access_hash, least(p_access_expires_at, s.expires_at),
            p_new_refresh_hash, least(p_refresh_expires_at, s.expires_at), p_at);
    UPDATE auth_sessions SET last_used_at = p_at WHERE id = s.id;
    RETURN QUERY SELECT 'rotated'::text, s.id, s.user_id;
END;
$$;

DO $$
DECLARE
    f text;
BEGIN
    FOREACH f IN ARRAY ARRAY['towhom_auth_redeem_code(bytea, text, text, uuid, timestamptz)',
                             'towhom_auth_rotate_refresh(bytea, uuid, bytea, timestamptz, bytea, timestamptz, timestamptz)']
    LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO towhom_auth_resolver', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO towhom_app', f);
    END LOOP;
END;
$$;
