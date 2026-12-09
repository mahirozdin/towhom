-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P8.03. The cluster-wide role towhom_connection_scheduler stays (other databases on the server may use
-- it); only its objects and privileges in this database are removed. Leases are runtime state: dropping them
-- only means the next claim starts at epoch 1 again, and `sync_states.lease_epoch` keeps the fence monotonic.
DROP FUNCTION towhom_conn_lease_fence(uuid, text, bigint, timestamptz);
DROP FUNCTION towhom_conn_lease_release(uuid, text, bigint);
DROP FUNCTION towhom_conn_lease_renew(uuid, text, bigint, integer, timestamptz);
DROP FUNCTION towhom_conn_lease_claim(text, integer, integer, timestamptz);
REVOKE ALL ON mailbox_accounts FROM towhom_connection_scheduler;
DROP POLICY connection_scheduler ON mailbox_accounts;
DROP TABLE connection_leases;
REVOKE USAGE ON SCHEMA public FROM towhom_connection_scheduler;
