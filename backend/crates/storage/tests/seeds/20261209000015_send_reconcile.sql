-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the P8 review r3 upgrade proof: the seeded send carries the 20261209000015 record (a Message-ID
-- hash and `submitted_at`), which 20261209000016 must migrate without losing the row.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
UPDATE operation_dedupe SET message_id_hash = decode(repeat('ab', 32), 'hex'), message_id_key_version = 1,
                            submitted_at = '2026-12-09T08:00:11Z'
 WHERE id = '01900000-0000-7000-8000-0000000f1201';
