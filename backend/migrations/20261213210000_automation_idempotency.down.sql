-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.10 — reverse of 20261213210000_automation_idempotency.up.sql.
DROP INDEX automation_policies_create_key;
ALTER TABLE automation_policies
    DROP COLUMN update_digest, DROP COLUMN update_key, DROP COLUMN create_digest, DROP COLUMN create_key;
