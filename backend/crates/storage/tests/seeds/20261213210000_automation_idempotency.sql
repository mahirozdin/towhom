-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the automation-policy upgrade proof: one draft-only policy of the company member on a seeded
-- account with its creating idempotency key and definition digest. Configuration only; no content.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO automation_policies (id, organization_id, membership_id, mailbox_account_id, definition, triggers,
                                 allowed_actions, status, expires_at, create_key, create_digest)
VALUES ('01900000-0000-7000-8000-0000000f7a01', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-00000000c002', '01900000-0000-7000-8000-0000000a0001',
        '{"name": "Acknowledge", "send_mode": "draft_only"}', '[{"type": "message.received"}]', '{draft}', 'draft',
        '2027-06-01T00:00:00Z', 'create-1', decode(repeat('3d', 32), 'hex'));
SELECT set_config('towhom.organization_id', '', false);
