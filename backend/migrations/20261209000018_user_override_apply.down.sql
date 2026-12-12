-- SPDX-License-Identifier: AGPL-3.0-only
-- P10.01 — reverse of 20261209000018_user_override_apply.up.sql.
DROP INDEX user_overrides_sender_family_key;
DROP INDEX user_overrides_message_kind_key;
ALTER TABLE priorities
    DROP COLUMN provenance,
    DROP COLUMN model_reason_codes,
    DROP COLUMN model_decision;
