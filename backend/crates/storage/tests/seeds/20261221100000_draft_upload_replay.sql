-- SPDX-License-Identifier: AGPL-3.0-only
-- Synthetic rows for the draft upload replay upgrade proof: the latest upload of the seeded provider draft (P12.34).
-- A digest only: no key, no file name, no byte of a file.
SELECT set_config('towhom.organization_id', '01900000-0000-7000-8000-00000000b002', false);
INSERT INTO draft_upload_marks (id, organization_id, upload_digest, upload_revision)
VALUES ('01900000-0000-7000-8000-0000000a1201', '01900000-0000-7000-8000-00000000b002',
        decode(repeat('8e', 32), 'hex'), 2);
SELECT set_config('towhom.organization_id', '', false);
