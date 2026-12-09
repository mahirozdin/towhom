-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P5.13 upgrade proof: two recorded actions on the seeded account (a desired-state flag
-- change and a move into the seeded inbox), requested by the company owner (membership c002).
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                              message_ids, desired_value, target_folder_id, requested_by_membership_id) VALUES
    ('01900000-0000-7000-8000-0000000f0001', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'act-2', decode(repeat('d5', 32), 'hex'), 'set_read',
     '{01900000-0000-7000-8000-0000000a0006}', true, NULL, '01900000-0000-7000-8000-00000000c002'),
    ('01900000-0000-7000-8000-0000000f0002', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'act-3', decode(repeat('d6', 32), 'hex'), 'move',
     '{01900000-0000-7000-8000-0000000a0006}', NULL, '01900000-0000-7000-8000-0000000a0004',
     '01900000-0000-7000-8000-00000000c002');
