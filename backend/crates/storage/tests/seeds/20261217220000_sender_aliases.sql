-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the sender-alias upgrade proof (P12.21): one declared, still unverified alias of the Stalwart
-- account seeded for the account-servers proof, declared by the company organization's owner. The ciphertext is
-- envelope-shaped filler and the hash repeated bytes only.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO sender_aliases (id, organization_id, mailbox_account_id, address_enc, address_hash, hash_key_version,
                            created_by_membership_id) VALUES
    ('01900000-0000-7000-8000-0000000a2701', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a2501', decode('01' || repeat('00', 60), 'hex'), decode(repeat('a7', 32), 'hex'),
     1, '01900000-0000-7000-8000-00000000c002');
SELECT set_config('towhom.organization_id', '', false);
