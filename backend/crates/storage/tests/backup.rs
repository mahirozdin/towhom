// SPDX-License-Identifier: AGPL-3.0-only
//! P16.02 acceptance — encrypted backup and restore (`storage::backup`; ADR-0015, I-06, I-10).
//!
//! * a backup of a database holding a row in every table (the upgrade seeds) restores into a fresh database with
//!   every table's content identical, and `inspect` reports the same row counts without a database;
//! * a restore re-applies a newer replay set: a tombstone, a session revocation (with its reason) and the hard
//!   deletes made after the backup come back as deleted — a revoked credential, a withdrawn BYOK key and a
//!   disconnected account (with its credential, metadata and agent-grant access) and a deleted webhook endpoint
//!   (with its delivery log) do not return; `verify` passes,
//!   and fails on a restore without the replay set;
//! * refused: a replay set older than the backup, a replay file as the backup, a wrong key, any flipped,
//!   truncated or appended byte, a non-empty target (left untouched), a backup by a role under forced RLS, a
//!   restore by a non-superuser; a failed restore leaves the target empty;
//! * P17.04: a deletion request made after the backup is carried over by the replay set (a restore never loses
//!   an erase the user asked for), a restored open request takes the newer state, and `verify` reports a lost one;
//!   P17.17: also for a user the backup holds without any membership row;
//! * P17 review r1: a consent choice made after the backup (a telemetry withdrawal) is carried over by the replay
//!   set with its time and idempotency digest, so a restore never re-enables a withdrawn consent; `verify` reports
//!   a lost one; P17 review r2: a consent record the account erase deleted after an older replay set does not
//!   come back when a newer replay set no longer lists it, and `verify` reports one that did.

use std::collections::BTreeMap;
use std::path::Path;

use sqlx::postgres::PgPool;
use sqlx::{AssertSqlSafe, Executor};
use storage::backup::{self, BackupError, BackupKey, Kind};
use storage::harness::{self, Seeds, TestServer};

const ORG: &str = "01900000-0000-7000-8000-00000000b002";
const USER_B: &str = "01900000-0000-7000-8000-00000000a002";
const SESSION: &str = "01900000-0000-7000-8000-0000000c5001";
const ACCT_1: &str = "01900000-0000-7000-8000-0000000a0001";
const SECRET_1: &str = "01900000-0000-7000-8000-0000000a0003";
const BYOK: &str = "01900000-0000-7000-8000-0000000f1a01";
const ACCT_2: &str = "01900000-0000-7000-8000-0000001b0001";
const SECRET_2: &str = "01900000-0000-7000-8000-0000001b0002";
const GRANT_2: &str = "01900000-0000-7000-8000-0000001b0003";
const WEBHOOK_1: &str = "01900000-0000-7000-8000-0000000b0014";
const WEBHOOK_2: &str = "01900000-0000-7000-8000-0000001b0004";
const USER_A: &str = "01900000-0000-7000-8000-00000000a001";
const PERSONAL_ORG: &str = "01900000-0000-7000-8000-00000000b001";
const SEEDED_JOB: &str = "01900000-0000-7000-8000-0000000b001c";
const NEW_JOB: &str = "01900000-0000-7000-8000-0000001b0005";
const NEW_TEAM_ORG: &str = "01900000-0000-7000-8000-0000001b0006";
const TEAM_JOB_A: &str = "01900000-0000-7000-8000-0000001b0007";
const TEAM_JOB_B: &str = "01900000-0000-7000-8000-0000001b0008";
const USER_C: &str = "01900000-0000-7000-8000-0000001b000c";
const TEAM_JOB_C: &str = "01900000-0000-7000-8000-0000001b000d";
const GRANT_CONSENT: &str = "01900000-0000-7000-8000-0000001b00e1";
const WITHDRAW_CONSENT: &str = "01900000-0000-7000-8000-0000001b00e2";

async fn seeded(server: &TestServer) -> PgPool {
    let seeds =
        Seeds::from_dir(&Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/seeds")).expect("seeds");
    let db = server
        .seeded_db(&storage::MIGRATOR, &seeds)
        .await
        .expect("seeded db");
    // A second mailbox account with its credential, the only account of one agent grant.
    db.execute(AssertSqlSafe(format!(
        "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                                       identity_key_version, email_enc, connection_state)
         VALUES ('{ACCT_2}', '{ORG}', 'shared', 'fastmail', 'jmap', decode(repeat('a2', 32), 'hex'), 1,
                 decode('01' || repeat('00', 60), 'hex'), 'connected');
         INSERT INTO provider_secrets (id, organization_id, mailbox_account_id, ciphertext, nonce, key_version, auth_method)
         VALUES ('{SECRET_2}', '{ORG}', '{ACCT_2}', decode(repeat('5f', 48), 'hex'), decode(repeat('0f', 24), 'hex'), 1,
                 'app_password');
         INSERT INTO agent_grants (id, organization_id, grant_scope, membership_id, principal_id, scopes, allowed_accounts)
         VALUES ('{GRANT_2}', '{ORG}', 'user', '01900000-0000-7000-8000-00000000c002', 'agent-client-3',
                 '{{mail:read}}', '{{{ACCT_2}}}');
         INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref)
         VALUES ('{WEBHOOK_2}', '{ORG}', '01900000-0000-7000-8000-00000000c002',
                 decode('01' || repeat('56', 50), 'hex'), 'gen:1');"
    )))
    .await
    .expect("second account");
    db
}

