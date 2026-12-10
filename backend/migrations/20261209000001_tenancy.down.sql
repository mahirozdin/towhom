-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P5.03 tenancy schema. Dropping a table drops its policies, triggers and indexes with it.
-- The users policy reads memberships, so it goes before the tables it depends on.
DROP POLICY member_visibility ON users;
DROP TABLE devices;
DROP TABLE policies;
DROP TABLE idp_configs;
DROP TABLE team_members;
DROP TABLE teams;
DROP TABLE memberships;
DROP TABLE users;
DROP TABLE organizations;
DROP FUNCTION towhom_personal_org_single_member();
DROP FUNCTION towhom_current_user_id();
DROP FUNCTION towhom_current_organization_id();
