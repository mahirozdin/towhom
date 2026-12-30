// SPDX-License-Identifier: AGPL-3.0-only
//! API test fixture (P5.13). Test-only (feature `harness`).
//!
//! [`ApiFixture::start`] runs a throwaway PostgreSQL (`storage::harness`), applies every migration and seeds two
//! company organizations and a personal one, their members, mailbox accounts, grants (member and team, read and
//! manage), folders, threads, messages with locations, and one live bearer access token per user. The service runs
//! on a pool that logs in like production: a `NOINHERIT` login role that is a member of `towhom_app` only and acts
//! as it (no superuser, no `BYPASSRLS`), so the explicit check and row-level security are both live.
//!
//! P8.04: the service is built with an accounts configuration: a [`VaultWriter`] on its own login role that is a
//! member of `towhom_vault` only, a file KEK and the fixture's field-key root, so connect and disconnect run the
//! production vault path.

use std::sync::atomic::{AtomicU32, Ordering};

use domain::id::{MailboxAccountId, OrganizationId, Uuid};
use events::cursor::{CursorKey, CursorKeyring};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::changes::{self, Appended, NewChange, SafePayload};
use storage::field::{FieldContext, FieldKeyring};
use storage::harness::{self, TestServer};
use storage::jobs::{self, Backoff, FailOutcome, Failure, JobQueue, Lane};
use storage::vault::{FileKek, VaultWriter};
use storage::{APP_ROLE, VAULT_ROLE};

use crate::accounts::{AccountsConfig, DEFAULT_STEP_UP_MAX_AGE_S};
use crate::{Service, ServiceConfig};

/// Company organization A.
pub const ORG_A: &str = "01900000-0000-7000-8000-00000000a0a0";
/// Company organization B.
pub const ORG_B: &str = "01900000-0000-7000-8000-00000000b0b0";
/// The personal organization of [`U_PERSONAL`].
pub const ORG_P: &str = "01900000-0000-7000-8000-00000000c0c0";
/// An organization that does not exist.
pub const ORG_UNKNOWN: &str = "01900000-0000-7000-8000-00000000d0d0";

/// Owner of A: `manage` grants on [`ACCT_A`] and [`ACCT_A2`].
pub const U_OWNER_A: &str = "01900000-0000-7000-8000-0000000a0001";
/// Member of A: a `read` grant on [`ACCT_A`] only.
pub const U_READER_A: &str = "01900000-0000-7000-8000-0000000a0002";
/// Member of A: a `manage` grant on [`ACCT_A`] through the Support team.
pub const U_TEAM_A: &str = "01900000-0000-7000-8000-0000000a0003";
/// Member of A without any grant.
pub const U_NOGRANT_A: &str = "01900000-0000-7000-8000-0000000a0004";
/// Owner of B: `manage` on [`ACCT_B`].
pub const U_OWNER_B: &str = "01900000-0000-7000-8000-0000000b0001";
/// Owner of the personal organization: `manage` on [`ACCT_P`].
pub const U_PERSONAL: &str = "01900000-0000-7000-8000-0000000c0001";
/// A user without any membership.
pub const U_OUTSIDER: &str = "01900000-0000-7000-8000-0000000e0001";

/// Account of A.
pub const ACCT_A: &str = "01900000-0000-7000-8000-00000001a001";
/// Second account of A (only the owner holds a grant).
pub const ACCT_A2: &str = "01900000-0000-7000-8000-00000001a002";
/// Account of B.
pub const ACCT_B: &str = "01900000-0000-7000-8000-00000001b001";
/// Account of the personal organization.
pub const ACCT_P: &str = "01900000-0000-7000-8000-00000001c001";
/// An account ID that does not exist.
pub const ACCT_UNKNOWN: &str = "01900000-0000-7000-8000-00000001d001";

/// Inbox of [`ACCT_A`].
pub const FOLDER_A_INBOX: &str = "01900000-0000-7000-8000-00000002a001";
/// Archive of [`ACCT_A`].
pub const FOLDER_A_ARCHIVE: &str = "01900000-0000-7000-8000-00000002a002";
/// Inbox of [`ACCT_B`].
pub const FOLDER_B_INBOX: &str = "01900000-0000-7000-8000-00000002b001";
/// Messages of [`ACCT_A`], oldest first (received 08:00, 09:00, 10:00 UTC on 2026-12-09).
pub const MSG_A: [&str; 3] = [
    "01900000-0000-7000-8000-00000004a001",
    "01900000-0000-7000-8000-00000004a002",
    "01900000-0000-7000-8000-00000004a003",
];
/// A deleted (tombstoned) message of [`ACCT_A`].
pub const MSG_A_DELETED: &str = "01900000-0000-7000-8000-00000004a0ff";
/// Message of [`ACCT_B`].
pub const MSG_B: &str = "01900000-0000-7000-8000-00000004b001";

/// Every seeded user (label, ID); the bearer token of each is [`token`].
pub const USERS: &[(&str, &str)] = &[
    ("owner_a", U_OWNER_A),
    ("reader_a", U_READER_A),
    ("team_a", U_TEAM_A),
    ("nogrant_a", U_NOGRANT_A),
    ("owner_b", U_OWNER_B),
    ("personal", U_PERSONAL),
    ("outsider", U_OUTSIDER),
];

/// The live bearer access token of a seeded user.
pub fn token(user: &str) -> String {
    let label = USERS
        .iter()
        .find(|(_, id)| *id == user)
        .map(|(l, _)| *l)
        .unwrap_or_else(|| panic!("unknown fixture user {user}"));
    format!("{}fixture_{label}", auth::session::ACCESS_PREFIX)
}

