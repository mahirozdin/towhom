-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.03 — connection-manager account leases with fencing epochs (ADR-0007, I-09; .claude/rules/credentials.md).
--   * connection_leases: one row per mailbox account. A worker that holds the lease (owner + expiry) is the only
--     one that drives the mailbox; every takeover increments `lease_epoch`. A held lease is renewed by heartbeat;
--     an expired one is taken over by the next claim. IDs, a worker code and times only (I-06).
--   * Fencing: provider-side effects and cursor writes run in the caller's tenant transaction after
--     `towhom_conn_lease_fence`, which takes a share lock on the lease row: a takeover waits for that transaction,
--     and a worker whose epoch is no longer current is refused. Cursor writes also stamp the epoch into
--     `sync_states.lease_epoch`, which never goes backwards.
-- Claiming crosses tenants, so it and the lease changes are SECURITY DEFINER functions owned by the NOLOGIN role
-- `towhom_connection_scheduler` (policies `connection_scheduler`); `towhom_app` executes them and is not a member
-- of that role. Times come from the caller (`p_now`) so tests are deterministic.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_connection_scheduler') THEN
        CREATE ROLE towhom_connection_scheduler NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
END;
$$;

CREATE TABLE connection_leases (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    lease_owner        text CHECK (lease_owner ~ '^[a-z0-9_.-]{1,64}$'),
    lease_epoch        bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
    lease_expires_at   timestamptz,
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT connection_leases_account_key UNIQUE (mailbox_account_id),
    CONSTRAINT connection_leases_held_check CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
    CONSTRAINT connection_leases_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('connection_leases');
-- Index plan: free or expiring leases for the claim.
CREATE INDEX connection_leases_expiry_idx ON connection_leases (lease_expires_at);

ALTER TABLE connection_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE connection_leases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON connection_leases
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
CREATE POLICY connection_scheduler ON connection_leases TO towhom_connection_scheduler
    USING (true) WITH CHECK (true);
-- The scheduler reads which accounts can be connected (state only; no grant on any other column).
CREATE POLICY connection_scheduler ON mailbox_accounts FOR SELECT TO towhom_connection_scheduler USING (true);

GRANT USAGE ON SCHEMA public TO towhom_connection_scheduler;
GRANT SELECT, INSERT, UPDATE ON connection_leases TO towhom_connection_scheduler;
GRANT SELECT (id, organization_id, connection_state, disabled_at) ON mailbox_accounts TO towhom_connection_scheduler;
-- The application reads its tenant's leases (status views); only the scheduler functions change them.
GRANT SELECT ON connection_leases TO towhom_app;

-- Leases up to `p_limit` connectable accounts (state `pending`, `connected` or `degraded`, not disabled) whose
-- lease is free or expired to `p_owner` for `p_lease_seconds`. Fair share: each organization's first account before
-- any organization's second. Every takeover increments the epoch.
CREATE FUNCTION towhom_conn_lease_claim(p_owner text, p_limit integer, p_lease_seconds integer, p_now timestamptz)
RETURNS TABLE (organization_id uuid, mailbox_account_id uuid, lease_epoch bigint, lease_expires_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
BEGIN
    IF p_owner IS NULL OR p_owner !~ '^[a-z0-9_.-]{1,64}$' OR p_limit < 1 OR p_limit > 1000
       OR p_lease_seconds < 1 OR p_lease_seconds > 3600 THEN
        RAISE EXCEPTION 'invalid claim bounds' USING ERRCODE = '22023';
    END IF;
    INSERT INTO connection_leases (id, organization_id, mailbox_account_id)
    SELECT uuidv7(), a.organization_id, a.id FROM mailbox_accounts a
     WHERE a.connection_state IN ('pending', 'connected', 'degraded') AND a.disabled_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM connection_leases l WHERE l.mailbox_account_id = a.id)
    ON CONFLICT (mailbox_account_id) DO NOTHING;
    RETURN QUERY
    WITH candidates AS (
        SELECT l.id, row_number() OVER (PARTITION BY l.organization_id ORDER BY l.lease_expires_at NULLS FIRST, l.id)
                   AS rn
          FROM connection_leases l JOIN mailbox_accounts a ON a.id = l.mailbox_account_id
         WHERE (l.lease_owner IS NULL OR l.lease_expires_at <= p_now)
           AND a.connection_state IN ('pending', 'connected', 'degraded') AND a.disabled_at IS NULL
    ), picked AS (
        SELECT l.id FROM connection_leases l JOIN candidates c ON c.id = l.id
         WHERE l.lease_owner IS NULL OR l.lease_expires_at <= p_now
         ORDER BY c.rn, l.id
         LIMIT p_limit
         FOR UPDATE OF l SKIP LOCKED
    )
    UPDATE connection_leases l SET
        lease_owner = p_owner,
        lease_epoch = l.lease_epoch + 1,
        lease_expires_at = p_now + make_interval(secs => p_lease_seconds)
      FROM picked p WHERE l.id = p.id
    RETURNING l.organization_id, l.mailbox_account_id, l.lease_epoch, l.lease_expires_at;
END;
$$;

-- Extends a held lease. False when `p_owner` / `p_epoch` no longer hold it (expired or taken over).
CREATE FUNCTION towhom_conn_lease_renew(p_account uuid, p_owner text, p_epoch bigint, p_lease_seconds integer,
                                        p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    IF p_lease_seconds < 1 OR p_lease_seconds > 3600 THEN
        RAISE EXCEPTION 'invalid lease' USING ERRCODE = '22023';
    END IF;
    UPDATE connection_leases SET lease_expires_at = p_now + make_interval(secs => p_lease_seconds)
     WHERE mailbox_account_id = p_account AND lease_owner = p_owner AND lease_epoch = p_epoch
       AND lease_expires_at > p_now;
    RETURN FOUND;
END;
$$;

-- Gives a held lease back (graceful shutdown, disconnect). False when it was no longer held.
CREATE FUNCTION towhom_conn_lease_release(p_account uuid, p_owner text, p_epoch bigint)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    UPDATE connection_leases SET lease_owner = NULL, lease_expires_at = NULL
     WHERE mailbox_account_id = p_account AND lease_owner = p_owner AND lease_epoch = p_epoch;
    RETURN FOUND;
END;
$$;

-- Fencing check inside the caller's tenant transaction: true only when `p_owner` holds the live lease of
-- `p_account` at `p_epoch` and the account belongs to the transaction's organization. The share lock it takes
-- lasts until that transaction ends, so a takeover cannot interleave with the fenced write.
CREATE FUNCTION towhom_conn_lease_fence(p_account uuid, p_owner text, p_epoch bigint, p_now timestamptz)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    PERFORM 1 FROM connection_leases
      WHERE mailbox_account_id = p_account AND organization_id = towhom_current_organization_id()
        AND lease_owner = p_owner AND lease_epoch = p_epoch AND lease_expires_at > p_now
      FOR SHARE;
    RETURN FOUND;
END;
$$;

DO $$
DECLARE
    f text;
BEGIN
    FOREACH f IN ARRAY ARRAY['towhom_conn_lease_claim(text, integer, integer, timestamptz)',
                             'towhom_conn_lease_renew(uuid, text, bigint, integer, timestamptz)',
                             'towhom_conn_lease_release(uuid, text, bigint)',
                             'towhom_conn_lease_fence(uuid, text, bigint, timestamptz)']
    LOOP
        EXECUTE format('ALTER FUNCTION %s OWNER TO towhom_connection_scheduler', f);
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO towhom_app', f);
    END LOOP;
END;
$$;
