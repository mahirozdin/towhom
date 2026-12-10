-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.06 — remaining blueprint §9.4 schema (docs/architecture/data-model.md#remaining-schema; invariants I-06,
-- I-08, I-09, I-10, I-15): classification and personalization, smart boxes, sync and jobs, user scheduling,
-- collaboration, automation and approvals, agent grants and webhooks, audit, billing, model registry, consent and
-- deletion — plus the §9.4 index plan.
--   * every table except the global `model_registry` is tenant-owned: organization_id, forced RLS, composite
--     tenant-inclusive foreign keys (I-09). Rows of one user are tied to a membership through
--     (organization_id, user_id) → memberships, so personal state never crosses a tenant and the personal
--     organization takes the same path as a team (D-23). Billing owners are organizations (an individual is the
--     owner of a personal organization), never a bare user ID;
--   * rows about a message, thread or mailbox account carry `mailbox_account_id` and cascade with the account:
--     disconnecting a mailbox deletes its classification, personalization, sync and scheduling rows too;
--   * no body, raw MIME, snippet, prompt, response or embedding column anywhere (I-06); `jobs`, `sender_context`
--     and `audit_events` are explicitly no-body. `internal_comments.body_enc` is a team member's own comment
--     (field-encrypted, never mail content); webhook URLs, sync cursors are field-encrypted; recipients and senders
--     are tenant-scoped keyed hashes only;
--   * `audit_events`, `credit_ledger` and `consent_records` are append-only: an UPDATE is rejected by trigger and
--     the application role holds only SELECT and INSERT on them;
--   * no secret value is stored here: webhook signing secrets are `secret_ref` references to the secret store.
-- Columns that the logical schema calls `revision` but which are not the row's own counter are renamed
-- (`entity_revision`, `model_revision`), because `revision` is the server-owned row counter (row conventions).

-- Append-only guard: a row, once written, is never changed (retention purge is a DELETE by the owner role).
CREATE FUNCTION towhom_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only: rows are never updated', TG_TABLE_NAME
        USING ERRCODE = 'check_violation';
END;
$$;

-- ---------------------------------------------------------------- classification and personalization (§10)

-- The current decision-model output for one message revision (no LLM, I-05). Task outputs are labels and
-- scores only: no extracted text, deadline text, amounts or other content (I-06).
CREATE TABLE classifications (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    message_id         uuid NOT NULL,
    message_revision   bigint NOT NULL CHECK (message_revision > 0),
    model_version      text NOT NULL CHECK (length(model_version) BETWEEN 1 AND 128),
    taxonomy_version   integer NOT NULL CHECK (taxonomy_version > 0),
    status             text NOT NULL CHECK (status IN ('pending', 'classified', 'failed')),
    task_outputs       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(task_outputs) = 'object'),
    sender_type        text CHECK (length(sender_type) BETWEEN 1 AND 64),
    confidence         real CHECK (confidence BETWEEN 0 AND 1),
    reason_codes       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 16),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT classifications_message_key UNIQUE (message_id),
    CONSTRAINT classifications_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('classifications');

