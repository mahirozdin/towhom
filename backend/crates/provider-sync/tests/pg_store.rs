// SPDX-License-Identifier: AGPL-3.0-only
//! The PostgreSQL `SyncStore`, delta sync and reconciliation against a real database (P8.07; blueprint
//! §8.1–§8.3, ADR-0006, ADR-0007, I-03, I-06, I-09; `.claude/rules/sync-send.md`).
//!
//! Expected behaviour comes from the blueprint and the sync rule, not from the implementation's output:
//!
//! * mailbox enumeration builds the folder map: new folders get an ID that stays while the provider keeps
//!   the mailbox, a rename or UIDVALIDITY change is one `folder.updated`, an unlisted mailbox is tombstoned;
//! * the initial sync lands the provider's state in `messages` / `message_locations` / `threads`, one
//!   `message.created` event per message carrying the client's field keys (all locations, flags, size);
//! * delta sync applies new mail, flag changes and expunges as `message.created` / `message.updated` /
//!   `message.deleted`, each in the same transaction as the cursor; re-running with nothing new writes nothing;
//! * the checkpoint (provider cursor) is stored only field-encrypted (I-03) and no body reaches the database
//!   (I-06);
//! * a moved checkpoint is `conflict`, a lost lease is `fenced`, and neither writes anything;
//! * a reconciliation (or a refused cursor) re-snapshots as a new generation: rows stay visible until its
//!   last page, then exactly the rows the provider no longer has are tombstoned; pending actions survive;
//! * another organization sees nothing and a store bound to one tenant's lease cannot write another's (I-09);
//! * the staged backfill reads the stored metadata stage by stage, newest first.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::num::NonZeroU32;
use std::sync::Mutex;

use domain::capability::Capabilities;
use domain::id::{FolderId, MailboxAccountId, OrganizationId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{ImapKey, JmapKey, OpaqueId, ProviderKey};
use provider_core::fake::{FakeAccount, FakeProvider};
use provider_core::{
    AccountRef, MessagePayload, OpaqueCursor, ProviderRef, RemoteMessage, ThreadHeaders,
};
use provider_sync::backfill::{
    Backfill, BackfillPlan, BackfillStage, BackfillState, BackfillStatus,
};
use provider_sync::folders::{FolderRole, RemoteFolder};
use provider_sync::pg::{PgSyncStore, SyncLease};
use provider_sync::pipeline::sync_until_caught_up;
use provider_sync::{
    BodySink, Checkpoint, InitialSync, NoBodies, Stage, StoreError, SyncConfig, SyncStore,
};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::APP_ROLE;
use storage::field::FieldKeyring;
use storage::harness::{self, TestServer};

#[path = "support/gmail_account.rs"]
mod gmail_account;
use gmail_account::{ALL, GmailAccount, GmailBox, INBOX, LABEL};

const ORG_A: &str = "01900000-0000-7000-8000-0000000000a0";
const ORG_B: &str = "01900000-0000-7000-8000-0000000000b0";
const ACCT_A: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT_B: &str = "01900000-0000-7000-8000-0000000000b1";
/// 2026-12-09T08:00:00Z.
const T0: i64 = 1_796_803_200_000;
const ROOT: &[u8] = b"p8.07-test-field-root-secret-0123456789abcdef";

fn org(s: &str) -> OrganizationId {
    s.parse().expect("org")
}
fn acct(s: &str) -> MailboxAccountId {
    s.parse().expect("account")
}
fn account() -> AccountRef {
    AccountRef::new(org(ORG_A), acct(ACCT_A))
}
fn keys(o: &str) -> FieldKeyring {
    FieldKeyring::derive(org(o), &[(1, ROOT)], 1).expect("keyring")
}

fn key(n: u32) -> ProviderKey {
    ProviderKey::Jmap(JmapKey {
        account: acct(ACCT_A),
        email_id: OpaqueId::new(format!("e{n}")).expect("id"),
    })
}

fn msg(n: u32, folders: &[FolderId]) -> RemoteMessage {
    RemoteMessage {
        key: key(n),
        thread: Some(OpaqueId::new(format!("t{}", n % 3)).expect("thread")),
        locations: folders.to_vec(),
        flags: MessageFlags::default(),
        received_at: Timestamp(T0 - 86_400_000 * (20 - i64::from(n))),
        size: 1_000 + u64::from(n),
        headers: ThreadHeaders::default(),
    }
}

const CANARY: &str = "CANARY-BODY-7f3a";

fn raw(n: u32) -> Vec<u8> {
    format!("Subject: secret {n}\r\n\r\n{CANARY} body {n} çğış\r\n").into_bytes()
}

fn remote_folder(id: &str, name: &str, role: Option<FolderRole>, uv: Option<u32>) -> RemoteFolder {
    RemoteFolder {
        provider_id: OpaqueId::new(id).expect("folder id"),
        name: name.to_owned(),
        path: None,
        parent: None,
        role,
        uidvalidity: uv.and_then(NonZeroU32::new),
    }
}

async fn setup(db: &PgPool) {
    storage::migrate(db).await.expect("migrate");
    let mut sql = String::new();
    for (o, a, n) in [(ORG_A, ACCT_A, 1), (ORG_B, ACCT_B, 2)] {
        sql += &format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{o}', 'company', 'Org', 'eu');
             INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                 external_identity_hash, identity_key_version, email_enc, connection_state)
             VALUES ('{a}', '{o}', 'personal', 'fastmail', 'jmap', decode(lpad(to_hex({n}), 64, '0'), 'hex'), 1,
                     decode('01' || repeat('ab', 48), 'hex'), 'connected');"
        );
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
}

