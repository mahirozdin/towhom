-- SPDX-License-Identifier: AGPL-3.0-only
-- P5.02 — row conventions shared by every later table (docs/architecture/data-model.md#row-conventions).
--   * IDs are UUIDv7 (`uuid`); timestamps are UTC `timestamptz`;
--   * `revision BIGINT NOT NULL` is the optimistic-concurrency counter, owned by the server: writers update with
--     `WHERE id = $1 AND revision = $expected` and the trigger below bumps it by exactly one;
--   * soft delete leaves a tombstone (`deleted_at` set) that is purged only by retention; a tombstone is never
--     revived (ADR-0015: a restore re-applies tombstones, so a deleted row must not come back).
-- A table opts in with `SELECT towhom_attach_row_conventions('<table>')` after its columns exist (and again after
-- adding `updated_at` or `deleted_at`). The migration harness (backend/crates/storage/src/harness.rs) fails a
-- table whose `revision` column has no trigger or whose trigger flags do not match its columns.

-- BEFORE UPDATE. TG_ARGV[0] = has `updated_at`, TG_ARGV[1] = has `deleted_at` ('t' / 'f'), fixed at attach time
-- so the function never touches a column the table does not have.
CREATE FUNCTION towhom_row_conventions() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.revision IS DISTINCT FROM OLD.revision THEN
        RAISE EXCEPTION 'revision is server-owned on %', TG_TABLE_NAME
            USING ERRCODE = 'check_violation';
    END IF;
    -- Nested IFs: PL/pgSQL plans a whole expression, so a column is referenced only behind its flag.
    IF TG_ARGV[1] = 't' THEN
        IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
            RAISE EXCEPTION 'row in % is a tombstone and cannot be revived', TG_TABLE_NAME
                USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    NEW.revision := OLD.revision + 1;
    IF TG_ARGV[0] = 't' THEN
        NEW.updated_at := clock_timestamp();
    END IF;
    RETURN NEW;
END;
$$;

-- Attaches (or re-attaches) the trigger above with flags read from the table's current columns.
CREATE FUNCTION towhom_attach_row_conventions(target regclass) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    has_updated boolean;
    has_deleted boolean;
BEGIN
    SELECT bool_or(attname = 'updated_at'), bool_or(attname = 'deleted_at')
      INTO has_updated, has_deleted
      FROM pg_attribute
     WHERE attrelid = target AND attnum > 0 AND NOT attisdropped;
    EXECUTE format('DROP TRIGGER IF EXISTS towhom_row_conventions ON %s', target);
    EXECUTE format(
        'CREATE TRIGGER towhom_row_conventions BEFORE UPDATE ON %s '
        'FOR EACH ROW EXECUTE FUNCTION towhom_row_conventions(%L, %L)',
        target,
        CASE WHEN has_updated THEN 't' ELSE 'f' END,
        CASE WHEN has_deleted THEN 't' ELSE 'f' END);
END;
$$;
