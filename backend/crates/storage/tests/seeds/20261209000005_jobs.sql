-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P5.10 upgrade proof: a coalescing sync job with a cursor hint, and a dead letter.
INSERT INTO jobs (id, organization_id, mailbox_account_id, type, ref_id, priority, coalesce_key, cursor_hint_enc)
VALUES ('01900000-0000-7000-8000-0000000c0001', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', 'sync.delta', NULL, 2,
        'sync.delta:01900000-0000-7000-8000-0000000a0001', decode('01' || repeat('ab', 48), 'hex'));
INSERT INTO job_dead_letters (id, organization_id, job_id, mailbox_account_id, type, ref_id, attempts, error_code,
                              dead_at)
VALUES ('01900000-0000-7000-8000-0000000c0002', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000c0003', '01900000-0000-7000-8000-0000000a0001', 'classify',
        '01900000-0000-7000-8000-0000000a0006', 8, 'provider_timeout', '2026-12-09T08:00:00Z');
