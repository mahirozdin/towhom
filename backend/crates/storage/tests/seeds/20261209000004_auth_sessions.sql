-- SPDX-License-Identifier: AGPL-3.0-only
-- Upgrade seed for 20261209000004_auth_sessions (synthetic rows only): one session of seed user a001 with one
-- redeemed code and one token pair. Hashes are 32 filler bytes, never real tokens.
SELECT set_config('towhom.user_id', '01900000-0000-7000-8000-00000000a001', false);
INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at) VALUES
    ('01900000-0000-7000-8000-0000000c5001', '01900000-0000-7000-8000-00000000a001', 'seed-device', 'linux',
     '2026-12-09 00:00:00+00', '2027-03-09 00:00:00+00');
INSERT INTO auth_codes (id, code_hash, user_id, device_id, platform, redirect_uri, code_challenge,
                        authenticated_at, expires_at, redeemed_at, session_id) VALUES
    ('01900000-0000-7000-8000-0000000c5002', decode(repeat('01', 32), 'hex'),
     '01900000-0000-7000-8000-00000000a001', 'seed-device', 'linux', 'http://127.0.0.1:53682/callback',
     'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', '2026-12-09 00:00:00+00', '2026-12-09 00:01:00+00',
     '2026-12-09 00:00:10+00', '01900000-0000-7000-8000-0000000c5001');
INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at)
VALUES ('01900000-0000-7000-8000-0000000c5003', '01900000-0000-7000-8000-0000000c5001',
        '01900000-0000-7000-8000-00000000a001', decode(repeat('02', 32), 'hex'), '2026-12-09 00:10:00+00',
        decode(repeat('03', 32), 'hex'), '2027-01-08 00:00:00+00');
