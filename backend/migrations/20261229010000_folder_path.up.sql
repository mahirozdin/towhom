-- SPDX-License-Identifier: AGPL-3.0-only
-- P24.02 — the parents of a provider folder.
--   * folders.path: the names from the root to the folder's own, as the provider lists them. NULL = not known.
--   No backfill: the next folder listing fills it. Content like folders.name: never in an event, a log or a queue.

ALTER TABLE folders
    ADD COLUMN path text[],
    ADD CONSTRAINT folders_path_check CHECK (
        path IS NULL
        OR (cardinality(path) BETWEEN 1 AND 64
            AND array_ndims(path) = 1
            AND array_position(path, NULL) IS NULL
            AND array_position(path, '') IS NULL
            AND length(array_to_string(path, '')) <= 65536));
