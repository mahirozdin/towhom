-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.04 (ADR-0031) — the provider draft of a send goes once its copy is confirmed in Sent (I-06, I-09).
--   * operation_dedupe.message_id_hash (000015/000016) now is the keyed hash of the `Message-ID` the mail is submitted
--     with. For IMAP/SMTP that is no longer the draft's own one; a recorded hash keeps the id its send went out with.
--   * operation_dedupe.draft_message_id_hash: the keyed hash of the draft's own `Message-ID` (key version =
--     message_id_key_version), so the worker removes exactly that draft and nothing else. Never the id itself (I-06).
--   * operation_dedupe.draft_removed_at: the draft of a `sent_reconciled` send is settled (removed, already gone, or
--     nothing to remove). The `provider_drafts` row is no marker: deleting it would cascade to the send.
--   * operation_dedupe.draft_remove_attempts: tries so far (the worker stops at its limit).
--   * Sends reconciled before this migration are marked settled: an upgrade does not go through old mail.
-- The data step must reach every tenant's rows as a migration role without BYPASSRLS, so FORCE is lifted for that one
-- UPDATE and put back, as in 20261209000016_send_sent_check.

ALTER TABLE operation_dedupe
    ADD COLUMN draft_message_id_hash bytea CHECK (length(draft_message_id_hash) = 32),
    ADD COLUMN draft_removed_at      timestamptz,
    ADD COLUMN draft_remove_attempts integer NOT NULL DEFAULT 0 CHECK (draft_remove_attempts >= 0);
ALTER TABLE operation_dedupe NO FORCE ROW LEVEL SECURITY;
UPDATE operation_dedupe SET draft_removed_at = now() WHERE action = 'send' AND send_state = 'sent_reconciled';
ALTER TABLE operation_dedupe FORCE ROW LEVEL SECURITY;
ALTER TABLE operation_dedupe
    ADD CONSTRAINT operation_dedupe_draft_removal_shape_check CHECK (
        action IS NOT DISTINCT FROM 'send'
        OR (draft_message_id_hash IS NULL AND draft_removed_at IS NULL AND draft_remove_attempts = 0));

-- Index plan: reconciled sends whose draft is still to be removed, per account.
CREATE INDEX operation_dedupe_draft_removal_idx ON operation_dedupe (mailbox_account_id)
    WHERE action = 'send' AND send_state = 'sent_reconciled' AND draft_removed_at IS NULL;
