-- SPDX-License-Identifier: AGPL-3.0-only
-- P10.08 — reverse of 20261212000008_push_delivery.up.sql. Stored subscriptions go with the channel column: a
-- token without its channel cannot be delivered.
DROP TABLE push_events;
UPDATE devices SET push_token_enc = NULL WHERE push_channel IS NOT NULL;
ALTER TABLE devices
    DROP CONSTRAINT devices_push_pair_check,
    DROP CONSTRAINT devices_push_token_enc_check,
    DROP COLUMN push_channel;
