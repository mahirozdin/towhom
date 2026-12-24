-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.02 (ADR-0029) — a session the user ended differs from an expired one. towhom_auth_rotate_refresh gets one more
-- outcome, 'revoked': the session was ended by the user (revoke_reason 'sign_out', 'session', 'device' or
-- 'all_sessions') and the caller presents its newest refresh token (not rotated yet), or retries the rotation of the
-- last one with the same key within the retry window (300 s, unchanged) before any pair of that rotation was used.
-- It wins over expiry, so a device that comes back late still learns that it must wipe. Whoever presents any other
-- token learns nothing: reuse ('refresh_reuse', 'code_reuse'), an old rotated or superseded token, an unknown token and
-- plain expiry keep their outcome. Signature, lock order (session, then token), owner and grants are unchanged; a
-- backend from before this migration reads the new outcome as a plain refusal.

CREATE OR REPLACE FUNCTION towhom_auth_rotate_refresh(p_refresh_hash bytea, p_token_id uuid, p_new_access_hash bytea,
                                           p_access_expires_at timestamptz, p_new_refresh_hash bytea,
                                           p_refresh_expires_at timestamptz, p_at timestamptz, p_key_hash bytea)
RETURNS TABLE (outcome text, session_id uuid, user_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE
    t auth_tokens%ROWTYPE;
    sid uuid;
    s auth_sessions%ROWTYPE;
    active boolean;
BEGIN
    -- Lock order: the session first, then the token row (as every other path).
    SELECT x.session_id INTO sid FROM auth_tokens x WHERE x.refresh_hash = p_refresh_hash;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid;
        RETURN;
    END IF;
    SELECT * INTO s FROM auth_sessions WHERE id = sid FOR UPDATE;
    SELECT * INTO t FROM auth_tokens WHERE refresh_hash = p_refresh_hash FOR UPDATE;
    SELECT u.status = 'active' AND u.deleted_at IS NULL INTO active FROM users u WHERE u.id = s.user_id;
    IF s.revoked_at IS NOT NULL AND s.revoke_reason IN ('sign_out', 'session', 'device', 'all_sessions')
       AND (t.rotated_at IS NULL
            OR (t.superseded_at IS NULL AND p_key_hash IS NOT NULL AND t.rotation_key_hash = p_key_hash
                AND p_at - t.rotated_at <= interval '300 seconds'
                AND NOT EXISTS (SELECT 1 FROM auth_tokens x WHERE x.parent_id = t.id AND x.rotated_at IS NOT NULL)))
    THEN
        -- The user ended this session and the caller is the device it lived on. Nothing is written.
        RETURN QUERY SELECT 'revoked'::text, s.id, s.user_id;
        RETURN;
    END IF;
    IF t.superseded_at IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at > p_at AND coalesce(active, false)
       AND (t.superseded_use_at IS NULL
            OR (p_key_hash IS NOT NULL AND t.rotation_key_hash = p_key_hash
                AND p_at - t.superseded_use_at <= interval '300 seconds'))
    THEN
        -- A sibling's first use ended this pair, which was never used itself: both retry answers may have reached
        -- the client, so its first presentation (or a same-key retry of that request) is refused, session kept.
        UPDATE auth_tokens SET superseded_use_at = coalesce(superseded_use_at, p_at),
                               rotation_key_hash = coalesce(rotation_key_hash, p_key_hash)
         WHERE id = t.id;
        RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::uuid;
        RETURN;
    END IF;
    IF t.rotated_at IS NOT NULL THEN
        IF t.superseded_at IS NULL AND p_key_hash IS NOT NULL AND t.rotation_key_hash = p_key_hash
           AND p_at - t.rotated_at <= interval '300 seconds'
           AND s.revoked_at IS NULL AND s.expires_at > p_at AND coalesce(active, false)
        THEN
            IF EXISTS (SELECT 1 FROM auth_tokens x WHERE x.parent_id = t.id AND x.rotated_at IS NOT NULL) THEN
                -- The client already refreshed with a pair this rotation issued: a late duplicate, refused
                -- without revoking the session.
                RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::uuid;
                RETURN;
            END IF;
            -- A sibling of the pair(s) earlier answers carried; those stay valid until one pair is used.
            INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash,
                                     refresh_expires_at, created_at, parent_id)
            VALUES (p_token_id, s.id, s.user_id, p_new_access_hash, least(p_access_expires_at, s.expires_at),
                    p_new_refresh_hash, least(p_refresh_expires_at, s.expires_at), p_at, t.id);
            UPDATE auth_sessions SET last_used_at = p_at WHERE id = s.id;
            RETURN QUERY SELECT 'rotated'::text, s.id, s.user_id;
            RETURN;
        END IF;
        UPDATE auth_sessions SET revoked_at = p_at, revoke_reason = 'refresh_reuse'
         WHERE id = s.id AND revoked_at IS NULL;
        RETURN QUERY SELECT 'reused'::text, s.id, s.user_id;
        RETURN;
    END IF;
    IF s.revoked_at IS NOT NULL OR s.expires_at <= p_at OR t.refresh_expires_at <= p_at OR NOT coalesce(active, false)
    THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid;
        RETURN;
    END IF;
    UPDATE auth_tokens SET rotated_at = p_at, rotation_key_hash = p_key_hash WHERE id = t.id;
    -- The first use of a pair ends its retry siblings (the only other live pairs of a session).
    UPDATE auth_tokens SET rotated_at = p_at, superseded_at = p_at
     WHERE session_id = s.id AND rotated_at IS NULL AND id <> t.id;
    INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash,
                             refresh_expires_at, created_at, parent_id)
    VALUES (p_token_id, s.id, s.user_id, p_new_access_hash, least(p_access_expires_at, s.expires_at),
            p_new_refresh_hash, least(p_refresh_expires_at, s.expires_at), p_at, t.id);
    UPDATE auth_sessions SET last_used_at = p_at WHERE id = s.id;
    RETURN QUERY SELECT 'rotated'::text, s.id, s.user_id;
END;
$$;

DO $$
DECLARE
    f text := 'towhom_auth_rotate_refresh(bytea, uuid, bytea, timestamptz, bytea, timestamptz, timestamptz, bytea)';
BEGIN
    EXECUTE format('ALTER FUNCTION %s OWNER TO towhom_auth_resolver', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO towhom_app', f);
END;
$$;
