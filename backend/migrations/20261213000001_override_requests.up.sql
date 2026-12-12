-- SPDX-License-Identifier: AGPL-3.0-only
-- P10 review r1 (P10-R0-8) — the Idempotency-Key of `POST /v1/classifications/{message_id}/override` (blueprint
-- §10.5; ADR-0011; I-09).
--   * override_requests: one row per user and key. `key_hash` is SHA-256 of the client's key, `request_digest`
--     SHA-256 of the request (message, kind, clear, value). A retry with the same key and digest answers the
--     user's current priority without applying the choice again (a newer choice made meanwhile stays); the same
--     key with another digest is a conflict. Hashes only: no key text, no content (I-06). Rows go with the
--     membership.
CREATE TABLE override_requests (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    user_id         uuid NOT NULL,
    key_hash        bytea NOT NULL CHECK (octet_length(key_hash) = 32),
    request_digest  bytea NOT NULL CHECK (octet_length(request_digest) = 32),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT override_requests_user_key_key UNIQUE (organization_id, user_id, key_hash),
    CONSTRAINT override_requests_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('override_requests');

ALTER TABLE override_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE override_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON override_requests
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON override_requests TO towhom_app;
