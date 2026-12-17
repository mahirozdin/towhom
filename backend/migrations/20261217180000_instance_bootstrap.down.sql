-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P16.10: the instance bootstrap row and its functions (sign-in is no longer gated).
DROP FUNCTION towhom_instance_bootstrap_install(uuid, bytea, boolean, timestamptz);
DROP FUNCTION towhom_instance_bootstrap_claim(bytea, uuid, timestamptz);
DROP FUNCTION towhom_instance_bootstrap_state();
DROP TABLE instance_bootstrap;
