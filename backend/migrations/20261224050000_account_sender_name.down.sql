-- SPDX-License-Identifier: AGPL-3.0-only
-- P21.07 — reverse of 20261224050000_account_sender_name.up.sql: the names are dropped (`From` is the bare address).
ALTER TABLE mailbox_accounts DROP COLUMN sender_name_enc;
