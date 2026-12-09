-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P8.03 upgrade proof: the seeded account's lease, held by one worker at epoch 3.
INSERT INTO connection_leases (id, organization_id, mailbox_account_id, lease_owner, lease_epoch, lease_expires_at)
VALUES ('01900000-0000-7000-8000-0000000f1001', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', 'worker-1', 3, '2026-12-09T08:01:00Z');
