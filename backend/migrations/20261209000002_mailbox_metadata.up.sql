-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.05 — mailbox and message metadata schema (docs/architecture/data-model.md#mailbox-and-message-metadata;
-- blueprint §9.4; invariants I-06, I-09, I-10, I-15).
--   * mailbox_accounts, mailbox_grants, provider_secrets, folders, threads, messages, message_locations,
--     participants, attachment_meta;
--   * metadata only: no body, raw MIME, snippet, attachment-bytes, prompt or embedding column (I-06);
--   * content-derived PII (address, subject, display name, file name) is stored only field-encrypted
--     (`*_enc`, the self-describing envelope of `storage::field`: format byte 0x01, key version, 24-byte nonce,
--     XChaCha20-Poly1305 ciphertext + tag, at least 45 bytes); values that need lookup carry a tenant-scoped
--     keyed hash (`*_hash`, HMAC-SHA-256, 32 bytes) plus the hash key version, so keys can rotate. Keys live
--     outside the database (KMS / secret store, P5.08);
--   * the provider credential belongs to the mailbox account; `provider_secrets` is reachable only by the
--     dedicated `towhom_vault` role, the application role `towhom_app` has no privilege on it (I-10);
--   * every table is tenant-owned (organization_id, forced RLS, tenant-inclusive composite FKs, I-09), and a
--     message, its thread, folders, locations, participants and attachments are pinned to one mailbox account
--     by composite keys (threads never span accounts);
--   * disconnecting a mailbox is a hard `DELETE FROM mailbox_accounts`: secret, grants and all metadata go
--     with it (ON DELETE CASCADE, blueprint §9.2).
-- Roles are cluster-wide: they are created when missing (the migration role needs CREATEROLE, or operations
-- create them first) and never dropped by the down migration.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_app') THEN
        CREATE ROLE towhom_app NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'towhom_vault') THEN
        CREATE ROLE towhom_vault NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
    END IF;
END;
$$;

-- Shape check for a field-encrypted value (storage::field::FORMAT_V1 / MIN_CIPHERTEXT_LEN). It cannot prove
-- encryption, but it refuses plaintext and empty values written by mistake.
CREATE FUNCTION towhom_is_field_ciphertext(value bytea) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$ SELECT value IS NULL OR (octet_length(value) >= 45 AND get_byte(value, 0) = 1) $$;

CREATE TABLE mailbox_accounts (
    id                     uuid PRIMARY KEY,
    organization_id        uuid NOT NULL REFERENCES organizations (id),
    kind                   text NOT NULL CHECK (kind IN ('personal', 'shared', 'delegated')),
    provider_preset        text NOT NULL CHECK (length(provider_preset) BETWEEN 1 AND 64),
    protocol               text NOT NULL CHECK (protocol IN ('imap', 'jmap')),
    -- Provider identity (normalized login address or JMAP account), unique per organization, looked up by
    -- keyed hash only; the address itself is field-encrypted.
    external_identity_hash bytea NOT NULL CHECK (octet_length(external_identity_hash) = 32),
    identity_key_version   integer NOT NULL CHECK (identity_key_version > 0),
    email_enc              bytea NOT NULL CHECK (towhom_is_field_ciphertext(email_enc)),
    capabilities           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(capabilities) = 'object'),
    connection_state       text NOT NULL DEFAULT 'pending'
        CHECK (connection_state IN ('pending', 'connected', 'degraded', 'auth_required', 'disabled')),
    disabled_at            timestamptz,
    revision               bigint NOT NULL DEFAULT 1,
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT mailbox_accounts_org_id_key UNIQUE (organization_id, id),
    CONSTRAINT mailbox_accounts_identity_key UNIQUE (organization_id, protocol, external_identity_hash)
);
SELECT towhom_attach_row_conventions('mailbox_accounts');

