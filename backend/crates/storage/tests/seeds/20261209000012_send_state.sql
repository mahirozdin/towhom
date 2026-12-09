-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P8.09 upgrade proof: a provider draft of the seeded account composed by the company owner
-- (membership c002) and its send request in the undo window.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO provider_drafts (id, organization_id, mailbox_account_id, created_by_membership_id, provider_key)
VALUES ('01900000-0000-7000-8000-0000000a1201', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-00000000c002',
        'imap:01900000-0000-7000-8000-0000000a0004:7:12');
INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, action,
                              requested_by_membership_id, draft_id, provider_ref, send_state, due_at) VALUES
    ('01900000-0000-7000-8000-0000000f1201', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'send-1', decode(repeat('e7', 32), 'hex'), 'send',
     '01900000-0000-7000-8000-00000000c002', '01900000-0000-7000-8000-0000000a1201',
     'imap:01900000-0000-7000-8000-0000000a0004:7:12', 'pending_undo', '2026-12-09T08:00:10Z');
