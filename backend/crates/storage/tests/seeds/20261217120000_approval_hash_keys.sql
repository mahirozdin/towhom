-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the keyed-approval-hash upgrade proof: a pending agent send approval recorded with field hash key
-- version 1 next to the unkeyed row seeded by 20261213170000. Hashes are repeated bytes only; no content.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO approvals (id, organization_id, requester_type, requester_id, action, exact_payload_hash,
                       mailbox_account_id, recipients_hash, expires_at, draft_id, draft_revision, idempotency_key,
                       hash_key_version)
VALUES ('01900000-0000-7000-8000-0000000f3a02', '01900000-0000-7000-8000-00000000b002', 'agent',
        '01900000-0000-7000-8000-0000000f2a01', 'send', decode(repeat('c9', 32), 'hex'),
        '01900000-0000-7000-8000-0000000a0001', decode(repeat('d0', 32), 'hex'), '2026-12-18T08:00:00Z',
        '01900000-0000-7000-8000-0000000a1201', 1, 'request-2', 1);
SELECT set_config('towhom.organization_id', '', false);
