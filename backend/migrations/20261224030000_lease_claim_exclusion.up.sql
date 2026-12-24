-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.07 (ADR-0007, I-09) — a worker never claims an account it already drives.
--   * towhom_conn_lease_claim takes the accounts to leave out (`p_exclude`): the ones the calling process still has a
--     task for. Without it an expired lease was claimed by its own process, which raised the epoch and fenced off the
--     running task. An excluded row is neither locked nor changed; another worker still takes it over.
--   * The rest of the function, its owner, REVOKE and GRANT are those of 20261209000009. `p_exclude` has a default, so
--     a worker of the previous version keeps working during an upgrade.

DROP FUNCTION towhom_conn_lease_claim(text, integer, integer, timestamptz);
CREATE FUNCTION towhom_conn_lease_claim(p_owner text, p_limit integer, p_lease_seconds integer, p_now timestamptz,
                                        p_exclude uuid[] DEFAULT '{}')
RETURNS TABLE (organization_id uuid, mailbox_account_id uuid, lease_epoch bigint, lease_expires_at timestamptz)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
BEGIN
    IF p_owner IS NULL OR p_owner !~ '^[a-z0-9_.-]{1,64}$' OR p_limit < 1 OR p_limit > 1000
       OR p_lease_seconds < 1 OR p_lease_seconds > 3600 OR p_exclude IS NULL THEN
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
           AND l.mailbox_account_id <> ALL (p_exclude)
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

ALTER FUNCTION towhom_conn_lease_claim(text, integer, integer, timestamptz, uuid[]) OWNER TO towhom_connection_scheduler;
REVOKE ALL ON FUNCTION towhom_conn_lease_claim(text, integer, integer, timestamptz, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_conn_lease_claim(text, integer, integer, timestamptz, uuid[]) TO towhom_app;
