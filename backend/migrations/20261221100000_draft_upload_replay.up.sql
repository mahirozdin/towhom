-- SPDX-License-Identifier: AGPL-3.0-only
-- P12.34 — a draft attachment upload is replayed by its Idempotency-Key (`POST /v1/drafts/{id}/attachments`,
-- docs/architecture/sync.md "Draft attachments"; I-06, I-09).
--   * An upload whose answer is lost may or may not have committed the next revision, and another editor's save
--     looks the same from the client. draft_upload_marks records which request made a draft's latest upload:
--     `upload_digest` is the SHA-256 of that request (member, Idempotency-Key, draft, base revision, file name, type
--     and bytes; never the key, the name or a byte of the file itself) and `upload_revision` the draft revision it
--     saved. A retry of the same request that finds the draft still at that revision is answered with the current
--     copy's parts instead of `409`; any other write moves the draft past `upload_revision`, so a retry after it stays
--     a conflict.
--   * One row per draft (the latest upload), kept in its own table because every update of provider_drafts bumps
--     the draft's optimistic revision. Rows go with the draft (account disconnect, organization erasure).
CREATE TABLE draft_upload_marks (
    id               uuid PRIMARY KEY,
    organization_id  uuid NOT NULL REFERENCES organizations (id),
    upload_digest    bytea NOT NULL CHECK (octet_length(upload_digest) = 32),
    upload_revision  bigint NOT NULL CHECK (upload_revision > 1),
    revision         bigint NOT NULL DEFAULT 1,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT draft_upload_marks_draft_fkey FOREIGN KEY (organization_id, id)
        REFERENCES provider_drafts (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('draft_upload_marks');

ALTER TABLE draft_upload_marks ENABLE ROW LEVEL SECURITY;
ALTER TABLE draft_upload_marks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON draft_upload_marks
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON draft_upload_marks TO towhom_app;
