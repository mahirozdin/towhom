-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.11 — change feed head per mailbox account (blueprint §8.3, ADR-0006, I-06, I-09).
--   * change_feed_heads: one row per account. `last_seq` is the last `change_seq` handed out for the account; it
--     only grows (also across pruning), so `change_log.seq` is monotonic per account. Appending locks this row
--     until the appending transaction ends, so per-account sequence numbers become visible in commit order: a
--     reader that has seen seq N never later finds a new row below N. Clients still allow gaps (ADR-0006).
--   * `floor_seq`: change_log rows up to and including it were pruned (tombstone retention). A client cursor
--     below the floor gets `reset_required` and takes a fresh snapshot.
-- Appends notify channel `towhom_change_feed` with `<organization>:<account>:<seq>` (IDs only, delivered on
-- commit) so API processes can wake `WS /v1/live` sessions.

CREATE TABLE change_feed_heads (
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    mailbox_account_id uuid PRIMARY KEY,
    last_seq           bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    floor_seq          bigint NOT NULL DEFAULT 0 CHECK (floor_seq >= 0),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT change_feed_heads_floor_check CHECK (floor_seq <= last_seq),
    CONSTRAINT change_feed_heads_account_fkey FOREIGN KEY (organization_id, mailbox_account_id)
        REFERENCES mailbox_accounts (organization_id, id) ON DELETE CASCADE
);
SELECT towhom_attach_row_conventions('change_feed_heads');

-- Accounts that already have change_log rows continue after their highest sequence number.
INSERT INTO change_feed_heads (organization_id, mailbox_account_id, last_seq)
SELECT organization_id, mailbox_account_id, max(seq) FROM change_log GROUP BY organization_id, mailbox_account_id;

ALTER TABLE change_feed_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_feed_heads FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON change_feed_heads
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());

-- The head is advanced, never removed by the application (the account cascade removes it).
GRANT SELECT, INSERT, UPDATE ON change_feed_heads TO towhom_app;
