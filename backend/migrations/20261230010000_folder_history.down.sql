-- SPDX-License-Identifier: AGPL-3.0-only
-- P25.04 — reverse of 20261230010000_folder_history.up.sql.
DROP FUNCTION towhom_folder_history_due(integer, uuid, uuid, integer);
REVOKE SELECT (id, organization_id, deleted_at) ON messages FROM towhom_job_scheduler;
REVOKE SELECT (organization_id, user_id, message_id) ON folder_placements FROM towhom_job_scheduler;
REVOKE SELECT (organization_id, user_id, deleted_at) ON user_folders FROM towhom_job_scheduler;
REVOKE SELECT (organization_id, user_id, created_at) ON folder_requests FROM towhom_job_scheduler;
REVOKE SELECT (organization_id, user_id, created_at) ON folder_operations FROM towhom_job_scheduler;
DROP POLICY job_scheduler ON messages;
DROP POLICY job_scheduler ON folder_placements;
DROP POLICY job_scheduler ON user_folders;
DROP POLICY job_scheduler ON folder_requests;
DROP POLICY job_scheduler ON folder_operations;
DROP INDEX user_folders_deleted_idx;
DROP INDEX folder_requests_created_idx;
DROP INDEX folder_operations_created_idx;
