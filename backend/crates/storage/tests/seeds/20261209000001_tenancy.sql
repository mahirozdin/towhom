-- SPDX-License-Identifier: AGPL-3.0-only
-- Upgrade seed for 20261209000001_tenancy (synthetic rows only): one personal and one company organization.
-- The tenant context is set per organization, so the seed also runs as a role that is subject to RLS.
SELECT set_config('towhom.user_id', '01900000-0000-7000-8000-00000000a001', false);
INSERT INTO users (id, identity_issuer, identity_subject, locale) VALUES
    ('01900000-0000-7000-8000-00000000a001', 'https://id.example.test', 'seed-user-a', 'tr');
SELECT set_config('towhom.user_id', '01900000-0000-7000-8000-00000000a002', false);
INSERT INTO users (id, identity_issuer, identity_subject) VALUES
    ('01900000-0000-7000-8000-00000000a002', 'https://id.example.test', 'seed-user-b');

SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b001', false);
INSERT INTO organizations (id, kind, name, data_region) VALUES
    ('01900000-0000-7000-8000-00000000b001', 'personal', 'Seed personal', 'eu');
INSERT INTO memberships (id, organization_id, user_id, role) VALUES
    ('01900000-0000-7000-8000-00000000c001', '01900000-0000-7000-8000-00000000b001',
     '01900000-0000-7000-8000-00000000a001', 'owner');

SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO organizations (id, kind, name, data_region, kms_key_ref) VALUES
    ('01900000-0000-7000-8000-00000000b002', 'company', 'Seed company', 'eu', 'kms://seed/key-1');
INSERT INTO memberships (id, organization_id, user_id, role) VALUES
    ('01900000-0000-7000-8000-00000000c002', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a001', 'owner'),
    ('01900000-0000-7000-8000-00000000c003', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a002', 'member');
INSERT INTO teams (id, organization_id, name) VALUES
    ('01900000-0000-7000-8000-00000000d001', '01900000-0000-7000-8000-00000000b002', 'Support');
INSERT INTO team_members (id, organization_id, team_id, membership_id, role) VALUES
    ('01900000-0000-7000-8000-00000000e001', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000d001', '01900000-0000-7000-8000-00000000c003', 'lead');
INSERT INTO idp_configs (id, organization_id, type, config_enc) VALUES
    ('01900000-0000-7000-8000-00000000f001', '01900000-0000-7000-8000-00000000b002', 'mail_oauth_client',
     '\x00ff'::bytea);
INSERT INTO policies (id, organization_id, scope, kind, document) VALUES
    ('01900000-0000-7000-8000-0000000f0001', '01900000-0000-7000-8000-00000000b002', 'organization', 'byok',
     '{"allowed": false}');
INSERT INTO devices (id, organization_id, user_id, device_id, platform) VALUES
    ('01900000-0000-7000-8000-0000000f1001', '01900000-0000-7000-8000-00000000b002',
     '01900000-0000-7000-8000-00000000a002', 'seed-install-1', 'android');

SELECT set_config('towhom.organization_id', '', false);
SELECT set_config('towhom.user_id', '', false);