/// A pool in the production shape: a login role acting as the application role.
async fn app_pool(db: &PgPool) -> PgPool {
    app_pool_of(db, 4).await
}

/// [`app_pool`] with at most `connections` connections.
async fn app_pool_of(db: &PgPool, connections: u32) -> PgPool {
    let login = harness::login_pool(db, APP_ROLE).await.expect("app login");
    let pool = PgPoolOptions::new()
        .max_connections(connections)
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

/// Claims the leases of every connectable account for `owner` at `now` (scheduler function).
async fn claim(pool: &PgPool, owner: &str, now: i64) -> Vec<(String, i64)> {
    sqlx::query(
        "SELECT mailbox_account_id::text, lease_epoch
           FROM towhom_conn_lease_claim($1, 10, 60, to_timestamp($2::float8 / 1000))",
    )
    .bind(owner)
    .bind(now)
    .fetch_all(pool)
    .await
    .expect("claim")
    .iter()
    .map(|r| (r.get(0), r.get(1)))
    .collect()
}

fn store(pool: &PgPool, owner: &str, epoch: i64, now: i64) -> PgSyncStore {
    PgSyncStore::new(
        pool.clone(),
        keys(ORG_A),
        SyncLease {
            organization: org(ORG_A),
            account: acct(ACCT_A),
            owner: owner.to_owned(),
            epoch,
        },
    )
    .with_clock(move || now)
}

/// `(kind, count)` of the account's change events, read as the database owner.
async fn event_counts(db: &PgPool) -> Vec<(String, i64)> {
    sqlx::query("SELECT kind, count(*) FROM change_log WHERE mailbox_account_id = $1::uuid GROUP BY kind ORDER BY kind")
        .bind(ACCT_A)
        .fetch_all(db)
        .await
        .expect("events")
        .iter()
        .map(|r| (r.get(0), r.get(1)))
        .collect()
}

async fn event_total(db: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM change_log WHERE mailbox_account_id = $1::uuid")
        .bind(ACCT_A)
        .fetch_one(db)
        .await
        .expect("count")
}

/// Live rows: `(provider_key, flags, size, sorted folder ids)`.
async fn live_rows(db: &PgPool) -> Vec<(String, i16, i64, Vec<String>)> {
    sqlx::query(
        "SELECT m.provider_key, m.flags, m.size,
                ARRAY(SELECT l.folder_id::text FROM message_locations l WHERE l.message_id = m.id ORDER BY 1)
           FROM messages m WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL ORDER BY 1",
    )
    .bind(ACCT_A)
    .fetch_all(db)
    .await
    .expect("rows")
    .iter()
    .map(|r| (r.get(0), r.get(1), r.get(2), r.get(3)))
    .collect()
}

fn expected_rows(p: &[RemoteMessage]) -> Vec<(String, i16, i64, Vec<String>)> {
    let mut out: Vec<_> = p
        .iter()
        .map(|m| {
            let mut f: Vec<String> = m.locations.iter().map(ToString::to_string).collect();
            f.sort();
            f.dedup();
            let bits = i16::from(m.flags.seen)
                | i16::from(m.flags.flagged) << 1
                | i16::from(m.flags.answered) << 2
                | i16::from(m.flags.draft) << 3;
            (provider_sync::key::key_text(&m.key), bits, m.size as i64, f)
        })
        .collect();
    out.sort();
    out
}

#[derive(Default)]
struct Sink(Mutex<Vec<ProviderKey>>);
impl BodySink for Sink {
    fn accept(&self, message: &ProviderRef, payload: MessagePayload) {
        assert!(!payload.raw().is_empty());
        self.0.lock().unwrap().push(message.key().clone());
    }
}

#[tokio::test]
async fn postgres_sync_store_delta_reconcile_and_backfill() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let leases = claim(&pool, "worker-1", T0).await;
    let epoch = leases
        .iter()
        .find(|(a, _)| a == ACCT_A)
        .expect("lease for A")
        .1;
    let s = store(&pool, "worker-1", epoch, T0 + 1_000);

    // --- 1. Mailbox enumeration → folder map.
    let listed = vec![
        remote_folder("INBOX", "Inbox", Some(FolderRole::Inbox), Some(7)),
        remote_folder("Trash", "Trash", Some(FolderRole::Trash), Some(8)),
        remote_folder("Work", "İş/Çalışma", None, Some(9)),
        remote_folder("Old", "Old", None, Some(10)),
        remote_folder("INBOX", "duplicate entry", None, None),
    ];
    let (map, changes) = s.sync_folders(&account(), &listed).await.expect("folders");
    assert_eq!(
        (changes.created, changes.updated, changes.deleted),
        (4, 0, 0)
    );
    assert_eq!(map.len(), 4);
    let inbox = map.get("INBOX").expect("inbox");
    let trash = map.get("Trash").expect("trash");
    let work = map.get("Work").expect("work");
    // Same listing again: nothing changes, IDs stay.
    let (again, c2) = s.sync_folders(&account(), &listed).await.expect("folders");
    assert_eq!(
        (c2.created, c2.updated, c2.deleted, c2.unchanged),
        (0, 0, 0, 4)
    );
    assert_eq!(again, map);
    // Rename + UIDVALIDITY change → updated; Old no longer listed → tombstoned.
    let relisted = vec![
        remote_folder("INBOX", "Inbox", Some(FolderRole::Inbox), Some(7)),
        remote_folder("Trash", "Deleted Items", Some(FolderRole::Trash), Some(8)),
        remote_folder("Work", "İş/Çalışma", None, Some(99)),
    ];
    let (map, c3) = s
        .sync_folders(&account(), &relisted)
        .await
        .expect("folders");
    assert_eq!(
        (c3.created, c3.updated, c3.deleted, c3.unchanged),
        (0, 2, 1, 1)
    );
    assert_eq!(map.get("Work"), Some(work));
    assert_eq!(map.get("Old"), None);
    assert_eq!(s.folder_map(&account()).await.expect("map"), map);
    let uv_flag: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM change_log WHERE kind = 'folder.updated' AND safe_payload ? 'uidvalidity_changed'",
    )
    .fetch_one(&db)
    .await
    .expect("uv");
    assert_eq!(uv_flag, 1);

    // --- 2. Initial sync over the fake provider.
    let p = FakeProvider::new(4);
    p.add_account(FakeAccount::new(
        org(ORG_A),
        acct(ACCT_A),
        Capabilities::default(),
        inbox,
        trash,
    ));
    for n in 1..=10 {
        let folders: Vec<FolderId> = if n == 3 {
            vec![inbox, work]
        } else {
            vec![inbox]
        };
        p.deliver(&account(), msg(n, &folders), raw(n));
    }
    // An IMAP-keyed message whose location is outside the folder map: the location is left out.
    let unknown_folder: FolderId = "01900000-0000-7000-8000-00000000ffff"
        .parse()
        .expect("folder");
    let imap = RemoteMessage {
        key: ProviderKey::Imap(ImapKey {
            account: acct(ACCT_A),
            folder: work,
            uidvalidity: NonZeroU32::new(99).expect("uv"),
            uid: NonZeroU32::new(42).expect("uid"),
            gm_msgid: Some(1_234_567_890_123),
        }),
        thread: None,
        locations: vec![work, unknown_folder],
        flags: MessageFlags {
            seen: true,
            ..MessageFlags::default()
        },
        received_at: Timestamp(T0 - 1),
        size: 77,
        headers: ThreadHeaders::default(),
    };
    p.deliver(&account(), imap.clone(), raw(42));

    let sink = Sink::default();
    let mut engine = InitialSync::resume(
        &p,
        &s,
        &sink,
        account(),
        SyncConfig::default().prefetch_bodies(2),
    )
    .await
    .expect("resume");
    let run = sync_until_caught_up(&mut engine, 64)
        .await
        .expect("initial");
    assert!(run.caught_up, "{run:?}");
    assert_eq!(run.applied.created, 11);
    assert_eq!(sink.0.lock().unwrap().len(), 2, "body prefetch scope");

    let mut provider_now: Vec<RemoteMessage> = (1..=10)
        .map(|n| {
            msg(
                n,
                &if n == 3 {
                    vec![inbox, work]
                } else {
                    vec![inbox]
                },
            )
        })
        .collect();
    let mut imap_stored = imap.clone();
    imap_stored.locations = vec![work];
    provider_now.push(imap_stored.clone());
    assert_eq!(live_rows(&db).await, expected_rows(&provider_now));
    // The IMAP location carries its UID; the key text round-trips.
    let uid: Option<i64> = sqlx::query_scalar(
        "SELECT l.provider_uid FROM message_locations l JOIN messages m ON m.id = l.message_id WHERE m.provider_key = $1",
    )
    .bind(provider_sync::key::key_text(&imap.key))
    .fetch_one(&db)
    .await
    .expect("uid");
    assert_eq!(uid, Some(42));
    assert_eq!(
        provider_sync::key::parse_key(acct(ACCT_A), &provider_sync::key::key_text(&imap.key)),
        Some(imap.key.clone())
    );
    // Provider threads are shared, threadless mail gets its own thread; threads never span accounts.
    let threads: i64 =
        sqlx::query_scalar("SELECT count(*) FROM threads WHERE mailbox_account_id = $1::uuid")
            .bind(ACCT_A)
            .fetch_one(&db)
            .await
            .expect("threads");
    assert_eq!(threads, 4, "t0, t1, t2 + one for the threadless message");
    // The multi-location message's event carries both folders and the full field set.
    let payload: String = sqlx::query_scalar(
        "SELECT c.safe_payload::text FROM change_log c JOIN messages m ON m.id = c.entity_id
          WHERE m.provider_key = 'jmap:e3' AND c.kind = 'message.created'",
    )
    .fetch_one(&db)
    .await
    .expect("payload");
    for k in [
        "thread_id",
        "received_at_ms",
        "size",
        "seen",
        "flagged",
        "answered",
        "draft",
        "folder_count",
    ] {
        assert!(payload.contains(&format!("\"{k}\"")), "{k} in {payload}");
    }
    assert!(
        payload.contains(&inbox.to_string()) && payload.contains(&work.to_string()),
        "{payload}"
    );
    assert!(payload.contains("\"folder_count\": 2"), "{payload}");

    // The checkpoint is encrypted: the fake's cursor text never appears in the row.
    let state = sqlx::query("SELECT cursor_enc, generation, lease_epoch FROM sync_states WHERE mailbox_account_id = $1::uuid AND folder_scope = 'account'")
        .bind(ACCT_A)
        .fetch_one(&db)
        .await
        .expect("state");
    let envelope: Vec<u8> = state.get(0);
    assert_eq!(envelope[0], 0x01);
    assert!(
        !String::from_utf8_lossy(&envelope).contains(ACCT_A),
        "cursor in plaintext"
    );
    assert_eq!((state.get::<i64, _>(1), state.get::<i64, _>(2)), (1, epoch));
    let stored = s
        .checkpoint(&account())
        .await
        .expect("checkpoint")
        .expect("some");
    assert!(stored.caught_up());
    // No body reached the database (I-06).
    assert_eq!(
        harness::canary_hits(&db, &[CANARY, "secret 3"])
            .await
            .expect("canary"),
        Vec::<String>::new()
    );

    // --- 3. Nothing new: a delta run writes no event.
    let before = event_total(&db).await;
    let mut engine = InitialSync::resume(&p, &s, &NoBodies, account(), SyncConfig::default())
        .await
        .expect("resume");
    let run = sync_until_caught_up(&mut engine, 8).await.expect("idle");
    assert_eq!(
        (
            run.applied.created,
            run.applied.updated,
            run.applied.removed
        ),
        (0, 0, 0)
    );
    assert_eq!(event_total(&db).await, before);

    // --- 4. Delta: new mail, a flag change, an expunge.
    p.deliver(&account(), msg(11, &[inbox]), raw(11));
    let mut flagged = msg(2, &[inbox]);
    flagged.flags.flagged = true;
    p.deliver(&account(), flagged.clone(), raw(2));
    p.vanish(&account(), &key(5));
    let run = sync_until_caught_up(&mut engine, 8).await.expect("delta");
    assert_eq!(
        (
            run.applied.created,
            run.applied.updated,
            run.applied.removed
        ),
        (1, 1, 1),
        "{run:?}"
    );
    provider_now.retain(|m| m.key != key(5));
    provider_now.retain(|m| m.key != key(2));
    provider_now.push(flagged.clone());
    provider_now.push(msg(11, &[inbox]));
    assert_eq!(live_rows(&db).await, expected_rows(&provider_now));
    let rev: i64 =
        sqlx::query_scalar("SELECT entity_revision FROM change_log WHERE kind = 'message.updated'")
            .fetch_one(&db)
            .await
            .expect("rev");
    assert_eq!(rev, 2);
    assert_eq!(event_total(&db).await, before + 3);
    // A flag change on a message that stays in its folder reaches its location row too (P8.18):
    // every location carries the message's flags, the flagged message's inbox row is `flagged` (bit 2).
    let stale_locations: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message_locations l JOIN messages m ON m.id = l.message_id
          WHERE m.deleted_at IS NULL AND l.flags <> m.flags",
    )
    .fetch_one(&db)
    .await
    .expect("location flags");
    assert_eq!(stale_locations, 0, "location flags follow the message");
    let flagged_bits: i16 = sqlx::query_scalar(
        "SELECT l.flags FROM message_locations l JOIN messages m ON m.id = l.message_id
          WHERE m.provider_key = $1 AND l.folder_id = $2::uuid",
    )
    .bind(provider_sync::key::key_text(&key(2)))
    .bind(inbox.to_string())
    .fetch_one(&db)
    .await
    .expect("flagged location");
    assert_eq!(flagged_bits, 2);

    // --- 5. A moved checkpoint is a conflict; nothing is written.
    let stale = Some(provider_sync::Checkpoint::start());
    let n = event_total(&db).await;
    assert_eq!(
        s.commit_changes(
            &account(),
            stale.as_ref(),
            &[],
            &[],
            &provider_sync::Checkpoint::start()
        )
        .await,
        Err(StoreError::Conflict)
    );
    assert_eq!(event_total(&db).await, n);

    // --- 6. Reconciliation with a pending action: rows stay until the new snapshot's last page; then only
    //        the row the provider lost is tombstoned (scoped resync).
    sqlx::query(
        "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest)
         VALUES (uuidv7(), $1::uuid, $2::uuid, 'op-1', decode(repeat('ab', 32), 'hex'))",
    )
    .bind(ORG_A)
    .bind(ACCT_A)
    .execute(&db)
    .await
    .expect("pending action");
    p.vanish(&account(), &key(7));
    let mut engine = InitialSync::resume(&p, &s, &NoBodies, account(), SyncConfig::default())
        .await
        .expect("resume");
    assert!(engine.reconcile());
    engine.step().await.expect("first page of generation 2");
    let still: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM messages WHERE provider_key = 'jmap:e7' AND deleted_at IS NULL",
    )
    .fetch_one(&db)
    .await
    .expect("e7");
    assert_eq!(still, 1, "row stays until the generation's last page");
    let run = sync_until_caught_up(&mut engine, 64)
        .await
        .expect("reconcile");
    assert!(run.caught_up);
    provider_now.retain(|m| m.key != key(7));
    assert_eq!(live_rows(&db).await, expected_rows(&provider_now));
    let deleted: Vec<String> = sqlx::query_scalar(
        "SELECT m.provider_key FROM change_log c JOIN messages m ON m.id = c.entity_id
          WHERE c.kind = 'message.deleted' ORDER BY 1",
    )
    .fetch_all(&db)
    .await
    .expect("deleted");
    assert_eq!(deleted, vec!["jmap:e5".to_owned(), "jmap:e7".to_owned()]);
    let pending: i64 =
        sqlx::query_scalar("SELECT count(*) FROM operation_dedupe WHERE dedupe_key = 'op-1'")
            .fetch_one(&db)
            .await
            .expect("pending");
    assert_eq!(pending, 1, "pending actions survive the resync");
    let generation: i64 = sqlx::query_scalar(
        "SELECT generation FROM sync_states WHERE mailbox_account_id = $1::uuid AND folder_scope = 'account'",
    )
    .bind(ACCT_A)
    .fetch_one(&db)
    .await
    .expect("generation");
    assert_eq!(generation, 2);

    // --- 7. Tenant isolation: organization B sees none of it; a store of A's lease refuses B's account.
    let mut tx = pool.begin().await.expect("begin");
    sqlx::query("SELECT set_config('towhom.organization_id', $1, true)")
        .bind(ORG_B)
        .execute(&mut *tx)
        .await
        .expect("scope");
    let seen: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM messages) + (SELECT count(*) FROM change_log) + (SELECT count(*) FROM sync_states) + (SELECT count(*) FROM folders)",
    )
    .fetch_one(&mut *tx)
    .await
    .expect("b view");
    assert_eq!(seen, 0);
    drop(tx);
    let b = AccountRef::new(org(ORG_B), acct(ACCT_B));
    assert_eq!(s.checkpoint(&b).await, Err(StoreError::Fenced));
    assert_eq!(
        s.commit_changes(&b, None, &[], &[], &provider_sync::Checkpoint::start())
            .await,
        Err(StoreError::Fenced)
    );
    // A key belonging to another account never lands under this one.
    let mut foreign = msg(50, &[inbox]);
    foreign.key = ProviderKey::Jmap(JmapKey {
        account: acct(ACCT_B),
        email_id: OpaqueId::new("x").expect("id"),
    });
    let cp = s.checkpoint(&account()).await.expect("cp");
    let n = event_total(&db).await;
    assert!(
        s.commit_changes(
            &account(),
            cp.as_ref(),
            &[provider_core::RemoteChange::Upsert(foreign)],
            &[],
            cp.as_ref().unwrap()
        )
        .await
        .is_err()
    );
    assert_eq!(event_total(&db).await, n);

    // --- 8. Staged backfill over the stored metadata: recent first, then flagged, newest first each.
    let sink = Sink::default();
    let mut plan = BackfillPlan::new(Timestamp(T0 - 86_400_000 * 3));
    plan.batch = 2;
    let mut bf = Backfill::new(&p, &s, &sink, account(), plan, BackfillState::start());
    let progress = bf.progress().await.expect("progress");
    assert_eq!(progress.stage, Some(BackfillStage::Recent));
    // Recent window (last 3 days): only the IMAP message; older flagged: e2. No history stage, no full archive.
    while bf.state().status == BackfillStatus::Running {
        bf.step().await.expect("backfill step");
    }
    let fetched = sink.0.lock().unwrap().clone();
    assert_eq!(fetched, vec![imap.key.clone(), flagged.key.clone()]);

    // --- 9. A lost lease fences the store: after expiry another worker takes over; the old store writes nothing.
    let taken = claim(&pool, "worker-2", T0 + 120_000).await;
    let new_epoch = taken.iter().find(|(a, _)| a == ACCT_A).expect("takeover").1;
    assert!(new_epoch > epoch);
    let old = store(&pool, "worker-1", epoch, T0 + 121_000);
    let cp = old.checkpoint(&account()).await.expect("cp");
    let n = event_total(&db).await;
    assert_eq!(
        old.commit_changes(
            &account(),
            cp.as_ref(),
            &[provider_core::RemoteChange::Vanished(key(1))],
            &[],
            cp.as_ref().unwrap()
        )
        .await,
        Err(StoreError::Fenced)
    );
    assert_eq!(event_total(&db).await, n);
    assert_eq!(
        old.sync_folders(&account(), &relisted).await.map(|_| ()),
        Err(StoreError::Fenced)
    );
    // The new holder continues from the stored checkpoint.
    let s2 = store(&pool, "worker-2", new_epoch, T0 + 121_000);
    p.deliver(&account(), msg(12, &[inbox]), raw(12));
    let mut engine = InitialSync::resume(&p, &s2, &NoBodies, account(), SyncConfig::default())
        .await
        .expect("resume");
    let run = sync_until_caught_up(&mut engine, 8)
        .await
        .expect("new holder");
    assert_eq!(run.applied.created, 1);
    let epoch_now: i64 = sqlx::query_scalar(
        "SELECT lease_epoch FROM sync_states WHERE mailbox_account_id = $1::uuid AND folder_scope = 'account'",
    )
    .bind(ACCT_A)
    .fetch_one(&db)
    .await
    .expect("epoch");
    assert_eq!(epoch_now, new_epoch);
    assert_eq!(
        event_counts(&db).await,
        vec![
            ("folder.created".to_owned(), 4),
            ("folder.deleted".to_owned(), 1),
            ("folder.updated".to_owned(), 2),
            ("message.created".to_owned(), 13),
            ("message.deleted".to_owned(), 2),
            ("message.updated".to_owned(), 1),
        ]
    );
}

