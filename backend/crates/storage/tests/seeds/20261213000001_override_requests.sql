-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the override Idempotency-Key upgrade proof: one recorded request of the company member (user
-- a002). Hashes only.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO override_requests (id, organization_id, user_id, key_hash, request_digest)
VALUES ('01900000-0000-7000-8000-0000000f1901', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-00000000a002', decode(repeat('6b', 32), 'hex'), decode(repeat('7c', 32), 'hex'));
SELECT set_config('towhom.organization_id', '', false);
