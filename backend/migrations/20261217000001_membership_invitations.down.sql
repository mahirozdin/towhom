-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.01 — reverse of 20261217000001_membership_invitations.up.sql: the invitation lookup and the inviter column
-- are dropped (invited memberships stay `invited`).
DROP FUNCTION towhom_user_invitations();
ALTER TABLE memberships
    DROP CONSTRAINT memberships_invited_by_fkey,
    DROP COLUMN invited_by_membership_id;