/// Rows read so far from the tables a page commit looks into (all of them, whatever the plan).
async fn rows_read(pool: &PgPool, db: &PgPool) -> i64 {
    // The one connection of the store reports its counters when its next transaction ends.
    sqlx::query("SELECT pg_stat_force_next_flush()")
        .execute(pool)
        .await
        .expect("flush");
    let read: i64 = sqlx::query_scalar(
        "SELECT sum(seq_tup_read + COALESCE(idx_tup_fetch, 0))::bigint FROM pg_stat_user_tables
          WHERE relname IN ('threads', 'messages', 'message_thread_keys', 'message_locations')",
    )
    .fetch_one(db)
    .await
    .expect("statistics");
    read
}

/// P20.07: the commit of a snapshot page holds the account's lease row, so it must not get slower with every page of a
/// large mailbox. Worst case: the tables were empty when the statements were planned and are not analyzed since.
#[tokio::test]
async fn a_page_commit_reads_rows_in_proportion_to_the_page_not_the_mailbox() {
    const PAGE: u32 = 200;
    const PAGES: u32 = 10;
    let server = TestServer::start().await.expect("test database");
    for provider_threads in [false, true] {
        let db = server.fresh_db().await.expect("db");
        setup(&db).await;
        for t in [
            "threads",
            "messages",
            "message_thread_keys",
            "message_locations",
        ] {
            db.execute(AssertSqlSafe(format!(
                "ALTER TABLE {t} SET (autovacuum_enabled = false)"
            )))
            .await
            .expect("no autoanalyze");
        }
        let pool = app_pool_of(&db, 1).await;
        let leases = claim(&pool, "worker-1", T0).await;
        let epoch = leases.iter().find(|(a, _)| a == ACCT_A).expect("lease").1;
        let s = store(&pool, "worker-1", epoch, T0 + 1_000);
        let listed = [remote_folder(
            "INBOX",
            "Inbox",
            Some(FolderRole::Inbox),
            Some(7),
        )];
        let (map, _) = s.sync_folders(&account(), &listed).await.expect("folders");
        let inbox = map.get("INBOX").expect("inbox");

        let mut stored = None;
        let mut before = 0;
        for page in 0..PAGES {
            // Every message is its own conversation: no lookup ends early.
            let messages: Vec<RemoteMessage> = (page * PAGE..(page + 1) * PAGE)
                .map(|n| RemoteMessage {
                    thread: provider_threads
                        .then(|| OpaqueId::new(format!("t{n}")).expect("thread")),
                    headers: ThreadHeaders {
                        message_id: Some(format!("m{n}@example.test")),
                        subject: Some(format!("Fatura {n}")),
                        ..ThreadHeaders::default()
                    },
                    ..msg(n, &[inbox])
                })
                .collect();
            let next = Checkpoint {
                generation: 1,
                stage: Stage::Snapshot {
                    next_page: Some(OpaqueCursor::new(format!("p{page}")).expect("cursor")),
                    rows: u64::from((page + 1) * PAGE),
                },
            };
            before = rows_read(&pool, &db).await;
            let applied = s
                .commit_snapshot_page(&account(), stored.as_ref(), &messages, &[], &next, false)
                .await
                .expect("commit");
            assert_eq!(applied.created, PAGE);
            stored = Some(next);
        }
        let read = rows_read(&pool, &db).await - before;
        assert!(
            read <= i64::from(PAGE) * 20,
            "provider threads {provider_threads}: the last page of {PAGE} messages read {read} rows"
        );
    }
}

