-- SPDX-License-Identifier: AGPL-3.0-only
-- P15.08 — reverse of 20261216120000_account_standing.up.sql: the verification and risk-hold signals are dropped
-- (every account then reads as unverified without a hold).
DROP TABLE account_standing;
