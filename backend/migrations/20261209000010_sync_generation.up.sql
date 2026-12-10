-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.07 — snapshot generation per message for the PostgreSQL SyncStore (blueprint §8.1–§8.3, ADR-0006, I-06, I-09).
--   * messages.sync_generation: the provider snapshot generation that last reported the row. The last page of a
--     generation tombstones the account's live rows of older generations it did not see (reconciliation and the
--     scoped resync after `cursor_invalid`); rows stay visible until that page commits, so pending actions keep
--     their targets meanwhile. An ID count only: no content (I-06). Tenant scope is unchanged (existing RLS).
--   * Index plan: the sweep reads the account's live rows below a generation.

ALTER TABLE messages
    ADD COLUMN sync_generation bigint NOT NULL DEFAULT 1 CHECK (sync_generation > 0);
CREATE INDEX messages_account_generation_idx ON messages (mailbox_account_id, sync_generation)
    WHERE deleted_at IS NULL;
