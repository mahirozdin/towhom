-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the P20.26 upgrade proof: a move of the seeded account that names a further folder.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                              message_ids, target_folder_id, also_folder_ids, requested_by_membership_id) VALUES
    ('01900000-0000-7000-8000-0000000f0026', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'act-26', decode(repeat('d7', 32), 'hex'), 'move',
     '{01900000-0000-7000-8000-0000000a0006}', '01900000-0000-7000-8000-0000000a0004',
     '{01900000-0000-7000-8000-0000000a0005}', '01900000-0000-7000-8000-00000000c002');
SELECT set_config('towhom.organization_id', '', false);