/// Content fingerprint of every table: an md5 over the sorted text of all rows.
async fn fingerprint(db: &PgPool) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for t in harness::row_counts(db).await.expect("tables").keys() {
        let h: String = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT coalesce(md5(string_agg(x::text, E'\\n' ORDER BY x::text)), '') FROM public.\"{t}\" x"
        )))
        .fetch_one(db)
        .await
        .expect("fingerprint");
        out.insert(t.clone(), h);
    }
    out
}

async fn backup_bytes(db: &PgPool, key: &BackupKey) -> Vec<u8> {
    let mut out = Vec::new();
    backup::create(db, key, &mut out).await.expect("backup");
    out
}

async fn replay_bytes(db: &PgPool, key: &BackupKey) -> Vec<u8> {
    let mut out = Vec::new();
    backup::export_replay(db, key, &mut out)
        .await
        .expect("replay export");
    out
}

async fn exists(db: &PgPool, sql: &str) -> bool {
    sqlx::query_scalar(AssertSqlSafe(format!("SELECT EXISTS ({sql})")))
        .fetch_one(db)
        .await
        .expect("exists")
}

#[tokio::test]
async fn backup_restore_replay_and_refusals() {
    let server = TestServer::start().await.expect("test database");
    let source = seeded(&server).await;
    let key = BackupKey::generate().expect("key");

    // Round trip: every table, identical content.
    let file = backup_bytes(&source, &key).await;
    let summary = backup::inspect(&key, file.as_slice()).expect("inspect");
    assert_eq!(summary.manifest.kind, Kind::Full);
    assert_eq!(
        summary.manifest.schema_version,
        backup::embedded_schema_version()
    );
    let counts = harness::row_counts(&source).await.expect("counts");
    let copied: BTreeMap<String, i64> = summary
        .rows
        .iter()
        .map(|(t, n)| (t.clone(), i64::try_from(*n).unwrap()))
        .collect();
    assert_eq!(copied, counts, "inspect counts every table's rows");
    assert!(
        counts.values().all(|n| *n > 0),
        "the seeds fill every table"
    );
    for plain in [
        &b"seed-user-a"[..],
        b"5e5e5e5e5e5e5e5e",
        b"provider_secrets",
    ] {
        assert!(
            !file.windows(plain.len()).any(|w| w == plain),
            "the file is sealed: no plaintext row or name"
        );
    }

    let target = server.fresh_db().await.expect("target");
    let report = backup::restore(&target, &key, file.as_slice(), &[])
        .await
        .expect("restore");
    assert_eq!(report.rows, summary.total_rows());
    assert_eq!(
        fingerprint(&target).await,
        fingerprint(&source).await,
        "restored content is identical"
    );

    // Changes after the backup: a tombstone, a revocation, a revoked credential, a withdrawn BYOK key and a
    // disconnected account (credential first, then the account, as the disconnect does).
    source
        .execute(AssertSqlSafe(format!(
            "UPDATE users SET deleted_at = now() WHERE id = '{USER_B}';
             UPDATE auth_sessions SET revoked_at = now(), revoke_reason = 'sign_out' WHERE id = '{SESSION}';
             DELETE FROM provider_secrets WHERE id = '{SECRET_1}';
             DELETE FROM byok_secrets WHERE id = '{BYOK}';
             DELETE FROM provider_secrets WHERE id = '{SECRET_2}';
             UPDATE agent_grants SET allowed_accounts = array_remove(allowed_accounts, '{ACCT_2}'::uuid),
                                     revoked_at = now() WHERE id = '{GRANT_2}';
             DELETE FROM mailbox_accounts WHERE id = '{ACCT_2}';
             DELETE FROM webhook_endpoints WHERE id = '{WEBHOOK_1}';"
        )))
        .await
        .expect("changes after the backup");
    let replay_file = replay_bytes(&source, &key).await;
    let replay_summary = backup::inspect(&key, replay_file.as_slice()).expect("inspect replay");
    assert_eq!(replay_summary.manifest.kind, Kind::Replay);
    assert!(replay_summary.manifest.tables.is_empty() && replay_summary.rows.is_empty());
    let replay = backup::read_replay(&key, replay_file.as_slice()).expect("replay");

    // Without the replay set the old state is back, and verify says so.
    let failures = backup::verify(&target, &replay).await.expect("verify");
    assert!(
        failures.iter().any(|f| f.starts_with("users:"))
            && failures
                .iter()
                .any(|f| f.starts_with("auth_sessions.revoked_at:"))
            && failures.iter().any(|f| f.starts_with("provider_secrets:"))
            && failures.iter().any(|f| f.starts_with("byok_secrets:"))
            && failures.iter().any(|f| f.starts_with("mailbox_accounts:"))
            && failures.iter().any(|f| f.starts_with("webhook_endpoints:")),
        "verify catches every resurrected row: {failures:?}"
    );

    // With it, nothing deleted comes back.
    let restored = server.fresh_db().await.expect("restored");
    let report = backup::restore(
        &restored,
        &key,
        file.as_slice(),
        std::slice::from_ref(&replay),
    )
    .await
    .expect("restore with replay");
    assert_eq!(report.replays, 1);
    assert!(
        report.tombstones_applied >= 1 && report.revocations_applied >= 2,
        "{report}"
    );
    assert_eq!(
        (
            report.accounts_deleted,
            report.secrets_deleted,
            report.byok_deleted,
            report.webhooks_deleted
        ),
        (1, 1, 1, 1),
        "{report}"
    );
    assert!(
        exists(
            &restored,
            &format!("SELECT 1 FROM users WHERE id = '{USER_B}' AND deleted_at IS NOT NULL")
        )
        .await
    );
    assert!(
        exists(
            &restored,
            &format!("SELECT 1 FROM auth_sessions WHERE id = '{SESSION}' AND revoked_at IS NOT NULL AND revoke_reason = 'sign_out'")
        )
        .await
    );
    assert!(
        !exists(&restored, "SELECT 1 FROM provider_secrets").await,
        "no deleted credential returns"
    );
    assert!(
        !exists(
            &restored,
            &format!("SELECT 1 FROM byok_secrets WHERE id = '{BYOK}'")
        )
        .await
    );
    assert!(
        !exists(
            &restored,
            &format!("SELECT 1 FROM mailbox_accounts WHERE id = '{ACCT_2}'")
        )
        .await
    );
    assert!(
        exists(
            &restored,
            &format!("SELECT 1 FROM mailbox_accounts WHERE id = '{ACCT_1}'")
        )
        .await
    );
    assert!(
        !exists(
            &restored,
            &format!("SELECT 1 FROM webhook_endpoints WHERE id = '{WEBHOOK_1}'")
        )
        .await,
        "a webhook deleted after the backup does not come back"
    );
    assert!(
        !exists(
            &restored,
            &format!("SELECT 1 FROM webhook_deliveries WHERE endpoint_id = '{WEBHOOK_1}'")
        )
        .await,
        "nor does its delivery log"
    );
    assert!(
        exists(
            &restored,
            &format!("SELECT 1 FROM webhook_endpoints WHERE id = '{WEBHOOK_2}' AND enabled")
        )
        .await,
        "a webhook the live set lists stays"
    );
    assert!(
        exists(
            &restored,
            &format!("SELECT 1 FROM agent_grants WHERE id = '{GRANT_2}' AND revoked_at IS NOT NULL AND cardinality(allowed_accounts) = 0")
        )
        .await,
        "the disconnected account's agent access is revoked"
    );
    assert_eq!(
        backup::verify(&restored, &replay).await.expect("verify"),
        Vec::<String>::new()
    );
    // A tombstone stays final after the restore.
    let revive = restored
        .execute(AssertSqlSafe(format!(
            "UPDATE users SET deleted_at = NULL WHERE id = '{USER_B}'"
        )))
        .await;
    assert!(revive.is_err(), "a re-applied tombstone cannot be revived");

    // A replay set older than the backup is refused.
    let newer_backup = backup_bytes(&source, &key).await;
    let stale = backup::restore(
        &server.fresh_db().await.unwrap(),
        &key,
        newer_backup.as_slice(),
        &[backup::read_replay(&key, file.as_slice()).expect("old replay")],
    )
    .await;
    assert!(matches!(stale, Err(BackupError::StaleReplay)), "{stale:?}");

    // A replay file is not a backup.
    let not_backup = backup::restore(
        &server.fresh_db().await.unwrap(),
        &key,
        replay_file.as_slice(),
        &[],
    )
    .await;
    assert!(
        matches!(not_backup, Err(BackupError::Schema(_))),
        "{not_backup:?}"
    );

    // Wrong key, flipped bytes, truncation, appended bytes.
    let other = BackupKey::generate().unwrap();
    assert!(matches!(
        backup::inspect(&other, file.as_slice()),
        Err(BackupError::WrongKey)
    ));
    for pos in [0, 9, 20, 47, 48, 60, file.len() / 2, file.len() - 1] {
        let mut bad = file.clone();
        bad[pos] ^= 0x01;
        let r = backup::inspect(&key, bad.as_slice());
        assert!(
            matches!(r, Err(BackupError::Corrupt(_) | BackupError::WrongKey)),
            "flip at {pos}: {r:?}"
        );
    }
    for cut in [10, 48, 52, file.len() - 1] {
        let r = backup::inspect(&key, &file[..cut]);
        assert!(
            matches!(r, Err(BackupError::Corrupt(_))),
            "cut at {cut}: {r:?}"
        );
    }
    let mut appended = file.clone();
    appended.extend_from_slice(&replay_file[48..]);
    assert!(matches!(
        backup::inspect(&key, appended.as_slice()),
        Err(BackupError::Corrupt(_))
    ));

    // A failed restore (corrupt tail) leaves the target empty.
    let empty = server.fresh_db().await.unwrap();
    let mut tail = file.clone();
    let last = tail.len() - 1;
    tail[last] ^= 0x80;
    assert!(
        backup::restore(&empty, &key, tail.as_slice(), &[])
            .await
            .is_err()
    );
    assert!(
        harness::row_counts(&empty)
            .await
            .unwrap()
            .values()
            .all(|n| *n == 0),
        "nothing applied"
    );

    // A non-empty target is refused and left untouched.
    let before = fingerprint(&restored).await;
    let again = backup::restore(&restored, &key, file.as_slice(), &[]).await;
    assert!(
        matches!(again, Err(BackupError::TargetNotEmpty(_))),
        "{again:?}"
    );
    assert_eq!(fingerprint(&restored).await, before);

    // Roles: forced RLS would hide tenant rows from the application role, so it may not back up; a restore needs
    // a superuser.
    let app = harness::login_pool(&source, storage::APP_ROLE)
        .await
        .expect("app role");
    let denied = backup::create(&app, &key, &mut Vec::new()).await;
    assert!(
        matches!(denied, Err(BackupError::Permission(_))),
        "{denied:?}"
    );
    let fresh = server.fresh_db().await.unwrap();
    storage::migrate(&fresh).await.unwrap();
    let app_fresh = harness::login_pool(&fresh, storage::APP_ROLE)
        .await
        .expect("app role");
    let denied = backup::restore(&app_fresh, &key, file.as_slice(), &[]).await;
    assert!(
        matches!(denied, Err(BackupError::Permission(_))),
        "{denied:?}"
    );
}

