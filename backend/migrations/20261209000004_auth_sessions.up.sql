-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.07 — product-account sessions (blueprint §14.3, docs/security/threat-model.md#auth-and-access, I-10).
--   * auth_codes: one-time authorization codes the backend hands to a client after the system-browser OIDC login,
--     bound to the client's PKCE S256 challenge and exact redirect URI; redeemed once, a second redemption
--     revokes the session the first one created (OAuth 2.1 §4.1.3).
--   * auth_sessions: one session per sign-in on a device; `authenticated_at` is the last identity-provider
--     authentication (recent-authentication step-up); revocation per session, per device or all.
--   * auth_tokens: short-lived access token + rotating refresh token pairs; only SHA-256 hashes of the 256-bit
--     random tokens are stored, never the tokens. A pair is dead once rotated; presenting a rotated refresh token
--     again revokes the whole session (refresh-token reuse detection).
-- Sessions are user-owned, not tenant-owned (a user is global, one session serves every organization the user is
-- a member of; the organization is checked per request by `tenancy::authz::authorize`). Row-level security is
-- forced and keyed on the transaction's `towhom.user_id`: the application sees and changes only the acting user's
-- sessions. The token lookups that run before the user is known (resolve an access token, redeem a code, rotate
-- a refresh token, find a user by identity) are SECURITY DEFINER functions owned by the NOLOGIN role
-- `towhom_auth_resolver`, which only those functions run as; they match one exact token hash and never list rows.
-- The application holds no UPDATE on auth_codes / auth_tokens: their state changes only through those functions.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_auth_resolver') THEN
        CREATE ROLE towhom_auth_resolver NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
END;
$$;

CREATE TABLE auth_sessions (
    id               uuid PRIMARY KEY,
    user_id          uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    device_id        text NOT NULL CHECK (length(device_id) BETWEEN 1 AND 128),
    platform         text NOT NULL CHECK (platform IN ('web', 'windows', 'macos', 'linux', 'ios', 'android')),
    authenticated_at timestamptz NOT NULL,
    expires_at       timestamptz NOT NULL,
    last_used_at     timestamptz,
    revoked_at       timestamptz,
    revoke_reason    text CHECK (revoke_reason IN ('sign_out', 'session', 'device', 'all_sessions',
                                                   'refresh_reuse', 'code_reuse')),
    revision         bigint NOT NULL DEFAULT 1,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT auth_sessions_id_user_key UNIQUE (id, user_id),
    CONSTRAINT auth_sessions_revoked_check CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL)),
    CONSTRAINT auth_sessions_lifetime_check CHECK (expires_at > authenticated_at)
);
CREATE INDEX auth_sessions_user_live_idx ON auth_sessions (user_id, device_id) WHERE revoked_at IS NULL;
SELECT towhom_attach_row_conventions('auth_sessions');

CREATE TABLE auth_codes (
    id               uuid PRIMARY KEY,
    code_hash        bytea NOT NULL CHECK (length(code_hash) = 32),
    user_id          uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    device_id        text NOT NULL CHECK (length(device_id) BETWEEN 1 AND 128),
    platform         text NOT NULL CHECK (platform IN ('web', 'windows', 'macos', 'linux', 'ios', 'android')),
    redirect_uri     text NOT NULL CHECK (length(redirect_uri) BETWEEN 1 AND 2048),
    code_challenge   text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
    authenticated_at timestamptz NOT NULL,
    expires_at       timestamptz NOT NULL,
    redeemed_at      timestamptz,
    session_id       uuid,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT auth_codes_code_hash_key UNIQUE (code_hash),
    -- Deferred: the redeeming transaction links the session it is about to create.
    CONSTRAINT auth_codes_session_fkey FOREIGN KEY (session_id, user_id)
        REFERENCES auth_sessions (id, user_id) ON DELETE SET NULL (session_id) DEFERRABLE INITIALLY DEFERRED
);

CREATE TABLE auth_tokens (
    id                 uuid PRIMARY KEY,
    session_id         uuid NOT NULL,
    user_id            uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    access_hash        bytea NOT NULL CHECK (length(access_hash) = 32),
    access_expires_at  timestamptz NOT NULL,
    refresh_hash       bytea NOT NULL CHECK (length(refresh_hash) = 32),
    refresh_expires_at timestamptz NOT NULL,
    rotated_at         timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT auth_tokens_access_hash_key UNIQUE (access_hash),
    CONSTRAINT auth_tokens_refresh_hash_key UNIQUE (refresh_hash),
    CONSTRAINT auth_tokens_session_fkey FOREIGN KEY (session_id, user_id)
        REFERENCES auth_sessions (id, user_id) ON DELETE CASCADE
);
CREATE INDEX auth_tokens_session_idx ON auth_tokens (session_id);

DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['auth_sessions', 'auth_codes', 'auth_tokens'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY own_rows ON %I '
                       'USING (user_id = towhom_current_user_id()) '
                       'WITH CHECK (user_id = towhom_current_user_id())', t);
        EXECUTE format('CREATE POLICY auth_resolver ON %I TO towhom_auth_resolver USING (true) WITH CHECK (true)', t);
    END LOOP;
END;
$$;
-- The resolver finds a user by OIDC identity and checks the user is active.
CREATE POLICY auth_resolver ON users FOR SELECT TO towhom_auth_resolver USING (true);

GRANT USAGE ON SCHEMA public TO towhom_auth_resolver;
GRANT SELECT ON users TO towhom_auth_resolver;
GRANT SELECT, INSERT, UPDATE ON auth_sessions, auth_codes, auth_tokens TO towhom_auth_resolver;
GRANT SELECT, INSERT, UPDATE ON auth_sessions TO towhom_app;
GRANT SELECT, INSERT ON auth_codes, auth_tokens TO towhom_app;

-- The user with this OIDC identity (issuer + subject), with its status; empty when there is none.
CREATE FUNCTION towhom_auth_user_by_identity(p_issuer text, p_subject text)
RETURNS TABLE (user_id uuid, status text, deleted boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT u.id, u.status, u.deleted_at IS NOT NULL
      FROM users u WHERE u.identity_issuer = p_issuer AND u.identity_subject = p_subject
$$;

-- The live session of a current, unexpired access token of an active user; empty otherwise.
CREATE FUNCTION towhom_auth_resolve_access(p_access_hash bytea, p_at timestamptz)
RETURNS TABLE (session_id uuid, user_id uuid, device_id text, authenticated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT s.id, s.user_id, s.device_id, s.authenticated_at
      FROM auth_tokens t
      JOIN auth_sessions s ON s.id = t.session_id AND s.user_id = t.user_id
      JOIN users u ON u.id = s.user_id
     WHERE t.access_hash = p_access_hash AND t.rotated_at IS NULL AND t.access_expires_at > p_at
       AND s.revoked_at IS NULL AND s.expires_at > p_at
       AND u.status = 'active' AND u.deleted_at IS NULL
$$;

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
    FOREACH f IN ARRAY ARRAY['towhom_auth_user_by_identity(text, text)',
                             'towhom_auth_resolve_access(bytea, timestamptz)',
                             'towhom_auth_redeem_code(bytea, text, text, uuid, timestamptz)',
                             'towhom_auth_rotate_refresh(bytea, uuid, bytea, timestamptz, bytea, timestamptz, timestamptz)']
    LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO towhom_auth_resolver', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO towhom_app', f);
    END LOOP;
END;
$$;
