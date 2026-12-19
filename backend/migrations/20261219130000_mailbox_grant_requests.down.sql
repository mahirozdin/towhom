-- SPDX-License-Identifier: AGPL-3.0-only
-- P14.30 — reverse of 20261219130000_mailbox_grant_requests.up.sql (the recorded keys are dropped).
DROP TABLE mailbox_grant_requests;
ALTER TABLE mailbox_grants DROP CONSTRAINT mailbox_grants_tenant_id_key;
