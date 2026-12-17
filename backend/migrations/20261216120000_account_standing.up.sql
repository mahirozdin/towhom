-- SPDX-License-Identifier: AGPL-3.0-only
-- P15.08 — the account verification and risk-hold signals the free-tier abuse controls read (blueprint §14.1,
-- `billing::abuse`, docs/product/commercial-model.md#free-tier-abuse-controls). One row per user (global, like
-- `users`): `verified_at` = the product account is verified, `risk_hold_at` = a risk check holds the account. No row =
-- unverified, no hold. The application role may only read the caller's own row (RLS on `towhom.user_id`) and never
-- writes it, so a user cannot verify itself or lift its own hold; the backend's verification and risk tooling writes it
-- with a privileged role. No body, address or content (I-06, I-15).
CREATE TABLE account_standing (
    user_id      uuid PRIMARY KEY REFERENCES users (id),
    verified_at  timestamptz,
    risk_hold_at timestamptz,
    revision     bigint NOT NULL DEFAULT 1,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
SELECT towhom_attach_row_conventions('account_standing');

ALTER TABLE account_standing ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_standing FORCE ROW LEVEL SECURITY;
CREATE POLICY own_standing ON account_standing FOR SELECT
    USING (user_id = towhom_current_user_id());

REVOKE ALL ON account_standing FROM PUBLIC;
GRANT SELECT ON account_standing TO towhom_app;
