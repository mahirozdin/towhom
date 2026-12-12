-- SPDX-License-Identifier: AGPL-3.0-only
-- P10.08 — push delivery (blueprint §6.6, §8.3; ADR-0013, ADR-0007; I-06, I-09, I-15).
--   * devices.push_channel + push_token_enc: the device's push subscription (Web Push endpoint + keys, or the
--     APNs/FCM device token), field-encrypted per row (`storage::field`, column `devices.push_token_enc`); the
--     channel says which gateway delivers it. Both or neither: a cleared subscription (the gateway answered
--     "gone", the user unregistered) drops both.
--   * push_events: one opaque wake-up per user, message and kind. `event_id` is 128 random bits with no
--     structure (it is not a message, thread or account ID); the unique (user, message, kind) key makes the push
--     at-most-once per user even when classification runs again. `attempted` / `accepted` count gateway answers
--     (metrics: push acceptance). IDs and counts only, never a subject, sender or body (I-06).
ALTER TABLE devices
    ADD COLUMN push_channel text CHECK (push_channel IN ('web_push', 'apns', 'fcm')),
    ADD CONSTRAINT devices_push_token_enc_check CHECK (towhom_is_field_ciphertext(push_token_enc)),
    ADD CONSTRAINT devices_push_pair_check CHECK ((push_channel IS NULL) = (push_token_enc IS NULL));

CREATE TABLE push_events (
    id                 uuid PRIMARY KEY,
    organization_id    uuid NOT NULL REFERENCES organizations (id),
    user_id            uuid NOT NULL,
    mailbox_account_id uuid NOT NULL,
    message_id         uuid NOT NULL,
    kind               text NOT NULL CHECK (kind IN ('mail')),
    event_id           bytea NOT NULL CHECK (octet_length(event_id) = 16),
    attempted          integer NOT NULL DEFAULT 0 CHECK (attempted >= 0),
    accepted           integer NOT NULL DEFAULT 0 CHECK (accepted BETWEEN 0 AND attempted),
    revision           bigint NOT NULL DEFAULT 1,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT push_events_event_key UNIQUE (event_id),
    CONSTRAINT push_events_user_message_kind_key UNIQUE (user_id, message_id, kind),
    CONSTRAINT push_events_member_fkey FOREIGN KEY (organization_id, user_id)
        REFERENCES memberships (organization_id, user_id) ON DELETE CASCADE,
    CONSTRAINT push_events_message_fkey FOREIGN KEY (organization_id, mailbox_account_id, message_id)
        REFERENCES messages (organization_id, mailbox_account_id, id) ON DELETE CASCADE
);
CREATE INDEX push_events_message_idx ON push_events (message_id);
SELECT towhom_attach_row_conventions('push_events');

ALTER TABLE push_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE push_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON push_events
    USING (organization_id = towhom_current_organization_id())
    WITH CHECK (organization_id = towhom_current_organization_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON push_events TO towhom_app;
