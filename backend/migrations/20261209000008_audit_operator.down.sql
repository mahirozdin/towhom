-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P5.15. The cluster-wide roles towhom_operator and towhom_operator_access stay (other databases on the
-- server may use them); only their objects and privileges in this database are removed. Audit rows stay.
DROP FUNCTION towhom_operator_account_health(uuid, uuid, text, timestamptz);
REVOKE ALL ON audit_events, job_dead_letters, sync_states, mailbox_accounts, users, organizations
    FROM towhom_operator_access;
REVOKE USAGE ON SCHEMA public FROM towhom_operator_access;
DROP POLICY operator_access ON audit_events;
DROP POLICY operator_access ON job_dead_letters;
DROP POLICY operator_access ON sync_states;
DROP POLICY operator_access ON mailbox_accounts;
DROP POLICY operator_access ON users;
DROP POLICY operator_access ON organizations;

ALTER TABLE audit_events
    DROP CONSTRAINT audit_events_request_id_format_check,
    DROP CONSTRAINT audit_events_target_ref_format_check,
    DROP CONSTRAINT audit_events_action_format_check;