fn seed() -> String {
    let mut sql = String::new();
    for (i, (label, u)) in USERS.iter().enumerate() {
        sql += &format!(
            "INSERT INTO users (id, identity_issuer, identity_subject, locale)
             VALUES ('{u}', 'https://id.example.test', '{label}', '{locale}');",
            locale = if i % 2 == 0 { "en" } else { "tr" }
        );
    }
    sql += &format!(
        "INSERT INTO organizations (id, kind, name, data_region) VALUES
            ('{ORG_A}', 'company', 'Alpha', 'eu'), ('{ORG_B}', 'company', 'Beta', 'eu'),
            ('{ORG_P}', 'personal', 'Personal', 'eu');
         INSERT INTO memberships (id, organization_id, user_id, role, status) VALUES
            ('01900000-0000-7000-8000-00000003a001', '{ORG_A}', '{U_OWNER_A}', 'owner', 'active'),
            ('01900000-0000-7000-8000-00000003a002', '{ORG_A}', '{U_READER_A}', 'member', 'active'),
            ('01900000-0000-7000-8000-00000003a003', '{ORG_A}', '{U_TEAM_A}', 'member', 'active'),
            ('01900000-0000-7000-8000-00000003a004', '{ORG_A}', '{U_NOGRANT_A}', 'member', 'active'),
            ('01900000-0000-7000-8000-00000003b001', '{ORG_B}', '{U_OWNER_B}', 'owner', 'active'),
            ('01900000-0000-7000-8000-00000003b004', '{ORG_B}', '{U_READER_A}', 'admin', 'active'),
            ('01900000-0000-7000-8000-00000003c001', '{ORG_P}', '{U_PERSONAL}', 'owner', 'active');
         INSERT INTO teams (id, organization_id, name) VALUES
            ('01900000-0000-7000-8000-00000005a001', '{ORG_A}', 'Support');
         INSERT INTO team_members (id, organization_id, team_id, membership_id, role) VALUES
            ('01900000-0000-7000-8000-00000005a101', '{ORG_A}', '01900000-0000-7000-8000-00000005a001',
             '01900000-0000-7000-8000-00000003a003', 'member');"
    );
    for (i, (o, a)) in [
        (ORG_A, ACCT_A),
        (ORG_A, ACCT_A2),
        (ORG_B, ACCT_B),
        (ORG_P, ACCT_P),
    ]
    .iter()
    .enumerate()
    {
        sql += &format!(
            "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                 external_identity_hash, identity_key_version, email_enc, connection_state)
             VALUES ('{a}', '{o}', 'shared', 'fastmail', 'jmap', decode(repeat('{i}{i}', 32), 'hex'), 1,
                     decode('01' || repeat('ab', 48), 'hex'), 'connected');"
        );
    }
    sql += &format!(
        "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     grantee_team_id, scope, granted_by_membership_id) VALUES
            ('01900000-0000-7000-8000-00000006a001', '{ORG_A}', '{ACCT_A}', 'member',
             '01900000-0000-7000-8000-00000003a001', NULL, 'manage', '01900000-0000-7000-8000-00000003a001'),
            ('01900000-0000-7000-8000-00000006a002', '{ORG_A}', '{ACCT_A2}', 'member',
             '01900000-0000-7000-8000-00000003a001', NULL, 'manage', '01900000-0000-7000-8000-00000003a001'),
            ('01900000-0000-7000-8000-00000006a003', '{ORG_A}', '{ACCT_A}', 'member',
             '01900000-0000-7000-8000-00000003a002', NULL, 'read', '01900000-0000-7000-8000-00000003a001'),
            ('01900000-0000-7000-8000-00000006a004', '{ORG_A}', '{ACCT_A}', 'team', NULL,
             '01900000-0000-7000-8000-00000005a001', 'manage', '01900000-0000-7000-8000-00000003a001'),
            ('01900000-0000-7000-8000-00000006b001', '{ORG_B}', '{ACCT_B}', 'member',
             '01900000-0000-7000-8000-00000003b001', NULL, 'manage', '01900000-0000-7000-8000-00000003b001'),
            ('01900000-0000-7000-8000-00000006c001', '{ORG_P}', '{ACCT_P}', 'member',
             '01900000-0000-7000-8000-00000003c001', NULL, 'manage', '01900000-0000-7000-8000-00000003c001');
         INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role) VALUES
            ('{FOLDER_A_INBOX}', '{ORG_A}', '{ACCT_A}', 'mb-inbox', 'Inbox', 'inbox'),
            ('{FOLDER_A_ARCHIVE}', '{ORG_A}', '{ACCT_A}', 'mb-archive', 'Archive', 'archive'),
            ('{FOLDER_B_INBOX}', '{ORG_B}', '{ACCT_B}', 'mb-inbox', 'Inbox', 'inbox');
         INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence) VALUES
            ('01900000-0000-7000-8000-00000007a001', '{ORG_A}', '{ACCT_A}', '2026-12-09T10:00:00Z', 'high'),
            ('01900000-0000-7000-8000-00000007b001', '{ORG_B}', '{ACCT_B}', '2026-12-09T10:00:00Z', 'high');"
    );
    for (i, m) in MSG_A.iter().enumerate() {
        sql += &format!(
            "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at,
                                   flags, size)
             VALUES ('{m}', '{ORG_A}', '{ACCT_A}', 'jmap:M{i}', '01900000-0000-7000-8000-00000007a001',
                     '2026-12-09T0{h}:00:00Z', {flags}, {size});
             INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id)
             VALUES ('01900000-0000-7000-8000-00000008a00{i}', '{ORG_A}', '{ACCT_A}', '{m}', '{FOLDER_A_INBOX}');",
            h = 8 + i,
            flags = if i == 0 { 1 } else { 0 },
            size = 1000 * (i + 1),
        );
    }
    sql += &format!(
        "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size,
                               deleted_at)
         VALUES ('{MSG_A_DELETED}', '{ORG_A}', '{ACCT_A}', 'jmap:MX', '01900000-0000-7000-8000-00000007a001',
                 '2026-12-09T11:00:00Z', 10, now());
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES ('{MSG_B}', '{ORG_B}', '{ACCT_B}', 'jmap:B1', '01900000-0000-7000-8000-00000007b001',
                 '2026-12-09T10:00:00Z', 500);"
    );
    for (n, (label, u)) in USERS.iter().enumerate() {
        let session = format!("01900000-0000-7000-8000-000000090{n:03x}");
        sql += &format!(
            "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at)
             VALUES ('{session}', '{u}', 'device-{label}', 'web', now(), now() + interval '1 day');
             INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash,
                                      refresh_expires_at)
             VALUES ('01900000-0000-7000-8000-000000091{n:03x}', '{session}', '{u}',
                     sha256(convert_to('{access}', 'UTF8')), now() + interval '1 day',
                     sha256(convert_to('twr_fixture_{label}', 'UTF8')), now() + interval '1 day');",
            access = token(u),
        );
    }
    sql
}

/// The keyring the fixture's service signs cursors with.
pub fn keyring() -> CursorKeyring {
    CursorKeyring::new(CursorKey::new(1, [7u8; 32]))
}

/// A migrated, seeded database and a service on a production-shaped pool.
pub struct ApiFixture {
    _server: TestServer,
    admin: PgPool,
    app: PgPool,
    backup_key: storage::backup::BackupKey,
    /// The service under test (unlimited quota unless built with [`ApiFixture::start_with`]).
    pub service: Service,
}

impl ApiFixture {
    /// Starts with [`ServiceConfig::default`].
    pub async fn start() -> Result<Self, String> {
        Self::start_with(ServiceConfig::default()).await
    }

