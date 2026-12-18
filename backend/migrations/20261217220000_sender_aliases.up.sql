-- SPDX-License-Identifier: AGPL-3.0-only
-- P12.21 — From aliases (owner decision KR39, ADR-0027; I-06, I-09).
--   * sender_aliases: the From aliases a user declared for an IMAP/SMTP mailbox account. The address is
--     field-encrypted (`address_enc`, context `sender_aliases.address_enc` + row id) and found by its tenant-scoped
--     keyed lookup hash (`address_hash`, purpose `sender-alias`, with its key version): an address is never a key.
--     One live alias per (account, address). `status` is `unverified` until the one test submission (a human action)
--     is accepted (`verified`, `verified_at` set, kept for good) or the provider refuses the sender (`failed`).
--     Removal is a tombstone (`deleted_at`). The row goes with its account (ON DELETE CASCADE: disconnect).
--     JMAP identities are never stored here: they are read live from the provider (`Identity/get`).
CREATE TABLE sender_aliases (
    id                     uuid PRIMARY KEY,
    organization_id        uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id     uuid NOT NULL,
    address_enc            bytea NOT NULL CHECK (towhom_is_field_ciphertext(address_enc)),
    address_hash           bytea NOT NULL CHECK (octet_length(address_hash) = 32),
    hash_key_version       integer NOT NULL CHECK (hash_key_version > 0),
    status                 text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'verified', 'failed')),
    verified_at            timestamptz,
    created_by_membership_id uuid NOT NULL,
    revision               bigint NOT NULL DEFAULT 1,
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now(),
    deleted_at             timestamptz,
    CONSTRAINT sender_aliases_verified_check CHECK ((status = 'verified') = (verified_at IS NOT NULL)),
    CONSTRAINT sender_aliases_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT sender_aliases_membership_fkey FOREIGN KEY (organization_id, created_by_membership_id)
        REFERENCES memberships (organization_id, id)
);
CREATE UNIQUE INDEX sender_aliases_live_key ON sender_aliases (organization_id, mailbox_account_id, address_hash)
    WHERE deleted_at IS NULL;
CREATE INDEX sender_aliases_account_idx ON sender_aliases (organization_id, mailbox_account_id, created_at);
SELECT towhom_attach_row_conventions('sender_aliases');

ALTER TABLE sender_aliases ENABLE ROW LEVEL SECURITY;
ALTER TABLE sender_aliases FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sender_aliases
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE ON sender_aliases TO towhom_app;