/// P17.04: deletion requests (`deletion_jobs`) are rows created after a backup, so a restore alone would lose an
/// erase the user asked for; the replay set carries them, and a restored open request moves on to its newer state.
#[tokio::test]
async fn deletion_requests_survive_a_restore() {
    let server = TestServer::start().await.expect("test database");
    let source = seeded(&server).await;
    let key = BackupKey::generate().expect("key");
    let file = backup_bytes(&source, &key).await;

    // After the backup: the seeded request for user B completes, and user A asks for deletion.
    source
        .execute(AssertSqlSafe(format!(
            "UPDATE deletion_jobs SET state = 'completed', completed_at = now() WHERE id = '{SEEDED_JOB}';
             INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id)
             VALUES ('{NEW_JOB}', '{PERSONAL_ORG}', '{USER_A}', 'user', '{USER_A}');"
        )))
        .await
        .expect("requests after the backup");
    let replay =
        backup::read_replay(&key, replay_bytes(&source, &key).await.as_slice()).expect("replay");

    // Without the replay set the new request is lost, and verify says so.
    let bare = server.fresh_db().await.expect("bare");
    backup::restore(&bare, &key, file.as_slice(), &[])
        .await
        .expect("restore");
    let failures = backup::verify(&bare, &replay).await.expect("verify");
    assert!(
        failures.iter().any(|f| f.starts_with("deletion_jobs:")),
        "verify catches a lost deletion request: {failures:?}"
    );

    let restored = server.fresh_db().await.expect("restored");
    let report = backup::restore(
        &restored,
        &key,
        file.as_slice(),
        std::slice::from_ref(&replay),
    )
    .await
    .expect("restore with replay");
    assert_eq!(
        (report.requests_restored, report.requests_advanced),
        (1, 1),
        "{report}"
    );
    assert!(
        exists(
            &restored,
            &format!(
                "SELECT 1 FROM deletion_jobs WHERE id = '{NEW_JOB}' AND state = 'requested'
                    AND organization_id = '{PERSONAL_ORG}' AND requested_by = '{USER_A}'
                    AND target_kind = 'user' AND target_id = '{USER_A}'"
            )
        )
        .await,
        "a request made after the backup is not lost"
    );
    assert!(
        exists(
            &restored,
            &format!(
                "SELECT 1 FROM deletion_jobs WHERE id = '{SEEDED_JOB}' AND state = 'completed'
                    AND completed_at IS NOT NULL"
            )
        )
        .await,
        "a restored open request takes the newer state"
    );
    let at = |db: &PgPool| {
        let db = db.clone();
        async move {
            sqlx::query_scalar::<_, String>(AssertSqlSafe(format!(
                "SELECT requested_at::text FROM deletion_jobs WHERE id = '{NEW_JOB}'"
            )))
            .fetch_one(&db)
            .await
            .expect("requested_at")
        }
    };
    assert_eq!(
        at(&restored).await,
        at(&source).await,
        "the 30-day deadline keeps counting from the original request"
    );
    assert_eq!(
        backup::verify(&restored, &replay).await.expect("verify"),
        Vec::<String>::new()
    );
}

