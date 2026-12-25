-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the sender-name upgrade proof: one account of the seeded company organization with envelope-shaped
-- filler as its name. Hashes are repeated bytes only.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                              identity_key_version, email_enc, sender_name_enc, connection_state) VALUES
    ('01900000-0000-7000-8000-0000000a2107', '01900000-0000-7000-8000-00000000b002', 'shared', 'fastmail', 'jmap',
     decode(repeat('b7', 32), 'hex'), 1, decode('01' || repeat('00', 60), 'hex'),
     decode('01' || repeat('00', 60), 'hex'), 'connected');
SELECT set_config('towhom.organization_id', '', false);
