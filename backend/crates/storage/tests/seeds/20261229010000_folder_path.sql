-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic row for the P24.02 upgrade proof: a folder of the seeded account with its path; the rows from before keep NULL.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, path) VALUES
    ('01900000-0000-7000-8000-0000000a0034', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-0000000a0001', 'mb-path-34', 'Fatura', ARRAY['İş', 'Fatura']);
SELECT set_config('towhom.organization_id', '', false);
