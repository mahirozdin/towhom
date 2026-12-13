-- SPDX-License-Identifier: AGPL-3.0-only
-- P10.04 — custom box scoring and API (docs/product/smart-boxes.md "Custom smart boxes", I-05, I-07, I-09).
-- A box is created as a `draft`: it is scored at low priority and previewed on existing mail, and becomes `active`
-- only on the user's explicit confirmation. Rows written before this migration were never shown as drafts: active.
-- `create_key` / `create_digest`: the creator's Idempotency-Key and the SHA-256 of the definition it created, so a
-- repeated create replays the box instead of making a second one (one key per membership).
ALTER TABLE smart_boxes
    ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active')),
    ADD COLUMN create_key text CHECK (length(create_key) BETWEEN 1 AND 255),
    ADD COLUMN create_digest bytea CHECK (octet_length(create_digest) = 32),
    ADD CONSTRAINT smart_boxes_create_key_pair_check CHECK ((create_key IS NULL) = (create_digest IS NULL));
CREATE UNIQUE INDEX smart_boxes_create_key ON smart_boxes (organization_id, membership_id, create_key)
    WHERE create_key IS NOT NULL;

-- The semantic score cache: one row per box and message, valid only for its key
-- `box_id + box_version + model_version + message_revision`. `label_scores` are the calibrated scores of the box's
-- labels in definition order (a threshold-only edit re-keys the row without a model run), `score` is their maximum
-- and `matched` says whether any label reached its `min_score`. Numbers only: no label text, no content (I-06).
ALTER TABLE semantic_box_matches
    ADD COLUMN label_scores real[] NOT NULL DEFAULT '{}'
        CHECK (cardinality(label_scores) <= 4 AND array_position(label_scores, NULL) IS NULL
               AND 0 <= ALL (label_scores) AND 1 >= ALL (label_scores)),
    ADD COLUMN matched boolean NOT NULL DEFAULT false;
CREATE INDEX semantic_box_matches_box_version_idx ON semantic_box_matches (box_id, box_version, model_version);
