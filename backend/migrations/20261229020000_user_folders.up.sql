-- SPDX-License-Identifier: AGPL-3.0-only
-- P25.03 — a user's own folders and filters (ADR-0037; docs/product/folders.md; I-05, I-06, I-07, I-09).
--   A folder is a view of ToWhom: nothing here is sent to a provider. All rows belong to one user of one organization
--   and go with the membership. Names, filters and the history hold addresses and words the user typed, so they are
--   field-encrypted (`user_folders.name_enc`, `.definition_enc`, `.base_definition_enc`, `folder_operations.payload_enc`,
--   each with the row id); there is no hash of a name. Who writes takes the user's advisory lock first
--   (service::user_folders), so limits and names need no constraint of their own; the eight pins have one anyway.
--
--   * user_folders: `folder_id` is made by the client and unique per user, also after a deletion. `definition_enc` is
--     the filter now. `base_definition_enc` and `base_paused_at` are the folder at the start of the history (NULL: it was
--     made by an operation that can still be undone). `pinned_by` is the operation that set the pin; NULL: the pin button.
--     `notify` is a switch for a later version.
--   * folder_placements: the one place a user gave a message; `none` = no placement now, the row is kept for its start.
--     It goes with the mailbox. A deleted message keeps its row, so readers join live messages.
--   * folder_operations: the operations in the user's order (`seq`), with the Idempotency-Key and request as hashes.
--   * folder_requests: Idempotency-Keys of changes that are no operation; two hashes, no content.
CREATE TABLE user_folders (
    id                  uuid PRIMARY KEY,
    organization_id     uuid NOT NULL REFERENCES organizations (id),
    user_id             uuid NOT NULL,
    folder_id           uuid NOT NULL,
    name_enc            bytea NOT NULL CHECK (towhom_is_field_ciphertext(name_enc)),
    icon                text NOT NULL DEFAULT 'folder' CHECK (icon ~ '^[A-Za-z][A-Za-z0-9-]{0,31}$'),
    color               smallint NOT NULL DEFAULT 0 CHECK (color BETWEEN 0 AND 6),
    definition_enc      bytea NOT NULL CHECK (towhom_is_field_ciphertext(definition_enc)),
    base_definition_enc bytea CHECK (towhom_is_field_ciphertext(base_definition_enc)),
    paused_at           timestamptz,
    base_paused_at      timestamptz,
    position            integer NOT NULL CHECK (position > 0),
    pin_position        smallint CHECK (pin_position BETWEEN 1 AND 8),
    pinned_by           uuid,
    notify              boolean NOT NULL DEFAULT false,
    revision            bigint NOT NULL DEFAULT 1,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    deleted_at          timestamptz,
    CONSTRAINT user_folders_user_folder_key UNIQUE (organization_id, user_id, folder_id),
    CONSTRAINT user_folders_user_pin_key UNIQUE (organization_id, user_id, pin_position)
        DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT user_folders_pin_check CHECK (
        (pin_position IS NULL OR deleted_at IS NULL) AND (pinned_by IS NULL OR pin_position IS NOT NULL)),
    CONSTRAINT user_folders_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('user_folders');

CREATE TABLE folder_placements (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    user_id            uuid NOT NULL,
    mailbox_account_id uuid NOT NULL,
    message_id         uuid NOT NULL,
    place              text NOT NULL CHECK (place IN ('folder', 'primary', 'none')),
    folder_id          uuid,
    base_place         text NOT NULL DEFAULT 'none' CHECK (base_place IN ('folder', 'primary', 'none')),
    base_folder_id     uuid,
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT folder_placements_user_message_key UNIQUE (organization_id, user_id, message_id),
    CONSTRAINT folder_placements_target_check CHECK (
        (place = 'folder') = (folder_id IS NOT NULL) AND (base_place = 'folder') = (base_folder_id IS NOT NULL)),
    CONSTRAINT folder_placements_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE,
    CONSTRAINT folder_placements_folder_fkey FOREIGN KEY (organization_id, user_id, folder_id)
        REFERENCES user_folders (organization_id, user_id, folder_id) DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT folder_placements_base_folder_fkey FOREIGN KEY (organization_id, user_id, base_folder_id)
        REFERENCES user_folders (organization_id, user_id, folder_id) DEFERRABLE INITIALLY DEFERRED,
    CONSTRAINT folder_placements_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX folder_placements_folder_idx ON folder_placements (organization_id, user_id, folder_id);
CREATE INDEX folder_placements_base_folder_idx ON folder_placements (organization_id, user_id, base_folder_id);
CREATE INDEX folder_placements_message_idx ON folder_placements (organization_id, mailbox_account_id, message_id);
SELECT towhom_attach_row_conventions('folder_placements');

CREATE TABLE folder_operations (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    user_id         uuid NOT NULL,
    seq             bigint NOT NULL CHECK (seq > 0),
    key_hash        bytea NOT NULL CHECK (octet_length(key_hash) = 32),
    request_digest  bytea NOT NULL CHECK (octet_length(request_digest) = 32),
    payload_enc     bytea NOT NULL CHECK (towhom_is_field_ciphertext(payload_enc)),
    undone_at       timestamptz,
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT folder_operations_user_seq_key UNIQUE (organization_id, user_id, seq),
    CONSTRAINT folder_operations_user_key_key UNIQUE (organization_id, user_id, key_hash),
    CONSTRAINT folder_operations_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('folder_operations');

CREATE TABLE folder_requests (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    user_id         uuid NOT NULL,
    key_hash        bytea NOT NULL CHECK (octet_length(key_hash) = 32),
    request_digest  bytea NOT NULL CHECK (octet_length(request_digest) = 32),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT folder_requests_user_key_key UNIQUE (organization_id, user_id, key_hash),
    CONSTRAINT folder_requests_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('folder_requests');

ALTER TABLE user_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_folders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON user_folders
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON user_folders TO towhom_app;

ALTER TABLE folder_placements ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_placements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON folder_placements
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON folder_placements TO towhom_app;

ALTER TABLE folder_operations ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_operations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON folder_operations
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON folder_operations TO towhom_app;

ALTER TABLE folder_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE folder_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON folder_requests
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON folder_requests TO towhom_app;