/// P20.11: an account synced before the grouping has one row per Gmail folder copy. The next snapshot names each message
/// once, and its sweep leaves one live row, the one of the All Mail copy, with every folder.
#[tokio::test]
async fn one_snapshot_turns_the_rows_of_gmail_copies_into_one() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let epoch = claim(&pool, "worker-1", T0).await[0].1;
    let s = store(&pool, "worker-1", epoch, T0 + 1_000);
    let listed = [
        ("INBOX", Some(FolderRole::Inbox)),
        ("All", Some(FolderRole::All)),
        ("Starred", Some(FolderRole::Flagged)),
        ("\u{130}\u{15f}", None),
    ]
    .map(|(id, role)| remote_folder(id, id, role, Some(7)));
    let (map, _) = s.sync_folders(&account(), &listed).await.expect("folders");
    let folders: Vec<FolderId> = listed
        .iter()
        .map(|f| map.get(f.provider_id.as_str()).expect("folder"))
        .collect();
    let copy = |folder: FolderId, uid: u32| RemoteMessage {
        key: ProviderKey::Imap(ImapKey {
            account: acct(ACCT_A),
            folder,
            uidvalidity: NonZeroU32::new(7).expect("uv"),
            uid: NonZeroU32::new(uid).expect("uid"),
            gm_msgid: Some(1_278_455_344_230_334_865),
        }),
        ..msg(1, &[folder])
    };
    let old: Vec<RemoteMessage> = (1..).zip(&folders).map(|(n, f)| copy(*f, n)).collect();
    let after = |generation: u64| Checkpoint {
        generation,
        stage: Stage::Replay {
            cursor: OpaqueCursor::new(format!("c{generation}")).expect("cursor"),
        },
    };
    let done = s
        .commit_snapshot_page(&account(), None, &old, &[], &after(1), true)
        .await
        .expect("before");
    assert_eq!((done.created, live_rows(&db).await.len()), (4, 4));
    let kept: String = sqlx::query_scalar("SELECT id::text FROM messages WHERE provider_key = $1")
        .bind(provider_sync::key::key_text(&old[1].key))
        .fetch_one(&db)
        .await
        .expect("row");

    let merged = RemoteMessage {
        locations: folders.clone(),
        ..old[1].clone()
    };
    let done = s
        .commit_snapshot_page(
            &account(),
            Some(&after(1)),
            std::slice::from_ref(&merged),
            &[],
            &after(2),
            true,
        )
        .await
        .expect("after");
    assert_eq!((done.created, done.updated, done.removed), (0, 1, 3));
    assert_eq!(live_rows(&db).await, expected_rows(&[merged]));
    let live: String = sqlx::query_scalar("SELECT id::text FROM messages WHERE deleted_at IS NULL")
        .fetch_one(&db)
        .await
        .expect("one row");
    assert_eq!(live, kept);
}

