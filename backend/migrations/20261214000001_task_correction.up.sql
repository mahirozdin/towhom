-- SPDX-License-Identifier: AGPL-3.0-only
-- P10.07 — task correction (ADR-0024, UX-08; docs/architecture/decision-engine.md "User overrides").
-- A per-message `task_correction` says `action_required` and/or `reply_expected` do not apply to the message
-- (value `{"action_required": false, "reply_expected": false}`, labels only, I-06). Applied last like every override:
-- the task's reason code leaves the user's priority row, the importance decision stays. One row per user, message and
-- kind (the existing unique index `user_overrides_message_kind_key`). Never touches provider state (I-07).
ALTER TABLE user_overrides DROP CONSTRAINT user_overrides_kind_check;
ALTER TABLE user_overrides DROP CONSTRAINT user_overrides_target_check;
ALTER TABLE user_overrides
    ADD CONSTRAINT user_overrides_kind_check CHECK (kind IN ('vip', 'never_important', 'screener_allow',
        'screener_deny', 'message_correction', 'category_correction', 'task_correction')),
    ADD CONSTRAINT user_overrides_target_check CHECK (
        (kind IN ('message_correction', 'category_correction', 'task_correction')
            AND message_id IS NOT NULL AND mailbox_account_id IS NOT NULL
            AND sender_hash IS NULL AND sender_key_version IS NULL)
        OR (kind IN ('vip', 'never_important', 'screener_allow', 'screener_deny')
            AND message_id IS NULL AND sender_hash IS NOT NULL AND sender_key_version IS NOT NULL));
