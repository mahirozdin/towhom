-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P5.07 product-account sessions. The cluster-wide role towhom_auth_resolver stays (other databases on the
-- server may use it); only its objects and privileges in this database are removed.
DROP FUNCTION towhom_auth_rotate_refresh(bytea, uuid, bytea, timestamptz, bytea, timestamptz, timestamptz);
DROP FUNCTION towhom_auth_redeem_code(bytea, text, text, uuid, timestamptz);
DROP FUNCTION towhom_auth_resolve_access(bytea, timestamptz);
DROP FUNCTION towhom_auth_user_by_identity(text, text);
DROP TABLE auth_tokens;
DROP TABLE auth_codes;
DROP TABLE auth_sessions;
DROP POLICY auth_resolver ON users;
REVOKE ALL ON users FROM towhom_auth_resolver;
REVOKE USAGE ON SCHEMA public FROM towhom_auth_resolver;