/// P17 review r1: a member opts in to telemetry, a full backup is taken, then the member withdraws and a newer
/// replay set is exported. The restore must not bring the grant back without the withdrawal: the replay set carries
/// every consent record and the restore inserts the ones it lacks (original ID, time and idempotency digest).
#[tokio::test]
async fn a_consent_withdrawn_after_the_backup_stays_withdrawn() {
    let server = TestServer::start().await.expect("test database");
    let source = seeded(&server).await;
    source
        .execute(AssertSqlSafe(format!(
            "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status,
                                          recorded_at, idempotency_digest)
             VALUES ('{GRANT_CONSENT}', '{PERSONAL_ORG}', '{USER_A}', 'product_telemetry', 'product-telemetry/1',
                     'granted', now() - interval '1 hour', decode(repeat('a1', 32), 'hex'))"
        )))
        .await
        .expect("opt in");
    let key = BackupKey::generate().expect("key");
    let file = backup_bytes(&source, &key).await;
    source
        .execute(AssertSqlSafe(format!(
            "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status,
                                          idempotency_digest)
             VALUES ('{WITHDRAW_CONSENT}', '{PERSONAL_ORG}', '{USER_A}', 'product_telemetry',
                     'product-telemetry/1', 'withdrawn', decode(repeat('b2', 32), 'hex'))"
        )))
        .await
        .expect("withdraw");
    let replay =
        backup::read_replay(&key, replay_bytes(&source, &key).await.as_slice()).expect("replay");
    let newest = |db: &PgPool| {
        let db = db.clone();
        async move {
            sqlx::query_scalar::<_, String>(AssertSqlSafe(format!(
                "SELECT status FROM consent_records
                  WHERE organization_id = '{PERSONAL_ORG}' AND user_id = '{USER_A}' AND purpose = 'product_telemetry'
                  ORDER BY recorded_at DESC, id DESC LIMIT 1"
            )))
            .fetch_one(&db)
            .await
            .expect("newest consent")
        }
    };

    // Without the replay set the grant is back, and verify says the withdrawal is lost.
    let bare = server.fresh_db().await.expect("bare");
    backup::restore(&bare, &key, file.as_slice(), &[])
        .await
        .expect("restore");
    assert_eq!(newest(&bare).await, "granted");
    let failures = backup::verify(&bare, &replay).await.expect("verify");
    assert!(
        failures.iter().any(|f| f.starts_with("consent_records:")),
        "verify catches a lost consent record: {failures:?}"
    );

    let restored = server.fresh_db().await.expect("restored");
    let report = backup::restore(
        &restored,
        &key,
        file.as_slice(),
        std::slice::from_ref(&replay),
    )
    .await
    .expect("restore with replay");
    assert_eq!(report.consents_restored, 1, "{report}");
    assert_eq!(
        newest(&restored).await,
        "withdrawn",
        "the withdrawal is not lost"
    );
    let row = |db: &PgPool| {
        let db = db.clone();
        async move {
            sqlx::query_scalar::<_, String>(AssertSqlSafe(format!(
                "SELECT x::text FROM consent_records x WHERE id = '{WITHDRAW_CONSENT}'"
            )))
            .fetch_one(&db)
            .await
            .expect("withdrawal row")
        }
    };
    assert_eq!(
        row(&restored).await,
        row(&source).await,
        "the same record: time and idempotency digest included"
    );
    assert_eq!(
        backup::verify(&restored, &replay).await.expect("verify"),
        Vec::<String>::new()
    );
}