    /// Starts PostgreSQL (`TOWHOM_TEST_DATABASE_URL` or Docker), migrates, seeds and builds the service with
    /// `config`. Fails without a database; never passes silently.
    pub async fn start_with(config: ServiceConfig) -> Result<Self, String> {
        Self::on(TestServer::shared().await, config).await
    }

    /// As [`ApiFixture::start`] on a server that syncs every commit to disk ([`TestServer::start_durable`]): the load
    /// and chaos suites.
    pub async fn start_durable() -> Result<Self, String> {
        Self::on(TestServer::start_durable().await, ServiceConfig::default()).await
    }

    async fn on(
        server: Result<TestServer, harness::HarnessError>,
        config: ServiceConfig,
    ) -> Result<Self, String> {
        let server = server.map_err(|e| format!("API tests need PostgreSQL: {e}"))?;
        let admin = server.migrated_db().await.map_err(|e| e.to_string())?;
        admin
            .execute(AssertSqlSafe(seed()))
            .await
            .map_err(|e| format!("seed: {e}"))?;
        let login = harness::login_pool(&admin, APP_ROLE)
            .await
            .map_err(|e| e.to_string())?;
        let app = PgPoolOptions::new()
            .max_connections(8)
            .after_connect(|conn, _| {
                Box::pin(async move {
                    conn.execute(AssertSqlSafe(format!("SET ROLE {APP_ROLE}")))
                        .await
                        .map(|_| ())
                })
            })
            .connect_with(login.connect_options().as_ref().clone())
            .await
            .map_err(|e| e.to_string())?;
        login.close().await;
        let service = Self::service_over(&admin, app.clone(), config).await?;
        Ok(ApiFixture {
            _server: server,
            admin,
            app,
            backup_key: storage::backup::BackupKey::generate().map_err(|e| e.to_string())?,
            service,
        })
    }

    async fn service_over(
        admin: &PgPool,
        app: PgPool,
        config: ServiceConfig,
    ) -> Result<Service, String> {
        let vault = harness::login_pool(admin, VAULT_ROLE)
            .await
            .map_err(|e| e.to_string())?;
        let kek = FileKek::from_roots(&[(1, VAULT_ROOT)], 1).map_err(|e| e.to_string())?;
        Ok(
            Service::new(app, keyring(), config).with_accounts(AccountsConfig {
                vault: Box::new(VaultWriter::new(vault, kek)),
                field_roots: vec![(1, zeroize::Zeroizing::new(FIELD_ROOT.to_vec()))],
                field_current: 1,
                step_up_max_age_s: DEFAULT_STEP_UP_MAX_AGE_S,
            }),
        )
    }

    /// The fixture's service on another application pool, e.g. one whose connection breaks (P25.04).
    pub async fn service_on(&self, app: PgPool) -> Result<Service, String> {
        Self::service_over(&self.admin, app, ServiceConfig::default()).await
    }

    /// The fixture's service with BYOK configured (P12.11): the production vault path ([`ByokWriter`] on a login
    /// role that is a member of `towhom_vault` only, the fixture KEK) and a scripted SSRF check that refuses every
    /// custom URL whose host starts with `internal.` as a private target and normalizes nothing else.
    pub async fn with_byok(&self) -> Result<Service, String> {
        let vault = harness::login_pool(&self.admin, VAULT_ROLE)
            .await
            .map_err(|e| e.to_string())?;
        let kek = FileKek::from_roots(&[(1, VAULT_ROOT)], 1).map_err(|e| e.to_string())?;
        Ok(self.service.clone().with_byok(crate::byok::ByokConfig {
            store: Box::new(storage::vault::byok::ByokWriter::new(vault, kek)),
            url_guard: Box::new(ScriptedUrlGuard),
        }))
    }

    /// A full encrypted backup of the fixture database now (`storage::backup::create`, the fixture's backup key;
    /// P17.03 backup leak scan).
    pub async fn backup(&self) -> Vec<u8> {
        let mut out = Vec::new();
        storage::backup::create(&self.admin, &self.backup_key, &mut out)
            .await
            .unwrap_or_else(|e| panic!("fixture backup failed: {e}"));
        out
    }

    /// The replay set of the fixture database now (`storage::backup::export_replay`).
    pub async fn replay(&self) -> Vec<u8> {
        let mut out = Vec::new();
        storage::backup::export_replay(&self.admin, &self.backup_key, &mut out)
            .await
            .unwrap_or_else(|e| panic!("fixture replay export failed: {e}"));
        out
    }

    /// Restores `backup` (from [`ApiFixture::backup`]) with the later `replays` into a fresh database on the
    /// fixture's server: the decrypted backup, for inspection.
    pub async fn restore(&self, backup: &[u8], replays: &[&[u8]]) -> Result<RestoredDb, String> {
        let sets = replays
            .iter()
            .map(|r| storage::backup::read_replay(&self.backup_key, *r).map_err(|e| e.to_string()))
            .collect::<Result<Vec<_>, String>>()?;
        let db = self._server.fresh_db().await.map_err(|e| e.to_string())?;
        storage::backup::restore(&db, &self.backup_key, backup, &sets)
            .await
            .map_err(|e| e.to_string())?;
        Ok(RestoredDb(db))
    }

    /// The owner pool (superuser of the throwaway database; RLS does not apply). Setup and inspection only.
    pub fn admin_pool(&self) -> &PgPool {
        &self.admin
    }

    /// The application pool the service runs on.
    pub fn app_pool(&self) -> &PgPool {
        &self.app
    }

    /// Runs `sql` on the application pool as `user` (`towhom.user_id` set, rolled back); `Err` carries the
    /// database refusal. For privilege tests (P15.08).
    pub async fn app_exec_as(&self, user: &str, sql: &str) -> Result<u64, String> {
        let mut tx = self.app.begin().await.map_err(|e| e.to_string())?;
        sqlx::query("SELECT set_config('towhom.user_id', $1, true)")
            .bind(user)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        let done = sqlx::query(AssertSqlSafe(sql.to_owned()))
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        tx.rollback().await.map_err(|e| e.to_string())?;
        Ok(done.rows_affected())
    }

    /// Counts the rows `sql` returns on the application pool as `user` (RLS applies).
    pub async fn app_rows_as(&self, user: &str, sql: &str) -> Result<usize, String> {
        let mut tx = self.app.begin().await.map_err(|e| e.to_string())?;
        sqlx::query("SELECT set_config('towhom.user_id', $1, true)")
            .bind(user)
            .execute(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        let rows = sqlx::query(AssertSqlSafe(sql.to_owned()))
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| e.to_string())?;
        tx.rollback().await.map_err(|e| e.to_string())?;
        Ok(rows.len())
    }

