-- SPDX-License-Identifier: AGPL-3.0-only
-- P17 review r1 — idempotent telemetry consent choices (`PUT /v1/telemetry/consent`, I-15; docs/api/rest.md).
--   * `consent_records` is append-only and the newest record wins. A delayed retry of an earlier opt-in appended
--     another `granted` record after a newer withdrawal and silently re-enabled collection.
--   * `idempotency_digest` is the SHA-256 of the request's `Idempotency-Key` (never the key itself); one record per
--     (organization, user, purpose, key): a retry finds the record its first attempt wrote and appends nothing.
--     Records written before this migration, and records of other purposes, have none.
ALTER TABLE consent_records
    ADD COLUMN idempotency_digest bytea
        CHECK (idempotency_digest IS NULL OR octet_length(idempotency_digest) = 32);
CREATE UNIQUE INDEX consent_records_idempotency ON consent_records (organization_id, user_id, purpose, idempotency_digest)
    WHERE idempotency_digest IS NOT NULL;
