-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the webhook-delivery upgrade proof: one approval event of a seeded account. IDs, codes and
-- times only; no content.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO webhook_events (id, organization_id, mailbox_account_id, event_type, schema_version, data, occurred_at)
VALUES ('01900000-0000-7000-8000-0000000f5e01', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', 'approval.requested', 1,
        '{"approval_id": "01900000-0000-7000-8000-0000000f3a01", "action": "send"}', '2026-12-13T19:00:00Z');
SELECT set_config('towhom.organization_id', '', false);