    /// Runs `sql` as the owner inside a transaction left open: the caller commits (or drops) it. For races with a
    /// concurrent request (row locks held until the commit).
    pub async fn exec_held(&self, sql: &str) -> sqlx::Transaction<'static, sqlx::Postgres> {
        let mut tx = self.admin.begin().await.expect("begin");
        sqlx::raw_sql(AssertSqlSafe(sql.to_owned()))
            .execute(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("fixture sql failed: {e}"));
        tx
    }

    /// Runs `sql` as the owner (setup only).
    pub async fn exec(&self, sql: &str) {
        self.admin
            .execute(AssertSqlSafe(sql.to_owned()))
            .await
            .unwrap_or_else(|e| panic!("fixture sql failed: {e}"));
    }

    /// Appends one `message.flags` change for `entity` to `account`'s feed in `organization` (committed) and
    /// returns its sequence number.
    pub async fn append_change(&self, organization: &str, account: &str, entity: &str) -> i64 {
        static NEXT: AtomicU32 = AtomicU32::new(1);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let mut tx = tenancy::scoped(
            &self.app,
            organization.parse::<OrganizationId>().expect("org"),
            None,
        )
        .await
        .expect("scope");
        let change = NewChange {
            organization: organization.parse().expect("org"),
            account: account.parse::<MailboxAccountId>().expect("account"),
            event_id: format!("01900000-0000-7000-8000-0000ee{n:06x}")
                .parse::<Uuid>()
                .expect("event"),
            kind: "message.flags",
            entity_id: entity.parse().expect("entity"),
            entity_revision: 2,
            payload: SafePayload::new().with("flags", 1u64).with("seen", true),
        };
        let seq = match changes::append(&mut tx, &change).await.expect("append") {
            Appended::New { seq } => seq,
            other => panic!("unexpected {other:?}"),
        };
        tx.commit().await.expect("commit");
        seq
    }

    /// Every `sync.backfill` job of `account`, oldest first (P8.23 tests; read as the owner).
    pub async fn backfill_jobs(&self, account: &str) -> Vec<BackfillJobRow> {
        let rows: Vec<(String, String, i16, bool, bool, bool)> = sqlx::query_as(
            "SELECT id::text, status, priority, lease_token IS NULL, next_run_at = 'infinity'::timestamptz,
                    next_run_at <= now()
               FROM jobs WHERE mailbox_account_id = $1::uuid AND type = 'sync.backfill'
              ORDER BY created_at, id",
        )
        .bind(account)
        .fetch_all(&self.admin)
        .await
        .expect("backfill jobs");
        rows.into_iter()
            .map(
                |(id, status, priority, unleased, paused, due)| BackfillJobRow {
                    id,
                    status,
                    priority,
                    unleased,
                    never_due: paused,
                    due,
                },
            )
            .collect()
    }

    /// Moves the stored state of backfill job `job` of `account` in `organization` the way a worker's steps would:
    /// stage index `stage`, `stage_done` items handled there, `fetched` bodies in all (P8.23 tests).
    pub async fn store_backfill_progress(
        &self,
        organization: &str,
        account: &str,
        job: &str,
        stage: usize,
        stage_done: u64,
        fetched: u64,
    ) {
        let org: OrganizationId = organization.parse().expect("org");
        let acct: MailboxAccountId = account.parse().expect("account");
        let keys = FieldKeyring::derive(org, &[(1, FIELD_ROOT)], 1).expect("keyring");
        let sealed: Vec<u8> =
            sqlx::query_scalar("SELECT cursor_hint_enc FROM jobs WHERE id = $1::uuid")
                .bind(job)
                .fetch_one(&self.admin)
                .await
                .expect("job state");
        let (plan, mut state) =
            provider_sync::backfill_job::open(&keys, acct, &sealed).expect("open state");
        state.stage = stage;
        state.after = None;
        state.stage_done = stage_done;
        state.fetched = fetched;
        let sealed =
            provider_sync::backfill_job::seal(&keys, acct, &plan, &state).expect("seal state");
        sqlx::query("UPDATE jobs SET cursor_hint_enc = $1 WHERE id = $2::uuid")
            .bind(sealed)
            .bind(job)
            .execute(&self.admin)
            .await
            .expect("store state");
    }

    /// Stores `subject` as the field-encrypted `messages.subject_enc` of `message` in `organization`, through the
    /// application pool and the tenant transaction, the way sync writes content-derived metadata (P5.14).
    pub async fn store_subject(&self, organization: &str, message: &str, subject: &str) {
        let org: OrganizationId = organization.parse().expect("org");
        let row: Uuid = message.parse().expect("message");
        let keys = FieldKeyring::derive(org, &[(1, FIELD_ROOT)], 1).expect("keyring");
        let enc = keys
            .encrypt(
                &FieldContext::new("messages.subject_enc", row),
                subject.as_bytes(),
            )
            .expect("encrypt");
        let mut tx = tenancy::scoped(&self.app, org, None).await.expect("scope");
        let n = sqlx::query("UPDATE messages SET subject_enc = $1 WHERE id = $2::uuid")
            .bind(enc)
            .bind(message)
            .execute(&mut *tx)
            .await
            .expect("update")
            .rows_affected();
        assert_eq!(n, 1, "message {message} not found in {organization}");
        tx.commit().await.expect("commit");
    }

    /// Stores `email` as the field-encrypted `mailbox_accounts.email_enc` of `account` in `organization` (the
    /// seeded value is an opaque placeholder), as connect writes it (P8.16: the draft `From`).
    pub async fn store_email(&self, organization: &str, account: &str, email: &str) {
        let org: OrganizationId = organization.parse().expect("org");
        let row: Uuid = account.parse().expect("account");
        let keys = FieldKeyring::derive(org, &[(1, FIELD_ROOT)], 1).expect("keyring");
        let enc = keys
            .encrypt(
                &FieldContext::new("mailbox_accounts.email_enc", row),
                email.as_bytes(),
            )
            .expect("encrypt");
        self.exec(&format!(
            "UPDATE mailbox_accounts SET email_enc = decode('{}', 'hex') WHERE id = '{account}'",
            enc.iter().map(|b| format!("{b:02x}")).collect::<String>()
        ))
        .await;
    }

    /// Stores `address` as the From participant of `message` (field-encrypted with the fixture's key, with its keyed
    /// lookup hash), like sync does (P10.04 sender filters).
    pub async fn store_sender(
        &self,
        organization: &str,
        account: &str,
        message: &str,
        address: &str,
    ) {
        let org: OrganizationId = organization.parse().expect("org");
        let keys = FieldKeyring::derive(org, &[(1, FIELD_ROOT)], 1).expect("keyring");
        let id = crate::new_id().expect("id");
        let enc = keys
            .encrypt(
                &FieldContext::new("participants.address_enc", id),
                address.as_bytes(),
            )
            .expect("encrypt");
        let hash = keys.lookup_hash(storage::field::HashPurpose::Address, address);
        let hex = |b: &[u8]| b.iter().map(|b| format!("{b:02x}")).collect::<String>();
        self.exec(&format!(
            "INSERT INTO participants (id, organization_id, mailbox_account_id, message_id, role, position,
                                       address_enc, keyed_lookup_hash, lookup_key_version)
             VALUES ('{id}', '{organization}', '{account}', '{message}', 'from', 0, decode('{}', 'hex'),
                     decode('{}', 'hex'), {})",
            hex(&enc),
            hex(&hash.digest),
            hash.key_version
        ))
        .await;
    }

    /// Runs one worker pass on the application pool: claims every due job of every lane and fails each with the
    /// permanent `code`, so it becomes a dead letter (P5.14). Returns how many jobs died.
    pub async fn dead_letter_all(&self, code: &'static str) -> usize {
        let queue =
            JobQueue::new(self.app.clone(), "nobody-worker", Backoff::default()).expect("queue");
        let now = jobs::now_ms();
        let leased = queue
            .claim(&Lane::ALL, 100, 30_000, now)
            .await
            .expect("claim");
        let mut dead = 0;
        for job in &leased {
            if queue
                .fail(job, Failure::Permanent { code }, now)
                .await
                .expect("fail")
                == FailOutcome::Dead
            {
                dead += 1;
            }
        }
        dead
    }

    /// Sets the last identity-provider authentication of every session of `user` to `seconds_ago` before now
    /// (step-up tests).
    pub async fn set_authenticated_ago(&self, user: &str, seconds_ago: i64) {
        self.exec(&format!(
            "UPDATE auth_sessions SET authenticated_at = now() - make_interval(secs => {seconds_ago})
              WHERE user_id = '{user}'"
        ))
        .await;
    }

    /// Signs `user` in on installation `device` (a live `auth_sessions` row, platform `web`, valid for a day) and
    /// returns the session. Push reaches a device only while the user has a live session on it.
    pub async fn sign_in_device(&self, user: &str, device: &str) -> Uuid {
        let id: String = sqlx::query_scalar(
            "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at)
             VALUES (uuidv7(), $1::uuid, $2, 'web', now(), now() + interval '1 day')
             RETURNING id::text",
        )
        .bind(user)
        .bind(device)
        .fetch_one(&self.admin)
        .await
        .unwrap_or_else(|e| panic!("fixture sign-in failed: {e}"));
        id.parse().expect("session id")
    }

    /// Runs `sql` as the owner and returns the single `bigint` it selects (inspection only).
    pub async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
            .fetch_one(&self.admin)
            .await
            .unwrap_or_else(|e| panic!("fixture count failed: {e}"))
    }

    /// Runs `sql` as the owner and returns the single `text` column of every row it selects (inspection only;
    /// P14.09 reads audit trails with it).
    pub async fn texts(&self, sql: &str) -> Vec<String> {
        sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
            .fetch_all(&self.admin)
            .await
            .unwrap_or_else(|e| panic!("fixture texts failed: {e}"))
    }

    /// `provider_drafts.provider_key` of `draft`, read as the owner (inspection only; P8.16).
    pub async fn draft_key(&self, draft: &str) -> String {
        sqlx::query_scalar("SELECT provider_key FROM provider_drafts WHERE id = $1::uuid")
            .bind(draft)
            .fetch_one(&self.admin)
            .await
            .expect("read provider_key")
    }

    /// `messages.subject_enc` of `message`, read as the owner (inspection only).
    pub async fn subject_enc(&self, message: &str) -> Option<Vec<u8>> {
        sqlx::query_scalar("SELECT subject_enc FROM messages WHERE id = $1::uuid")
            .bind(message)
            .fetch_one(&self.admin)
            .await
            .expect("read subject_enc")
    }

    /// Canary leak scan of the whole database as the owner (`storage::harness::canary_hits`; P5.14, E08).
    pub async fn canary_hits(&self, canaries: &[&str]) -> Vec<String> {
        harness::canary_hits(&self.admin, canaries)
            .await
            .expect("canary scan")
    }
}

