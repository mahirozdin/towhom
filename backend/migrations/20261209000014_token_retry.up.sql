-- SPDX-License-Identifier: AGPL-3.0-only
-- P6 review r1 — a retried token request (same Idempotency-Key, same grant) is a retry, not a reuse
-- (contracts/openapi.yaml `requestToken`, docs/api/rest.md "Product sign-in", threat model "Auth and access").
-- Before, a client that lost the answer to a committed refresh and retried it with the same key presented an
-- already-rotated refresh token: reuse detection revoked the whole session. Now:
--   * auth_tokens.rotation_key_hash: SHA-256 of the Idempotency-Key of the request that rotated this pair;
--     auth_tokens.parent_id: the pair a refresh rotated into this one (NULL for a session's first pair).
--   * auth_codes.redeem_key_hash: SHA-256 of the Idempotency-Key of the redemption.
--   * towhom_auth_rotate_refresh / towhom_auth_redeem_code take the request's key hash. Within
--     RETRY_WINDOW (300 s) of the first answer, the same key on the same grant (for a code: also the same redirect
--     URI and PKCE challenge) is a retry: a fresh sibling pair is issued in the same session. Anything else stays
--     reuse and revokes the session as before. No token, code or key text is stored, only hashes (I-10).
-- P6 review r2:
--   * A retry may be a duplicate of a request whose first answer did arrive, so it never kills the pair an earlier
--     answer carried: the siblings all stay valid until the client uses one of them; the first refresh of any of
--     them kills the others (one live branch per session again). A same-key duplicate that arrives after the
--     client has used a pair (it moved on) is 'stale': refused, the session is not revoked.
--   * One lock order for every path: the session row first, then token rows. A refresh finds its session without
--     a lock and locks session, then token; a redemption retry locks code, then session, and only inserts a token.
--     So a redemption retry and a refresh on one session never deadlock.
-- P6.15:
--   * auth_tokens.superseded_at: when the first use of a sibling ended this unused pair (not a rotation of it);
--     auth_tokens.superseded_use_at: when this superseded pair was presented. Its first presentation (and a retry of
--     that request with the same key within RETRY_WINDOW) is refused as 'stale' without revoking the session: both
--     sibling answers may have reached the client. A further presentation is reuse and revokes the session.

ALTER TABLE auth_tokens
    ADD COLUMN parent_id uuid,
    ADD COLUMN rotation_key_hash bytea CHECK (rotation_key_hash IS NULL OR length(rotation_key_hash) = 32),
    ADD COLUMN superseded_at timestamptz,
    ADD COLUMN superseded_use_at timestamptz,
    ADD CONSTRAINT auth_tokens_superseded_check
        CHECK (superseded_at IS NULL OR rotated_at IS NOT NULL),
    ADD CONSTRAINT auth_tokens_superseded_use_check
        CHECK (superseded_use_at IS NULL OR superseded_at IS NOT NULL);
CREATE INDEX auth_tokens_parent_idx ON auth_tokens (parent_id) WHERE parent_id IS NOT NULL;
ALTER TABLE auth_codes
    ADD COLUMN redeem_key_hash bytea CHECK (redeem_key_hash IS NULL OR length(redeem_key_hash) = 32);

DROP FUNCTION towhom_auth_rotate_refresh(bytea, uuid, bytea, timestamptz, bytea, timestamptz, timestamptz);
DROP FUNCTION towhom_auth_redeem_code(bytea, text, text, uuid, timestamptz);

-- Redeems a one-time code. Outcomes: 'ok' (code burned, `p_session_id` linked; the caller creates that session in
-- the same transaction), 'retry' (the same key retried a redemption within the retry window and no pair of the
-- session was used yet: `session_id` is the existing session and the caller issues a sibling first pair in it;
-- earlier pairs stay valid), 'stale' (such a retry after the client already refreshed: refused, session kept),
-- 'invalid' (unknown or burned code), 'reused' (already redeemed: the session it created is revoked),
-- 'expired' / 'mismatch' (wrong redirect URI or PKCE challenge): the code is burned either way.
CREATE FUNCTION towhom_auth_redeem_code(p_code_hash bytea, p_redirect_uri text, p_challenge text,
                                        p_session_id uuid, p_at timestamptz, p_key_hash bytea)
RETURNS TABLE (outcome text, user_id uuid, device_id text, platform text, authenticated_at timestamptz,
               session_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
DECLARE
    c auth_codes%ROWTYPE;
    s auth_sessions%ROWTYPE;
    active boolean;
BEGIN
    SELECT * INTO c FROM auth_codes WHERE code_hash = p_code_hash FOR UPDATE;
    IF NOT FOUND THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz, NULL::uuid;
        RETURN;
    END IF;
    IF c.redeemed_at IS NOT NULL AND c.session_id IS NULL THEN
        -- Burned by a failed redemption: stays dead.
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz, NULL::uuid;
        RETURN;
    END IF;
    IF c.redeemed_at IS NOT NULL THEN
        SELECT * INTO s FROM auth_sessions WHERE id = c.session_id FOR UPDATE;
        SELECT u.status = 'active' AND u.deleted_at IS NULL INTO active FROM users u WHERE u.id = c.user_id;
        IF p_key_hash IS NOT NULL AND c.redeem_key_hash = p_key_hash
           AND c.redirect_uri = p_redirect_uri AND c.code_challenge = p_challenge
           AND p_at - c.redeemed_at <= interval '300 seconds'
           AND s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at > p_at AND coalesce(active, false)
        THEN
            IF EXISTS (SELECT 1 FROM auth_tokens t WHERE t.session_id = s.id AND t.rotated_at IS NOT NULL) THEN
                -- The client already refreshed with a pair it received: a late duplicate, refused; no revocation.
                RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz,
                                    NULL::uuid;
                RETURN;
            END IF;
            -- No token row is touched (lock order: session, then tokens; the caller only inserts a sibling pair).
            RETURN QUERY SELECT 'retry'::text, c.user_id, c.device_id, c.platform, s.authenticated_at, s.id;
            RETURN;
        END IF;
        UPDATE auth_sessions SET revoked_at = p_at, revoke_reason = 'code_reuse'
         WHERE id = c.session_id AND revoked_at IS NULL;
        RETURN QUERY SELECT 'reused'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz, NULL::uuid;
        RETURN;
    END IF;
    IF c.expires_at <= p_at THEN
        UPDATE auth_codes SET redeemed_at = p_at WHERE id = c.id;
        RETURN QUERY SELECT 'expired'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz, NULL::uuid;
        RETURN;
    END IF;
    IF c.redirect_uri <> p_redirect_uri OR c.code_challenge <> p_challenge THEN
        UPDATE auth_codes SET redeemed_at = p_at WHERE id = c.id;
        RETURN QUERY SELECT 'mismatch'::text, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz, NULL::uuid;
        RETURN;
    END IF;
    UPDATE auth_codes SET redeemed_at = p_at, session_id = p_session_id, redeem_key_hash = p_key_hash
     WHERE id = c.id;
    RETURN QUERY SELECT 'ok'::text, c.user_id, c.device_id, c.platform, c.authenticated_at, p_session_id;
END;
$$;

-- Rotates a refresh token: the presented pair dies and a new pair is issued (refresh expiry capped by the
-- session's). Outcomes: 'rotated', 'invalid' (unknown, expired, revoked session, inactive user), 'reused' (an
-- already-rotated refresh token: the whole session is revoked), 'stale' (see below). A rotated token presented
-- again with the key that rotated it, within the retry window, is a retry: a sibling pair is issued ('rotated')
-- while the pairs earlier answers carried stay valid; if one of them was already refreshed it is 'stale' (refused,
-- session kept). A pair superseded by its sibling's first use is 'stale' once (P6.15), then reuse. The session row
-- lock serializes concurrent rotations of one session.
CREATE FUNCTION towhom_auth_rotate_refresh(p_refresh_hash bytea, p_token_id uuid, p_new_access_hash bytea,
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
    f text;
BEGIN
    FOREACH f IN ARRAY ARRAY['towhom_auth_redeem_code(bytea, text, text, uuid, timestamptz, bytea)',
                             'towhom_auth_rotate_refresh(bytea, uuid, bytea, timestamptz, bytea, timestamptz, timestamptz, bytea)']
    LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO towhom_auth_resolver', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO towhom_app', f);
    END LOOP;
END;
$$;
