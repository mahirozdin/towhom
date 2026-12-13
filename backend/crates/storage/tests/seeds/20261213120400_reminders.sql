-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P12.04 upgrade proof: working hours of the company member (user a002), and the seeded
-- snooze marked as notified. Times and IDs only.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO working_hours (id, organization_id, user_id, time_zone, days, start_minute, end_minute)
VALUES ('01900000-0000-7000-8000-0000000f1204', '01900000-0000-7000-8000-00000000b002',
        '01900000-0000-7000-8000-00000000a002', 'Europe/Istanbul', 31, 540, 1080);
UPDATE snoozes SET notified_at = now();
SELECT set_config('towhom.organization_id', '', false);
