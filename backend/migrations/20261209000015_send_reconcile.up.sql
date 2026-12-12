-- SPDX-License-Identifier: AGPL-3.0-only
-- P8 review r2/r3 — reconciling a submitted send against its copy in Sent (blueprint §8.5, ADR-0006; I-06, I-09).
--   * operation_dedupe.message_id_hash / message_id_key_version: the tenant-keyed hash (HMAC-SHA-256, purpose
--     `message-id`, the `message_thread_keys` scheme) of the submitted draft's own `Message-ID`. Never the id
--     itself (I-06). Set only when the provider itself confirmed, right before the submission, that no Sent folder
--     held a message with that Message-ID (the worker's pre-submission Sent check); otherwise NULL, and the send
--     cannot be reconciled from Sent (a copy there would be no evidence of this submission).
--   * operation_dedupe.sent_checked_at: database time taken before that provider check. Only a Sent location the
--     sync stored afterwards reflects the provider after the check; an older local row (a message the provider had
--     already removed when it was checked) proves nothing.
--   * operation_dedupe.sent_checked_folders: the Sent folders the check covered; a Sent folder mapped later was never
--     checked, so a match there proves nothing either.
--   No content: one keyed hash, a time and folder ids per send.

ALTER TABLE operation_dedupe
    ADD COLUMN message_id_hash        bytea CHECK (length(message_id_hash) = 32),
    ADD COLUMN message_id_key_version integer CHECK (message_id_key_version > 0),
    ADD COLUMN sent_checked_at        timestamptz,
    ADD COLUMN sent_checked_folders   uuid[] CHECK (cardinality(sent_checked_folders) BETWEEN 1 AND 16),
    ADD CONSTRAINT operation_dedupe_send_reconcile_shape_check CHECK (
        (message_id_hash IS NULL) = (message_id_key_version IS NULL)
        AND (message_id_hash IS NULL) = (sent_checked_at IS NULL)
        AND (message_id_hash IS NULL) = (sent_checked_folders IS NULL)
        AND (message_id_hash IS NULL OR action = 'send'));

-- Index plan: sends waiting for their Sent copy, per account.
CREATE INDEX operation_dedupe_send_reconcile_idx ON operation_dedupe (mailbox_account_id)
    WHERE action = 'send' AND send_state IN ('accepted', 'unknown_outcome');