/// P17 review r2: a member opts in after the backup (captured by one replay set), then erases the account (the
/// erase deletes their consent records; a second replay set). A restore with both replay sets must not bring the
/// erased consent back: every replay set lists every consent record, so a restored record it no longer lists is
/// deleted, and `verify` reports such a record when it is back.
#[tokio::test]
async fn a_consent_erased_after_a_replay_set_does_not_come_back() {
    let server = TestServer::start().await.expect("test database");
    let source = seeded(&server).await;
    let key = BackupKey::generate().expect("key");
    let file = backup_bytes(&source, &key).await;
    source
        .execute(AssertSqlSafe(format!(
            "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
             VALUES ('{GRANT_CONSENT}', '{PERSONAL_ORG}', '{USER_A}', 'product_telemetry', 'product-telemetry/1',
                     'granted')"
        )))
        .await
        .expect("opt in");
    let granted =
        backup::read_replay(&key, replay_bytes(&source, &key).await.as_slice()).expect("replay");
    // The erase's last step: the user's consent records go, the user becomes a tombstone.
    source
        .execute(AssertSqlSafe(format!(
            "DELETE FROM consent_records WHERE user_id = '{USER_A}';
             UPDATE users SET status = 'deleting', deleted_at = now() WHERE id = '{USER_A}'"
        )))
        .await
        .expect("erase");
    let erased =
        backup::read_replay(&key, replay_bytes(&source, &key).await.as_slice()).expect("replay");
    let consents_of_a = |db: &PgPool| {
        let db = db.clone();
        async move {
            sqlx::query_scalar::<_, i64>(AssertSqlSafe(format!(
                "SELECT count(*) FROM consent_records WHERE user_id = '{USER_A}'"
            )))
            .fetch_one(&db)
            .await
            .expect("consents of the erased user")
        }
    };
    assert_eq!(consents_of_a(&source).await, 0);

    // Only the older replay set: the grant is back, and verify against the newer one says so.
    let partial = server.fresh_db().await.expect("partial");
    backup::restore(
        &partial,
        &key,
        file.as_slice(),
        std::slice::from_ref(&granted),
    )
    .await
    .expect("restore with the older replay set");
    assert!(consents_of_a(&partial).await > 0);
    let failures = backup::verify(&partial, &erased).await.expect("verify");
    assert!(
        failures.iter().any(|f| f.starts_with("consent_records:")),
        "verify catches an erased consent record that came back: {failures:?}"
    );

    let restored = server.fresh_db().await.expect("restored");
    backup::restore(&restored, &key, file.as_slice(), &[granted, erased.clone()])
        .await
        .expect("restore with both replay sets");
    assert_eq!(
        consents_of_a(&restored).await,
        0,
        "an erased consent record does not come back"
    );
    assert_eq!(
        fingerprint(&restored).await.get("consent_records"),
        fingerprint(&source).await.get("consent_records"),
        "every other consent record is kept"
    );
    assert_eq!(
        backup::verify(&restored, &erased).await.expect("verify"),
        Vec::<String>::new()
    );
}

