-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.09 — provider drafts and the send state machine (blueprint §8.5, ADR-0006, ADR-0007, ADR-0011; I-06, I-08,
-- I-09).
--   * provider_drafts: the backend's reference to a draft persisted at the provider (IMAP `APPEND` to Drafts, JMAP
--     `Email/import` + `Email/set`): the provider key and who composed it. Never the draft's content (I-06): the
--     message passes through the backend transiently. `revision` is the draft's optimistic version; an edit names
--     the revision it was made from, so a stale edit is a conflict instead of a silent overwrite.
--   * operation_dedupe records each send request as action `send`: the draft, the provider key of the copy being
--     sent (`provider_ref`), the requesting membership (a human action, I-08), the §8.5 `send_state`, `due_at`
--     (end of the undo window, or the next retry) and `attempts`. The idempotency key + payload digest stay the
--     dedupe rule (same key, other digest → 409).
--   * operation_dedupe_one_live_send_idx: at most one send per draft that is live or may have been delivered —
--     the database's own guard against a second automatic submission. Only `cancelled`, `permanent` (refused
--     before delivery) and `provider_draft` (a paused scheduled send) free the draft for a new send.
--   * Index plan: due sends per account (undo window ended, retry due).

CREATE TABLE provider_drafts (
    id                       uuid PRIMARY KEY,
    organization_id          uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id       uuid NOT NULL,
    created_by_membership_id uuid NOT NULL,
    provider_key             text NOT NULL CHECK (length(provider_key) BETWEEN 1 AND 1100),
    revision                 bigint NOT NULL DEFAULT 1,
    created_at               timestamptz NOT NULL DEFAULT now(),
    updated_at               timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT provider_drafts_tenant_key UNIQUE (organization_id, id),
    CONSTRAINT provider_drafts_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT provider_drafts_membership_fkey FOREIGN KEY (organization_id, created_by_membership_id)
        REFERENCES memberships (organization_id, id)
);
CREATE INDEX provider_drafts_account_idx ON provider_drafts (mailbox_account_id);
SELECT towhom_attach_row_conventions('provider_drafts');

ALTER TABLE provider_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE provider_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON provider_drafts
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON provider_drafts TO towhom_app;

ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_action_shape_check,
    DROP CONSTRAINT operation_dedupe_action_check,
    ADD COLUMN draft_id   uuid,
    ADD COLUMN send_state text CHECK (send_state IN ('provider_draft', 'scheduled', 'pending_undo', 'submitting',
                                                     'accepted', 'sent_reconciled', 'retry_wait', 'permanent',
                                                     'unknown_outcome', 'cancelled')),
    ADD COLUMN due_at     timestamptz,
    ADD COLUMN attempts   integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    ADD CONSTRAINT operation_dedupe_action_check
        CHECK (action IN ('set_read', 'set_flagged', 'archive', 'move', 'trash', 'send')),
    ADD CONSTRAINT operation_dedupe_action_shape_check CHECK (
        action IS NULL OR (
            requested_by_membership_id IS NOT NULL
            AND CASE WHEN action = 'send' THEN
                    draft_id IS NOT NULL AND provider_ref IS NOT NULL AND message_ids IS NULL
                    AND target_folder_id IS NULL AND desired_value IS NULL
                ELSE
                    draft_id IS NULL
                    AND message_ids IS NOT NULL AND cardinality(message_ids) BETWEEN 1 AND 100
                    AND ((action IN ('set_read', 'set_flagged')) = (desired_value IS NOT NULL))
                    AND ((action = 'move') = (target_folder_id IS NOT NULL))
                END)),
    ADD CONSTRAINT operation_dedupe_send_shape_check
        CHECK ((action IS NOT DISTINCT FROM 'send') = (send_state IS NOT NULL)),
    ADD CONSTRAINT operation_dedupe_draft_fkey FOREIGN KEY (organization_id, draft_id)
        REFERENCES provider_drafts (organization_id, id) ON DELETE CASCADE;

CREATE UNIQUE INDEX operation_dedupe_one_live_send_idx ON operation_dedupe (draft_id)
    WHERE action = 'send' AND send_state NOT IN ('cancelled', 'permanent', 'provider_draft');
CREATE INDEX operation_dedupe_send_due_idx ON operation_dedupe (mailbox_account_id, due_at)
    WHERE send_state IN ('pending_undo', 'retry_wait');
