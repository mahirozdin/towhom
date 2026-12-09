-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.03 — tenancy schema (docs/architecture/data-model.md#tenancy-model, ADR-0010, invariant I-09).
--   * organizations, users, memberships, teams, team_members, idp_configs (incl. the organization-owned mail
--     OAuth client), policies, devices;
--   * every tenant-owned table carries `organization_id uuid NOT NULL`; a reference between two tenant-owned
--     tables is a composite foreign key that includes `organization_id`, so a row can never point into another
--     tenant, whatever the application does;
--   * row-level security on every table here, ENABLEd and FORCEd (the table owner is filtered too; only a
--     superuser or BYPASSRLS role is not). The tenant comes from the transaction-local setting
--     `towhom.organization_id` (`tenancy::scoped`); unset → no row is visible or writable (fail closed).
--     RLS is the second line: the explicit authorization check in the service layer stays mandatory (P5.04).
--   * a personal organization has exactly one member, its owner (one code path for personal and team, D-23).
-- Enumerations are `text` + CHECK so the role → permission map and policy kinds stay extensible by migration.

-- Request context, read by the policies below. Transaction-local `set_config(…, true)` only.
CREATE FUNCTION towhom_current_organization_id() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('towhom.organization_id', true), '')::uuid $$;

CREATE FUNCTION towhom_current_user_id() RETURNS uuid
LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('towhom.user_id', true), '')::uuid $$;

CREATE TABLE organizations (
    id          uuid PRIMARY KEY,
    kind        text NOT NULL CHECK (kind IN ('personal', 'company')),
    name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    plan_ref    text,
    data_region text NOT NULL CHECK (length(data_region) BETWEEN 1 AND 64),
    kms_key_ref text,
    status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleting')),
    revision    bigint NOT NULL DEFAULT 1,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    deleted_at  timestamptz
);
SELECT towhom_attach_row_conventions('organizations');

-- A user is global (one product identity, member of many organizations); identity is the OIDC issuer +
-- subject, never an email address.
CREATE TABLE users (
    id               uuid PRIMARY KEY,
    identity_issuer  text NOT NULL CHECK (length(identity_issuer) BETWEEN 1 AND 2048),
    identity_subject text NOT NULL CHECK (length(identity_subject) BETWEEN 1 AND 255),
    status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleting')),
    locale           text NOT NULL DEFAULT 'en' CHECK (length(locale) BETWEEN 2 AND 35),
    revision         bigint NOT NULL DEFAULT 1,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    deleted_at       timestamptz,
    CONSTRAINT users_identity_key UNIQUE (identity_issuer, identity_subject)
);
SELECT towhom_attach_row_conventions('users');

CREATE TABLE memberships (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    user_id         uuid NOT NULL REFERENCES users (id),
    role            text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
    status          text NOT NULL DEFAULT 'active' CHECK (status IN ('invited', 'active', 'suspended', 'removed')),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    deleted_at      timestamptz,
    CONSTRAINT memberships_org_user_key UNIQUE (organization_id, user_id),
    CONSTRAINT memberships_org_id_key UNIQUE (organization_id, id)
);
CREATE INDEX memberships_user_idx ON memberships (user_id);
SELECT towhom_attach_row_conventions('memberships');

-- A personal organization: exactly one membership, role owner. The organization row is locked so two
-- concurrent inserts cannot both pass.
CREATE FUNCTION towhom_personal_org_single_member() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    org_kind text;
BEGIN
    SELECT kind INTO org_kind FROM organizations WHERE id = NEW.organization_id FOR UPDATE;
    IF org_kind = 'personal' THEN
        IF NEW.role <> 'owner' THEN
            RAISE EXCEPTION 'the member of a personal organization is its owner'
                USING ERRCODE = 'check_violation';
        END IF;
        IF EXISTS (SELECT 1 FROM memberships
                    WHERE organization_id = NEW.organization_id AND id <> NEW.id) THEN
            RAISE EXCEPTION 'a personal organization has exactly one member'
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER towhom_personal_org_single_member BEFORE INSERT OR UPDATE OF organization_id, role ON memberships
    FOR EACH ROW EXECUTE FUNCTION towhom_personal_org_single_member();

CREATE TABLE teams (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    deleted_at      timestamptz,
    CONSTRAINT teams_org_id_key UNIQUE (organization_id, id)
);
CREATE UNIQUE INDEX teams_org_name_live_key ON teams (organization_id, name) WHERE deleted_at IS NULL;
SELECT towhom_attach_row_conventions('teams');