-- (mailbox_account, grantee: member or team, scope). Live grant = revoked_at IS NULL and not expired.
CREATE TABLE mailbox_grants (
    id                       uuid PRIMARY KEY,
    organization_id          uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id       uuid NOT NULL,
    grantee_type             text NOT NULL CHECK (grantee_type IN ('member', 'team')),
    grantee_membership_id    uuid,
    grantee_team_id          uuid,
    scope                    text NOT NULL CHECK (scope IN ('read', 'draft', 'send_as', 'send_on_behalf', 'manage')),
    granted_by_membership_id uuid NOT NULL,
    expires_at               timestamptz,
    revoked_at               timestamptz,
    revision                 bigint NOT NULL DEFAULT 1,
    created_at               timestamptz NOT NULL DEFAULT now(),
    updated_at               timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT mailbox_grants_grantee_check CHECK (
        (grantee_type = 'member' AND grantee_membership_id IS NOT NULL AND grantee_team_id IS NULL)
        OR (grantee_type = 'team' AND grantee_team_id IS NOT NULL AND grantee_membership_id IS NULL)),
    CONSTRAINT mailbox_grants_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT mailbox_grants_membership_fkey FOREIGN KEY (organization_id, grantee_membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT mailbox_grants_team_fkey FOREIGN KEY (organization_id, grantee_team_id)
        REFERENCES teams (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT mailbox_grants_granted_by_fkey FOREIGN KEY (organization_id, granted_by_membership_id)
        REFERENCES memberships (organization_id, id)
);
CREATE UNIQUE INDEX mailbox_grants_live_key ON mailbox_grants
    (mailbox_account_id, grantee_type, coalesce(grantee_membership_id, grantee_team_id), scope)
    WHERE revoked_at IS NULL;
CREATE INDEX mailbox_grants_membership_idx ON mailbox_grants (organization_id, grantee_membership_id)
    WHERE revoked_at IS NULL;
CREATE INDEX mailbox_grants_team_idx ON mailbox_grants (organization_id, grantee_team_id)
    WHERE revoked_at IS NULL;
SELECT towhom_attach_row_conventions('mailbox_grants');

-- The credential of one mailbox account (vault, I-10). Envelope format and writer arrive with P5.08; deleted
-- immediately on disconnect (hard delete, no tombstone, so a restore cannot bring it back unnoticed).
CREATE TABLE provider_secrets (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    ciphertext         bytea NOT NULL CHECK (octet_length(ciphertext) >= 16),
    nonce              bytea NOT NULL CHECK (octet_length(nonce) BETWEEN 12 AND 24),
    key_version        integer NOT NULL CHECK (key_version > 0),
    auth_method        text NOT NULL CHECK (auth_method IN ('password', 'app_password', 'oauth2')),
    refresh_status     text NOT NULL DEFAULT 'not_applicable'
        CHECK (refresh_status IN ('not_applicable', 'ok', 'refreshing', 'failed', 'revoked')),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT provider_secrets_account_key UNIQUE (mailbox_account_id),
    CONSTRAINT provider_secrets_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('provider_secrets');

CREATE TABLE folders (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    provider_id        text NOT NULL CHECK (length(provider_id) BETWEEN 1 AND 1024),
    name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 1024),
    role               text CHECK (role IN ('inbox', 'sent', 'drafts', 'trash', 'junk', 'archive', 'all',
                                            'flagged', 'important')),
    uidvalidity        bigint CHECK (uidvalidity BETWEEN 1 AND 4294967295),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    deleted_at         timestamptz,
    CONSTRAINT folders_account_id_key UNIQUE (organization_id, mailbox_account_id, id),
    CONSTRAINT folders_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX folders_provider_live_key ON folders (mailbox_account_id, provider_id) WHERE deleted_at IS NULL;
SELECT towhom_attach_row_conventions('folders');

CREATE TABLE threads (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    provider_thread_id text CHECK (length(provider_thread_id) BETWEEN 1 AND 1024),
    last_activity_at   timestamptz NOT NULL,
    confidence         text NOT NULL CHECK (confidence IN ('low', 'medium', 'high')),
    status             text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'closed')),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    deleted_at         timestamptz,
    CONSTRAINT threads_account_id_key UNIQUE (organization_id, mailbox_account_id, id),
    CONSTRAINT threads_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX threads_account_activity_idx ON threads (mailbox_account_id, last_activity_at DESC, id);
SELECT towhom_attach_row_conventions('threads');

-- No body: no body, raw MIME, snippet, preview or attachment column, ever (I-06). `provider_key` is the
-- canonical text of domain::provider::ProviderKey; RFC Message-ID is not unique and not a key.
CREATE TABLE messages (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    provider_key       text NOT NULL CHECK (length(provider_key) BETWEEN 1 AND 1100),
    thread_id          uuid NOT NULL,
    received_at        timestamptz NOT NULL,
    subject_enc        bytea CHECK (towhom_is_field_ciphertext(subject_enc)),
    -- domain::mail::MessageFlags bits: 1 seen, 2 flagged, 4 answered, 8 draft.
    flags              smallint NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 15),
    size               bigint NOT NULL CHECK (size >= 0),
    metadata_version   integer NOT NULL DEFAULT 1 CHECK (metadata_version > 0),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    deleted_at         timestamptz,
    CONSTRAINT messages_account_id_key UNIQUE (organization_id, mailbox_account_id, id),
    CONSTRAINT messages_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT messages_thread_fkey FOREIGN KEY (organization_id, mailbox_account_id, thread_id)
        REFERENCES threads (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX messages_provider_live_key ON messages (mailbox_account_id, provider_key)
    WHERE deleted_at IS NULL;
CREATE INDEX messages_account_received_idx ON messages (mailbox_account_id, received_at DESC, id);
CREATE INDEX messages_account_thread_idx ON messages (mailbox_account_id, thread_id, received_at);
SELECT towhom_attach_row_conventions('messages');

-- One row per folder/label holding the message (label membership); flags as seen in that location.
CREATE TABLE message_locations (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    message_id         uuid NOT NULL,
    folder_id          uuid NOT NULL,
    provider_uid       bigint CHECK (provider_uid BETWEEN 1 AND 4294967295),
    flags              smallint NOT NULL DEFAULT 0 CHECK (flags BETWEEN 0 AND 15),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT message_locations_folder_message_key UNIQUE (folder_id, message_id),
    CONSTRAINT message_locations_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE,
    CONSTRAINT message_locations_folder_fkey FOREIGN KEY (organization_id, mailbox_account_id, folder_id)
        REFERENCES folders (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX message_locations_message_idx ON message_locations (message_id);
SELECT towhom_attach_row_conventions('message_locations');

-- Sender and recipients. The address is field-encrypted and looked up by its tenant-scoped keyed hash; an
-- email address is never a key. BCC rows are scope-restricted by the read path (role = 'bcc').
CREATE TABLE participants (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    message_id         uuid NOT NULL,
    role               text NOT NULL CHECK (role IN ('from', 'sender', 'reply_to', 'to', 'cc', 'bcc')),
    position           smallint NOT NULL CHECK (position >= 0),
    address_enc        bytea NOT NULL CHECK (towhom_is_field_ciphertext(address_enc)),
    keyed_lookup_hash  bytea NOT NULL CHECK (octet_length(keyed_lookup_hash) = 32),
    lookup_key_version integer NOT NULL CHECK (lookup_key_version > 0),
    display_name_enc   bytea CHECK (towhom_is_field_ciphertext(display_name_enc)),
    created_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT participants_message_role_position_key UNIQUE (message_id, role, position),
    CONSTRAINT participants_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX participants_lookup_idx ON participants (organization_id, keyed_lookup_hash);

-- No bytes: attachment content is streamed from the provider on demand, never stored (I-06).
CREATE TABLE attachment_meta (
    id                     uuid PRIMARY KEY,
    organization_id        uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id     uuid NOT NULL,
    message_id             uuid NOT NULL,
    provider_attachment_id text NOT NULL CHECK (length(provider_attachment_id) BETWEEN 1 AND 1024),
    filename_enc           bytea CHECK (towhom_is_field_ciphertext(filename_enc)),
    size                   bigint NOT NULL CHECK (size >= 0),
    mime_type              text NOT NULL CHECK (length(mime_type) BETWEEN 3 AND 255),
    created_at             timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT attachment_meta_message_part_key UNIQUE (message_id, provider_attachment_id),
    CONSTRAINT attachment_meta_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);

-- Row-level security (I-09): the row's organization is the request's organization.
DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['mailbox_accounts', 'mailbox_grants', 'provider_secrets', 'folders', 'threads',
                             'messages', 'message_locations', 'participants', 'attachment_meta'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON %I '
                       'USING (organization_id = towhom_current_organization_id()) '
                       'WITH CHECK (organization_id = towhom_current_organization_id())', t);
    END LOOP;
END;
$$;

-- Role separation (I-10): the application role reaches every metadata table but never the vault table; the
-- vault role reaches only the vault table. A later migration grants its new tables to towhom_app explicitly.
-- (Named tables, not ALL TABLES: SQLx's `_sqlx_migrations` bookkeeping stays out of reach.)
GRANT USAGE ON SCHEMA public TO towhom_app, towhom_vault;
GRANT SELECT, INSERT, UPDATE, DELETE ON
    organizations, users, memberships, teams, team_members, idp_configs, policies, devices,
    mailbox_accounts, mailbox_grants, folders, threads, messages, message_locations, participants,
    attachment_meta
    TO towhom_app;
REVOKE ALL ON provider_secrets FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON provider_secrets TO towhom_vault;
