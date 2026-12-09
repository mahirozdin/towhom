-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P5.13. The cluster-wide role towhom_directory stays (other databases on the server may use it); only
-- its objects and privileges in this database are removed. The recorded action columns are dropped (the
-- operations themselves and their dedupe keys stay).
DROP FUNCTION towhom_user_organizations();
REVOKE ALL ON organizations, memberships, users FROM towhom_directory;
REVOKE USAGE ON SCHEMA public FROM towhom_directory;
DROP POLICY directory ON users;
DROP POLICY directory ON memberships;
DROP POLICY directory ON organizations;

ALTER TABLE operation_dedupe
    DROP CONSTRAINT operation_dedupe_target_folder_fkey,
    DROP CONSTRAINT operation_dedupe_requested_by_fkey,
    DROP CONSTRAINT operation_dedupe_action_shape_check,
    DROP COLUMN requested_by_membership_id,
    DROP COLUMN desired_value,
    DROP COLUMN target_folder_id,
    DROP COLUMN message_ids,
    DROP COLUMN action;
