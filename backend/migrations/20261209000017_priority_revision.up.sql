-- SPDX-License-Identifier: AGPL-3.0-only
-- P9.12 — a member's priority survives a shared classification (docs/architecture/decision-engine.md, I-09).
-- `classifications` is one row per message, shared by every member who reads it; `priorities` is per user. The
-- commit needs to know which message revision a user's priority was decided for, so a `pending` of the same
-- revision never replaces that user's own classified decision while another member's classified result does not
-- discard it. NULL: decided before this migration (revision unknown, treated as older than any commit).
-- A revision number only: no content (I-06).

ALTER TABLE priorities
    ADD COLUMN message_revision bigint CHECK (message_revision > 0);
