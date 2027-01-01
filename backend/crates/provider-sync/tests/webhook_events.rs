// SPDX-License-Identifier: AGPL-3.0-only
//! P14.13 acceptance: the sync store writes the `message.*` / `thread.*` webhook events of every change in the
//! change's own transaction (transactional outbox) against a real database (blueprint §13.4, ADR-0007, I-06, I-09;
//! docs/api/webhooks.md, `.claude/rules/ai-agents.md`).
//!
//! Expected behaviour comes from blueprint §13.4 and docs/api/webhooks.md, not from the implementation:
//!
//! * mail that arrives through the provider's delta is `message.received` (message, thread, revision); a reply in a
//!   conversation that already held mail is also `thread.reply_received`; the conversation is `thread.updated`;
//! * the initial snapshot is existing mail: no `message.received` (a newly connected account never replays its
//!   history to webhooks);
//! * a flag change is `message.updated` with the new revision, an expunge `message.deleted` (+ `thread.updated`);
//! * each event queues one `pending` delivery for a verified, enabled endpoint subscribed to the type, none for an
//!   endpoint limited to another account, a disabled endpoint or another tenant's endpoint (I-09);
//! * `data` holds only the contract's keys — IDs and revisions, never content (I-06);
//! * a refused commit (lost lease) writes no event.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::capability::Capabilities;
use domain::id::{FolderId, MailboxAccountId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{JmapKey, OpaqueId, ProviderKey};
use provider_core::fake::{FakeAccount, FakeProvider};
use provider_core::{AccountRef, RemoteMessage, ThreadHeaders};
use provider_sync::folders::{FolderRole, RemoteFolder};
use provider_sync::pg::{PgSyncStore, SyncLease};
use provider_sync::pipeline::sync_until_caught_up;
use provider_sync::{InitialSync, NoBodies, SyncConfig};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::APP_ROLE;
use storage::field::FieldKeyring;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
const MEMBER_A: &str = "01900000-0000-7000-8000-0000000000c1";
const MEMBER_B: &str = "01900000-0000-7000-8000-0000000000c2";
const HOOK_ALL: &str = "01900000-0000-7000-8000-0000000000d1";
const HOOK_OTHER_ACCOUNT: &str = "01900000-0000-7000-8000-0000000000d2";
const HOOK_DISABLED: &str = "01900000-0000-7000-8000-0000000000d3";
const HOOK_TENANT_B: &str = "01900000-0000-7000-8000-0000000000d4";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
const ROOT: &[u8] = b"p14.13-test-field-root-secret-0123456789abcdef";

const TYPES: &str = r#"["message.received","message.updated","message.deleted","thread.updated","thread.reply_received"]"#;

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}
fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}
fn account() -> AccountRef {
    AccountRef::new(org(ORG_A), acct(ACCT_A))
}

