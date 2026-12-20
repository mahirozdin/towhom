-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.30 — the Idempotency-Key of `POST /v1/mailbox-grants` (ADR-0010, ADR-0011; I-09; docs/api/rest.md).
--   * The create was idempotent by state only: a delayed retry after another manager revoked the grant found no
--     live grant and inserted a fresh one, restoring revoked access.
--   * mailbox_grant_requests: one row per membership and key. `key_hash` is SHA-256 of the client's key,
--     `request_digest` SHA-256 of the request (account, grantee, scope, expiry); `mailbox_grant_id` the grant the
--     request answered (the one it inserted, or the live grant it matched). A retry with the same key and digest
--     replays that grant in its current state (revoked stays revoked); the same key with another digest is a
--     conflict. Hashes only: no key text, no content (I-06). Rows go with the grant (account disconnect), the
--     membership and the organization.
ALTER TABLE mailbox_grants ADD CONSTRAINT mailbox_grants_tenant_id_key UNIQUE (organization_id, id);

CREATE TABLE mailbox_grant_requests (
    id               uuid PRIMARY KEY,
    organization_id  uuid NOT NULL REFERENCES organizations (id),
    membership_id    uuid NOT NULL,
    key_hash         bytea NOT NULL CHECK (octet_length(key_hash) = 32),
    request_digest   bytea NOT NULL CHECK (octet_length(request_digest) = 32),
    mailbox_grant_id uuid,
    revision         bigint NOT NULL DEFAULT 1,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT mailbox_grant_requests_key_key UNIQUE (organization_id, membership_id, key_hash),
    CONSTRAINT mailbox_grant_requests_membership_fkey FOREIGN KEY (organization_id, membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT mailbox_grant_requests_grant_fkey FOREIGN KEY (organization_id, mailbox_grant_id)
        REFERENCES mailbox_grants (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX mailbox_grant_requests_grant_idx ON mailbox_grant_requests (organization_id, mailbox_grant_id);
SELECT towhom_attach_row_conventions('mailbox_grant_requests');

ALTER TABLE mailbox_grant_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE mailbox_grant_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mailbox_grant_requests
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON mailbox_grant_requests TO towhom_app;
