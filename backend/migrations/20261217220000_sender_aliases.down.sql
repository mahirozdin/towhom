-- SPDX-License-Identifier: AGPL-3.0-only
-- P12.21 — reverse of 20261217220000_sender_aliases.up.sql. Declared aliases go with their table (the users declare
-- and verify them again after a re-upgrade).
DROP TABLE sender_aliases;
