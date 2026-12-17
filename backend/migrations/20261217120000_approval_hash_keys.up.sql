-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.16 — keyed approval hashes (review P14-R0-3; docs/architecture/data-model.md: recipients appear only as keyed
-- hashes; I-06, I-09). `exact_payload_hash` and `recipients_hash` of a new approval are HMAC-SHA-256 under the
-- organization's field hash key (`storage::field`, purposes `approval-payload` / `approval-recipients`);
-- `hash_key_version` names the key version so keys can rotate. Rows recorded before keep NULL: their unkeyed
-- SHA-256 still verifies until they expire (at most 7 days), so no approval is lost or silently invalidated.
-- No key, subject, body or address is stored.
ALTER TABLE approvals
    ADD COLUMN hash_key_version integer CHECK (hash_key_version IS NULL OR hash_key_version > 0);