fn replay(generation: u64, cursor: &str) -> Checkpoint {
    Checkpoint {
        generation,
        stage: Stage::Replay {
            cursor: OpaqueCursor::new(cursor).expect("cursor"),
        },
    }
}

/// Live rows by id, with their locations.
async fn rows_by_id(db: &PgPool) -> Vec<(String, Vec<String>)> {
    sqlx::query_as(
        "SELECT m.id::text, ARRAY(SELECT l.folder_id::text FROM message_locations l WHERE l.message_id = m.id ORDER BY 1)
           FROM messages m WHERE m.mailbox_account_id = $1::uuid AND m.deleted_at IS NULL ORDER BY 1",
    )
    .bind(ACCT_A)
    .fetch_all(db)
    .await
    .expect("rows")
}

/// P20.12a: a snapshot or delta page that names an unreadable folder says nothing about it. A message there is not
/// swept, a message seen elsewhere keeps its place there, and nothing is announced. The other folders stay exact.
#[tokio::test]
async fn an_unreadable_folder_keeps_its_rows_and_locations() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let epoch = claim(&pool, "worker-1", T0).await[0].1;
    let s = store(&pool, "worker-1", epoch, T0 + 1_000);
    let listed = ["INBOX", "Work", "Old"].map(|id| remote_folder(id, id, None, None));
    let (map, _) = s.sync_folders(&account(), &listed).await.expect("folders");
    let [inbox, work, old] = ["INBOX", "Work", "Old"].map(|f| map.get(f).expect("folder"));
    let all = [
        msg(1, &[work]),
        msg(2, &[inbox, work]),
        msg(3, &[inbox, old]),
        msg(4, &[old]),
    ];
    let first = replay(1, "c1");
    s.commit_snapshot_page(&account(), None, &all, &[], &first, true)
        .await
        .expect("before");
    let before = rows_by_id(&db).await;
    let events = event_total(&db).await;

    // Work refused: 1 is only there, 2 is seen in INBOX. 3 left Old and 4 is gone.
    let second = replay(2, "c2");
    let seen = [msg(2, &[inbox]), msg(3, &[inbox])];
    let done = s
        .commit_snapshot_page(&account(), Some(&first), &seen, &[work], &second, true)
        .await
        .expect("snapshot");
    assert_eq!((done.created, done.updated, done.removed), (0, 1, 1));
    assert_eq!(
        event_total(&db).await,
        events + 2,
        "one update, one deletion"
    );
    let left = [msg(1, &[work]), msg(2, &[inbox, work]), msg(3, &[inbox])];
    assert_eq!(live_rows(&db).await, expected_rows(&left));
    let after = rows_by_id(&db).await;
    assert!(
        after
            .iter()
            .all(|(id, _)| before.iter().any(|(b, _)| b == id))
    );

    // The same through the delta; a change that is real is still written, without losing the place in Work.
    let third = replay(2, "c3");
    let same = [provider_core::RemoteChange::Upsert(msg(2, &[inbox]))];
    let done = s
        .commit_changes(&account(), Some(&second), &same, &[work], &third)
        .await
        .expect("delta");
    assert_eq!((done.updated, done.unchanged), (0, 1));
    let mut read = msg(2, &[inbox]);
    read.flags.seen = true;
    let fourth = replay(2, "c4");
    let changes = [provider_core::RemoteChange::Upsert(read.clone())];
    let done = s
        .commit_changes(&account(), Some(&third), &changes, &[work], &fourth)
        .await
        .expect("delta");
    assert_eq!(done.updated, 1);
    read.locations = vec![inbox, work];
    let left = [msg(1, &[work]), read, msg(3, &[inbox])];
    assert_eq!(live_rows(&db).await, expected_rows(&left));

    // Work answers again and really is empty: now both facts are written.
    let mut read = msg(2, &[inbox]);
    read.flags.seen = true;
    let now = [read, msg(3, &[inbox])];
    let done = s
        .commit_snapshot_page(&account(), Some(&fourth), &now, &[], &replay(3, "c5"), true)
        .await
        .expect("snapshot");
    assert_eq!((done.updated, done.removed), (1, 1));
    assert_eq!(live_rows(&db).await, expected_rows(&now));
}

