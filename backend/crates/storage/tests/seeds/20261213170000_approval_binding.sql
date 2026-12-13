-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the approval-binding upgrade proof: one pending agent send approval bound to a seeded provider
-- draft at revision 1 with its request key. Hashes are repeated bytes only; no content.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO approvals (id, organization_id, requester_type, requester_id, action, exact_payload_hash,
                       mailbox_account_id, recipients_hash, expires_at, draft_id, draft_revision, idempotency_key)
VALUES ('01900000-0000-7000-8000-0000000f3a01', '01900000-0000-7000-8000-00000000b002', 'agent',
        '01900000-0000-7000-8000-0000000f2a01', 'send', decode(repeat('a7', 32), 'hex'),
        '01900000-0000-7000-8000-0000000a0001', decode(repeat('b8', 32), 'hex'), '2026-12-14T08:00:00Z',
        '01900000-0000-7000-8000-0000000a1201', 1, 'request-1');
SELECT set_config('towhom.organization_id', '', false);
