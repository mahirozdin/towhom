-- SPDX-License-Identifier: AGPL-3.0-only
-- Reverts P5.02 row conventions. Later migrations attach the trigger to their tables and drop it in their own
-- down migration, so nothing depends on these functions once everything after this version is undone.
DROP FUNCTION towhom_attach_row_conventions(regclass);
DROP FUNCTION towhom_row_conventions();
