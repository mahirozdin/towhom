-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.10 — scheduled send (blueprint §8.5, ADR-0007; I-06, I-09).
--   * operation_dedupe.scheduled_for: the time the user scheduled a send for (NULL for an immediate send in its
--     undo window). It stays when the send is paused (`provider_draft`, its draft changed externally) or waits to
--     retry, so downgrade, revocation or disconnect can cancel exactly the scheduled sends. Only sends carry it,
--     and a send in `scheduled` always does.
--   * The due index now also covers `scheduled` (the worker's due scan claims scheduled sends at their time).
--   No content: the backend keeps the draft reference and the due time only (I-06).

ALTER TABLE operation_dedupe
    ADD COLUMN scheduled_for timestamptz,
    ADD CONSTRAINT operation_dedupe_scheduled_shape_check CHECK (
        (scheduled_for IS NULL OR action = 'send')
        AND (send_state IS DISTINCT FROM 'scheduled' OR scheduled_for IS NOT NULL));

DROP INDEX operation_dedupe_send_due_idx;
CREATE INDEX operation_dedupe_send_due_idx ON operation_dedupe (mailbox_account_id, due_at)
    WHERE send_state IN ('scheduled', 'pending_undo', 'retry_wait');
