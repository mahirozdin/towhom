-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the mailbox grant Idempotency-Key upgrade proof: one recorded request of the company owner
-- (membership c002) that answered the seeded team grant. Hashes only.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO mailbox_grant_requests (id, organization_id, membership_id, key_hash, request_digest, mailbox_grant_id)
VALUES ('01900000-0000-7000-8000-0000000f1a01', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-00000000c002', decode(repeat('6c', 32), 'hex'), decode(repeat('7d', 32), 'hex'),
        '01900000-0000-7000-8000-0000000a0002');
SELECT set_config('towhom.organization_id', '', false);
