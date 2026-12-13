-- SPDX-License-Identifier: AGPL-3.0-only
-- P8 review r3 — a send is reconciled only against a provider-side Sent check taken right before its submission
-- (blueprint §8.5, ADR-0006; I-06, I-09). Follows 20261209000015_send_reconcile, which stays as applied.
--   * operation_dedupe.message_id_hash / message_id_key_version (from 000015): the tenant-keyed hash of the draft's
--     own `Message-ID` (never the id itself, I-06), now set only when the provider itself confirmed, right before
--     the submission, that no Sent folder held a message with that Message-ID (the worker's pre-submission Sent
--     check); otherwise NULL, and the send cannot be reconciled from Sent. A hash recorded under 000015 had no such
--     check, so it is no evidence and is cleared (the send stays as it is; nothing else changes).
--   * operation_dedupe.sent_checked_at: database time taken before that provider check (replaces submitted_at).
--     Only a Sent location the sync stored afterwards reflects the provider after the check; an older local row
--     proves nothing.
--   * operation_dedupe.sent_checked_folders: the Sent folders the check covered; a Sent folder mapped later was
--     never checked, so a match there proves nothing either.
--   No content: one keyed hash, a time and folder ids per send.
-- The data step must reach every tenant's rows: the migration role owns the table but is neither superuser nor
-- BYPASSRLS, and forced RLS would hide every row from it (no tenant is set). It lifts FORCE for that one UPDATE,
-- inside this migration's transaction, and puts it back before the new check validates the rows.

ALTER TABLE operation_dedupe DROP CONSTRAINT operation_dedupe_send_reconcile_shape_check;
ALTER TABLE operation_dedupe NO FORCE ROW LEVEL SECURITY;
UPDATE operation_dedupe SET message_id_hash = NULL, message_id_key_version = NULL
 WHERE message_id_hash IS NOT NULL;
ALTER TABLE operation_dedupe FORCE ROW LEVEL SECURITY;
ALTER TABLE operation_dedupe
    DROP COLUMN submitted_at,
    ADD COLUMN sent_checked_at        timestamptz,
    ADD COLUMN sent_checked_folders   uuid[] CHECK (cardinality(sent_checked_folders) BETWEEN 1 AND 16),
    ADD CONSTRAINT operation_dedupe_send_reconcile_shape_check CHECK (
        (message_id_hash IS NULL) = (message_id_key_version IS NULL)
        AND (message_id_hash IS NULL) = (sent_checked_at IS NULL)
        AND (message_id_hash IS NULL) = (sent_checked_folders IS NULL)
        AND (message_id_hash IS NULL OR action = 'send'));
