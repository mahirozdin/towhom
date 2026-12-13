-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.03 — approval queue binding (UX-16; blueprint §12.2, §13.2; ADR-0011; I-06, I-08, I-09).
--   * draft_id / draft_revision: the provider draft and the exact revision an agent send approval is bound to. The
--     revision moves on every edit, so an edited draft no longer matches its approval; deleting the draft removes
--     the approval with it. Both set or both unset.
--   * idempotency_key: the requesting call's `Idempotency-Key`, unique per requester; a repeat requests nothing.
--   * operation_id: the send operation that used an approved approval (single use: set once, never cleared).
-- The exact payload stays a SHA-256 (`exact_payload_hash`, `recipients_hash`); no subject, body or address is
-- stored (I-06).
ALTER TABLE approvals
    ADD COLUMN draft_id uuid,
    ADD COLUMN draft_revision bigint CHECK (draft_revision IS NULL OR draft_revision >= 1),
    ADD COLUMN idempotency_key text CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 255),
    ADD COLUMN operation_id uuid,
    ADD CONSTRAINT approvals_draft_shape_check CHECK ((draft_id IS NULL) = (draft_revision IS NULL)),
    ADD CONSTRAINT approvals_used_check CHECK (operation_id IS NULL OR decision = 'approved'),
    ADD CONSTRAINT approvals_draft_fkey FOREIGN KEY (organization_id, draft_id)
        REFERENCES provider_drafts (organization_id, id) ON DELETE CASCADE;
CREATE UNIQUE INDEX approvals_idempotency_key ON approvals (organization_id, requester_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE UNIQUE INDEX approvals_operation_key ON approvals (organization_id, operation_id)
    WHERE operation_id IS NOT NULL;
CREATE INDEX approvals_draft_idx ON approvals (organization_id, draft_id) WHERE draft_id IS NOT NULL;
