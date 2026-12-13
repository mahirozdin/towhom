-- SPDX-License-Identifier: AGPL-3.0-only
-- P12.04 — snooze, follow-up and working hours (UX-09; blueprint §3, §8.5; I-06, I-07, I-09).
--   * snoozes / followups.notified_at: when the push wake-up of a due reminder was attempted (inside the user's
--     working hours). Set in the same statement that claims the row, so a reminder pushes at most once.
--   * working_hours: one row per member — IANA time zone, ISO weekdays as a bitmask (bit 0 = Monday … bit 6 =
--     Sunday) and a [start, end) window in minutes after local midnight. They affect only notification and send
--     timing (blueprint §3); no row = off. The local time is computed by PostgreSQL's time zone database.
-- Reminders stay virtual: nothing here references a provider folder, label or flag (I-07). No content (I-06).
ALTER TABLE snoozes ADD COLUMN notified_at timestamptz;
ALTER TABLE followups ADD COLUMN notified_at timestamptz;
CREATE INDEX snoozes_unnotified_idx ON snoozes (mailbox_account_id) WHERE state = 'due' AND notified_at IS NULL;
CREATE INDEX followups_unnotified_idx ON followups (mailbox_account_id) WHERE state = 'due' AND notified_at IS NULL;

CREATE TABLE working_hours (
    id              uuid PRIMARY KEY,
    organization_id uuid NOT NULL REFERENCES organizations (id),
    user_id         uuid NOT NULL,
    time_zone       text NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64),
    days            smallint NOT NULL CHECK (days BETWEEN 1 AND 127),
    start_minute    smallint NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
    end_minute      smallint NOT NULL CHECK (end_minute BETWEEN 1 AND 1440),
    revision        bigint NOT NULL DEFAULT 1,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT working_hours_window_check CHECK (start_minute < end_minute),
    CONSTRAINT working_hours_member_key UNIQUE (organization_id, user_id),
    CONSTRAINT working_hours_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('working_hours');

ALTER TABLE working_hours ENABLE ROW LEVEL SECURITY;
ALTER TABLE working_hours FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON working_hours
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON working_hours TO towhom_app;