/// P17 review r1: a user who asks for deletion in the context of an organization created after the backup still
/// exists after the restore, but that organization does not. The erase request must not be dropped with it: it is
/// carried into an organization the restored user belongs to (their personal organization first, else their oldest
/// membership) with its original ID and time, and `verify` counts such a request as lost when it is missing.
#[tokio::test]
async fn a_deletion_request_of_an_organization_the_backup_lacks_is_not_lost() {
    let server = TestServer::start().await.expect("test database");
    let source = seeded(&server).await;
    let key = BackupKey::generate().expect("key");
    let file = backup_bytes(&source, &key).await;

    // After the backup: a new team with users A and B in it; both ask for deletion in that team's context.
    source
        .execute(AssertSqlSafe(format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{NEW_TEAM_ORG}', 'company', 'New', 'eu');
             INSERT INTO memberships (id, organization_id, user_id, role) VALUES
                 ('01900000-0000-7000-8000-0000001b0009', '{NEW_TEAM_ORG}', '{USER_A}', 'owner'),
                 ('01900000-0000-7000-8000-0000001b000a', '{NEW_TEAM_ORG}', '{USER_B}', 'member');
             INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id, requested_at)
             VALUES ('{TEAM_JOB_A}', '{NEW_TEAM_ORG}', '{USER_A}', 'user', '{USER_A}', now() - interval '3 days'),
                    ('{TEAM_JOB_B}', '{NEW_TEAM_ORG}', '{USER_B}', 'user', '{USER_B}', now() - interval '2 days');"
        )))
        .await
        .expect("team and requests after the backup");
    let replay =
        backup::read_replay(&key, replay_bytes(&source, &key).await.as_slice()).expect("replay");

    let bare = server.fresh_db().await.expect("bare");
    backup::restore(&bare, &key, file.as_slice(), &[])
        .await
        .expect("restore");
    let failures = backup::verify(&bare, &replay).await.expect("verify");
    assert!(
        failures
            .iter()
            .any(|f| f == "deletion_jobs: 2 deletion requests are lost"),
        "verify counts both requests of the missing organization as lost: {failures:?}"
    );

    let restored = server.fresh_db().await.expect("restored");
    let report = backup::restore(
        &restored,
        &key,
        file.as_slice(),
        std::slice::from_ref(&replay),
    )
    .await
    .expect("restore with replay");
    assert!(
        !exists(
            &restored,
            &format!("SELECT 1 FROM organizations WHERE id = '{NEW_TEAM_ORG}'")
        )
        .await,
        "the new organization is not in the restore"
    );
    assert_eq!(report.requests_restored, 2, "{report}");
    for (job, user, org) in [
        (TEAM_JOB_A, USER_A, PERSONAL_ORG),
        (TEAM_JOB_B, USER_B, ORG),
    ] {
        assert!(
            exists(
                &restored,
                &format!(
                    "SELECT 1 FROM deletion_jobs WHERE id = '{job}' AND state = 'requested'
                        AND organization_id = '{org}' AND requested_by = '{user}'
                        AND target_kind = 'user' AND target_id = '{user}'"
                )
            )
            .await,
            "the request of {user} is carried into an organization they belong to"
        );
        let at = format!("SELECT requested_at::text FROM deletion_jobs WHERE id = '{job}'");
        let (before, after): (String, String) = (
            sqlx::query_scalar(AssertSqlSafe(at.clone()))
                .fetch_one(&source)
                .await
                .expect("source requested_at"),
            sqlx::query_scalar(AssertSqlSafe(at))
                .fetch_one(&restored)
                .await
                .expect("restored requested_at"),
        );
        assert_eq!(
            before, after,
            "the deadline keeps counting from the original request"
        );
    }
    assert_eq!(
        backup::verify(&restored, &replay).await.expect("verify"),
        Vec::<String>::new()
    );
}

