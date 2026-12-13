-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P10.08 upgrade proof: one opaque push event for the company member (user a002) on the
-- seeded message. IDs and counts only.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO push_events (id, organization_id, user_id, mailbox_account_id, message_id, kind, event_id, attempted,
                         accepted)
VALUES ('01900000-0000-7000-8000-0000000f1801', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-00000000a002', '01900000-0000-7000-8000-0000000a0001',
        '01900000-0000-7000-8000-0000000a0006', 'mail', decode(repeat('5a', 16), 'hex'), 1, 1);
SELECT set_config('towhom.organization_id', '', false);
