-- SPDX-License-Identifier: AGPL-3.0-only
-- P25.03 — reverse of 20261229020000_user_folders.up.sql. The users' folders, filters, placements and their history go
-- with the tables; no mail is touched.
DROP TABLE folder_requests;
DROP TABLE folder_operations;
DROP TABLE folder_placements;
DROP TABLE user_folders;
