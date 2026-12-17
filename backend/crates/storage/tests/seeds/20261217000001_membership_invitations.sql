-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the membership-invitation upgrade proof: a third seed user invited to the seed company
-- organization by its owner (KR40), still `invited`.
SELECT set_config('towhom.user_id', '01900000-0000-7000-8000-00000000a003', false);
INSERT INTO users (id, identity_issuer, identity_subject) VALUES
    ('01900000-0000-7000-8000-00000000a003', 'https://id.example.test', 'seed-user-invited');
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO memberships (id, organization_id, user_id, role, status, invited_by_membership_id) VALUES
    ('01900000-0000-7000-8000-00000000c004', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a003', 'member', 'invited', '01900000-0000-7000-8000-00000000c002');
