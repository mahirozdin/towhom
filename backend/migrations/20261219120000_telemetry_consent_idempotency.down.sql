-- SPDX-License-Identifier: AGPL-3.0-only
-- P17 review r1 — reverse of 20261219120000_telemetry_consent_idempotency.up.sql (the digests are dropped).
DROP INDEX consent_records_idempotency;
ALTER TABLE consent_records DROP COLUMN idempotency_digest;
