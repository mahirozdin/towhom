// SPDX-License-Identifier: AGPL-3.0-only
//! P5.14 acceptance, schema part of the no-body gate (I-06, E08; docs/architecture/data-model.md).
//!
//! Expected behaviour comes from I-06 and the data model: the backend persists metadata only, so the migrated
//! schema has no column for a body, raw MIME, attachment bytes, an AI prompt/response or an embedding (encrypted
//! or not), and no backend full-text or vector search (no `tsvector`/`vector` column, no `to_tsvector` or trigram
//! index, no search extension, no custom text-search configuration). The live catalog scan
//! (`storage::harness::no_body_violations`) must be clean on the real migrations, and each kind of violation
//! planted on top of them must be reported (red proof per rule, so the scan is not vacuous).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::{self, TestServer};

async fn violations_after(server: &TestServer, sql: &str) -> Vec<String> {
    let db: PgPool = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    db.execute(AssertSqlSafe(sql.to_owned()))
        .await
        .unwrap_or_else(|e| panic!("plant {sql}: {e}"));
    let v = harness::no_body_violations(&db).await.expect("scan");
    db.close().await;
    v
}

#[tokio::test]
async fn migrated_schema_has_no_body_columns_and_no_backend_search() {
    let server = TestServer::start().await.expect("test database");

    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    assert_eq!(
        harness::no_body_violations(&db).await.expect("scan"),
        Vec::<String>::new(),
        "the real migrations must pass the no-body schema scan"
    );
    db.close().await;

    // Red proofs: each planted violation is reported with the rule that caught it.
    let cases: &[(&str, &str)] = &[
        (
            "ALTER TABLE messages ADD COLUMN body_text text",
            "public.messages.body_text: column name means mail or AI content (body)",
        ),
        (
            "ALTER TABLE messages ADD COLUMN body_enc bytea",
            "public.messages.body_enc: column name means mail or AI content (body)",
        ),
        (
            "ALTER TABLE jobs ADD COLUMN raw_mime bytea",
            "public.jobs.raw_mime: column name means mail or AI content (mime)",
        ),
        (
            "ALTER TABLE attachment_meta ADD COLUMN attachment_bytes bytea",
            "public.attachment_meta.attachment_bytes: column name means mail or AI content",
        ),
        (
            "ALTER TABLE audit_events ADD COLUMN ai_prompt text",
            "public.audit_events.ai_prompt: column name means mail or AI content (prompt)",
        ),
        (
            "CREATE TABLE message_vectors (id uuid, message_embedding real[])",
            "public.message_vectors.message_embedding: column name means mail or AI content (embedding)",
        ),
        (
            "CREATE SCHEMA cache; CREATE TABLE cache.mail (id uuid, html text)",
            "cache.mail.html: column name means mail or AI content (html)",
        ),
        (
            "ALTER TABLE messages ADD COLUMN search_doc tsvector",
            "public.messages.search_doc is tsvector",
        ),
        (
            "ALTER TABLE messages ADD COLUMN subject_plain text;
             ALTER TABLE messages ADD COLUMN fts tsvector
                 GENERATED ALWAYS AS (to_tsvector('simple', coalesce(subject_plain, ''))) STORED",
            "public.messages.fts is computed with to_tsvector",
        ),
        (
            "CREATE INDEX messages_subject_fts ON messages USING gin (to_tsvector('simple', id::text))",
            "public.messages_subject_fts: index uses to_tsvector",
        ),
        (
            "CREATE EXTENSION pg_trgm",
            "extension pg_trgm: no backend full-text, trigram or vector search",
        ),
        (
            "CREATE TEXT SEARCH CONFIGURATION public.mail_tr (COPY = pg_catalog.turkish)",
            "text search configuration/dictionary public.mail_tr",
        ),
    ];
    for (sql, needle) in cases {
        let got = violations_after(&server, sql).await;
        assert!(
            got.iter().any(|v| v.contains(needle)),
            "planted {sql:?}: expected a violation containing {needle:?}, got {got:#?}"
        );
    }

    // The allowlist is exact: the attachment MIME type and the internal comment stay metadata, but the same names
    // on another table are content.
    let got = violations_after(&server, "ALTER TABLE threads ADD COLUMN mime_type text").await;
    assert!(
        got.iter().any(|v| v.contains("public.threads.mime_type")),
        "{got:#?}"
    );
}
