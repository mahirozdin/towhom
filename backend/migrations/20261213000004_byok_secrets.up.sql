-- SPDX-License-Identifier: AGPL-3.0-only
-- P13.04 — BYOK keys in the credential vault (blueprint §11.1; ADR-0005, ADR-0012 D-21; invariants I-09, I-10).
--   * byok_secrets: a member's own model-provider API key, one per (organization, user, provider). The key is
--     sealed exactly like a mailbox credential (envelope encryption, `storage::vault::byok`): ciphertext, nonce
--     and KEK version; the optional custom base URL is bound into the associated data, so a row whose URL was
--     changed does not open. Never stored or returned anywhere else (I-10).
--   * consent: the version of the data-transfer consent text the member accepted, and when. A key is stored only
--     with consent; revoking (or withdrawing consent) is a hard DELETE of the row, effective at once.
--   * reachable only by the vault role `towhom_vault` (the application role has no privilege on it), forced RLS
--     on the organization; the row goes with the membership (ON DELETE CASCADE).
CREATE TABLE byok_secrets (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    user_id         uuid NOT NULL,
    provider        text NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
    base_url        text CHECK (base_url IS NULL OR (length(base_url) BETWEEN 9 AND 2048 AND base_url LIKE 'https://%')),
    ciphertext      bytea NOT NULL CHECK (octet_length(ciphertext) >= 16),
    nonce           bytea NOT NULL CHECK (octet_length(nonce) = 24),
    key_version     integer NOT NULL CHECK (key_version > 0),
    consent_version text NOT NULL CHECK (consent_version ~ '^[A-Za-z0-9._-]{1,64}$'),
    consented_at    timestamptz NOT NULL,
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT byok_secrets_user_provider_key UNIQUE (organization_id, user_id, provider),
    CONSTRAINT byok_secrets_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('byok_secrets');

ALTER TABLE byok_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE byok_secrets FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON byok_secrets
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
REVOKE ALL ON byok_secrets FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON byok_secrets TO towhom_vault;