fn msg(n: u32, thread: &str, inbox: FolderId, flags: MessageFlags) -> RemoteMessage {
    RemoteMessage {
        key: ProviderKey::Jmap(JmapKey {
            account: acct(ACCT_A),
            email_id: OpaqueId::new(format!("e{n}")).expect("id"),
        }),
        thread: Some(OpaqueId::new(thread).expect("thread")),
        locations: vec![inbox],
        flags,
        received_at: Timestamp(T0 - 86_400_000 + i64::from(n) * 1_000),
        size: 500 + u64::from(n),
        headers: ThreadHeaders::default(),
    }
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (o, m, n) in [(ORG_A, MEMBER_A, 1), (ORG_B, MEMBER_B, 2)] {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');
             INSERT INTO users (id, identity_issuer, identity_subject, locale)
             VALUES ('01900000-0000-7000-8000-00000000{n:04}', 'https://id.example.test', 'u{n}', 'en');
             INSERT INTO memberships (id, organization_id, user_id, role, status)
             VALUES ('{m}', '{o}', '01900000-0000-7000-8000-00000000{n:04}', 'owner', 'active');"
        );
    }
    for (o, a, n) in [(ORG_A, ACCT_A, 1), (ORG_A, ACCT_A2, 3), (ORG_B, ACCT_B, 2)] {
        sql += &format!(
            "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                 external_identity_hash, identity_key_version, email_enc, connection_state)
             VALUES ('{a}', '{o}', 'personal', 'fastmail', 'jmap', decode(lpad(to_hex({n}), 64, '0'), 'hex'), 1,
                     decode('01' || repeat('ab', 48), 'hex'), 'connected');"
        );
    }
    // Endpoints as the service stores them after the challenge (URL ciphertext is opaque here).
    for (id, o, m, filters, enabled) in [
        (
            HOOK_ALL,
            ORG_A,
            MEMBER_A,
            format!(r#"{{"event_types": {TYPES}}}"#),
            true,
        ),
        (
            HOOK_OTHER_ACCOUNT,
            ORG_A,
            MEMBER_A,
            format!(r#"{{"event_types": {TYPES}, "account_ids": ["{ACCT_A2}"]}}"#),
            true,
        ),
        (
            HOOK_DISABLED,
            ORG_A,
            MEMBER_A,
            format!(r#"{{"event_types": {TYPES}}}"#),
            false,
        ),
        (
            HOOK_TENANT_B,
            ORG_B,
            MEMBER_B,
            format!(r#"{{"event_types": {TYPES}}}"#),
            true,
        ),
    ] {
        sql += &format!(
            "INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref, filters, enabled,
                                            verified_at)
             VALUES ('{id}', '{o}', '{m}', decode('01' || repeat('cd', 48), 'hex'), 'gen:1', '{filters}', {enabled},
                     now());"
        );
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

async fn app_pool(db: &PgPool) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(4)
        .after_connect(|conn, _| {
            Box::pin(async move {
                conn.execute(AssertSqlSafe(format!("SET ROLE {APP_ROLE}")))
                    .await
                    .map(|_| ())
            })
        })
        .connect_with(login.connect_options().as_ref().clone())
        .await
        .expect("app pool");
    login.close().await;
    pool
}

async fn lease_epoch(pool: &PgPool) -> i64 {
    let rows: Vec<(String, i64)> = sqlx::query_as(
        "SELECT mailbox_account_id::text, lease_epoch
           FROM towhom_conn_lease_claim('worker-1', 10, 60, to_timestamp($1::float8 / 1000))",
    )
    .bind(T0)
    .fetch_all(pool)
    .await
    .expect("claim");
    rows.into_iter()
        .find(|(a, _)| a == ACCT_A)
        .expect("lease for A")
        .1
}

fn store(pool: &PgPool, epoch: i64) -> PgSyncStore {
    PgSyncStore::new(
        pool.clone(),
        FieldKeyring::derive(org(ORG_A), &[(1, ROOT)], 1).expect("keyring"),
        SyncLease {
            organization: org(ORG_A),
            account: acct(ACCT_A),
            owner: "worker-1".to_owned(),
            epoch,
        },
    )
    .with_clock(|| T0 + 1_000)
}

/// One webhook event as stored: `(type, account, data)`.
type Event = (String, Option<String>, serde_json::Value);

async fn events_after(db: &PgPool, after: i64) -> (Vec<Event>, i64) {
    let rows: Vec<(String, Option<String>, String, i64)> = sqlx::query_as(
        "SELECT event_type, mailbox_account_id::text, data::text, sequence FROM webhook_events
          WHERE sequence > $1 ORDER BY sequence",
    )
    .bind(after)
    .fetch_all(db)
    .await
    .expect("events");
    let last = rows.last().map_or(after, |r| r.3);
    (
        rows.into_iter()
            .map(|(t, a, d, _)| (t, a, serde_json::from_str(&d).expect("data json")))
            .collect(),
        last,
    )
}

async fn message_row(db: &PgPool, key: &str) -> (String, String, i64) {
    sqlx::query_as(
        "SELECT id::text, thread_id::text, revision FROM messages WHERE provider_key = $1 AND deleted_at IS NULL",
    )
    .bind(key)
    .fetch_one(db)
    .await
    .expect("message")
}

async fn thread_revision(db: &PgPool, thread: &str) -> i64 {
    sqlx::query_scalar("SELECT revision FROM threads WHERE id = $1::uuid")
        .bind(thread)
        .fetch_one(db)
        .await
        .expect("thread")
}

/// Every key of `data` is one the contract allows for `t` and every required key is there (metadata only).
fn conforms(t: &str, data: &serde_json::Value) {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../contracts/event-schemas/webhook-event.v1.schema.json"
    );
    let schema: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("schema")).expect("json");
    let def = &schema["$defs"][t];
    assert!(def.is_object(), "no schema for {t}");
    for k in def["required"].as_array().expect("required") {
        assert!(
            data.get(k.as_str().expect("key")).is_some(),
            "{t} lacks {k}: {data}"
        );
    }
    for k in data.as_object().expect("object").keys() {
        assert!(def["properties"].get(k).is_some(), "{t}: extra key {k}");
    }
}

async fn run(engine: &mut InitialSync<'_, FakeProvider, PgSyncStore, NoBodies>) {
    let r = sync_until_caught_up(engine, 64).await.expect("sync");
    assert!(r.caught_up, "{r:?}");
}

#[tokio::test]
async fn sync_changes_write_message_and_thread_webhook_events_in_their_transaction() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let epoch = lease_epoch(&pool).await;
    let s = store(&pool, epoch);
    let (map, _) = s
        .sync_folders(
            &account(),
            &[RemoteFolder {
                provider_id: OpaqueId::new("INBOX").expect("id"),
                name: "Inbox".to_owned(),
                path: None,
                parent: None,
                role: Some(FolderRole::Inbox),
                uidvalidity: None,
            }],
        )
        .await
        .expect("folders");
    let inbox = map.get("INBOX").expect("inbox");

    // --- 1. Initial snapshot: existing mail is not announced as received.
    let p = FakeProvider::new(10);
    p.add_account(FakeAccount::new(
        org(ORG_A),
        acct(ACCT_A),
        Capabilities::default(),
        inbox,
        inbox,
    ));
    p.deliver(
        &account(),
        msg(1, "t1", inbox, MessageFlags::default()),
        b"x".to_vec(),
    );
    p.deliver(
        &account(),
        msg(2, "t2", inbox, MessageFlags::default()),
        b"x".to_vec(),
    );
    let bodies = NoBodies;
    let mut engine = InitialSync::resume(&p, &s, &bodies, account(), SyncConfig::default())
        .await
        .expect("resume");
    run(&mut engine).await;
    let (snapshot, seq) = events_after(&db, 0).await;
    assert!(
        snapshot
            .iter()
            .all(|(t, _, _)| t != "message.received" && t != "thread.reply_received"),
        "{snapshot:?}"
    );

    // --- 2. New mail through the delta: a new conversation, then a reply in an existing one.
    p.deliver(
        &account(),
        msg(3, "t3", inbox, MessageFlags::default()),
        b"x".to_vec(),
    );
    p.deliver(
        &account(),
        msg(4, "t1", inbox, MessageFlags::default()),
        b"x".to_vec(),
    );
    run(&mut engine).await;
    let (got, seq) = events_after(&db, seq).await;
    let (m3, t3, r3) = message_row(&db, "jmap:e3").await;
    let (m4, t1, r4) = message_row(&db, "jmap:e4").await;
    let expected: Vec<(&str, serde_json::Value)> = vec![
        (
            "message.received",
            serde_json::json!({"message_id": m3, "thread_id": t3, "revision": r3}),
        ),
        (
            "thread.updated",
            serde_json::json!({"thread_id": t3, "revision": thread_revision(&db, &t3).await}),
        ),
        (
            "message.received",
            serde_json::json!({"message_id": m4, "thread_id": t1, "revision": r4}),
        ),
        (
            "thread.reply_received",
            serde_json::json!({"thread_id": t1, "message_id": m4}),
        ),
        (
            "thread.updated",
            serde_json::json!({"thread_id": t1, "revision": thread_revision(&db, &t1).await}),
        ),
    ];
    assert_eq!(
        got.iter()
            .map(|(t, _, d)| (t.as_str(), d.clone()))
            .collect::<Vec<_>>(),
        expected
    );
    assert!(got.iter().all(|(_, a, _)| a.as_deref() == Some(ACCT_A)));

    // --- 3. A flag change and an expunge.
    let seen = MessageFlags {
        seen: true,
        ..MessageFlags::default()
    };
    p.deliver(&account(), msg(3, "t3", inbox, seen), b"x".to_vec());
    run(&mut engine).await;
    let (got, seq) = events_after(&db, seq).await;
    let (_, _, r3b) = message_row(&db, "jmap:e3").await;
    assert!(r3b > r3);
    assert_eq!(
        got.iter()
            .map(|(t, _, d)| (t.as_str(), d.clone()))
            .collect::<Vec<_>>(),
        vec![(
            "message.updated",
            serde_json::json!({"message_id": m3, "revision": r3b})
        )]
    );
    let key4 = ProviderKey::Jmap(JmapKey {
        account: acct(ACCT_A),
        email_id: OpaqueId::new("e4").expect("id"),
    });
    p.vanish(&account(), &key4);
    run(&mut engine).await;
    let (got, seq) = events_after(&db, seq).await;
    assert_eq!(
        got.iter()
            .map(|(t, _, d)| (t.as_str(), d.clone()))
            .collect::<Vec<_>>(),
        vec![
            ("message.deleted", serde_json::json!({"message_id": m4})),
            (
                "thread.updated",
                serde_json::json!({"thread_id": t1, "revision": thread_revision(&db, &t1).await})
            ),
        ]
    );

    // --- 4. Every event matches its contract shape and is metadata only.
    let (all, _) = events_after(&db, 0).await;
    for (t, _, d) in &all {
        conforms(t, d);
    }

    // --- 5. Deliveries: one pending per event for the subscribed endpoint of the account's organization; none for
    // an endpoint limited to another account, a disabled endpoint or another tenant's endpoint.
    let per_endpoint: Vec<(String, i64)> = sqlx::query_as(
        "SELECT endpoint_id::text, count(*) FROM webhook_deliveries WHERE status = 'pending'
          GROUP BY endpoint_id ORDER BY 1",
    )
    .fetch_all(&db)
    .await
    .expect("deliveries");
    assert_eq!(per_endpoint, vec![(HOOK_ALL.to_owned(), all.len() as i64)]);
    let tenant_b: i64 =
        sqlx::query_scalar("SELECT count(*) FROM webhook_events WHERE organization_id = $1::uuid")
            .bind(ORG_B)
            .fetch_one(&db)
            .await
            .expect("count");
    assert_eq!(tenant_b, 0);

    // --- 6. A commit refused by the fence (lost lease) writes no event.
    let stale = store(&pool, epoch - 1);
    p.deliver(
        &account(),
        msg(5, "t5", inbox, MessageFlags::default()),
        b"x".to_vec(),
    );
    let mut stale_engine =
        InitialSync::resume(&p, &stale, &bodies, account(), SyncConfig::default()).await;
    if let Ok(e) = stale_engine.as_mut() {
        assert!(sync_until_caught_up(e, 8).await.is_err());
    }
    let (after_fence, _) = events_after(&db, seq).await;
    assert_eq!(after_fence, Vec::<Event>::new());
}
