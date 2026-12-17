-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the account-servers upgrade proof: one Stalwart account of the seeded company organization
-- with envelope-shaped filler as its stored servers. Hashes are repeated bytes only.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                              identity_key_version, email_enc, servers_enc, connection_state) VALUES
    ('01900000-0000-7000-8000-0000000a2501', '01900000-0000-7000-8000-00000000b002', 'shared', 'stalwart', 'jmap',
     decode(repeat('a5', 32), 'hex'), 1, decode('01' || repeat('00', 60), 'hex'),
     decode('01' || repeat('00', 80), 'hex'), 'connected');
SELECT set_config('towhom.organization_id', '', false);
