-- SPDX-License-Identifier: AGPL-3.0-only
-- P10.07 — reverse of 20261214000001_task_correction.up.sql: task corrections are dropped (view state only).
DELETE FROM user_overrides WHERE kind = 'task_correction';
ALTER TABLE user_overrides DROP CONSTRAINT user_overrides_kind_check;
ALTER TABLE user_overrides DROP CONSTRAINT user_overrides_target_check;
ALTER TABLE user_overrides
    ADD CONSTRAINT user_overrides_kind_check CHECK (kind IN ('vip', 'never_important', 'screener_allow',
        'screener_deny', 'message_correction', 'category_correction')),
    ADD CONSTRAINT user_overrides_target_check CHECK (
        (kind IN ('message_correction', 'category_correction')
            AND message_id IS NOT NULL AND mailbox_account_id IS NOT NULL
            AND sender_hash IS NULL AND sender_key_version IS NULL)
        OR (kind IN ('vip', 'never_important', 'screener_allow', 'screener_deny')
            AND message_id IS NULL AND sender_hash IS NOT NULL AND sender_key_version IS NOT NULL));
