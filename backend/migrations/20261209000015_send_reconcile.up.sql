-- SPDX-License-Identifier: AGPL-3.0-only
-- P8 review r2 — reconciling a submitted send against its copy in Sent (blueprint §8.5, ADR-0006; I-06, I-09).
--   * operation_dedupe.message_id_hash / message_id_key_version: the tenant-keyed hash (HMAC-SHA-256, purpose
--     `message-id`, the `message_thread_keys` scheme) of the submitted draft's own `Message-ID`, recorded by the
--     worker before the submission (from the synced draft, else from a transient header fetch). Never the id
--     itself (I-06). A Sent copy is matched by this hash alone, so a draft the sync never stored can be reconciled.
--   * operation_dedupe.submitted_at: when the send was last claimed for submission (database time). A Sent
--     location first seen before it is no evidence of this submission (an older message with the same
--     Message-ID); only a copy that showed up in Sent afterwards reconciles the send.
--   No content: one keyed hash and a time per send.

ALTER TABLE operation_dedupe
    ADD COLUMN message_id_hash        bytea CHECK (length(message_id_hash) = 32),
    ADD COLUMN message_id_key_version integer CHECK (message_id_key_version > 0),
    ADD COLUMN submitted_at           timestamptz,
    ADD CONSTRAINT operation_dedupe_send_reconcile_shape_check CHECK (
        (message_id_hash IS NULL) = (message_id_key_version IS NULL)
        AND (message_id_hash IS NULL OR action = 'send')
        AND (submitted_at IS NULL OR action = 'send'));

-- Index plan: sends waiting for their Sent copy, per account.
CREATE INDEX operation_dedupe_send_reconcile_idx ON operation_dedupe (mailbox_account_id)
    WHERE action = 'send' AND send_state IN ('accepted', 'unknown_outcome');
