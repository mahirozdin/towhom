-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.08 — header-chain threading keys (blueprint §8.6, ADR-0006, I-06, I-09).
--   * message_thread_keys: one row per threading id of a message — its own `Message-ID` (kind `id`) and each
--     `In-Reply-To` / `References` id (kind `ref`) — as a tenant-scoped keyed hash (HMAC-SHA-256, purpose
--     `message-id`) with its key version. Never the id itself and no other header (I-06). Two messages of one
--     account that share any key belong to one thread; a lookup is always account-scoped, so threads never span
--     accounts. Rows follow their message (cascade on the composite tenant key).
--   * threads.subject_hash / subject_key_version: keyed hash (purpose `thread-subject`) of the founding message's
--     normalized subject, for the low-confidence fallback only.
--   * Index plan: key lookup per account; the keys of one message (re-thread, merge).

CREATE TABLE message_thread_keys (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    message_id         uuid NOT NULL,
    kind               text NOT NULL CHECK (kind IN ('id', 'ref')),
    key_hash           bytea NOT NULL CHECK (length(key_hash) = 32),
    key_version        integer NOT NULL CHECK (key_version > 0),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT message_thread_keys_message_key UNIQUE (message_id, kind, key_version, key_hash),
    CONSTRAINT message_thread_keys_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX message_thread_keys_lookup_idx ON message_thread_keys (mailbox_account_id, key_hash);
SELECT towhom_attach_row_conventions('message_thread_keys');

ALTER TABLE message_thread_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE message_thread_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON message_thread_keys
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON message_thread_keys TO towhom_app;

ALTER TABLE threads
    ADD COLUMN subject_hash bytea CHECK (length(subject_hash) = 32),
    ADD COLUMN subject_key_version integer CHECK (subject_key_version > 0),
    ADD CONSTRAINT threads_subject_hash_version_check CHECK ((subject_hash IS NULL) = (subject_key_version IS NULL));
CREATE INDEX threads_account_subject_idx ON threads (mailbox_account_id, subject_hash)
    WHERE subject_hash IS NOT NULL AND deleted_at IS NULL;
