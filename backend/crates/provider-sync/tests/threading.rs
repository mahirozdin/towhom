// SPDX-License-Identifier: AGPL-3.0-only
//! Threading in the PostgreSQL sync store (P8.08; blueprint §8.6, ADR-0006, I-06, I-09;
//! `.claude/rules/sync-send.md`, `.claude/rules/tenancy.md`).
//!
//! Expected behaviour comes from blueprint §8.6 and ADR-0006, not from the implementation's output:
//!
//! * the provider's thread id comes first and is authoritative: two provider threads stay two threads even
//!   when their headers link them;
//! * without one, `Message-ID` / `In-Reply-To` / `References` thread a conversation, whatever order its
//!   messages arrive in (newest-first snapshots deliver replies before their parents), siblings included;
//!   a message that links two threads merges them (each moved message is one `message.updated`);
//! * the normalized subject (`Re:`, `YNT:` … stripped) is only a low-confidence fallback;
//! * threads are never merged across accounts, not even inside one organization;
//! * the store keeps tenant-keyed hashes, never a header value (I-06), and another organization sees none
//!   of them (RLS, I-09).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{MailboxAccountId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{JmapKey, OpaqueCursor, OpaqueId, ProviderKey};
use provider_core::{AccountRef, RemoteChange, RemoteMessage, ThreadHeaders};
use provider_sync::pg::{PgSyncStore, SyncLease};
use provider_sync::threading::thread_headers;
use provider_sync::{Applied, Checkpoint, Stage, SyncStore};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::field::FieldKeyring;
use storage::harness::{self, TestServer};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_A2: &str = "01900000-0000-7000-8000-0000000000a2";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
const ROOT: &[u8] = b"p8.08-test-field-root-secret-0123456789abcdef";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}
fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}
fn keys(o: &str) -> FieldKeyring {
    FieldKeyring::derive(org(o), &[(1, ROOT)], 1).expect("keyring")
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (o, a, n) in [(ORG_A, ACCT_A, 1), (ORG_A, ACCT_A2, 2), (ORG_B, ACCT_B, 3)] {
        if a != ACCT_A2 {
            sql += &format!(
                "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');"
            );
        }
        sql += &format!(
            "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                 external_identity_hash, identity_key_version, email_enc, connection_state)
             VALUES ('{a}', '{o}', 'personal', 'fastmail', 'jmap', decode(lpad(to_hex({n}), 64, '0'), 'hex'), 1,
                     decode('01' || repeat('ab', 48), 'hex'), 'connected');"
        );
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

/// A pool in the production shape: a login role acting as the application role.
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

/// One account's store with its own checkpoint chain.
struct Driver {
    store: PgSyncStore,
    account: AccountRef,
    checkpoint: Option<Checkpoint>,
    n: u32,
}

impl Driver {
    async fn new(pool: &PgPool, epochs: &[(String, i64)], o: &str, a: &str) -> Self {
        let epoch = epochs
            .iter()
            .find(|(id, _)| id == a)
            .expect("lease for the account")
            .1;
        let store = PgSyncStore::new(
            pool.clone(),
            keys(o),
            SyncLease {
                organization: org(o),
                account: acct(a),
                owner: "worker-t".to_owned(),
                epoch,
            },
        )
        .with_clock(|| T0 + 1_000);
        Self {
            store,
            account: AccountRef::new(org(o), acct(a)),
            checkpoint: None,
            n: 0,
        }
    }

    /// Commits `messages` as one change batch (arrival order = slice order).
    async fn arrive(&mut self, messages: &[RemoteMessage]) -> Applied {
        self.n += 1;
        let next = Checkpoint {
            generation: 1,
            stage: Stage::Live {
                cursor: OpaqueCursor::new(format!("c{}", self.n)).expect("cursor"),
            },
        };
        let changes: Vec<RemoteChange> =
            messages.iter().cloned().map(RemoteChange::Upsert).collect();
        let applied = self
            .store
            .commit_changes(
                &self.account,
                self.checkpoint.as_ref(),
                &changes,
                &[],
                &next,
            )
            .await
            .expect("commit");
        self.checkpoint = Some(next);
        applied
    }
}

fn headers(id: Option<&str>, irt: &[&str], refs: &[&str], subject: &str) -> ThreadHeaders {
    ThreadHeaders {
        message_id: id.map(str::to_owned),
        in_reply_to: irt.iter().map(|s| (*s).to_owned()).collect(),
        references: refs.iter().map(|s| (*s).to_owned()).collect(),
        subject: Some(subject.to_owned()),
    }
}

fn mail(a: &str, email: &str, at: i64, thread: Option<&str>, h: ThreadHeaders) -> RemoteMessage {
    RemoteMessage {
        key: ProviderKey::Jmap(JmapKey {
            account: acct(a),
            email_id: OpaqueId::new(email).expect("id"),
        }),
        thread: thread.map(|t| OpaqueId::new(t).expect("thread")),
        locations: vec![],
        flags: MessageFlags::default(),
        received_at: Timestamp(at),
        size: 500,
        headers: h,
    }
}

/// `(thread id, confidence)` of the live message `email` of account `a`.
async fn thread_of(db: &PgPool, a: &str, email: &str) -> (String, String) {
    let r = sqlx::query(
        "SELECT t.id::text, t.confidence, t.mailbox_account_id::text, t.deleted_at IS NULL
           FROM messages m JOIN threads t ON t.id = m.thread_id
          WHERE m.mailbox_account_id = $1::uuid AND m.provider_key = $2 AND m.deleted_at IS NULL",
    )
    .bind(a)
    .bind(format!("jmap:{email}"))
    .fetch_one(db)
    .await
    .unwrap_or_else(|e| panic!("thread of {email}: {e}"));
    assert_eq!(
        r.get::<String, _>(2),
        a,
        "a thread holds only its own account's messages"
    );
    assert!(r.get::<bool, _>(3), "a live message sits in a live thread");
    (r.get(0), r.get(1))
}

async fn distinct_threads(db: &PgPool, a: &str, emails: &[&str]) -> usize {
    let mut ids: Vec<String> = Vec::new();
    for e in emails {
        ids.push(thread_of(db, a, e).await.0);
    }
    ids.sort();
    ids.dedup();
    ids.len()
}

/// Every permutation of `0..n`.
fn permutations(n: usize) -> Vec<Vec<usize>> {
    if n == 1 {
        return vec![vec![0]];
    }
    let mut out = Vec::new();
    for p in permutations(n - 1) {
        for at in 0..=p.len() {
            let mut q = p.clone();
            q.insert(at, n - 1);
            out.push(q);
        }
    }
    out
}

#[tokio::test]
async fn threading_header_chain_subject_fallback_and_account_isolation() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let epochs: Vec<(String, i64)> = sqlx::query(
        "SELECT mailbox_account_id::text, lease_epoch
           FROM towhom_conn_lease_claim('worker-t', 10, 600, to_timestamp($1::float8 / 1000))",
    )
    .bind(T0)
    .fetch_all(&pool)
    .await
    .expect("claim")
    .iter()
    .map(|r| (r.get(0), r.get(1)))
    .collect();
    let mut a = Driver::new(&pool, &epochs, ORG_A, ACCT_A).await;
    let mut a2 = Driver::new(&pool, &epochs, ORG_A, ACCT_A2).await;
    let mut b = Driver::new(&pool, &epochs, ORG_B, ACCT_B).await;

    // --- 1. A root, a reply and a reply to the reply: one thread in every arrival order.
    for (i, order) in permutations(3).into_iter().enumerate() {
        let root = format!("root-{i}@example.org");
        let reply = format!("reply-{i}@example.org");
        let subject = format!("Chain {i}");
        let msgs = [
            mail(
                ACCT_A,
                &format!("c{i}-1"),
                T0,
                None,
                headers(Some(&root), &[], &[], &subject),
            ),
            mail(
                ACCT_A,
                &format!("c{i}-2"),
                T0 + 10,
                None,
                headers(Some(&reply), &[&root], &[&root], &format!("Re: {subject}")),
            ),
            mail(
                ACCT_A,
                &format!("c{i}-3"),
                T0 + 20,
                None,
                headers(
                    Some(&format!("<last-{i}@example.org>")),
                    &[&format!("<{reply}>")],
                    &[&format!("<{root}>"), &format!("<{reply}>")],
                    // Subject changed mid-thread: the header chain still holds it together.
                    &format!("Different subject {i}"),
                ),
            ),
        ];
        for at in &order {
            a.arrive(std::slice::from_ref(&msgs[*at])).await;
        }
        let emails = [format!("c{i}-1"), format!("c{i}-2"), format!("c{i}-3")];
        let refs: Vec<&str> = emails.iter().map(String::as_str).collect();
        assert_eq!(
            distinct_threads(&db, ACCT_A, &refs).await,
            1,
            "order {order:?}"
        );
        assert_eq!(
            thread_of(&db, ACCT_A, &emails[0]).await.1,
            "medium",
            "order {order:?}"
        );
    }

    // --- 2. Two replies to a root that has not arrived yet (siblings first), then the root.
    a.arrive(&[mail(
        ACCT_A,
        "s-2",
        T0 + 2,
        None,
        headers(Some("s2@x"), &["s-root@x"], &["s-root@x"], "Re: Siblings"),
    )])
    .await;
    a.arrive(&[mail(
        ACCT_A,
        "s-3",
        T0 + 3,
        None,
        headers(Some("s3@x"), &["s-root@x"], &["s-root@x"], "Re: Siblings"),
    )])
    .await;
    a.arrive(&[mail(
        ACCT_A,
        "s-1",
        T0 + 1,
        None,
        headers(Some("s-root@x"), &[], &[], "Siblings"),
    )])
    .await;
    assert_eq!(
        distinct_threads(&db, ACCT_A, &["s-1", "s-2", "s-3"]).await,
        1
    );

    // --- 3. A message that links two existing threads merges them.
    a.arrive(&[mail(
        ACCT_A,
        "m-1",
        T0,
        None,
        headers(Some("m1@x"), &[], &[], "Alpha"),
    )])
    .await;
    a.arrive(&[mail(
        ACCT_A,
        "m-2",
        T0 + 1,
        None,
        headers(Some("m2@x"), &[], &[], "Beta"),
    )])
    .await;
    let (t1, _) = thread_of(&db, ACCT_A, "m-1").await;
    let (t2, _) = thread_of(&db, ACCT_A, "m-2").await;
    assert_ne!(t1, t2);
    let events_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM change_log WHERE kind = 'message.updated'")
            .fetch_one(&db)
            .await
            .expect("events");
    let applied = a
        .arrive(&[mail(
            ACCT_A,
            "m-3",
            T0 + 2,
            None,
            headers(Some("m3@x"), &["m2@x"], &["m1@x", "m2@x"], "Re: Beta"),
        )])
        .await;
    assert_eq!(
        (applied.created, applied.updated),
        (1, 1),
        "one new row, one moved row"
    );
    assert_eq!(
        distinct_threads(&db, ACCT_A, &["m-1", "m-2", "m-3"]).await,
        1
    );
    let (merged, _) = thread_of(&db, ACCT_A, "m-1").await;
    assert_eq!(merged, t1, "the older thread survives");
    let moved: Vec<String> = sqlx::query_scalar(
        "SELECT safe_payload->>'thread_id' FROM change_log WHERE kind = 'message.updated' ORDER BY seq",
    )
    .fetch_all(&db)
    .await
    .expect("moved");
    assert_eq!(moved.len() as i64, events_before + 1);
    assert_eq!(
        moved.last(),
        Some(&t1),
        "the moved message's event names its new thread"
    );
    let gone: bool =
        sqlx::query_scalar("SELECT deleted_at IS NOT NULL FROM threads WHERE id = $1::uuid")
            .bind(&t2)
            .fetch_one(&db)
            .await
            .expect("loser");
    assert!(gone, "the emptied thread is tombstoned");

    // --- 4. Subject only: low-confidence fallback, prefixes in several languages; unrelated subjects stay apart.
    a.arrive(&[mail(
        ACCT_A,
        "q-1",
        T0,
        None,
        headers(None, &[], &[], "Bütçe   Toplantısı"),
    )])
    .await;
    a.arrive(&[mail(
        ACCT_A,
        "q-2",
        T0 + 1,
        None,
        headers(None, &[], &[], "YNT: bütçe toplantısı"),
    )])
    .await;
    a.arrive(&[mail(
        ACCT_A,
        "q-3",
        T0 + 2,
        None,
        headers(None, &[], &[], "AW: Re[2]: Bütçe Toplantısı"),
    )])
    .await;
    a.arrive(&[mail(
        ACCT_A,
        "q-4",
        T0 + 3,
        None,
        headers(None, &[], &[], "Lunch"),
    )])
    .await;
    assert_eq!(
        distinct_threads(&db, ACCT_A, &["q-1", "q-2", "q-3"]).await,
        1
    );
    assert_eq!(
        thread_of(&db, ACCT_A, "q-1").await.1,
        "low",
        "subject-only threads are uncertain"
    );
    assert_ne!(
        thread_of(&db, ACCT_A, "q-4").await.0,
        thread_of(&db, ACCT_A, "q-1").await.0
    );
    // A message with no threading header at all gets its own thread.
    a.arrive(&[mail(ACCT_A, "n-1", T0, None, ThreadHeaders::default())])
        .await;
    a.arrive(&[mail(ACCT_A, "n-2", T0, None, ThreadHeaders::default())])
        .await;
    assert_eq!(distinct_threads(&db, ACCT_A, &["n-1", "n-2"]).await, 2);

    // --- 5. The provider's thread id is authoritative: headers never join two provider threads.
    a.arrive(&[mail(
        ACCT_A,
        "p-1",
        T0,
        Some("T1"),
        headers(Some("p1@x"), &[], &[], "Provider"),
    )])
    .await;
    a.arrive(&[mail(
        ACCT_A,
        "p-2",
        T0 + 1,
        Some("T2"),
        headers(Some("p2@x"), &["p1@x"], &["p1@x"], "Re: Provider"),
    )])
    .await;
    a.arrive(&[mail(
        ACCT_A,
        "p-3",
        T0 + 2,
        Some("T1"),
        headers(None, &[], &[], "Unrelated"),
    )])
    .await;
    assert_eq!(distinct_threads(&db, ACCT_A, &["p-1", "p-2"]).await, 2);
    assert_eq!(
        thread_of(&db, ACCT_A, "p-1").await,
        thread_of(&db, ACCT_A, "p-3").await
    );
    assert_eq!(thread_of(&db, ACCT_A, "p-2").await.1, "high");

    // --- 6. Never across accounts: the same ids and subject in another account of the same organization and
    // in another organization thread only inside their own account.
    let a_thread = thread_of(&db, ACCT_A, "m-1").await.0;
    let a_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM messages WHERE thread_id = $1::uuid")
            .bind(&a_thread)
            .fetch_one(&db)
            .await
            .expect("count");
    for d in [&mut a2, &mut b] {
        let acc = d.account.account().to_string();
        d.arrive(&[mail(
            &acc,
            "x-1",
            T0 + 5,
            None,
            headers(
                Some("x1@x"),
                &["m1@x"],
                &["m1@x", "m2@x", "m3@x"],
                "Re: Beta",
            ),
        )])
        .await;
        d.arrive(&[mail(
            &acc,
            "x-2",
            T0 + 6,
            None,
            headers(Some("m1@x"), &[], &[], "Alpha"),
        )])
        .await;
        assert_eq!(distinct_threads(&db, &acc, &["x-1", "x-2"]).await, 1);
        assert_ne!(thread_of(&db, &acc, "x-1").await.0, a_thread);
    }
    let a_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM messages WHERE thread_id = $1::uuid")
            .bind(&a_thread)
            .fetch_one(&db)
            .await
            .expect("count");
    assert_eq!(a_after, a_count, "no message of another account joined");
    // Keys are tenant-keyed: the same Message-ID hashes differently in another organization.
    let same_key_across_orgs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message_thread_keys ka JOIN message_thread_keys kb ON ka.key_hash = kb.key_hash
          WHERE ka.organization_id = $1::uuid AND kb.organization_id = $2::uuid",
    )
    .bind(ORG_A)
    .bind(ORG_B)
    .fetch_one(&db)
    .await
    .expect("keys");
    assert_eq!(same_key_across_orgs, 0);

    // --- 7. I-06: hashes only, no header value anywhere in the keys or the threads.
    for value in [
        "m1@x",
        "root-0@example.org",
        "bütçe toplantısı",
        "Bütçe   Toplantısı",
        "Alpha",
        "alpha",
    ] {
        let hits: i64 = sqlx::query_scalar(
            "SELECT (SELECT count(*) FROM message_thread_keys
                      WHERE position(convert_to($1, 'UTF8') IN key_hash) > 0)
                  + (SELECT count(*) FROM threads
                      WHERE position(convert_to($1, 'UTF8') IN coalesce(subject_hash, ''::bytea)) > 0
                         OR position($1 IN coalesce(provider_thread_id, '')) > 0)",
        )
        .bind(value)
        .fetch_one(&db)
        .await
        .expect("scan");
        assert_eq!(hits, 0, "{value} stored in plain text");
    }
    let lengths: Vec<i32> =
        sqlx::query_scalar("SELECT DISTINCT length(key_hash) FROM message_thread_keys")
            .fetch_all(&db)
            .await
            .expect("lengths");
    assert_eq!(lengths, vec![32]);

    // --- 8. I-09: as organization B the application role sees only B's keys.
    let mut tx = pool.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(ORG_B)
        .execute(&mut *tx)
        .await
        .expect("scope");
    let visible: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT organization_id::text FROM message_thread_keys")
            .fetch_all(&mut *tx)
            .await
            .expect("rls read");
    assert_eq!(visible, vec![ORG_B.to_owned()]);
    let stolen = sqlx::query(
        "INSERT INTO message_thread_keys (id, organization_id, mailbox_account_id, message_id, kind, key_hash, key_version)
         SELECT uuidv7(), $1::uuid, mailbox_account_id, message_id, kind, key_hash, key_version
           FROM message_thread_keys LIMIT 1",
    )
    .bind(ORG_A)
    .execute(&mut *tx)
    .await;
    assert!(
        stolen.is_err(),
        "writing a row of another organization is refused"
    );
    tx.rollback().await.expect("rollback");
}

#[test]
fn thread_headers_come_from_the_parsed_header_block() {
    let raw = b"Message-ID: <abc@example.org>\r\nIn-Reply-To: <p@example.org>\r\n\
References: <r@example.org> <p@example.org>\r\nSubject: =?UTF-8?B?WU5UOiBCw7x0w6dl?=\r\n\r\n";
    let parsed = mime::parse(raw, &mime::Limits::default()).expect("headers");
    let h = thread_headers(&parsed.headers);
    assert_eq!(h.message_id.as_deref(), Some("abc@example.org"));
    assert_eq!(h.in_reply_to, vec!["p@example.org".to_owned()]);
    assert_eq!(
        h.references,
        vec!["r@example.org".to_owned(), "p@example.org".to_owned()]
    );
    assert_eq!(h.subject.as_deref(), Some("YNT: Bütçe"));
    // Debug shows no header value.
    let shown = format!("{h:?}");
    assert!(
        !shown.contains("example.org") && !shown.contains("Bütçe"),
        "{shown}"
    );
}
