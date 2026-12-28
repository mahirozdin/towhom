-- SPDX-License-Identifier: AGPL-3.0-only
-- P22.33 — the undo of a move to a Gmail label takes that label away again (I-06, I-09).
--   * operation_dedupe.from_folder_id: a folder of the same account that the message of a `move` is not in afterwards.
--     NULL = none.
--   No content: a folder ID only.

ALTER TABLE operation_dedupe
    ADD COLUMN from_folder_id uuid,
    ADD CONSTRAINT operation_dedupe_from_folder_check CHECK (
        from_folder_id IS NULL
        OR (action IS NOT DISTINCT FROM 'move' AND from_folder_id <> target_folder_id)),
    ADD CONSTRAINT operation_dedupe_from_folder_fkey
        FOREIGN KEY (organization_id, mailbox_account_id, from_folder_id)
        REFERENCES folders (organization_id, mailbox_account_id, id);