/// A database restored from a fixture backup (owner pool; inspection only, P17.03).
pub struct RestoredDb(PgPool);

impl RestoredDb {
    /// Runs `sql` and returns the single `bigint` it selects.
    pub async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(AssertSqlSafe(sql.to_owned()))
            .fetch_one(&self.0)
            .await
            .unwrap_or_else(|e| panic!("restored count failed: {e}"))
    }

    /// Canary leak scan of the whole restored database (`storage::harness::canary_hits`).
    pub async fn canary_hits(&self, canaries: &[&str]) -> Vec<String> {
        harness::canary_hits(&self.0, canaries)
            .await
            .expect("canary scan")
    }
}

/// One backfill job row as the P8.23 tests inspect it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackfillJobRow {
    /// Job ID.
    pub id: String,
    /// `ready`, `running`, `retry`, `done`, `dead` or `cancelled`.
    pub status: String,
    /// Lane priority (0 = backfill).
    pub priority: i16,
    /// No worker holds a job lease.
    pub unleased: bool,
    /// Not due until changed (`next_run_at = infinity`).
    pub never_due: bool,
    /// Due now.
    pub due: bool,
}

/// Deployment root of the fixture's field-encryption keys (test-only).
pub const FIELD_ROOT: &[u8] = b"fixture-field-root-0123456789abcdef";
/// Deployment root of the fixture's vault KEK (test-only).
pub const VAULT_ROOT: &[u8] = b"fixture-vault-root-0123456789abcdef";

/// The field keyring the fixture's service derives for `organization` (version 1 of [`FIELD_ROOT`]): tests that check
/// a keyed hash recompute it with this (P14.16).
pub fn field_keys(organization: &str) -> FieldKeyring {
    FieldKeyring::derive(
        organization.parse().expect("organization id"),
        &[(1, FIELD_ROOT)],
        1,
    )
    .expect("keyring")
}

/// The fixture's stream grant keyring (key ID 1; test-only secret).
pub fn stream_keyring() -> provider_sync::stream::StreamKeyring {
    use provider_sync::stream::{StreamKey, StreamKeyring};
    StreamKeyring::new(StreamKey::new(1, [0x5a; 32]))
}

/// A search source that drops every `next_page` ([`FakeMail::search_first_page_only`]).
struct FirstPageOnly<S>(S);