/// P17 review r2: a restored user whose only membership in the backup was already removed (a company-only user who
/// left) and who, after the backup, joins a new company and asks for deletion there. The restore holds the user and
/// their identity data but neither the new company nor a live membership; the erase must still be carried (into the
/// organization of their removed membership), and `verify` must count it as lost when it is missing.
#[tokio::test]
async fn a_deletion_request_of_a_user_without_a_live_membership_is_not_lost() {
    let server = TestServer::start().await.expect("test database");
    let source = seeded(&server).await;
    source
        .execute(AssertSqlSafe(format!(
            "UPDATE memberships SET status = 'removed' WHERE user_id = '{USER_B}'"
        )))
        .await
        .expect("user B leaves the company before the backup");
    let key = BackupKey::generate().expect("key");
    let file = backup_bytes(&source, &key).await;

    source
        .execute(AssertSqlSafe(format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{NEW_TEAM_ORG}', 'company', 'New', 'eu');
             INSERT INTO memberships (id, organization_id, user_id, role) VALUES
                 ('01900000-0000-7000-8000-0000001b000a', '{NEW_TEAM_ORG}', '{USER_B}', 'member');
             INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id, requested_at)
             VALUES ('{TEAM_JOB_B}', '{NEW_TEAM_ORG}', '{USER_B}', 'user', '{USER_B}', now() - interval '2 days');"
        )))
        .await
        .expect("new company and request after the backup");
    let replay =
        backup::read_replay(&key, replay_bytes(&source, &key).await.as_slice()).expect("replay");

    let bare = server.fresh_db().await.expect("bare");
    backup::restore(&bare, &key, file.as_slice(), &[])
        .await
        .expect("restore");
    let failures = backup::verify(&bare, &replay).await.expect("verify");
    assert!(
        failures
            .iter()
            .any(|f| f == "deletion_jobs: 1 deletion requests are lost"),
        "verify counts the request of a user without a live membership as lost: {failures:?}"
    );

    let restored = server.fresh_db().await.expect("restored");
    let report = backup::restore(
        &restored,
        &key,
        file.as_slice(),
        std::slice::from_ref(&replay),
    )
    .await
    .expect("restore with replay");
    assert!(
        exists(
            &restored,
            &format!("SELECT 1 FROM users WHERE id = '{USER_B}'")
        )
        .await,
        "the user is in the restore"
    );
    assert_eq!(report.requests_restored, 1, "{report}");
    assert!(
        exists(
            &restored,
            &format!(
                "SELECT 1 FROM deletion_jobs WHERE id = '{TEAM_JOB_B}' AND state = 'requested'
                    AND organization_id = '{ORG}' AND target_kind = 'user' AND target_id = '{USER_B}'"
            )
        )
        .await,
        "the request is carried into the organization of the removed membership"
    );
    assert_eq!(
        backup::verify(&restored, &replay).await.expect("verify"),
        Vec::<String>::new()
    );
}

