-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.02 — reverse of 20261213150200_agent_tokens.up.sql.
DROP INDEX agent_grants_idempotency_key;
DROP INDEX agent_grants_token_hash_key;
ALTER TABLE agent_grants DROP COLUMN idempotency_key, DROP COLUMN token_hash, DROP COLUMN audience;
