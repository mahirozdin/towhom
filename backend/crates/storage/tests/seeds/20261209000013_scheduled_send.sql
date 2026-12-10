-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P8.10 upgrade proof: a second provider draft of the seeded account and its send scheduled
-- for a later time (`scheduled`, with `scheduled_for`).
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO provider_drafts (id, organization_id, mailbox_account_id, created_by_membership_id, provider_key)
VALUES ('01900000-0000-7000-8000-0000000a1301', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-00000000c002',
        'imap:01900000-0000-7000-8000-0000000a0004:7:13');
INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                              requested_by_membership_id, draft_id, provider_ref, send_state, due_at,
                              scheduled_for) VALUES
    ('01900000-0000-7000-8000-0000000f1301', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'send-sched-1', decode(repeat('e8', 32), 'hex'), 'send',
     '01900000-0000-7000-8000-00000000c002', '01900000-0000-7000-8000-0000000a1301',
     'imap:01900000-0000-7000-8000-0000000a0004:7:13', 'scheduled', '2026-12-09T09:00:00Z',
     '2026-12-09T09:00:00Z');