-- Per-user importance decision (model output after calibration and user overrides).
CREATE TABLE priorities (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    user_id            uuid NOT NULL,
    mailbox_account_id uuid NOT NULL,
    message_id         uuid NOT NULL,
    score              real CHECK (score BETWEEN 0 AND 1),
    decision           text NOT NULL CHECK (decision IN ('important', 'not_important', 'needs_review', 'pending')),
    reason_codes       text[] NOT NULL DEFAULT '{}' CHECK (cardinality(reason_codes) <= 16),
    policy_version     bigint CHECK (policy_version > 0),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT priorities_user_message_key UNIQUE (user_id, message_id),
    CONSTRAINT priorities_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE,
    CONSTRAINT priorities_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
-- Index plan: (user_id, decision, score).
CREATE INDEX priorities_user_decision_score_idx ON priorities (user_id, decision, score);
SELECT towhom_attach_row_conventions('priorities');

-- Explicit user choices, applied after the model (not rules, I-05). Message kinds name a message; sender kinds
-- name a sender by tenant-scoped keyed hash (an address is never stored or keyed here).
CREATE TABLE user_overrides (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    user_id            uuid NOT NULL,
    mailbox_account_id uuid,
    message_id         uuid,
    sender_hash        bytea CHECK (octet_length(sender_hash) = 32),
    sender_key_version integer CHECK (sender_key_version > 0),
    kind               text NOT NULL CHECK (kind IN ('vip', 'never_important', 'screener_allow', 'screener_deny',
                                                     'message_correction', 'category_correction')),
    value              jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(value) = 'object'),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT user_overrides_target_check CHECK (
        (kind IN ('message_correction', 'category_correction')
            AND message_id IS NOT NULL AND mailbox_account_id IS NOT NULL
            AND sender_hash IS NULL AND sender_key_version IS NULL)
        OR (kind IN ('vip', 'never_important', 'screener_allow', 'screener_deny')
            AND message_id IS NULL AND sender_hash IS NOT NULL AND sender_key_version IS NOT NULL)),
    CONSTRAINT user_overrides_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE,
    CONSTRAINT user_overrides_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT user_overrides_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX user_overrides_user_sender_idx ON user_overrides (user_id, sender_hash) WHERE sender_hash IS NOT NULL;
CREATE INDEX user_overrides_user_message_idx ON user_overrides (user_id, message_id) WHERE message_id IS NOT NULL;
SELECT towhom_attach_row_conventions('user_overrides');

-- Per-user sender facts fed to the model as state (no body; never shared across users or tenants).
CREATE TABLE sender_context (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    user_id            uuid NOT NULL,
    mailbox_account_id uuid NOT NULL,
    sender_lookup_hash bytea NOT NULL CHECK (octet_length(sender_lookup_hash) = 32),
    lookup_key_version integer NOT NULL CHECK (lookup_key_version > 0),
    reply_count        integer NOT NULL DEFAULT 0 CHECK (reply_count >= 0),
    last_contact_at    timestamptz,
    decayed_counters   jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(decayed_counters) = 'object'),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT sender_context_sender_key
        UNIQUE (user_id, mailbox_account_id, lookup_key_version, sender_lookup_hash),
    CONSTRAINT sender_context_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE,
    CONSTRAINT sender_context_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('sender_context');

-- ---------------------------------------------------------------- smart boxes

-- A virtual box: semantic label description + allowlisted typed filters (validated by the service layer, never
-- SQL, regex or code). Owned by a user, a team or the organization, like policies.
CREATE TABLE smart_boxes (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    owner_scope     text NOT NULL CHECK (owner_scope IN ('user', 'team', 'organization')),
    membership_id   uuid,
    team_id         uuid,
    name            text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    definition      jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
    version         integer NOT NULL DEFAULT 1 CHECK (version > 0),
    sort_config     jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(sort_config) = 'object'),
    visibility      text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'team', 'organization')),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    deleted_at      timestamptz,
    CONSTRAINT smart_boxes_org_id_key UNIQUE (organization_id, id),
    CONSTRAINT smart_boxes_owner_check CHECK (
        (owner_scope = 'user' AND membership_id IS NOT NULL AND team_id IS NULL)
        OR (owner_scope = 'team' AND team_id IS NOT NULL AND membership_id IS NULL)
        OR (owner_scope = 'organization' AND membership_id IS NULL AND team_id IS NULL)),
    CONSTRAINT smart_boxes_membership_fkey FOREIGN KEY (organization_id, membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT smart_boxes_team_fkey FOREIGN KEY (organization_id, team_id)
        REFERENCES teams (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX smart_boxes_membership_idx ON smart_boxes (organization_id, membership_id) WHERE deleted_at IS NULL;
SELECT towhom_attach_row_conventions('smart_boxes');

CREATE TABLE semantic_box_matches (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    box_id             uuid NOT NULL,
    box_version        integer NOT NULL CHECK (box_version > 0),
    mailbox_account_id uuid NOT NULL,
    message_id         uuid NOT NULL,
    message_revision   bigint NOT NULL CHECK (message_revision > 0),
    score              real NOT NULL CHECK (score BETWEEN 0 AND 1),
    model_version      text NOT NULL CHECK (length(model_version) BETWEEN 1 AND 128),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT semantic_box_matches_box_message_key UNIQUE (box_id, message_id),
    CONSTRAINT semantic_box_matches_box_fkey FOREIGN KEY (organization_id, box_id)
        REFERENCES smart_boxes (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT semantic_box_matches_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX semantic_box_matches_message_idx ON semantic_box_matches (message_id);
SELECT towhom_attach_row_conventions('semantic_box_matches');

-- ---------------------------------------------------------------- sync, change feed, jobs (§8, ADR-0006/0007)

-- Provider cursor per account and folder scope; `lease_epoch` fences two workers (ADR-0007).
CREATE TABLE sync_states (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    folder_scope       text NOT NULL CHECK (length(folder_scope) BETWEEN 1 AND 1024),
    cursor_enc         bytea CHECK (towhom_is_field_ciphertext(cursor_enc)),
    lease_epoch        bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
    generation         bigint NOT NULL DEFAULT 1 CHECK (generation > 0),
    last_ok_at         timestamptz,
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT sync_states_scope_key UNIQUE (mailbox_account_id, folder_scope),
    CONSTRAINT sync_states_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('sync_states');

-- Change feed of one account: IDs, kinds and revisions plus an allowlisted, content-free payload (I-06).
CREATE TABLE change_log (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    seq                bigint NOT NULL CHECK (seq > 0),
    event_id           uuid NOT NULL,
    kind               text NOT NULL CHECK (length(kind) BETWEEN 1 AND 64),
    entity_id          uuid NOT NULL,
    entity_revision    bigint NOT NULL CHECK (entity_revision > 0),
    safe_payload       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(safe_payload) = 'object'),
    created_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT change_log_event_key UNIQUE (event_id),
    CONSTRAINT change_log_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
-- Index plan: (mailbox_account_id, seq) — one position per sequence number.
CREATE UNIQUE INDEX change_log_account_seq_key ON change_log (mailbox_account_id, seq);

-- Leased background work (no body: references and error codes only, I-06).
CREATE TABLE jobs (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid,
    type               text NOT NULL CHECK (length(type) BETWEEN 1 AND 64),
    ref_id             uuid,
    status             text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued', 'leased', 'succeeded', 'failed', 'dead', 'cancelled')),
    priority           smallint NOT NULL DEFAULT 0,
    attempts           integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    lease_owner        text CHECK (length(lease_owner) BETWEEN 1 AND 128),
    lease_expires_at   timestamptz,
    next_run_at        timestamptz NOT NULL DEFAULT now(),
    error_code         text CHECK (length(error_code) BETWEEN 1 AND 64),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT jobs_lease_check CHECK ((status = 'leased') = (lease_owner IS NOT NULL AND lease_expires_at IS NOT NULL)),
    CONSTRAINT jobs_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
-- Index plan: partial index on active jobs.
CREATE INDEX jobs_active_idx ON jobs (priority DESC, next_run_at) WHERE status IN ('queued', 'leased');
SELECT towhom_attach_row_conventions('jobs');

-- Idempotency of provider operations: one row per (account, key); a replay with another payload is a conflict.
CREATE TABLE operation_dedupe (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid NOT NULL,
    dedupe_key         text NOT NULL CHECK (length(dedupe_key) BETWEEN 1 AND 255),
    payload_digest     bytea NOT NULL CHECK (octet_length(payload_digest) = 32),
    state              text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'applied', 'failed')),
    provider_ref       text CHECK (length(provider_ref) BETWEEN 1 AND 1024),
    result_code        text CHECK (length(result_code) BETWEEN 1 AND 64),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT operation_dedupe_key UNIQUE (mailbox_account_id, dedupe_key),
    CONSTRAINT operation_dedupe_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('operation_dedupe');

-- ---------------------------------------------------------------- user scheduling

-- Send-later of a provider draft a human already approved by scheduling it (I-08); `expected_revision` makes an
-- edited draft fail instead of sending a different text.
CREATE TABLE scheduled_actions (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    user_id            uuid NOT NULL,
    mailbox_account_id uuid NOT NULL,
    provider_draft_ref text NOT NULL CHECK (length(provider_draft_ref) BETWEEN 1 AND 1024),
    expected_revision  bigint NOT NULL CHECK (expected_revision > 0),
    execute_at         timestamptz NOT NULL,
    state              text NOT NULL DEFAULT 'scheduled'
        CHECK (state IN ('scheduled', 'executing', 'done', 'cancelled', 'failed')),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT scheduled_actions_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE,
    CONSTRAINT scheduled_actions_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX scheduled_actions_due_idx ON scheduled_actions (execute_at) WHERE state = 'scheduled';
SELECT towhom_attach_row_conventions('scheduled_actions');

-- Snooze and follow-up reminders: virtual only, they never move or flag mail at the provider (I-07).
CREATE TABLE snoozes (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    user_id            uuid NOT NULL,
    mailbox_account_id uuid NOT NULL,
    message_id         uuid,
    thread_id          uuid,
    due_at             timestamptz NOT NULL,
    state              text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'due', 'done', 'cancelled')),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT snoozes_target_check CHECK ((message_id IS NULL) <> (thread_id IS NULL)),
    CONSTRAINT snoozes_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE,
    CONSTRAINT snoozes_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT snoozes_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE,
    CONSTRAINT snoozes_thread_fkey FOREIGN KEY (organization_id, mailbox_account_id, thread_id)
        REFERENCES threads (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX snoozes_due_idx ON snoozes (due_at) WHERE state = 'pending';
SELECT towhom_attach_row_conventions('snoozes');

CREATE TABLE followups (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    user_id            uuid NOT NULL,
    mailbox_account_id uuid NOT NULL,
    message_id         uuid,
    thread_id          uuid,
    due_at             timestamptz NOT NULL,
    state              text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'due', 'done', 'cancelled')),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT followups_target_check CHECK ((message_id IS NULL) <> (thread_id IS NULL)),
    CONSTRAINT followups_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE,
    CONSTRAINT followups_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT followups_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE,
    CONSTRAINT followups_thread_fkey FOREIGN KEY (organization_id, mailbox_account_id, thread_id)
        REFERENCES threads (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX followups_due_idx ON followups (due_at) WHERE state = 'pending';
SELECT towhom_attach_row_conventions('followups');

-- ---------------------------------------------------------------- collaboration (tables in MVP, no UI)

CREATE TABLE assignments (
    id                        uuid PRIMARY KEY,
    organization_id           uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id        uuid NOT NULL,
    thread_id                 uuid NOT NULL,
    assignee_membership_id    uuid NOT NULL,
    assigned_by_membership_id uuid NOT NULL,
    state                     text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'released')),
    revision                  bigint NOT NULL DEFAULT 1,
    created_at                timestamptz NOT NULL DEFAULT now(),
    updated_at                timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT assignments_thread_fkey FOREIGN KEY (organization_id, mailbox_account_id, thread_id)
        REFERENCES threads (organization_id, mailbox_account_id, id) ON DELETE CASCADE,
    CONSTRAINT assignments_assignee_fkey FOREIGN KEY (organization_id, assignee_membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT assignments_assigned_by_fkey FOREIGN KEY (organization_id, assigned_by_membership_id)
        REFERENCES memberships (organization_id, id)
);
CREATE UNIQUE INDEX assignments_thread_active_key ON assignments (thread_id) WHERE state = 'active';
SELECT towhom_attach_row_conventions('assignments');

-- Always attached to a thread, never free-standing chat. `body_enc` is the member's own comment text,
-- field-encrypted; it is never mail content.
CREATE TABLE internal_comments (
    id                   uuid PRIMARY KEY,
    organization_id      uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id   uuid NOT NULL,
    thread_id            uuid NOT NULL,
    author_membership_id uuid NOT NULL,
    body_enc             bytea NOT NULL CHECK (towhom_is_field_ciphertext(body_enc)),
    revision             bigint NOT NULL DEFAULT 1,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    deleted_at           timestamptz,
    CONSTRAINT internal_comments_thread_fkey FOREIGN KEY (organization_id, mailbox_account_id, thread_id)
        REFERENCES threads (organization_id, mailbox_account_id, id) ON DELETE CASCADE,
    CONSTRAINT internal_comments_author_fkey FOREIGN KEY (organization_id, author_membership_id)
        REFERENCES memberships (organization_id, id)
);
CREATE INDEX internal_comments_thread_idx ON internal_comments (thread_id, created_at);
SELECT towhom_attach_row_conventions('internal_comments');

-- ---------------------------------------------------------------- automation and approvals (§12, I-08)

-- Policy-bound automation (post-MVP auto-send shape). MVP actions are draft-only; `reply_with_template` is the
-- only send-capable action and still needs a policy validator pass and, when required, an approval.
CREATE TABLE automation_policies (
    id                    uuid PRIMARY KEY,
    organization_id       uuid NOT NULL REFERENCES organizations (id),
    membership_id         uuid,
    mailbox_account_id    uuid NOT NULL,
    definition            jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
    triggers              jsonb NOT NULL CHECK (jsonb_typeof(triggers) = 'array'),
    allowed_actions       text[] NOT NULL
        CHECK (cardinality(allowed_actions) >= 1 AND allowed_actions <@ ARRAY['draft', 'reply_with_template']),
    budget_units_per_day  integer NOT NULL DEFAULT 0 CHECK (budget_units_per_day >= 0),
    status                text NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'enabled', 'paused', 'expired', 'revoked')),
    expires_at            timestamptz,
    revision              bigint NOT NULL DEFAULT 1,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now(),
    deleted_at            timestamptz,
    CONSTRAINT automation_policies_org_id_key UNIQUE (organization_id, id),
    CONSTRAINT automation_policies_membership_fkey FOREIGN KEY (organization_id, membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT automation_policies_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('automation_policies');

CREATE TABLE automation_runs (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    policy_id       uuid NOT NULL,
    policy_revision bigint NOT NULL CHECK (policy_revision > 0),
    trigger_id      uuid NOT NULL,
    operation_id    uuid,
    state           text NOT NULL DEFAULT 'queued'
        CHECK (state IN ('queued', 'running', 'awaiting_approval', 'succeeded', 'failed', 'blocked', 'cancelled')),
    audit_ref       uuid,
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT automation_runs_trigger_key UNIQUE (policy_id, trigger_id),
    CONSTRAINT automation_runs_policy_fkey FOREIGN KEY (organization_id, policy_id)
        REFERENCES automation_policies (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('automation_runs');

-- Per-action approval of a high-risk agent/automation action (I-08). The approval binds the exact payload,
-- account and recipient set by hash; any change needs a new approval.
CREATE TABLE approvals (
    id                     uuid PRIMARY KEY,
    organization_id        uuid NOT NULL REFERENCES organizations (id),
    requester_type         text NOT NULL CHECK (requester_type IN ('agent', 'automation')),
    requester_id           uuid NOT NULL,
    action                 text NOT NULL CHECK (action IN ('send', 'new_recipients', 'delete', 'move', 'archive')),
    exact_payload_hash     bytea NOT NULL CHECK (octet_length(exact_payload_hash) = 32),
    mailbox_account_id     uuid NOT NULL,
    recipients_hash        bytea CHECK (octet_length(recipients_hash) = 32),
    expires_at             timestamptz NOT NULL,
    decision               text NOT NULL DEFAULT 'pending'
        CHECK (decision IN ('pending', 'approved', 'denied', 'expired')),
    decided_by_membership_id uuid,
    decided_at             timestamptz,
    revision               bigint NOT NULL DEFAULT 1,
    created_at             timestamptz NOT NULL DEFAULT now(),
    updated_at             timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT approvals_decided_check CHECK (
        (decision IN ('approved', 'denied')) = (decided_by_membership_id IS NOT NULL AND decided_at IS NOT NULL)),
    CONSTRAINT approvals_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE,
    CONSTRAINT approvals_decided_by_fkey FOREIGN KEY (organization_id, decided_by_membership_id)
        REFERENCES memberships (organization_id, id)
);
CREATE INDEX approvals_pending_idx ON approvals (organization_id, expires_at) WHERE decision = 'pending';
SELECT towhom_attach_row_conventions('approvals');

-- ---------------------------------------------------------------- agent grants and webhooks (§13)

-- What an external agent principal may do: scopes, accounts and (keyed-hashed) recipients. A user grant names
-- the member; an organization grant names none.
CREATE TABLE agent_grants (
    id                       uuid PRIMARY KEY,
    organization_id          uuid NOT NULL REFERENCES organizations (id),
    grant_scope              text NOT NULL CHECK (grant_scope IN ('user', 'organization')),
    membership_id            uuid,
    principal_id             text NOT NULL CHECK (length(principal_id) BETWEEN 1 AND 255),
    scopes                   text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 64),
    allowed_accounts         uuid[] NOT NULL DEFAULT '{}',
    allowed_recipient_hashes bytea[] NOT NULL DEFAULT '{}',
    recipients_key_version   integer CHECK (recipients_key_version > 0),
    expires_at               timestamptz,
    revoked_at               timestamptz,
    revision                 bigint NOT NULL DEFAULT 1,
    created_at               timestamptz NOT NULL DEFAULT now(),
    updated_at               timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT agent_grants_scope_check CHECK ((grant_scope = 'user') = (membership_id IS NOT NULL)),
    CONSTRAINT agent_grants_recipients_check CHECK (
        cardinality(allowed_recipient_hashes) = 0 OR recipients_key_version IS NOT NULL),
    CONSTRAINT agent_grants_membership_fkey FOREIGN KEY (organization_id, membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX agent_grants_principal_idx ON agent_grants (organization_id, principal_id) WHERE revoked_at IS NULL;
SELECT towhom_attach_row_conventions('agent_grants');

CREATE TABLE webhook_endpoints (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    membership_id   uuid NOT NULL,
    url_enc         bytea NOT NULL CHECK (towhom_is_field_ciphertext(url_enc)),
    secret_ref      text NOT NULL CHECK (length(secret_ref) BETWEEN 1 AND 255),
    filters         jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(filters) = 'object'),
    enabled         boolean NOT NULL DEFAULT true,
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    deleted_at      timestamptz,
    CONSTRAINT webhook_endpoints_org_id_key UNIQUE (organization_id, id),
    CONSTRAINT webhook_endpoints_membership_fkey FOREIGN KEY (organization_id, membership_id)
        REFERENCES memberships (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('webhook_endpoints');

CREATE TABLE webhook_deliveries (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    endpoint_id     uuid NOT NULL,
    event_id        uuid NOT NULL,
    attempt         integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    next_run_at     timestamptz,
    status          text NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'delivering', 'delivered', 'failed', 'dead')),
    redacted_error  text CHECK (length(redacted_error) BETWEEN 1 AND 512),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT webhook_deliveries_event_key UNIQUE (endpoint_id, event_id),
    CONSTRAINT webhook_deliveries_endpoint_fkey FOREIGN KEY (organization_id, endpoint_id)
        REFERENCES webhook_endpoints (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX webhook_deliveries_due_idx ON webhook_deliveries (next_run_at) WHERE status IN ('pending', 'failed');
SELECT towhom_attach_row_conventions('webhook_deliveries');

-- ---------------------------------------------------------------- audit (§9.3; writer P5.15)

-- Immutable, no body, no prompt (I-06). `actor_id` is NULL only for the system actor.
CREATE TABLE audit_events (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    actor_type      text NOT NULL CHECK (actor_type IN ('user', 'agent', 'automation', 'system')),
    actor_id        uuid,
    action          text NOT NULL CHECK (length(action) BETWEEN 1 AND 128),
    target_ref      text CHECK (length(target_ref) BETWEEN 1 AND 255),
    outcome         text NOT NULL CHECK (outcome IN ('allowed', 'denied', 'succeeded', 'failed')),
    policy_version  bigint CHECK (policy_version > 0),
    approval_ref    uuid,
    request_id      text CHECK (length(request_id) BETWEEN 1 AND 128),
    at              timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT audit_events_actor_check CHECK ((actor_type = 'system') = (actor_id IS NULL))
);
CREATE INDEX audit_events_org_at_idx ON audit_events (organization_id, at DESC, id);
CREATE TRIGGER towhom_append_only BEFORE UPDATE ON audit_events
    FOR EACH ROW EXECUTE FUNCTION towhom_append_only();

-- ---------------------------------------------------------------- billing (ADR-0012; numbers are config)

CREATE TABLE subscriptions (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    billing_source  text NOT NULL CHECK (billing_source IN ('app_store', 'play', 'web', 'manual')),
    plan            text NOT NULL CHECK (length(plan) BETWEEN 1 AND 64),
    status          text NOT NULL CHECK (status IN ('trialing', 'active', 'grace', 'past_due', 'cancelled', 'expired')),
    renewal_at      timestamptz,
    config_version  integer NOT NULL CHECK (config_version > 0),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT subscriptions_org_id_key UNIQUE (organization_id, id)
);
SELECT towhom_attach_row_conventions('subscriptions');

-- Server-side entitlements (a client claim never grants access): one live row per organization.
CREATE TABLE entitlements (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    subscription_id uuid,
    plan            text NOT NULL CHECK (length(plan) BETWEEN 1 AND 64),
    status          text NOT NULL CHECK (status IN ('active', 'grace', 'revoked')),
    renewal_at      timestamptz,
    config_version  integer NOT NULL CHECK (config_version > 0),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT entitlements_subscription_fkey FOREIGN KEY (organization_id, subscription_id)
        REFERENCES subscriptions (organization_id, id)
);
CREATE UNIQUE INDEX entitlements_org_live_key ON entitlements (organization_id) WHERE status IN ('active', 'grace');
SELECT towhom_attach_row_conventions('entitlements');

-- Append-only credit ledger; the balance is the sum. `idempotency_ref` makes a replayed event a no-op.
CREATE TABLE credit_ledger (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    event_id        uuid NOT NULL,
    idempotency_ref text NOT NULL CHECK (length(idempotency_ref) BETWEEN 1 AND 255),
    amount_units    bigint NOT NULL,
    reservation_id  uuid,
    type            text NOT NULL
        CHECK (type IN ('grant', 'purchase', 'reserve', 'capture', 'release', 'refund', 'expire', 'adjustment')),
    created_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT credit_ledger_idempotency_key UNIQUE (organization_id, idempotency_ref)
);
CREATE INDEX credit_ledger_reservation_idx ON credit_ledger (organization_id, reservation_id)
    WHERE reservation_id IS NOT NULL;
CREATE TRIGGER towhom_append_only BEFORE UPDATE ON credit_ledger
    FOR EACH ROW EXECUTE FUNCTION towhom_append_only();

-- ---------------------------------------------------------------- model registry (global, not tenant-owned)

CREATE TABLE model_registry (
    id                  uuid PRIMARY KEY,
    model_id            text NOT NULL CHECK (length(model_id) BETWEEN 1 AND 128),
    provider            text NOT NULL CHECK (length(provider) BETWEEN 1 AND 64),
    model_revision      text NOT NULL CHECK (length(model_revision) BETWEEN 1 AND 128),
    capabilities        jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(capabilities) = 'object'),
    cost_config_version integer NOT NULL CHECK (cost_config_version > 0),
    availability        text NOT NULL DEFAULT 'available'
        CHECK (availability IN ('available', 'degraded', 'unavailable', 'retired')),
    revision            bigint NOT NULL DEFAULT 1,
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT model_registry_model_key UNIQUE (provider, model_id, model_revision)
);
SELECT towhom_attach_row_conventions('model_registry');

-- ---------------------------------------------------------------- consent and deletion (ADR-0015)

-- Append-only consent history of a user in an organization (telemetry is opt-in, I-15): a withdrawal is a new
-- row. Tied to the user, not the membership, so the record outlives a removed membership.
CREATE TABLE consent_records (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    user_id         uuid NOT NULL REFERENCES users (id),
    purpose         text NOT NULL CHECK (length(purpose) BETWEEN 1 AND 64),
    policy_version  text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 64),
    status          text NOT NULL CHECK (status IN ('granted', 'withdrawn')),
    recorded_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_records_user_idx ON consent_records (organization_id, user_id, purpose, recorded_at DESC);
CREATE TRIGGER towhom_append_only BEFORE UPDATE ON consent_records
    FOR EACH ROW EXECUTE FUNCTION towhom_append_only();

-- Erase workflow of a user, a mailbox account or a whole organization.
CREATE TABLE deletion_jobs (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    requested_by    uuid REFERENCES users (id),
    target_kind     text NOT NULL CHECK (target_kind IN ('user', 'mailbox_account', 'organization')),
    target_id       uuid NOT NULL,
    state           text NOT NULL DEFAULT 'requested'
        CHECK (state IN ('requested', 'running', 'completed', 'failed', 'cancelled')),
    requested_at    timestamptz NOT NULL DEFAULT now(),
    completed_at    timestamptz,
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT deletion_jobs_completed_check CHECK ((state = 'completed') = (completed_at IS NOT NULL))
);
CREATE INDEX deletion_jobs_open_idx ON deletion_jobs (requested_at) WHERE state IN ('requested', 'running');
SELECT towhom_attach_row_conventions('deletion_jobs');

-- ---------------------------------------------------------------- row-level security (I-09)

DO $$
DECLARE
    t text;
BEGIN
    FOREACH t IN ARRAY ARRAY['classifications', 'priorities', 'user_overrides', 'sender_context', 'smart_boxes',
                             'semantic_box_matches', 'sync_states', 'change_log', 'jobs', 'operation_dedupe',
                             'scheduled_actions', 'snoozes', 'followups', 'assignments', 'internal_comments',
                             'automation_policies', 'automation_runs', 'approvals', 'agent_grants',
                             'webhook_endpoints', 'webhook_deliveries', 'audit_events', 'subscriptions',
                             'entitlements', 'credit_ledger', 'consent_records', 'deletion_jobs'] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY tenant_isolation ON %I '
                       'USING (organization_id = towhom_current_organization_id()) '
                       'WITH CHECK (organization_id = towhom_current_organization_id())', t);
    END LOOP;
END;
$$;

-- ---------------------------------------------------------------- application role grants (I-10)

GRANT SELECT, INSERT, UPDATE, DELETE ON
    classifications, priorities, user_overrides, sender_context, smart_boxes, semantic_box_matches, sync_states,
    change_log, jobs, operation_dedupe, scheduled_actions, snoozes, followups, assignments, internal_comments,
    automation_policies, automation_runs, approvals, agent_grants, webhook_endpoints, webhook_deliveries,
    subscriptions, entitlements, deletion_jobs
    TO towhom_app;
-- Append-only tables: written once, never changed or removed by the application.
GRANT SELECT, INSERT ON audit_events, credit_ledger, consent_records TO towhom_app;
-- Global catalog maintained by operations.
GRANT SELECT ON model_registry TO towhom_app;
