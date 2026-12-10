-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P8.07 upgrade proof: a message reported by snapshot generation 2 (the pre-existing seeded
-- message keeps the default generation 1).
INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, flags, size,
                      sync_generation)
VALUES ('01900000-0000-7000-8000-0000000a1006', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', 'jmap:M2', '01900000-0000-7000-8000-0000000a0005',
        '2026-12-09T08:05:00Z', 1, 2048, 2);
