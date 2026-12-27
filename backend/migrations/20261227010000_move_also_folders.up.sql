-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.26 — the undo of a move names every folder the message had (I-06, I-09).
--   * operation_dedupe.also_folder_ids: the further folders of a `move`, besides target_folder_id. NULL = none. An array
--     has no foreign key: the request is checked against the account's folders, and the worker reads only those that are
--     still live folders of the operation's own account.
--   No content: folder IDs only.

ALTER TABLE operation_dedupe
    ADD COLUMN also_folder_ids uuid[],
    ADD CONSTRAINT operation_dedupe_also_folders_check CHECK (
        also_folder_ids IS NULL
        OR (action IS NOT DISTINCT FROM 'move' AND cardinality(also_folder_ids) BETWEEN 1 AND 100));