/// P20.12a: after a worker restart the adapter knows nothing. INBOX refuses once during its snapshot, while the messages
/// are seen in All Mail: they stay in INBOX and no client hears of a change.
#[tokio::test]
async fn a_fresh_adapter_that_cannot_open_inbox_once_does_not_empty_it() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let epoch = claim(&pool, "worker-1", T0).await[0].1;
    let s = store(&pool, "worker-1", epoch, T0 + 1_000);
    let mut g = GmailBox::default();
    g.add(1, "fatura", &[INBOX, LABEL]);
    g.add(2, "ba\u{15f}ka", &[INBOX]);
    let mail = GmailAccount::start(g, account()).await;
    let (adapter, listed) = mail.adapter().await;
    let (map, _) = s.sync_folders(&account(), &listed).await.expect("folders");
    adapter.use_folder_map(map.iter());
    let config = SyncConfig::default();
    let mut engine = InitialSync::resume(&adapter, &s, &NoBodies, account(), config)
        .await
        .expect("engine");
    sync_until_caught_up(&mut engine, 10).await.expect("sync");
    let before = rows_by_id(&db).await;
    let events = event_total(&db).await;
    let inbox = map.get(INBOX).expect("inbox").to_string();
    assert_eq!(before.len(), 2);
    assert!(before.iter().all(|(_, at)| at.contains(&inbox)));

    // The snapshot alone, then the delta after it: INBOX refuses only the first, then both.
    for refusals in [1, 2] {
        let adapter = mail.mapped(&map).await;
        mail.refuse(INBOX, refusals);
        let mut engine = InitialSync::resume(&adapter, &s, &NoBodies, account(), config)
            .await
            .expect("engine");
        engine.reconcile();
        engine.step().await.expect("snapshot");
        assert_eq!(mail.refusals_left(), refusals - 1);
        assert_eq!(rows_by_id(&db).await, before, "after the snapshot");
        sync_until_caught_up(&mut engine, 10).await.expect("delta");
        assert_eq!(mail.refusals_left(), 0);
        assert_eq!(rows_by_id(&db).await, before, "after the delta");
        assert_eq!(event_total(&db).await, events);
    }

    // Archived by another client while INBOX could not be read: seen as soon as it can.
    let adapter = mail.mapped(&map).await;
    let mut engine = InitialSync::resume(&adapter, &s, &NoBodies, account(), config)
        .await
        .expect("engine");
    engine.reconcile();
    sync_until_caught_up(&mut engine, 10).await.expect("sync");
    mail.server().take(2, INBOX);
    mail.server().mail(1).seen = true;
    mail.refuse(INBOX, 1);
    engine.step().await.expect("delta");
    let in_inbox = async || {
        let rows = rows_by_id(&db).await;
        rows.iter().filter(|(_, at)| at.contains(&inbox)).count()
    };
    assert_eq!(in_inbox().await, 2);
    engine.step().await.expect("delta");
    assert_eq!(in_inbox().await, 1);
    let all = map.get(ALL).expect("all").to_string();
    let rows = rows_by_id(&db).await;
    assert!(rows.len() == 2 && rows.iter().all(|(_, at)| at.contains(&all)));
}

