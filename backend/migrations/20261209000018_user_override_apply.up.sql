-- SPDX-License-Identifier: AGPL-3.0-only
-- P10.01 — user overrides applied last (docs/architecture/decision-engine.md "User overrides", I-05, I-07).
-- `priorities.decision` is what the user sees: the model's decision with the user's newest explicit override
-- applied. The model's own decision and reason codes are kept beside it, so an override can be cleared or replaced
-- without re-running the model, and an override survives a model upgrade (the next commit re-applies it).
-- `provenance` says which one the user sees. NULL `model_decision`: decided before this migration (= `decision`).
-- Labels and codes only: no content (I-06).
ALTER TABLE priorities
    ADD COLUMN model_decision text
        CHECK (model_decision IN ('important', 'not_important', 'needs_review', 'pending')),
    ADD COLUMN model_reason_codes text[] NOT NULL DEFAULT '{}' CHECK (cardinality(model_reason_codes) <= 16),
    ADD COLUMN provenance text NOT NULL DEFAULT 'model' CHECK (provenance IN ('model', 'user_override'));

-- One override per user, target and family, so "the newest explicit override wins" is one row: a sender has at most
-- one importance choice (vip / never_important) and one Screener choice (allow / deny); a message at most one
-- correction of each kind. Older duplicates (none are written before this migration) are dropped first.
DELETE FROM user_overrides o
 USING user_overrides n
 WHERE o.user_id = n.user_id
   AND o.id <> n.id
   AND (o.updated_at, o.id) < (n.updated_at, n.id)
   AND ((o.message_id IS NOT NULL AND o.message_id = n.message_id AND o.kind = n.kind)
        OR (o.sender_hash IS NOT NULL AND o.sender_hash = n.sender_hash
            AND o.sender_key_version = n.sender_key_version
            AND (o.kind IN ('vip', 'never_important')) = (n.kind IN ('vip', 'never_important'))));
CREATE UNIQUE INDEX user_overrides_message_kind_key ON user_overrides (user_id, message_id, kind)
    WHERE message_id IS NOT NULL;
CREATE UNIQUE INDEX user_overrides_sender_family_key
    ON user_overrides (user_id, sender_key_version, sender_hash, (kind IN ('vip', 'never_important')))
    WHERE sender_hash IS NOT NULL;
