-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.08 — reverse of 20261209000011_threading.up.sql.

DROP INDEX threads_account_subject_idx;
ALTER TABLE threads
    DROP CONSTRAINT threads_subject_hash_version_check,
    DROP COLUMN subject_key_version,
    DROP COLUMN subject_hash;
DROP TABLE message_thread_keys;
