-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P8.08 upgrade proof: the seeded message's own Message-ID key and one reference key
-- (keyed hashes, never the ids), and its thread's subject hash.
INSERT INTO message_thread_keys (id, organization_id, mailbox_account_id, message_id, kind, key_hash, key_version)
VALUES ('01900000-0000-7000-8000-0000000a1101', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a1006', 'id',
        decode(repeat('a1', 32), 'hex'), 1),
       ('01900000-0000-7000-8000-0000000a1102', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a1006', 'ref',
        decode(repeat('b2', 32), 'hex'), 1);
UPDATE threads SET subject_hash = decode(repeat('c3', 32), 'hex'), subject_key_version = 1
 WHERE id = '01900000-0000-7000-8000-0000000a0005';
