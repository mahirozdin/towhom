-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.25 — reverse of 20261216000001_account_servers.up.sql: the stored servers are dropped (an account of a
-- per-server preset is unavailable until it is connected again).
ALTER TABLE mailbox_accounts DROP COLUMN servers_enc;
