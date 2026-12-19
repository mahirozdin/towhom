-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.26 — event sequence numbers in commit order (docs/api/webhooks.md; ADR-0007; I-09; P14 review P14-R0-3).
--   * The replay (`GET /v1/events`, `mail.events.list`) reads `sequence > cursor` in ascending order and moves the
--     cursor to the last sequence it returned. The identity default hands out `sequence` at INSERT, so a
--     transaction that wrote first but commits later made its event visible below a cursor that had already
--     passed it: the event was skipped for good.
--   * Fix: a deferred constraint trigger re-assigns each event's `sequence` at commit time, under a transaction
--     advisory lock per organization (`hashtextextended(organization, seed)`, seed "twevents" as an integer, its own key space). The lock is held
--     only from the commit's deferred-trigger phase to the end of the commit, and a committed transaction is
--     visible before its locks are released, so within an organization ascending sequence is commit order: a
--     reader that has seen sequence N never later finds a new event below N. Provisional numbers leave gaps
--     (allowed). Other organizations never wait on each other (a hash collision only serializes, never reorders).
--   * The function is SECURITY DEFINER (owned by the migration owner): `towhom_app` keeps no UPDATE on
--     `webhook_events`. The re-assignment runs in the writer's tenant transaction, so RLS still applies; a row it
--     cannot reach fails the commit instead of keeping an out-of-order number.
CREATE FUNCTION towhom_webhook_event_commit_sequence() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text, 8392287989810492531));
    UPDATE webhook_events SET sequence = DEFAULT WHERE id = NEW.id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'webhook event % could not take its commit sequence', NEW.id
            USING ERRCODE = 'internal_error';
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION towhom_webhook_event_commit_sequence() FROM PUBLIC;

CREATE CONSTRAINT TRIGGER towhom_webhook_event_commit_sequence AFTER INSERT ON webhook_events
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION towhom_webhook_event_commit_sequence();