impl<S: crate::search::SearchSource> crate::search::SearchSource for FirstPageOnly<S> {
    fn search<'a>(
        &'a self,
        account: &'a provider_core::AccountRef,
        mut query: provider_core::ProviderQuery,
    ) -> crate::search::SearchFuture<'a, provider_core::SearchPage> {
        Box::pin(async move {
            if query.page.take().is_some() {
                return Ok(provider_core::SearchPage {
                    hits: Vec::new(),
                    next_page: None,
                });
            }
            let mut page = self.0.search(account, query).await?;
            page.next_page = None;
            Ok(page)
        })
    }

    fn fetch<'a>(
        &'a self,
        message: &'a provider_core::ProviderRef,
        fields: provider_core::FetchFields,
    ) -> crate::search::SearchFuture<'a, provider_core::MessagePayload> {
        self.0.fetch(message, fields)
    }
}

/// The mail provider behind the seeded accounts for the body and attachment streams (P8.15): a
/// [`provider_core::fake::FakeProvider`] that holds raw messages under the seeded JMAP keys (`jmap:<email id>`).
pub struct FakeMail {
    provider: std::sync::Arc<provider_core::fake::FakeProvider>,
}

impl Default for FakeMail {
    fn default() -> Self {
        Self::new()
    }
}

impl FakeMail {
    /// A provider that knows every seeded account (no messages yet).
    pub fn new() -> Self {
        use provider_core::fake::{FakeAccount, FakeProvider};
        let provider = FakeProvider::new(50);
        for (i, (org, acct)) in [
            (ORG_A, ACCT_A),
            (ORG_A, ACCT_A2),
            (ORG_B, ACCT_B),
            (ORG_P, ACCT_P),
        ]
        .iter()
        .enumerate()
        {
            let folder = |n: usize| -> domain::id::FolderId {
                format!("01900000-0000-7000-8000-0000000ff{i}{n:02}")
                    .parse()
                    .expect("folder id")
            };
            provider.add_account(
                FakeAccount::new(
                    org.parse().expect("org"),
                    acct.parse().expect("account"),
                    // P8.21: every account but ACCT_A2 offers server search.
                    domain::capability::Capabilities {
                        server_search: *acct != ACCT_A2,
                        ..domain::capability::Capabilities::default()
                    },
                    folder(1),
                    folder(2),
                )
                .with_drafts(folder(3)),
            );
        }
        FakeMail {
            provider: std::sync::Arc::new(provider),
        }
    }

    fn account(org: &str, account: &str) -> provider_core::AccountRef {
        provider_core::AccountRef::new(org.parse().expect("org"), account.parse().expect("account"))
    }

    /// Delivers `raw` to `account` of `org` as JMAP Email `email_id` (the seeded `messages.provider_key` is
    /// `jmap:<email_id>`, e.g. `M0` for [`MSG_A`]`[0]`), in the account's seeded Inbox folder when it has one
    /// ([`FOLDER_A_INBOX`], [`FOLDER_B_INBOX`]; adapter folder IDs are ToWhom folder IDs, as in production).
    pub fn deliver(&self, org: &str, account: &str, email_id: &str, raw: Vec<u8>) {
        let inbox = match account {
            ACCT_A => Some(FOLDER_A_INBOX),
            ACCT_B => Some(FOLDER_B_INBOX),
            _ => None,
        };
        self.deliver_in(org, account, email_id, raw, inbox);
    }

    /// [`FakeMail::deliver`] into `folder` (a seeded ToWhom folder ID).
    pub fn deliver_to(&self, org: &str, account: &str, email_id: &str, raw: Vec<u8>, folder: &str) {
        self.deliver_in(org, account, email_id, raw, Some(folder));
    }

    fn deliver_in(
        &self,
        org: &str,
        account: &str,
        email_id: &str,
        raw: Vec<u8>,
        folder: Option<&str>,
    ) {
        use domain::provider::{JmapKey, OpaqueId, ProviderKey};
        let acct = Self::account(org, account);
        let key = ProviderKey::Jmap(JmapKey {
            account: acct.account(),
            email_id: OpaqueId::new(email_id).expect("email id"),
        });
        self.provider.deliver(
            &acct,
            provider_core::RemoteMessage {
                key,
                thread: None,
                locations: folder
                    .map(|f| f.parse().expect("folder id"))
                    .into_iter()
                    .collect(),
                flags: domain::mail::MessageFlags::default(),
                received_at: domain::mail::Timestamp(0),
                size: raw.len() as u64,
                headers: provider_core::ThreadHeaders::default(),
            },
            raw,
        );
    }

    /// Replaces the provider copy stored under `key` (`provider_drafts.provider_key` text) with `raw`: a change made
    /// at the provider, outside ToWhom (P14.03).
    pub fn replace_raw(&self, org: &str, account: &str, key: &str, raw: Vec<u8>) {
        let acct = Self::account(org, account);
        let key = provider_sync::key::parse_key(acct.account(), key).expect("provider key");
        self.provider.deliver(
            &acct,
            provider_core::RemoteMessage {
                key,
                thread: None,
                locations: Vec::new(),
                flags: domain::mail::MessageFlags {
                    seen: true,
                    draft: true,
                    ..domain::mail::MessageFlags::default()
                },
                received_at: domain::mail::Timestamp(0),
                size: raw.len() as u64,
                headers: provider_core::ThreadHeaders::default(),
            },
            raw,
        );
    }

    /// The next fetch of `account` fails with a transient provider error.
    pub fn fail_next_fetch(&self, org: &str, account: &str) {
        use provider_core::fake::{Op, ScriptedFailure};
        self.provider.script(
            &Self::account(org, account),
            Op::Fetch,
            ScriptedFailure::new(domain::error::ProviderErrorKind::Transient),
        );
    }

    /// The next bulk header read of `account` fails with a transient provider error (P20.08).
    pub fn fail_next_headers(&self, org: &str, account: &str) {
        self.fail_next(org, account, provider_core::fake::Op::FetchHeaders);
    }

    /// The next fetch of one message of `account` fails with `kind` (P21.18).
    pub fn refuse_next_fetch(
        &self,
        org: &str,
        account: &str,
        kind: domain::error::ProviderErrorKind,
    ) {
        use provider_core::fake::{Op, ScriptedFailure};
        let account = Self::account(org, account);
        self.provider
            .script(&account, Op::Fetch, ScriptedFailure::new(kind));
    }

    /// The next fetch of one message of `account` loses its connection; `code` is the adapter's code (P20.31).
    pub fn lose_next_fetch(&self, org: &str, account: &str, code: &'static str) {
        use provider_core::fake::{Op, ScriptedFailure};
        self.provider.script(
            &Self::account(org, account),
            Op::Fetch,
            ScriptedFailure::connection_lost(code),
        );
    }

    /// The next bulk header read of `account` fails with `kind` (P21.18).
    pub fn refuse_next_headers(
        &self,
        org: &str,
        account: &str,
        kind: domain::error::ProviderErrorKind,
    ) {
        use provider_core::fake::{Op, ScriptedFailure};
        let account = Self::account(org, account);
        self.provider
            .script(&account, Op::FetchHeaders, ScriptedFailure::new(kind));
    }

