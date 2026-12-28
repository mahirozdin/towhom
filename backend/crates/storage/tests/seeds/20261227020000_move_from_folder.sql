-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the P22.33 upgrade proof: a move of the seeded account that names the folder it leaves.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name) VALUES
    ('01900000-0000-7000-8000-0000000a0033', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'mb-label-33', 'Aile');
INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                              message_ids, target_folder_id, from_folder_id, requested_by_membership_id) VALUES
    ('01900000-0000-7000-8000-0000000f0033', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'act-33', decode(repeat('d8', 32), 'hex'), 'move',
     '{01900000-0000-7000-8000-0000000a0006}', '01900000-0000-7000-8000-0000000a0004',
     '01900000-0000-7000-8000-0000000a0033', '01900000-0000-7000-8000-00000000c002');
SELECT set_config('towhom.organization_id', '', false);
