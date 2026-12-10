-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the P5.11 upgrade proof: the backfilled head of the seeded account is advanced once more.
UPDATE change_feed_heads SET last_seq = last_seq + 1 WHERE mailbox_account_id = '01900000-0000-7000-8000-0000000a0001';
INSERT INTO change_log (id, organization_id, mailbox_account_id, seq, event_id, kind, entity_id, entity_revision)
VALUES ('01900000-0000-7000-8000-0000000d0001', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', 2, '01900000-0000-7000-8000-0000000d0101', 'message.updated',
        '01900000-0000-7000-8000-0000000a0006', 2);