/// P17 review r2 (P17.17): a user the backup holds with no membership row at all, who after the backup joins a new
/// company and asks for deletion there. Nothing in the restore links the user to an organization, so the request is
/// kept in a tombstoned placeholder of its own organization (same ID, `deleting`, no members): the erase runner
/// still claims and completes it, and `verify` counts it as lost when it is missing.
#[tokio::test]
async fn a_deletion_request_of_a_user_without_any_membership_is_not_lost() {
    let server = TestServer::start().await.expect("test database");
    let source = seeded(&server).await;
    source
        .execute(AssertSqlSafe(format!(
            "INSERT INTO users (id, identity_issuer, identity_subject) VALUES
                 ('{USER_C}', 'https://id.example.test', 'seed-user-without-membership')"
        )))
        .await
        .expect("a user without a membership before the backup");
    let key = BackupKey::generate().expect("key");
    let file = backup_bytes(&source, &key).await;

    source
        .execute(AssertSqlSafe(format!(
            "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{NEW_TEAM_ORG}', 'company', 'New', 'eu');
             INSERT INTO memberships (id, organization_id, user_id, role) VALUES
                 ('01900000-0000-7000-8000-0000001b000b', '{NEW_TEAM_ORG}', '{USER_C}', 'owner');
             INSERT INTO deletion_jobs (id, organization_id, requested_by, target_kind, target_id, requested_at)
             VALUES ('{TEAM_JOB_C}', '{NEW_TEAM_ORG}', '{USER_C}', 'user', '{USER_C}', now() - interval '4 days');"
        )))
        .await
        .expect("new company and request after the backup");
    let replay =
        backup::read_replay(&key, replay_bytes(&source, &key).await.as_slice()).expect("replay");

    let bare = server.fresh_db().await.expect("bare");
    backup::restore(&bare, &key, file.as_slice(), &[])
        .await
        .expect("restore");
    let failures = backup::verify(&bare, &replay).await.expect("verify");
    assert!(
        failures
            .iter()
            .any(|f| f == "deletion_jobs: 1 deletion requests are lost"),
        "verify counts the request of a user without any membership as lost: {failures:?}"
    );

    let restored = server.fresh_db().await.expect("restored");
    let report = backup::restore(
        &restored,
        &key,
        file.as_slice(),
        std::slice::from_ref(&replay),
    )
    .await
    .expect("restore with replay");
    assert!(
        !exists(
            &restored,
            &format!("SELECT 1 FROM memberships WHERE user_id = '{USER_C}'")
        )
        .await,
        "the restore holds no membership of the user"
    );
    assert_eq!(report.requests_restored, 1, "{report}");
    assert!(
        exists(
            &restored,
            &format!(
                "SELECT 1 FROM deletion_jobs WHERE id = '{TEAM_JOB_C}' AND state = 'requested'
                    AND organization_id = '{NEW_TEAM_ORG}' AND requested_by = '{USER_C}'
                    AND target_kind = 'user' AND target_id = '{USER_C}'"
            )
        )
        .await,
        "the request is kept in its own organization"
    );
    assert!(
        exists(
            &restored,
            &format!(
                "SELECT 1 FROM organizations WHERE id = '{NEW_TEAM_ORG}' AND status = 'deleting'
                    AND deleted_at IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.organization_id = '{NEW_TEAM_ORG}')"
            )
        )
        .await,
        "that organization is only a tombstoned placeholder without members"
    );
    let at = format!("SELECT requested_at::text FROM deletion_jobs WHERE id = '{TEAM_JOB_C}'");
    let (before, after): (String, String) = (
        sqlx::query_scalar(AssertSqlSafe(at.clone()))
            .fetch_one(&source)
            .await
            .expect("source requested_at"),
        sqlx::query_scalar(AssertSqlSafe(at))
            .fetch_one(&restored)
            .await
            .expect("restored requested_at"),
    );
    assert_eq!(
        before, after,
        "the deadline keeps counting from the original request"
    );
    assert_eq!(
        backup::verify(&restored, &replay).await.expect("verify"),
        Vec::<String>::new()
    );
}

#[test]
fn key_hex_round_trip_and_rejects() {
    let k = BackupKey::generate().unwrap();
    let hex = k.to_hex();
    assert_eq!(hex.len(), 65);
    let back = BackupKey::from_hex(&hex).unwrap();
    assert_eq!(back.to_hex().as_str(), hex.as_str());
    for bad in ["", "abc", &"g".repeat(64), &"0".repeat(63), &"0".repeat(65)] {
        assert!(
            matches!(BackupKey::from_hex(bad), Err(BackupError::Key(_))),
            "{bad:?}"
        );
    }
}