    /// How often `account` was asked for one message, and for the headers of many (P20.08).
    pub fn reads(&self, org: &str, account: &str) -> (u64, u64) {
        use provider_core::fake::Op;
        let account = Self::account(org, account);
        (
            self.provider.calls(&account, Op::Fetch),
            self.provider.calls(&account, Op::FetchHeaders),
        )
    }

    /// The stream configuration over this provider with [`stream_keyring`] and `limits`.
    pub fn streams(
        &self,
        limits: provider_sync::stream::StreamLimits,
    ) -> crate::streams::StreamsConfig {
        crate::streams::StreamsConfig {
            keyring: stream_keyring(),
            limits,
            source: Box::new(crate::streams::AdapterStreams::new(self.provider.clone())),
        }
    }

    /// The draft and send configuration over this provider (P8.16): the send engine on the PostgreSQL send store
    /// of `pool` (the application pool) with the default engine settings.
    pub fn drafts(&self, pool: PgPool) -> crate::drafts::DraftsConfig {
        crate::drafts::DraftsConfig {
            port: Box::new(crate::drafts::EngineDrafts::new(
                self.provider.clone(),
                provider_sync::pg::PgSendStore::new(pool),
                provider_sync::send::SendConfig::default(),
            )),
            turns: Default::default(),
        }
    }

    /// Drafts held in the Drafts folder of `account` of `org`.
    pub fn draft_count(&self, org: &str, account: &str) -> usize {
        self.provider.draft_count(&Self::account(org, account))
    }

    /// Messages in the Trash folder of `account` of `org` (P21.05).
    pub fn trash_count(&self, org: &str, account: &str) -> usize {
        self.provider.trash_count(&Self::account(org, account))
    }

    /// P12.21: `account` of `org` offers these sender identities `(email, name)` (JMAP `Identity/get`).
    pub fn set_identities(&self, org: &str, account: &str, identities: &[(&str, &str)]) {
        self.provider.set_identities(
            &Self::account(org, account),
            identities
                .iter()
                .map(|(email, name)| provider_core::SenderIdentity {
                    email: (*email).to_owned(),
                    name: (*name).to_owned(),
                })
                .collect(),
        );
    }

    /// P12.21: the submission server of `account` refuses `sender` as envelope sender.
    pub fn refuse_sender(&self, org: &str, account: &str, sender: &str) {
        self.provider
            .refuse_sender(&Self::account(org, account), sender);
    }

    /// P12.21: the alias test messages the provider accepted for `account`, in order.
    pub fn sender_checks(&self, org: &str, account: &str) -> Vec<Vec<u8>> {
        self.provider.sender_checks(&Self::account(org, account))
    }

    /// P12.21: the next `Identity/get` of `account` fails with a transient provider error.
    pub fn fail_next_identities(&self, org: &str, account: &str) {
        self.fail_next(org, account, provider_core::fake::Op::SenderIdentities);
    }

    /// P12.21: the next alias test submission of `account` fails with a transient provider error.
    pub fn fail_next_sender_check(&self, org: &str, account: &str) {
        self.fail_next(org, account, provider_core::fake::Op::SenderCheck);
    }

    fn fail_next(&self, org: &str, account: &str, op: provider_core::fake::Op) {
        use provider_core::fake::ScriptedFailure;
        self.provider.script(
            &Self::account(org, account),
            op,
            ScriptedFailure::new(domain::error::ProviderErrorKind::Transient),
        );
    }

    /// The next draft save of `account` fails with a transient provider error.
    pub fn fail_next_save(&self, org: &str, account: &str) {
        use provider_core::fake::{Op, ScriptedFailure};
        self.provider.script(
            &Self::account(org, account),
            Op::SaveDraft,
            ScriptedFailure::new(domain::error::ProviderErrorKind::Transient),
        );
    }

    /// The provider refuses the next draft save of `account` for its size (P21.06).
    pub fn refuse_next_save_for_its_size(&self, org: &str, account: &str) {
        use provider_core::fake::{Op, ScriptedFailure};
        self.provider.script(
            &Self::account(org, account),
            Op::SaveDraft,
            ScriptedFailure::new(domain::error::ProviderErrorKind::MessageTooLarge),
        );
    }

    /// The next mail action of `account` fails with a transient provider error (P21.05).
    pub fn fail_next_apply(&self, org: &str, account: &str) {
        self.fail_next(org, account, provider_core::fake::Op::Apply);
    }

    /// The next mail action of `account` fails with `kind` (P21.13).
    pub fn refuse_next_apply(
        &self,
        org: &str,
        account: &str,
        kind: domain::error::ProviderErrorKind,
    ) {
        use provider_core::fake::{Op, ScriptedFailure};
        self.provider.script(
            &Self::account(org, account),
            Op::Apply,
            ScriptedFailure::new(kind),
        );
    }

    /// Another mail program moves the copy stored under `key` to Trash (P21.05).
    pub async fn move_to_trash(&self, org: &str, account: &str, key: &str) {
        use provider_core::{ProviderAction, ProviderAdapter as _, ProviderCommand, ProviderRef};
        let acct = Self::account(org, account);
        let key = provider_sync::key::parse_key(acct.account(), key).expect("provider key");
        let command = ProviderCommand::new(
            domain::id::OperationId::from_uuid(crate::new_id().expect("id")),
            ProviderRef::new(acct, key),
            ProviderAction::Trash,
        );
        self.provider.apply(&command).await.expect("moved");
    }

    /// The raw provider copy of the message stored under `key` (`provider_drafts.provider_key` text).
    pub async fn raw(&self, org: &str, account: &str, key: &str) -> Option<Vec<u8>> {
        use provider_core::ProviderAdapter as _;
        let acct = Self::account(org, account);
        let key = provider_sync::key::parse_key(acct.account(), key)?;
        self.provider
            .fetch_message(
                &provider_core::ProviderRef::new(acct, key),
                provider_core::FetchFields::Full,
            )
            .await
            .ok()
            .map(|m| m.raw().to_vec())
    }

    /// The search configuration over this provider (P8.21) with `limits`.
    pub fn search(&self, limits: crate::search::SearchLimits) -> crate::search::SearchConfig {
        crate::search::SearchConfig {
            source: Box::new(crate::search::AdapterSearch::new(self.provider.clone())),
            limits,
        }
    }