CREATE TABLE team_members (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    team_id         uuid NOT NULL,
    membership_id   uuid NOT NULL,
    role            text NOT NULL CHECK (role IN ('lead', 'member')),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT team_members_team_membership_key UNIQUE (team_id, membership_id),
    CONSTRAINT team_members_team_fkey FOREIGN KEY (organization_id, team_id)
        REFERENCES teams (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT team_members_membership_fkey FOREIGN KEY (organization_id, membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX team_members_membership_idx ON team_members (organization_id, membership_id);
SELECT towhom_attach_row_conventions('team_members');

-- Identity configuration per organization: OIDC/SAML SSO and SCIM (API reserved, post-MVP) and the
-- organization-owned mail OAuth client (Google Workspace first, D-24). The configuration — client secret
-- included — is stored only encrypted (`config_enc`, I-10).
CREATE TABLE idp_configs (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    type            text NOT NULL CHECK (type IN ('oidc', 'saml', 'scim', 'mail_oauth_client')),
    config_enc      bytea NOT NULL,
    status          text NOT NULL DEFAULT 'disabled' CHECK (status IN ('disabled', 'enabled')),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    deleted_at      timestamptz
);
CREATE INDEX idp_configs_org_idx ON idp_configs (organization_id, type);
SELECT towhom_attach_row_conventions('idp_configs');

-- Organization policies (ADR-0010 policy engine). `revision` is the policy version an evaluation records.
CREATE TABLE policies (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    scope           text NOT NULL CHECK (scope IN ('organization', 'team', 'user')),
    team_id         uuid,
    membership_id   uuid,
    kind            text NOT NULL CHECK (kind IN ('ai_models', 'byok', 'agent_access', 'auto_send',
                                                  'external_sharing', 'retention', 'notification_previews')),
    document        jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
    enabled         boolean NOT NULL DEFAULT true,
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    deleted_at      timestamptz,
    CONSTRAINT policies_scope_target_check CHECK (
        (scope = 'organization' AND team_id IS NULL AND membership_id IS NULL)
        OR (scope = 'team' AND team_id IS NOT NULL AND membership_id IS NULL)
        OR (scope = 'user' AND membership_id IS NOT NULL AND team_id IS NULL)),
    CONSTRAINT policies_team_fkey FOREIGN KEY (organization_id, team_id)
        REFERENCES teams (organization_id, id),
    CONSTRAINT policies_membership_fkey FOREIGN KEY (organization_id, membership_id)
        REFERENCES memberships (organization_id, id)
);
CREATE INDEX policies_org_kind_idx ON policies (organization_id, kind) WHERE deleted_at IS NULL;
SELECT towhom_attach_row_conventions('policies');

-- A client device of a member (its user must be a member of the organization). `device_id` is the
-- client-generated installation ID; the push token is stored only encrypted.
CREATE TABLE devices (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL,
    user_id         uuid NOT NULL,
    device_id       text NOT NULL CHECK (length(device_id) BETWEEN 1 AND 128),
    platform        text NOT NULL CHECK (platform IN ('web', 'windows', 'macos', 'linux', 'ios', 'android')),
    push_token_enc  bytea,
    last_seen_at    timestamptz,
    revoked_at      timestamptz,
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT devices_org_user_device_key UNIQUE (organization_id, user_id, device_id),
    CONSTRAINT devices_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('devices');

-- Row-level security. Tenant-owned tables: the row's organization is the request's organization.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organizations
    USING (id = towhom_current_organization_id())
    WITH CHECK (id = towhom_current_organization_id());

-- Users are not tenant-owned: a user sees itself and the members of the current organization, and writes
-- only its own row.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY member_visibility ON users
    USING (id = towhom_current_user_id()
           OR EXISTS (SELECT 1 FROM memberships m
                       WHERE m.user_id = users.id
                         AND m.organization_id = towhom_current_organization_id()))
    WITH CHECK (id = towhom_current_user_id());

DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['memberships', 'teams', 'team_members', 'idp_configs', 'policies', 'devices'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON %I '
                       'USING (organization_id = towhom_current_organization_id()) '
                       'WITH CHECK (organization_id = towhom_current_organization_id())', t);
    END LOOP;
END;
$$;
