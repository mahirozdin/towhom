-- SPDX-License-Identifier: AGPL-3.0-only
-- P16.10 — one-time admin bootstrap credential of a fresh instance (owner decision KR42, blueprint §15.2;
-- docs/self-hosting/deployment.md#admin-bootstrap-code).
--   * instance_bootstrap: at most one row (the instance). `code_hash` is the SHA-256 of the one-time bootstrap code
--     `towhom-migrate` generates on a fresh instance and prints once; the code itself is never stored. While the row
--     is unclaimed (`claimed_at` NULL) product sign-in refuses every identity that does not present the code; the
--     first sign-in that presents it claims the instance in the same transaction that creates (or finds) its user:
--     `admin_user_id` becomes the instance admin and the hash is erased. Afterwards sign-in is open again to every
--     identity of the operator's identity provider. An instance that already had users when the row was installed
--     is adopted as claimed without an admin (`admin_user_id` NULL): no lock-out on upgrade. No row = a database
--     `towhom-migrate` never prepared (development, tests): sign-in is not gated.
-- The row is instance-owned, not tenant-owned (no organization_id). Row-level security is forced with no policy for
-- the application: `towhom_app` holds no privilege on the table and reaches it only through the SECURITY DEFINER
-- functions below, owned by the NOLOGIN role `towhom_auth_resolver` (the sign-in resolver of P5.07).
CREATE TABLE instance_bootstrap (
    id            uuid PRIMARY KEY,
    singleton     boolean NOT NULL DEFAULT true CHECK (singleton),
    code_hash     bytea CHECK (code_hash IS NULL OR length(code_hash) = 32),
    admin_user_id uuid REFERENCES users (id) ON DELETE SET NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    issued_at     timestamptz,
    claimed_at    timestamptz,
    CONSTRAINT instance_bootstrap_singleton_key UNIQUE (singleton),
    -- Unclaimed ⇔ a code hash is waiting; a claimed row never keeps a hash.
    CONSTRAINT instance_bootstrap_state_check CHECK ((claimed_at IS NULL) = (code_hash IS NOT NULL)),
    CONSTRAINT instance_bootstrap_admin_check CHECK (admin_user_id IS NULL OR claimed_at IS NOT NULL)
);
ALTER TABLE instance_bootstrap ENABLE ROW LEVEL SECURITY;
ALTER TABLE instance_bootstrap FORCE ROW LEVEL SECURITY;
CREATE POLICY auth_resolver ON instance_bootstrap TO towhom_auth_resolver USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON instance_bootstrap TO towhom_auth_resolver;

-- 'open' (no row: not gated), 'unclaimed' (sign-in needs the bootstrap code) or 'claimed'.
CREATE FUNCTION towhom_instance_bootstrap_state()
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
    SELECT coalesce((SELECT CASE WHEN b.claimed_at IS NULL THEN 'unclaimed' ELSE 'claimed' END
                       FROM instance_bootstrap b), 'open')
$$;

-- Claims an unclaimed instance for `p_user_id` when `p_code_hash` is the waiting hash; true once, false for a wrong
-- code, a claimed instance or no row. The caller runs it in the transaction that creates or finds the user.
CREATE FUNCTION towhom_instance_bootstrap_claim(p_code_hash bytea, p_user_id uuid, p_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    claimed uuid;
BEGIN
    UPDATE instance_bootstrap
       SET claimed_at = p_at, admin_user_id = p_user_id, code_hash = NULL
     WHERE claimed_at IS NULL AND code_hash = p_code_hash
    RETURNING id INTO claimed;
    RETURN claimed IS NOT NULL;
END;
$$;

-- Installs the bootstrap row (`towhom-migrate`, as the database owner). Outcomes: 'created' (fresh instance: an
-- unclaimed row with `p_code_hash`), 'adopted' (users already exist: a claimed row without admin), 'reissued'
-- (`p_reissue` and still unclaimed: the hash is replaced, the old code dies), 'unclaimed' / 'claimed' (row present,
-- nothing changed).
CREATE FUNCTION towhom_instance_bootstrap_install(p_id uuid, p_code_hash bytea, p_reissue boolean, p_at timestamptz)
RETURNS text
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
    b instance_bootstrap%ROWTYPE;
BEGIN
    SELECT * INTO b FROM instance_bootstrap FOR UPDATE;
    IF FOUND THEN
        IF b.claimed_at IS NOT NULL THEN
            RETURN 'claimed';
        END IF;
        IF p_reissue THEN
            UPDATE instance_bootstrap SET code_hash = p_code_hash, issued_at = p_at WHERE id = b.id;
            RETURN 'reissued';
        END IF;
        RETURN 'unclaimed';
    END IF;
    IF EXISTS (SELECT 1 FROM users) THEN
        INSERT INTO instance_bootstrap (id, created_at, claimed_at) VALUES (p_id, p_at, p_at)
        ON CONFLICT (singleton) DO NOTHING;
        RETURN 'adopted';
    END IF;
    INSERT INTO instance_bootstrap (id, code_hash, created_at, issued_at) VALUES (p_id, p_code_hash, p_at, p_at)
    ON CONFLICT (singleton) DO NOTHING;
    IF NOT FOUND THEN
        RETURN 'unclaimed';
    END IF;
    RETURN 'created';
END;
$$;

ALTER FUNCTION towhom_instance_bootstrap_state() OWNER TO towhom_auth_resolver;
ALTER FUNCTION towhom_instance_bootstrap_claim(bytea, uuid, timestamptz) OWNER TO towhom_auth_resolver;
ALTER FUNCTION towhom_instance_bootstrap_install(uuid, bytea, boolean, timestamptz) OWNER TO towhom_auth_resolver;
REVOKE ALL ON FUNCTION towhom_instance_bootstrap_state() FROM PUBLIC;
REVOKE ALL ON FUNCTION towhom_instance_bootstrap_claim(bytea, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION towhom_instance_bootstrap_install(uuid, bytea, boolean, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_instance_bootstrap_state() TO towhom_app;
GRANT EXECUTE ON FUNCTION towhom_instance_bootstrap_claim(bytea, uuid, timestamptz) TO towhom_app;
-- Only the role that runs the migrations (the database owner) installs or reissues; the application never does.
GRANT EXECUTE ON FUNCTION towhom_instance_bootstrap_install(uuid, bytea, boolean, timestamptz) TO CURRENT_USER;
