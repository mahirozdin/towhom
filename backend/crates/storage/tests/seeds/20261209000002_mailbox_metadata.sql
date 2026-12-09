-- SPDX-License-Identifier: AGPL-3.0-only
-- Upgrade seed for 20261209000002_mailbox_metadata (synthetic rows only): one shared mailbox account of the
-- seeded company organization with a grant, a vault row, a folder, a thread, a message with its location,
-- participants and attachment metadata. `*_enc` values are envelope-shaped filler, `*_hash` values 32 bytes.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                              identity_key_version, email_enc, connection_state) VALUES
    ('01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-00000000b002', 'shared', 'fastmail', 'jmap',
     decode(repeat('a1', 32), 'hex'), 1, decode('01' || repeat('00', 60), 'hex'), 'connected');
INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_team_id, scope,
                            granted_by_membership_id) VALUES
    ('01900000-0000-7000-8000-0000000a0002', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'team', '01900000-0000-7000-8000-00000000d001', 'draft',
     '01900000-0000-7000-8000-00000000c002');
INSERT INTO provider_secrets (id, organization_id, mailbox_account_id, ciphertext, nonce, key_version,
                              auth_method) VALUES
    ('01900000-0000-7000-8000-0000000a0003', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', decode(repeat('5e', 48), 'hex'), decode(repeat('0e', 24), 'hex'), 1,
     'app_password');
INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role) VALUES
    ('01900000-0000-7000-8000-0000000a0004', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'mb-inbox', 'Inbox', 'inbox');
INSERT INTO threads (id, organization_id, mailbox_account_id, provider_thread_id, last_activity_at, confidence)
VALUES ('01900000-0000-7000-8000-0000000a0005', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', 'T1', '2026-12-09T08:00:00Z', 'high');
INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, subject_enc,
                      flags, size) VALUES
    ('01900000-0000-7000-8000-0000000a0006', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'jmap:M1', '01900000-0000-7000-8000-0000000a0005',
     '2026-12-09T08:00:00Z', decode('01' || repeat('00', 50), 'hex'), 1, 2048);
INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id) VALUES
    ('01900000-0000-7000-8000-0000000a0007', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a0006',
     '01900000-0000-7000-8000-0000000a0004');
INSERT INTO participants (id, organization_id, mailbox_account_id, message_id, role, position, address_enc,
                          keyed_lookup_hash, lookup_key_version) VALUES
    ('01900000-0000-7000-8000-0000000a0008', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a0006', 'from', 0,
     decode('01' || repeat('11', 50), 'hex'), decode(repeat('b2', 32), 'hex'), 1),
    ('01900000-0000-7000-8000-0000000a0009', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a0006', 'to', 0,
     decode('01' || repeat('22', 50), 'hex'), decode(repeat('c3', 32), 'hex'), 1);
INSERT INTO attachment_meta (id, organization_id, mailbox_account_id, message_id, provider_attachment_id, size,
                             mime_type) VALUES
    ('01900000-0000-7000-8000-0000000a000a', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a0006', 'B1', 512,
     'application/pdf');
SELECT set_config('towhom.organization_id', '', false);
