-- SPDX-License-Identifier: AGPL-3.0-only
-- P15.10 — reverse of 20261217200000_account_standing_writer.up.sql: the operator writer and its privileges are
-- removed; standing rows and audit rows stay.
DROP FUNCTION towhom_operator_set_account_standing(uuid, uuid, text, text, timestamptz);
REVOKE SELECT (kind) ON organizations FROM towhom_operator_access;
REVOKE SELECT (organization_id, user_id) ON memberships FROM towhom_operator_access;
REVOKE ALL ON account_standing FROM towhom_operator_access;
DROP POLICY operator_access ON memberships;
DROP POLICY operator_access ON account_standing;
