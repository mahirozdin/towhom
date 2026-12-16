-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the account-standing upgrade proof: seed user A verified, seed user B verified and on a risk hold.
INSERT INTO account_standing (user_id, verified_at) VALUES
    ('01900000-0000-7000-8000-00000000a001', '2026-12-16T00:00:00Z');
INSERT INTO account_standing (user_id, verified_at, risk_hold_at) VALUES
    ('01900000-0000-7000-8000-00000000a002', '2026-12-16T00:00:00Z', '2026-12-16T01:00:00Z');
