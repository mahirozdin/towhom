-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.02 — audience-bound agent tokens on agent grants (blueprint §13.2, §9.3; ADR-0011; I-09, I-11).
--   * audience: the one surface the grant's token is valid on (`rest` or `mcp`); a token presented to the other
--     surface is refused like an unknown one.
--   * token_hash: SHA-256 of the grant's bearer token (256 random bits behind a type prefix); the token itself is
--     shown once at issue and never stored. Grants issued before this migration have none and cannot be used.
--   * idempotency_key: the issuing request's `Idempotency-Key`, unique per member; a repeat issues nothing (the
--     token cannot be replayed).
-- Revocation stays `revoked_at` and is checked on every request (instant revoke). No content (I-06).
ALTER TABLE agent_grants
    ADD COLUMN audience text NOT NULL DEFAULT 'rest' CHECK (audience IN ('rest', 'mcp')),
    ADD COLUMN token_hash bytea CHECK (token_hash IS NULL OR octet_length(token_hash) = 32),
    ADD COLUMN idempotency_key text CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 255);
CREATE UNIQUE INDEX agent_grants_token_hash_key ON agent_grants (token_hash) WHERE token_hash IS NOT NULL;
CREATE UNIQUE INDEX agent_grants_idempotency_key ON agent_grants (organization_id, membership_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
