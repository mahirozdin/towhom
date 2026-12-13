-- SPDX-License-Identifier: AGPL-3.0-only
-- P10.04 — reverse of 20261209000019_smart_box_scoring.up.sql.
DROP INDEX semantic_box_matches_box_version_idx;
ALTER TABLE semantic_box_matches
    DROP COLUMN matched,
    DROP COLUMN label_scores;
DROP INDEX smart_boxes_create_key;
ALTER TABLE smart_boxes
    DROP CONSTRAINT smart_boxes_create_key_pair_check,
    DROP COLUMN create_digest,
    DROP COLUMN create_key,
    DROP COLUMN status;
