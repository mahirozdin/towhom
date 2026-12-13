-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the BYOK vault upgrade proof: one sealed-shaped key of the company member (user a002) with a
-- custom URL and consent. Random-looking bytes only; no real key.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO byok_secrets (id, organization_id, user_id, provider, base_url, ciphertext, nonce, key_version,
                          consent_version, consented_at)
VALUES ('01900000-0000-7000-8000-0000000f1a01', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-00000000a002', 'own', 'https://models.example.com/v1',
        decode('02' || repeat('5a', 80), 'hex'), decode(repeat('4e', 24), 'hex'), 1, 'byok-consent-2026-12', now());
SELECT set_config('towhom.organization_id', '', false);