/// P24.02: a folder stored before the migration gets its path from the next listing, a renamed parent changes its children
/// too, the same list again changes nothing, and no change event carries a name.
#[tokio::test]
async fn a_folder_listing_stores_the_path_and_announces_a_changed_one() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    setup(&db).await;
    let pool = app_pool(&db).await;
    let leases = claim(&pool, "worker-1", T0).await;
    let epoch = leases.iter().find(|(a, _)| a == ACCT_A).expect("lease").1;
    let s = store(&pool, "worker-1", epoch, T0 + 1_000);
    let with = |id: &str, name: &str, path: Option<&[&str]>| RemoteFolder {
        path: path.map(|p| p.iter().map(|x| (*x).to_owned()).collect()),
        ..remote_folder(id, name, None, None)
    };
    let stored = async || -> Vec<(String, Option<Vec<String>>, i64)> {
        sqlx::query_as("SELECT provider_id, path, revision FROM folders WHERE deleted_at IS NULL ORDER BY provider_id")
            .fetch_all(&db)
            .await
            .expect("folders")
    };
    let events = async || -> Vec<(String, String)> {
        sqlx::query_as("SELECT kind, safe_payload::text FROM change_log ORDER BY id")
            .fetch_all(&db)
            .await
            .expect("events")
    };
    let own = |p: &[&str]| Some(p.iter().map(|x| (*x).to_owned()).collect::<Vec<_>>());

    // As the rows were before the migration.
    let before = [with("f", "Fatura", None), with("p", "\u{130}\u{15f}", None)];
    let (map, _) = s.sync_folders(&account(), &before).await.expect("before");
    assert_eq!(
        stored().await,
        [("f".into(), None, 1), ("p".into(), None, 1)]
    );

    let listed = [
        with("f", "Fatura", Some(&["\u{130}\u{15f}", "Fatura"])),
        with("p", "\u{130}\u{15f}", Some(&["\u{130}\u{15f}"])),
    ];
    let (same_ids, c) = s.sync_folders(&account(), &listed).await.expect("listed");
    assert_eq!((c.created, c.updated, c.deleted, c.unchanged), (0, 2, 0, 0));
    assert_eq!(same_ids, map);
    assert_eq!(
        stored().await,
        [
            ("f".into(), own(&["\u{130}\u{15f}", "Fatura"]), 2),
            ("p".into(), own(&["\u{130}\u{15f}"]), 2)
        ]
    );
    let after_listing = events().await;
    let (_, c) = s.sync_folders(&account(), &listed).await.expect("again");
    assert_eq!((c.updated, c.unchanged), (0, 2));
    assert_eq!(events().await, after_listing);

    // The parent is renamed: the child keeps its name and still changes.
    let renamed = [
        with("f", "Fatura", Some(&["Work", "Fatura"])),
        with("p", "Work", Some(&["Work"])),
    ];
    let (_, c) = s.sync_folders(&account(), &renamed).await.expect("renamed");
    assert_eq!((c.updated, c.unchanged), (2, 0));
    let new: Vec<(String, String)> = events().await.split_off(after_listing.len());
    assert_eq!(new.len(), 2);
    assert!(new.iter().all(|(kind, _)| kind == "folder.updated"));
    for (_, payload) in events().await {
        assert!(
            !payload.contains("Fatura") && !payload.contains("Work"),
            "{payload}"
        );
    }

    // What a path cannot be is stored as not known; the folder stays.
    let deep: Vec<&str> = vec!["x"; 65];
    let long = "x".repeat(1_025);
    for bad in [&deep[..], &[], &["a", ""], &[long.as_str(), "b"]] {
        let odd = [
            with("f", "Fatura", Some(bad)),
            with("p", "Work", Some(&["Work"])),
        ];
        s.sync_folders(&account(), &odd).await.expect("odd path");
        assert_eq!(stored().await[0].1, None, "{} parts", bad.len());
    }
    // The database holds the same bounds.
    for bad in [
        "'{}'",
        "array_fill('x'::text, ARRAY[65])",
        "ARRAY['a', '']",
        "ARRAY['a', NULL]",
        "ARRAY[['a'], ['b']]",
        "ARRAY[repeat('x', 65537)]",
    ] {
        let sql = format!("UPDATE folders SET path = {bad} WHERE provider_id = 'p'");
        let e = sqlx::query(sqlx::AssertSqlSafe(sql))
            .execute(&db)
            .await
            .expect_err(bad);
        assert!(e.to_string().contains("folders_path_check"), "{bad}: {e}");
    }
}