    /// [`FakeMail::search`] over a source that answers only the first page of every search and never reports a next
    /// page: an adapter that fills its page from the first folders it searches (P8.30). A search whose provider
    /// query is not scoped to the request's folder loses that folder's matches behind the page.
    pub fn search_first_page_only(
        &self,
        limits: crate::search::SearchLimits,
    ) -> crate::search::SearchConfig {
        crate::search::SearchConfig {
            source: Box::new(FirstPageOnly(crate::search::AdapterSearch::new(
                self.provider.clone(),
            ))),
            limits,
        }
    }

    /// The next search of `account` fails with a transient provider error.
    pub fn fail_next_search(&self, org: &str, account: &str) {
        use provider_core::fake::{Op, ScriptedFailure};
        self.provider.script(
            &Self::account(org, account),
            Op::Search,
            ScriptedFailure::new(domain::error::ProviderErrorKind::Transient),
        );
    }

    /// [`FakeMail::streams`] with grants that live `ttl_ms`.
    pub fn streams_with_ttl_ms(
        &self,
        limits: provider_sync::stream::StreamLimits,
        ttl_ms: i64,
    ) -> crate::streams::StreamsConfig {
        crate::streams::StreamsConfig {
            keyring: stream_keyring().with_ttl_ms(ttl_ms),
            ..self.streams(limits)
        }
    }
}

/// The webhook root key of [`loopback_webhooks`] and [`official_webhooks`] (P14.05).
pub const WEBHOOK_ROOT: [u8; 32] = [0x5a; 32];

/// Webhook delivery for tests (P14.05): the production guarded transport on a self-hosted policy whose operator
/// listed only `127.0.0.0/8`, plain `http` allowed, a 5 s deadline — so a local receiver is reachable while
/// metadata and every other private range stay refused.
pub fn loopback_webhooks() -> crate::webhooks::WebhookConfig {
    let policy = egress::EgressPolicy::from_operator_config(
        egress::Deployment::SelfHosted,
        &["127.0.0.0/8"],
    )
    .expect("policy");
    crate::webhooks::WebhookConfig {
        keyring: events::webhooks::WebhookKeyring::new(WEBHOOK_ROOT),
        transport: Box::new(
            crate::webhook_http::GuardedWebhookTransport::with_guard(egress::EgressGuard::new(
                policy,
            ))
            .allow_http()
            .with_timeout(std::time::Duration::from_secs(5)),
        ),
        allow_http: true,
    }
}

/// Webhook delivery as on the official cloud (P14.05): public addresses only, `https` only.
pub fn official_webhooks() -> crate::webhooks::WebhookConfig {
    crate::webhooks::WebhookConfig {
        keyring: events::webhooks::WebhookKeyring::new(WEBHOOK_ROOT),
        transport: Box::new(
            crate::webhook_http::GuardedWebhookTransport::with_guard(egress::EgressGuard::new(
                egress::EgressPolicy::official_cloud(),
            ))
            .with_timeout(std::time::Duration::from_secs(5)),
        ),
        allow_http: false,
    }
}

/// A minimal local webhook receiver (P14.05): answers the validation challenge with `{"challenge": …}` and every
/// other POST with `200`. Returns its base URL (`http://127.0.0.1:<port>`); runs until the runtime ends.
pub async fn webhook_echo_receiver() -> String {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let base = format!("http://{}", listener.local_addr().expect("addr"));
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                // Read the head, then Content-Length bytes of body.
                let body = loop {
                    let Ok(n) = socket.read(&mut chunk).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&chunk[..n]);
                    let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
                    let len = head
                        .lines()
                        .find_map(|l| l.strip_prefix("content-length:"))
                        .and_then(|v| v.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if buf.len() >= end + 4 + len {
                        break buf[end + 4..end + 4 + len].to_vec();
                    }
                };
                let v: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                let answer = match v["challenge"].as_str() {
                    Some(c) if v["type"] == "webhook.challenge" => {
                        serde_json::json!({ "challenge": c }).to_string()
                    }
                    _ => String::new(),
                };
                let reply = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
                    answer.len()
                );
                let _ = socket.write_all(reply.as_bytes()).await;
            });
        }
    });
    base
}

/// The scripted SSRF check of [`ApiFixture::with_byok`].
struct ScriptedUrlGuard;

impl crate::byok::ByokUrlGuard for ScriptedUrlGuard {
    fn check<'a>(&'a self, url: &'a str) -> crate::byok::UrlFuture<'a> {
        Box::pin(async move {
            if url.starts_with("https://internal.") {
                Err(egress::EgressError::Denied(egress::AddressClass::Private))
            } else {
                Ok(url.to_owned())
            }
        })
    }
}

/// The attachment parts of a provider draft copy `raw` as the reader numbers them: (part ID, sanitized file name,
/// declared type, decoded bytes). For the P12.19 acceptance test, which may not reach the MIME crate itself (I-11).
pub fn draft_attachments(raw: &[u8]) -> Vec<(String, String, String, Vec<u8>)> {
    let limits = mime::Limits::default();
    let parsed = mime::parse(raw, &limits).expect("parse");
    parsed
        .attachments
        .iter()
        .map(|a| {
            let c = mime::part_content(raw, &a.part_id, &limits, u64::MAX).expect("part");
            (
                a.part_id.clone(),
                a.filename.clone().unwrap_or_default(),
                a.mime_type.clone(),
                c.bytes,
            )
        })
        .collect()
}

/// The body parts of a provider draft copy `raw` as (`plain` or `html`, canonical text) (P12.20 test helper).
pub fn draft_bodies(raw: &[u8]) -> Vec<(&'static str, String)> {
    let parsed = mime::parse(raw, &mime::Limits::default()).expect("parse");
    parsed
        .body
        .iter()
        .map(|p| {
            let kind = if p.kind == mime::TextKind::Html {
                "html"
            } else {
                "plain"
            };
            (kind, p.text.clone())
        })
        .collect()
}

/// The inline images of a provider draft copy `raw` as (Content-ID, shown inline, decoded bytes) (P12.20 test
/// helper).
pub fn draft_inline_images(raw: &[u8]) -> Vec<(String, bool, Vec<u8>)> {
    let limits = mime::Limits::default();
    let parsed = mime::parse(raw, &limits).expect("parse");
    parsed
        .attachments
        .iter()
        .filter_map(|a| {
            let cid = a.content_id.clone()?;
            let c = mime::part_content(raw, &a.part_id, &limits, u64::MAX).expect("part");
            Some((cid, a.disposition == mime::Disposition::Inline, c.bytes))
        })
        .collect()
}

/// The canonical text of every body part of a provider draft copy `raw`, joined with `|` (P12.19 test helper).
pub fn draft_text(raw: &[u8]) -> String {
    let parsed = mime::parse(raw, &mime::Limits::default()).expect("parse");
    parsed
        .body
        .iter()
        .map(|p| p.text.clone())
        .collect::<Vec<_>>()
        .join("|")
}
