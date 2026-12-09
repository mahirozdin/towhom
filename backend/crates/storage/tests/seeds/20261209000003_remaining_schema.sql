-- SPDX-License-Identifier: AGPL-3.0-only
-- Upgrade seed for 20261209000003_remaining_schema (synthetic rows only): one row in every new table, attached to
-- the seeded company organization, its owner (user a001 / membership c002), its Support team and the mailbox
-- account, thread and message of the mailbox seed. `*_enc` values are envelope-shaped filler, hashes 32 bytes.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO classifications (id, organization_id, mailbox_account_id, message_id, message_revision, model_version,
                             taxonomy_version, status, task_outputs, sender_type, confidence, reason_codes) VALUES
    ('01900000-0000-7000-8000-0000000b0001', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a0006', 1, 'decision-candidate-v1', 1,
     'classified', '{"categories": [{"label": "finance", "score": 0.9}]}', 'automated', 0.9, '{payment_deadline}');
INSERT INTO priorities (id, organization_id, user_id, mailbox_account_id, message_id, score, decision, reason_codes)
VALUES ('01900000-0000-7000-8000-0000000b0002', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-00000000a001', '01900000-0000-7000-8000-0000000a0001',
        '01900000-0000-7000-8000-0000000a0006', 0.89, 'important', '{payment_deadline}');
INSERT INTO user_overrides (id, organization_id, user_id, sender_hash, sender_key_version, kind) VALUES
    ('01900000-0000-7000-8000-0000000b0003', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', decode(repeat('b2', 32), 'hex'), 1, 'vip');
INSERT INTO sender_context (id, organization_id, user_id, mailbox_account_id, sender_lookup_hash, lookup_key_version,
                            reply_count, last_contact_at) VALUES
    ('01900000-0000-7000-8000-0000000b0004', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', '01900000-0000-7000-8000-0000000a0001',
     decode(repeat('b2', 32), 'hex'), 1, 3, '2026-12-08T10:00:00Z');
INSERT INTO smart_boxes (id, organization_id, owner_scope, team_id, name, definition, visibility) VALUES
    ('01900000-0000-7000-8000-0000000b0005', '01900000-0000-7000-8000-00000000b002', 'team',
     '01900000-0000-7000-8000-00000000d001', 'Invoices', '{"semantic": "invoices and receipts", "filters": []}',
     'team');
INSERT INTO semantic_box_matches (id, organization_id, box_id, box_version, mailbox_account_id, message_id,
                                  message_revision, score, model_version) VALUES
    ('01900000-0000-7000-8000-0000000b0006', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000b0005', 1, '01900000-0000-7000-8000-0000000a0001',
     '01900000-0000-7000-8000-0000000a0006', 1, 0.8, 'decision-candidate-v1');
INSERT INTO sync_states (id, organization_id, mailbox_account_id, folder_scope, cursor_enc, lease_epoch, last_ok_at)
VALUES ('01900000-0000-7000-8000-0000000b0007', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', 'account', decode('01' || repeat('33', 50), 'hex'), 2,
        '2026-12-09T08:00:00Z');
INSERT INTO change_log (id, organization_id, mailbox_account_id, seq, event_id, kind, entity_id, entity_revision)
VALUES ('01900000-0000-7000-8000-0000000b0008', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', 1, '01900000-0000-7000-8000-0000000b0108', 'message.created',
        '01900000-0000-7000-8000-0000000a0006', 1);
INSERT INTO jobs (id, organization_id, mailbox_account_id, type, ref_id) VALUES
    ('01900000-0000-7000-8000-0000000b0009', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'classify', '01900000-0000-7000-8000-0000000a0006');
INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest, state) VALUES
    ('01900000-0000-7000-8000-0000000b000a', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'act-1', decode(repeat('d4', 32), 'hex'), 'applied');
INSERT INTO scheduled_actions (id, organization_id, user_id, mailbox_account_id, provider_draft_ref,
                               expected_revision, execute_at) VALUES
    ('01900000-0000-7000-8000-0000000b000b', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', '01900000-0000-7000-8000-0000000a0001', 'jmap:D1', 1,
     '2026-12-10T08:00:00Z');
INSERT INTO snoozes (id, organization_id, user_id, mailbox_account_id, message_id, due_at) VALUES
    ('01900000-0000-7000-8000-0000000b000c', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', '01900000-0000-7000-8000-0000000a0001',
     '01900000-0000-7000-8000-0000000a0006', '2026-12-11T08:00:00Z');
