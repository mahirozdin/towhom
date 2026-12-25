-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.20 — a Sent copy that ToWhom could not file right after the submission is filed later (I-06, I-09).
--   * operation_dedupe.sent_copy_attempts: how often the worker tried to file the copy of an `accepted` send. At the
--     worker's limit it is left alone; a send with nothing (more) to file is set to that limit.
--   No content: one counter per send. operation_dedupe_send_reconcile_idx (000015) serves the lookup.

ALTER TABLE operation_dedupe
    ADD COLUMN sent_copy_attempts integer NOT NULL DEFAULT 0 CHECK (sent_copy_attempts >= 0),
    ADD CONSTRAINT operation_dedupe_sent_copy_shape_check CHECK (
        action IS NOT DISTINCT FROM 'send' OR sent_copy_attempts = 0);
