-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P5.05 mailbox and message metadata schema. Dropping a table drops its policies, triggers, indexes and
-- grants with it. The cluster-wide roles towhom_app / towhom_vault stay (other databases on the server may use
-- them); only their privileges in this database are removed.
DROP TABLE attachment_meta;
DROP TABLE participants;
DROP TABLE message_locations;
DROP TABLE messages;
DROP TABLE threads;
DROP TABLE folders;
DROP TABLE provider_secrets;
DROP TABLE mailbox_grants;
DROP TABLE mailbox_accounts;
DROP FUNCTION towhom_is_field_ciphertext(bytea);
REVOKE ALL ON organizations, users, memberships, teams, team_members, idp_configs, policies, devices
    FROM towhom_app;
REVOKE USAGE ON SCHEMA public FROM towhom_app, towhom_vault;
