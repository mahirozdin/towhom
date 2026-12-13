-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.05 — webhook delivery (blueprint §13.4; ADR-0011, ADR-0007; I-06, I-09, I-11).
--   * webhook_events: the outbox of webhook events, written in the tenant transaction of the change that caused
--     them. Minimal metadata only (`data`: IDs, revisions, codes, flags, times — never a body, subject, address or
--     attachment, I-06). `sequence` is monotonic (gaps allowed); `mailbox_account_id` names the account the event
--     is about (deliveries re-check access to it), `membership_id` the one member an account-less event is for
--     (`grant.revoked`). Both go with their row (ON DELETE CASCADE).
--   * webhook_endpoints: `agent_grant_id` (an endpoint an agent created lives only while its grant does),
--     `idempotency_key` (per member), the secret rotation overlap (`previous_secret_ref` until
--     `previous_secret_expires_at`), `secret_rotated_at` and `verified_at` (the validation challenge passed).
--     `secret_ref` / `previous_secret_ref` are generation references (`gen:<n>`): the secret is derived from the
--     operator's webhook root key, never stored.
--   * webhook_deliveries: state `skipped` (the scope re-check before a delivery refused it; not retried),
--     `last_status_code`, `delivered_at`; `next_run_at` of a `delivering` row is its lease expiry.
--   * towhom_webhook_claim: crosses tenants like the job claim (SECURITY DEFINER, owned by
--     `towhom_job_scheduler`): leases due deliveries and returns their IDs and organizations; the worker then
--     works on each inside that organization's tenant transaction.
CREATE TABLE webhook_events (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid,
    membership_id      uuid,
    event_type         text NOT NULL CHECK (event_type IN (
        'message.received', 'message.classified', 'message.updated', 'message.deleted', 'message.sent',
        'message.submission_failed', 'thread.updated', 'thread.reply_received', 'account.sync_state_changed',
        'grant.revoked', 'approval.requested', 'approval.decided', 'automation.completed', 'automation.blocked',
        'box.updated')),
    schema_version     integer NOT NULL CHECK (schema_version >= 1),
    sequence           bigint GENERATED ALWAYS AS IDENTITY,
    data               jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object' AND length(data::text) <= 4096),
    occurred_at        timestamptz NOT NULL,
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT webhook_events_org_id_key UNIQUE (organization_id, id),
    CONSTRAINT webhook_events_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT webhook_events_membership_fkey FOREIGN KEY (organization_id, membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX webhook_events_sequence_idx ON webhook_events (organization_id, sequence);
SELECT towhom_attach_row_conventions('webhook_events');

ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON webhook_events
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT ON webhook_events TO towhom_app;

ALTER TABLE agent_grants ADD CONSTRAINT agent_grants_org_id_key UNIQUE (organization_id, id);

ALTER TABLE webhook_endpoints
    ADD COLUMN agent_grant_id             uuid,
    ADD COLUMN idempotency_key            text CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 255),
    ADD COLUMN previous_secret_ref        text CHECK (previous_secret_ref IS NULL OR length(previous_secret_ref) BETWEEN 1 AND 255),
    ADD COLUMN previous_secret_expires_at timestamptz,
    ADD COLUMN secret_rotated_at          timestamptz,
    ADD COLUMN verified_at                timestamptz,
    ADD CONSTRAINT webhook_endpoints_previous_secret_check
        CHECK ((previous_secret_ref IS NULL) = (previous_secret_expires_at IS NULL)),
    ADD CONSTRAINT webhook_endpoints_agent_grant_fkey FOREIGN KEY (organization_id, agent_grant_id)
        REFERENCES agent_grants (organization_id, id) ON DELETE CASCADE;
CREATE UNIQUE INDEX webhook_endpoints_idempotency_key ON webhook_endpoints (organization_id, membership_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE INDEX webhook_endpoints_membership_idx ON webhook_endpoints (organization_id, membership_id);

ALTER TABLE webhook_deliveries DROP CONSTRAINT webhook_deliveries_status_check;
ALTER TABLE webhook_deliveries
    ADD CONSTRAINT webhook_deliveries_status_check
        CHECK (status IN ('pending', 'delivering', 'delivered', 'failed', 'dead', 'skipped')),
    ADD COLUMN last_status_code integer CHECK (last_status_code BETWEEN 100 AND 599),
    ADD COLUMN delivered_at     timestamptz;
DROP INDEX webhook_deliveries_due_idx;
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_run_at)
    WHERE status IN ('pending', 'failed', 'delivering');
CREATE INDEX webhook_deliveries_endpoint_idx ON webhook_deliveries (endpoint_id, created_at);

CREATE POLICY job_scheduler ON webhook_deliveries TO towhom_job_scheduler USING (true) WITH CHECK (true);
GRANT SELECT, UPDATE ON webhook_deliveries TO towhom_job_scheduler;

-- Leases up to `p_limit` due deliveries for `p_lease_seconds`: pending or failed ones whose time has come, and
-- delivering ones whose lease expired (the worker died: at-least-once, the event goes again). Each claim counts
-- an attempt. Oldest due first.
CREATE FUNCTION towhom_webhook_claim(p_limit integer, p_lease_seconds integer, p_now timestamptz)
RETURNS TABLE (delivery_id uuid, organization_id uuid, attempt integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
#variable_conflict use_column
BEGIN
    IF p_limit < 1 OR p_limit > 1000 OR p_lease_seconds < 1 OR p_lease_seconds > 3600 THEN
        RAISE EXCEPTION 'invalid claim bounds' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
    WITH picked AS (
        SELECT d.id FROM webhook_deliveries d
         WHERE d.status IN ('pending', 'failed', 'delivering') AND d.next_run_at <= p_now
         ORDER BY d.next_run_at, d.id
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
    )
    UPDATE webhook_deliveries d SET
        status = 'delivering',
        attempt = d.attempt + 1,
        next_run_at = p_now + make_interval(secs => p_lease_seconds)
      FROM picked p WHERE d.id = p.id
    RETURNING d.id, d.organization_id, d.attempt;
END;
$$;
ALTER FUNCTION towhom_webhook_claim(integer, integer, timestamptz) OWNER TO towhom_job_scheduler;
REVOKE ALL ON FUNCTION towhom_webhook_claim(integer, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION towhom_webhook_claim(integer, integer, timestamptz) TO towhom_app;
