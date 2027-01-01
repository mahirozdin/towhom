-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the user folder upgrade proof (P25.03): one pinned folder of the company member (user a001), a
-- message placed in it, the operation that made it and one recorded request. Ciphertexts are envelope-shaped filler.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO user_folders (id, organization_id, user_id, folder_id, name_enc, icon, color, definition_enc,
                          position, pin_position, pinned_by) VALUES
    ('01900000-0000-7000-8000-0000000a2901', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', '01900000-0000-7000-8000-0000000a2911',
     decode('01' || repeat('00', 60), 'hex'), 'folder', 3, decode('01' || repeat('00', 80), 'hex'),
     1, 1, '01900000-0000-7000-8000-0000000a2903');
INSERT INTO folder_placements (id, organization_id, user_id, mailbox_account_id, message_id, place, folder_id) VALUES
    ('01900000-0000-7000-8000-0000000a2902', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', '01900000-0000-7000-8000-0000000a0001',
     '01900000-0000-7000-8000-0000000a0006', 'folder', '01900000-0000-7000-8000-0000000a2911');
INSERT INTO folder_operations (id, organization_id, user_id, seq, key_hash, request_digest, payload_enc) VALUES
    ('01900000-0000-7000-8000-0000000a2903', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', 1, decode(repeat('5a', 32), 'hex'), decode(repeat('5b', 32), 'hex'),
     decode('01' || repeat('00', 80), 'hex'));
INSERT INTO folder_requests (id, organization_id, user_id, key_hash, request_digest) VALUES
    ('01900000-0000-7000-8000-0000000a2904', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', decode(repeat('5c', 32), 'hex'), decode(repeat('5d', 32), 'hex'));
SELECT set_config('towhom.organization_id', '', false);