INSERT INTO followups (id, organization_id, user_id, mailbox_account_id, thread_id, due_at) VALUES
    ('01900000-0000-7000-8000-0000000b000d', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', '01900000-0000-7000-8000-0000000a0001',
     '01900000-0000-7000-8000-0000000a0005', '2026-12-12T08:00:00Z');
INSERT INTO assignments (id, organization_id, mailbox_account_id, thread_id, assignee_membership_id,
                         assigned_by_membership_id) VALUES
    ('01900000-0000-7000-8000-0000000b000e', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a0005',
     '01900000-0000-7000-8000-00000000c003', '01900000-0000-7000-8000-00000000c002');
INSERT INTO internal_comments (id, organization_id, mailbox_account_id, thread_id, author_membership_id, body_enc)
VALUES ('01900000-0000-7000-8000-0000000b000f', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-0000000a0001', '01900000-0000-7000-8000-0000000a0005',
        '01900000-0000-7000-8000-00000000c002', decode('01' || repeat('44', 50), 'hex'));
INSERT INTO automation_policies (id, organization_id, membership_id, mailbox_account_id, definition, triggers,
                                 allowed_actions) VALUES
    ('01900000-0000-7000-8000-0000000b0010', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000c002', '01900000-0000-7000-8000-0000000a0001', '{"template_id": "tpl_1"}',
     '[{"type": "message.classified"}]', '{draft}');
INSERT INTO automation_runs (id, organization_id, policy_id, policy_revision, trigger_id) VALUES
    ('01900000-0000-7000-8000-0000000b0011', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000b0010', 1, '01900000-0000-7000-8000-0000000b0108');
INSERT INTO approvals (id, organization_id, requester_type, requester_id, action, exact_payload_hash,
                       mailbox_account_id, recipients_hash, expires_at) VALUES
    ('01900000-0000-7000-8000-0000000b0012', '01900000-0000-7000-8000-00000000b002', 'agent',
     '01900000-0000-7000-8000-0000000b0013', 'send', decode(repeat('e5', 32), 'hex'),
     '01900000-0000-7000-8000-0000000a0001', decode(repeat('f6', 32), 'hex'), '2026-12-10T08:00:00Z');
INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes, allowed_accounts)
VALUES ('01900000-0000-7000-8000-0000000b0013', '01900000-0000-7000-8000-00000000b002', 'user',
        '01900000-0000-7000-8000-00000000c002', 'agent-client-1', '{mail:read,drafts:write}',
        '{01900000-0000-7000-8000-0000000a0001}');
INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref) VALUES
    ('01900000-0000-7000-8000-0000000b0014', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000c002', decode('01' || repeat('55', 50), 'hex'), 'secret://webhooks/1');
INSERT INTO webhook_deliveries (id, organization_id, endpoint_id, event_id, attempt, status) VALUES
    ('01900000-0000-7000-8000-0000000b0015', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000b0014', '01900000-0000-7000-8000-0000000b0108', 1, 'delivered');
INSERT INTO audit_events (id, organization_id, actor_type, actor_id, action, target_ref, outcome, request_id) VALUES
    ('01900000-0000-7000-8000-0000000b0016', '01900000-0000-7000-8000-00000000b002', 'user',
     '01900000-0000-7000-8000-00000000a001', 'mailbox.connect', 'mailbox_account:01900000-0000-7000-8000-0000000a0001',
     'succeeded', 'req-1');
INSERT INTO subscriptions (id, organization_id, billing_source, plan, status, config_version) VALUES
    ('01900000-0000-7000-8000-0000000b0017', '01900000-0000-7000-8000-00000000b002', 'manual', 'team', 'active', 1);
INSERT INTO entitlements (id, organization_id, subscription_id, plan, status, config_version) VALUES
    ('01900000-0000-7000-8000-0000000b0018', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000b0017', 'team', 'active', 1);
INSERT INTO credit_ledger (id, organization_id, event_id, idempotency_ref, amount_units, type) VALUES
    ('01900000-0000-7000-8000-0000000b0019', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000b0119', 'grant:monthly:2026-12', 1000, 'grant');
INSERT INTO model_registry (id, model_id, provider, model_revision, cost_config_version) VALUES
    ('01900000-0000-7000-8000-0000000b001a', 'decision-candidate-v1', 'towhom', '1', 1);
INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status) VALUES
    ('01900000-0000-7000-8000-0000000b001b', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', 'telemetry', '2026-12', 'granted');
INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id) VALUES
    ('01900000-0000-7000-8000-0000000b001c', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', 'user', '01900000-0000-7000-8000-00000000a002');
SELECT set_config('towhom.organization_id', '', false);
