-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.10 — idempotent automation policy changes (blueprint §12.2–12.3, §13.2; ADR-0011; I-08, I-09).
--   * create_key / create_digest: the creating request's `Idempotency-Key` (unique per member) and the SHA-256 of
--     its definition text; the same key and definition answer the same policy, another definition is a conflict.
--   * update_key / update_digest: the last successful change's key and the SHA-256 of its canonical request, so a
--     repeated change answers the policy again instead of failing as a stale revision.
-- Definitions stay user-saved configuration (no content, I-06); status, revision and expiry are unchanged.
ALTER TABLE automation_policies
    ADD COLUMN create_key text CHECK (create_key IS NULL OR length(create_key) BETWEEN 1 AND 255),
    ADD COLUMN create_digest bytea CHECK (create_digest IS NULL OR octet_length(create_digest) = 32),
    ADD COLUMN update_key text CHECK (update_key IS NULL OR length(update_key) BETWEEN 1 AND 255),
    ADD COLUMN update_digest bytea CHECK (update_digest IS NULL OR octet_length(update_digest) = 32);
CREATE UNIQUE INDEX automation_policies_create_key
    ON automation_policies (organization_id, membership_id, create_key) WHERE create_key IS NOT NULL;
