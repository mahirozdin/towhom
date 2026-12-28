// SPDX-License-Identifier: AGPL-3.0-only
//! Migration test harness (P5.02; docs/quality/testing.md#database-tests). Test-only (feature `harness`).
//!
//! [`check_migrations`] runs three proofs against throwaway databases on a [`TestServer`] and returns every
//! failure as a readable line (empty = pass):
//!
//! * **fresh** — all migrations on an empty database; the result must satisfy the row conventions
//!   ([`convention_violations`]);
//! * **upgrade** — one version at a time, running that version's seed SQL after it ([`Seeds`]); every table
//!   must hold seeded rows, no later migration may lose rows, and the end schema must equal the fresh one;
//! * **down** — every migration has a down migration; undoing one version at a time must restore exactly the
//!   schema of the previous version (down to an empty schema), and re-applying must give the fresh schema again.
//!
//! Schemas are compared through [`snapshot`]: a sorted, textual catalog dump of the `public` schema (relations,
//! columns, constraints, indexes, functions, triggers, RLS policies, types, sequences, views, extensions, and the
//! table/schema privileges of non-owner roles).

use std::collections::BTreeMap;
use std::fmt;
use std::path::Path;
use std::process::Command;
use std::str::FromStr;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use sqlx::migrate::Migrator;
use sqlx::postgres::{PgConnectOptions, PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, Row};

/// Table SQLx keeps its migration bookkeeping in; never part of a snapshot or a lint.
const BOOKKEEPING: &str = "_sqlx_migrations";

/// Environment variable naming an existing server for the database tests (`postgres://…`, a role allowed to
/// `CREATE DATABASE`). Unset → [`TestServer::start`] runs a throwaway `postgres:18.6` container.
pub const TEST_DATABASE_URL_ENV: &str = "TOWHOM_TEST_DATABASE_URL";

/// Image of the throwaway server: the same pin as the development stack (`infra/dev/compose.yaml`).
pub const TEST_IMAGE: &str = "postgres:18.6";

/// Settings of the throwaway server: its data directory is deleted with the container and never outlives a host crash,
/// so nothing waits for the disk. Every other setting, `synchronous_commit` too, stays at its default: what a client can
/// observe is the same. With them a workspace run wrote about 33 GB and spent most of its time in `fsync`.
const THROWAWAY_SETTINGS: &[&str] = &["-c", "fsync=off", "-c", "full_page_writes=off"];

/// A harness setup error (no server, a query that could not run). Distinct from a failed proof, which is a line
/// in the result of [`check_migrations`].
#[derive(Debug)]
pub struct HarnessError(pub String);

impl fmt::Display for HarnessError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for HarnessError {}

impl From<sqlx::Error> for HarnessError {
    fn from(e: sqlx::Error) -> Self {
        HarnessError(format!("database: {e}"))
    }
}

/// `initdb` of the throwaway server does not sync either.
const THROWAWAY_INITDB: &[&str] = &["-e", "POSTGRES_INITDB_ARGS=--no-sync"];

/// Connection slots of a server the tests of one process share: each test holds up to about 20, and libtest runs as many
/// tests at once as the host has cores.
const SHARED_CONNECTIONS: &[&str] = &["-c", "max_connections=1000"];

/// A throwaway container, removed when its last handle goes.
struct Container(String);

impl Drop for Container {
    fn drop(&mut self) {
        // `-v`: the image's anonymous data volume goes with the container (otherwise every run leaks one).
        let _ = Command::new("docker")
            .args(["rm", "-f", "-v", &self.0])
            .output();
    }
}

/// A PostgreSQL server that hands out uniquely named databases. Its container is removed with the last handle on it.
pub struct TestServer {
    admin: PgConnectOptions,
    /// `postgres://…` URL of the admin connection (for child processes such as the backup CLI, P16.02).
    admin_url: String,
    container: Option<Arc<Container>>,
    /// The migrated database [`TestServer::migrated_db`] copies; only [`TestServer::shared`] makes one.
    template: Option<String>,
}

/// What [`TestServer::shared`] remembers: the server without its container, which only the handles own.
struct Shared {
    server: TestServer,
    /// None for the caller's own server ([`TEST_DATABASE_URL_ENV`]).
    container: Option<Weak<Container>>,
}

impl TestServer {
    /// Uses [`TEST_DATABASE_URL_ENV`] when set, otherwise starts a loopback-only `postgres:18.6` container
    /// (`docker run --rm`, label `t3.project=towhom`) that does not sync to disk. No server reachable → error, never a
    /// silent pass.
    pub async fn start() -> Result<Self, HarnessError> {
        Self::start_container(THROWAWAY_INITDB, THROWAWAY_SETTINGS).await
    }

    /// The one server of this test process, as [`TestServer::start`] makes it, with a migrated template: a test that needs
    /// a migrated database of its own does not also need a server of its own. The first caller starts it, the last handle
    /// removes it. For tests that look only at their own database: roles, settings and `pg_stat_activity` belong to the
    /// whole server.
    pub async fn shared() -> Result<Self, HarnessError> {
        static SHARED: tokio::sync::Mutex<Option<Shared>> = tokio::sync::Mutex::const_new(None);
        let mut shared = SHARED.lock().await;
        if let Some(s) = shared.as_ref() {
            match s.container.as_ref().map(Weak::upgrade) {
                None => return Ok(s.server.attach()),
                Some(Some(container)) => {
                    let mut server = s.server.attach();
                    server.container = Some(container);
                    return Ok(server);
                }
                Some(None) => {} // its last handle is gone, and the container with it
            }
        }
        let settings = [THROWAWAY_SETTINGS, SHARED_CONNECTIONS].concat();
        let mut server = Self::start_container(THROWAWAY_INITDB, &settings).await?;
        // Under the lock, so the roles, which belong to the whole server, are created once.
        let db = server.migrated_db().await?;
        server.template = db.connect_options().get_database().map(str::to_owned);
        db.close().await; // a database with a session cannot be copied
        *shared = Some(Shared {
            server: server.attach(),
            container: server.container.as_ref().map(Arc::downgrade),
        });
        Ok(server)
    }

    /// As [`TestServer::start`], with the image's own settings (`fsync` on): for the suites that measure times
    /// (`tests/load`, `tests/chaos`), whose numbers must include what a commit costs in production.
    pub async fn start_durable() -> Result<Self, HarnessError> {
        Self::start_container(&[], &[]).await
    }

    async fn start_container(
        docker_args: &[&str],
        settings: &[&str],
    ) -> Result<Self, HarnessError> {
        if let Ok(url) = std::env::var(TEST_DATABASE_URL_ENV) {
            let admin = PgConnectOptions::from_str(&url)
                .map_err(|e| HarnessError(format!("{TEST_DATABASE_URL_ENV}: {e}")))?;
            let server = TestServer {
                admin,
                admin_url: url,
                container: None,
                template: None,
            };
            server.wait_ready(Duration::from_secs(10)).await?;
            return Ok(server);
        }
        let password = random_hex(16)?;
        let out = Command::new("docker")
            .args([
                "run",
                "--rm",
                "-d",
                "--label",
                "t3.project=towhom",
                "--label",
                "towhom.purpose=db-tests",
            ])
            .args(["-e", "POSTGRES_USER=towhom_test", "-e"])
            .arg(format!("POSTGRES_PASSWORD={password}"))
            .args(docker_args)
            .args(["-p", "127.0.0.1::5432", TEST_IMAGE])
            .args(settings)
            .output()
            .map_err(|e| {
                HarnessError(format!(
                    "no test database: {TEST_DATABASE_URL_ENV} is unset and docker cannot run ({e})"
                ))
            })?;
        if !out.status.success() {
            return Err(HarnessError(format!(
                "docker run {TEST_IMAGE} failed: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )));
        }
        let id = String::from_utf8_lossy(&out.stdout).trim().to_owned();
        // From here on `Drop` removes the container, also when a later step fails.
        let mut server = TestServer {
            admin: PgConnectOptions::new(),
            admin_url: String::new(),
            container: Some(Arc::new(Container(id.clone()))),
            template: None,
        };
        let port = Command::new("docker")
            .args(["port", &id, "5432/tcp"])
            .output()
            .map_err(|e| HarnessError(format!("docker port: {e}")))?;
        let mapped = String::from_utf8_lossy(&port.stdout);
        let port: u16 = mapped
            .lines()
            .find_map(|l| l.strip_prefix("127.0.0.1:"))
            .and_then(|p| p.trim().parse().ok())
            .ok_or_else(|| {
                HarnessError(format!("docker port gave no loopback port: {mapped:?}"))
            })?;
        server.admin = PgConnectOptions::new()
            .host("127.0.0.1")
            .port(port)
            .username("towhom_test")
            .password(&password)
            .database("postgres");
        server.admin_url = format!("postgres://towhom_test:{password}@127.0.0.1:{port}/postgres");
        server.wait_ready(Duration::from_secs(90)).await?;
        Ok(server)
    }

    async fn wait_ready(&self, limit: Duration) -> Result<(), HarnessError> {
        let start = Instant::now();
        loop {
            // The image restarts the server once after initdb; a query on a fresh connection is the real signal.
            let attempt = async {
                let pool = PgPoolOptions::new()
                    .max_connections(1)
                    .connect_with(self.admin.clone())
                    .await?;
                sqlx::query("SELECT 1").execute(&pool).await?;
                pool.close().await;
                Ok::<_, sqlx::Error>(())
            };
            match attempt.await {
                Ok(()) => return Ok(()),
                Err(e) if start.elapsed() > limit => {
                    return Err(HarnessError(format!(
                        "test database not ready after {limit:?}: {e}"
                    )));
                }
                Err(_) => tokio::time::sleep(Duration::from_millis(300)).await,
            }
        }
    }

    /// Another handle on the same server that does not own its container (dropping it removes nothing): what a
    /// second fixture in the same test process gets when [`TEST_DATABASE_URL_ENV`] names one shared server.
    pub fn attach(&self) -> TestServer {
        TestServer {
            admin: self.admin.clone(),
            admin_url: self.admin_url.clone(),
            container: None,
            template: self.template.clone(),
        }
    }

    /// `postgres://…` URL of `db`'s database on this server, as the admin role (P16.02: handed to a child process
    /// in an environment variable, never on a command line).
    pub fn database_url(&self, db: &PgPool) -> String {
        let name = db
            .connect_options()
            .get_database()
            .unwrap_or("postgres")
            .to_owned();
        let (base, query) = match self.admin_url.split_once('?') {
            Some((b, q)) => (b, Some(q)),
            None => (self.admin_url.as_str(), None),
        };
        let authority_end = base.find("://").map_or(0, |i| i + 3);
        let root = match base[authority_end..].find('/') {
            Some(i) => &base[..authority_end + i],
            None => base,
        };
        match query {
            Some(q) => format!("{root}/{name}?{q}"),
            None => format!("{root}/{name}"),
        }
    }

    /// A new database at the latest migration holding the upgrade seed rows of every version (each seed runs
    /// right after its migration, as in the upgrade proof of [`check_migrations`]): a row in every table.
    pub async fn seeded_db(
        &self,
        migrator: &Migrator,
        seeds: &Seeds,
    ) -> Result<PgPool, HarnessError> {
        let db = self.fresh_db().await?;
        for m in migrator
            .iter()
            .filter(|m| m.migration_type.is_up_migration())
        {
            migrator
                .run_to(m.version, &db)
                .await
                .map_err(|e| HarnessError(format!("migration {}: {e}", m.version)))?;
            if let Some(sql) = seeds.0.get(&m.version) {
                db.execute(AssertSqlSafe(sql.clone()))
                    .await
                    .map_err(|e| HarnessError(format!("seed {}: {e}", m.version)))?;
            }
        }
        Ok(db)
    }

    /// Creates a new empty database and returns a pool to it.
    pub async fn fresh_db(&self) -> Result<PgPool, HarnessError> {
        self.create_db(None).await
    }

    /// Creates a new database at the latest migration and returns a pool to it: a copy of the migrated template on a
    /// [`TestServer::shared`] server, else an empty database that is migrated here.
    pub async fn migrated_db(&self) -> Result<PgPool, HarnessError> {
        if let Some(template) = &self.template {
            return self.create_db(Some(template)).await;
        }
        let db = self.fresh_db().await?;
        crate::migrate(&db)
            .await
            .map_err(|e| HarnessError(format!("migrate: {e}")))?;
        Ok(db)
    }

    async fn create_db(&self, template: Option<&str>) -> Result<PgPool, HarnessError> {
        // One counter for the whole process, not per handle: every fixture of a test binary may point at the same
        // shared server (`TOWHOM_TEST_DATABASE_URL`), and two handles each counting from zero would both create
        // `towhom_t<pid>_0`.
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let n = NEXT.fetch_add(1, Ordering::Relaxed);
        let name = format!("towhom_t{}_{n}", std::process::id());
        let copy = template.map_or(String::new(), |t| format!(" TEMPLATE \"{t}\""));
        let admin = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(self.admin.clone())
            .await?;
        admin
            .execute(AssertSqlSafe(format!("CREATE DATABASE \"{name}\"{copy}")))
            .await?;
        admin.close().await;
        Ok(PgPoolOptions::new()
            .max_connections(4)
            .connect_with(self.admin.clone().database(&name))
            .await?)
    }
}

/// A pool on `db`'s database that logs in as a fresh `LOGIN` role (unique name, random password) which is a member
/// of `member_of` only — how a production API or worker process connects. Roles are cluster-wide; the name carries
/// the database name so parallel tests never collide.
pub async fn login_pool(db: &PgPool, member_of: &str) -> Result<PgPool, HarnessError> {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let opts = db.connect_options();
    let database = opts.get_database().unwrap_or("postgres").to_owned();
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let role = format!("{database}_login_{n}");
    let password = random_hex(16)?;
    db.execute(AssertSqlSafe(format!(
        "CREATE ROLE \"{role}\" LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD '{password}' IN ROLE {member_of}"
    )))
    .await?;
    Ok(PgPoolOptions::new()
        .max_connections(2)
        .connect_with((*opts).clone().username(&role).password(&password))
        .await?)
}

fn random_hex(bytes: usize) -> Result<String, HarnessError> {
    use std::io::Read;
    let mut buf = vec![0u8; bytes];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut buf))
        .map_err(|e| HarnessError(format!("/dev/urandom: {e}")))?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}

/// Seed SQL per migration version, run during the upgrade proof right after that version is applied. It only
/// inserts synthetic rows (never schema changes); every table must receive rows from some seed.
#[derive(Debug, Default, Clone)]
pub struct Seeds(pub BTreeMap<i64, String>);

impl Seeds {
    /// Reads `<version>_<name>.sql` files from `dir` (a missing directory means no seeds).
    pub fn from_dir(dir: &Path) -> Result<Self, HarnessError> {
        let mut seeds = BTreeMap::new();
        let entries = match std::fs::read_dir(dir) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Seeds(seeds)),
            Err(e) => return Err(HarnessError(format!("{}: {e}", dir.display()))),
        };
        for entry in entries {
            let path = entry.map_err(|e| HarnessError(e.to_string()))?.path();
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_owned();
            if !name.ends_with(".sql") {
                continue;
            }
            let version: i64 = name
                .split('_')
                .next()
                .and_then(|v| v.parse().ok())
                .ok_or_else(|| {
                    HarnessError(format!("seed {name}: name must start with <version>_"))
                })?;
            let sql =
                std::fs::read_to_string(&path).map_err(|e| HarnessError(format!("{name}: {e}")))?;
            if seeds.insert(version, sql).is_some() {
                return Err(HarnessError(format!("two seeds for version {version}")));
            }
        }
        Ok(Seeds(seeds))
    }
}

/// Sorted textual dump of the `public` schema (SQLx bookkeeping excluded). Equal snapshots = equal schemas.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot(pub Vec<String>);

impl Snapshot {
    /// Lines only in `self` (`- …`) and only in `other` (`+ …`).
    pub fn diff(&self, other: &Snapshot) -> Vec<String> {
        let mut out: Vec<String> = self
            .0
            .iter()
            .filter(|l| !other.0.contains(l))
            .map(|l| format!("- {l}"))
            .collect();
        out.extend(
            other
                .0
                .iter()
                .filter(|l| !self.0.contains(l))
                .map(|l| format!("+ {l}")),
        );
        out
    }
}

const SNAPSHOT_QUERIES: &[&str] = &[
    // relations (tables, partitioned tables, views, materialized views, sequences) with RLS flags
    "SELECT format('relation %s kind=%s rls=%s force_rls=%s', c.relname, c.relkind, c.relrowsecurity,
            c.relforcerowsecurity)
       FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','S')
        AND c.relname <> '_sqlx_migrations'",
    "SELECT format('column %s.%s %s not_null=%s default=%s', c.relname, a.attname,
            format_type(a.atttypid, a.atttypmod), a.attnotnull, coalesce(pg_get_expr(d.adbin, d.adrelid), '-'))
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m')
        AND c.relname <> '_sqlx_migrations' AND a.attnum > 0 AND NOT a.attisdropped",
    "SELECT format('constraint %s %s %s', conrelid::regclass, conname, pg_get_constraintdef(oid))
       FROM pg_constraint
      WHERE connamespace = 'public'::regnamespace AND conrelid <> 0
        AND conrelid::regclass::text <> '_sqlx_migrations'",
    "SELECT format('index %s', indexdef) FROM pg_indexes
      WHERE schemaname = 'public' AND tablename <> '_sqlx_migrations'",
    "SELECT format('function %s %s', p.oid::regprocedure, md5(pg_get_functiondef(p.oid)))
       FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind IN ('f','p')",
    "SELECT format('trigger %s', pg_get_triggerdef(t.oid))
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal",
    "SELECT format('policy %s.%s %s %s %s using=%s check=%s', tablename, policyname, permissive, cmd, roles,
            coalesce(qual, '-'), coalesce(with_check, '-'))
       FROM pg_policies WHERE schemaname = 'public'",
    "SELECT format('type %s %s %s', t.typname, t.typtype,
            coalesce((SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_enum e
                       WHERE e.enumtypid = t.oid), ''))
       FROM pg_type t
      WHERE t.typnamespace = 'public'::regnamespace AND t.typtype IN ('e','d','c')
        AND (t.typtype <> 'c' OR (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c')",
    "SELECT format('view %s %s', viewname, md5(definition)) FROM pg_views WHERE schemaname = 'public'",
    "SELECT format('extension %s %s', extname, extversion) FROM pg_extension WHERE extname <> 'plpgsql'",
    // table and schema privileges of roles other than the owner (role separation, I-10)
    "SELECT format('grant %s %s %s', c.relname,
            CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, a.privilege_type)
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p','v','m','S')
        AND c.relname <> '_sqlx_migrations' AND a.grantee <> c.relowner",
    "SELECT format('schema grant %s %s',
            CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END, a.privilege_type)
       FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
      WHERE n.nspname = 'public' AND a.grantee <> n.nspowner",
];

/// Takes a [`Snapshot`] of the database behind `pool`.
pub async fn snapshot(pool: &PgPool) -> Result<Snapshot, HarnessError> {
    let mut lines = Vec::new();
    for q in SNAPSHOT_QUERIES {
        for row in sqlx::query(*q).fetch_all(pool).await? {
            lines.push(row.try_get::<String, _>(0)?);
        }
    }
    lines.sort();
    Ok(Snapshot(lines))
}

/// Row-convention lint over the `public` schema (docs/architecture/data-model.md#row-conventions):
/// `id` is `uuid`; `organization_id` is `uuid NOT NULL`; no `timestamp without time zone`, and every `*_at`
/// column is `timestamptz`; `revision` is `bigint NOT NULL`; a `deleted_at` table has `revision`; a `revision`
/// table carries the `towhom_row_conventions` trigger with flags matching its `updated_at` / `deleted_at`; a table
/// with `organization_id` has forced row-level security and tenant-inclusive foreign keys (`tenant_violations`);
/// `*_enc` / `*_hash` columns are `bytea`; the vault table is reachable only by the vault role (`role_violations`);
/// an append-only table carries the `towhom_append_only` trigger and the application role cannot change or remove
/// its rows (`append_only_violations`).
pub async fn convention_violations(pool: &PgPool) -> Result<Vec<String>, HarnessError> {
    let rows = sqlx::query(
        "SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
            AND c.relname <> $1 AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY c.relname, a.attnum",
    )
    .bind(BOOKKEEPING)
    .fetch_all(pool)
    .await?;
    let mut tables: BTreeMap<String, BTreeMap<String, (String, bool)>> = BTreeMap::new();
    let mut out = Vec::new();
    for row in rows {
        let (table, col, ty, not_null): (String, String, String, bool) = (
            row.try_get(0)?,
            row.try_get(1)?,
            row.try_get(2)?,
            row.try_get(3)?,
        );
        let at = format!("{table}.{col}");
        if ty.starts_with("timestamp") && ty.contains("without time zone") {
            out.push(format!("{at} is {ty}: timestamps are UTC timestamptz"));
        } else if col.ends_with("_at") && ty != "timestamp with time zone" {
            out.push(format!("{at} is {ty}: a *_at column is timestamptz"));
        }
        if (col.ends_with("_enc") || col.ends_with("_hash")) && ty != "bytea" {
            out.push(format!(
                "{at} is {ty}: field-encrypted (*_enc) and keyed-hash (*_hash) columns are bytea (I-10, I-15)"
            ));
        }
        match col.as_str() {
            "id" if ty != "uuid" => out.push(format!("{at} is {ty}: IDs are uuid (UUIDv7)")),
            "organization_id" if ty != "uuid" || !not_null => out.push(format!(
                "{at} is {ty} (not_null={not_null}): tenant key is uuid NOT NULL (I-09)"
            )),
            "revision" if ty != "bigint" || !not_null => out.push(format!(
                "{at} is {ty} (not_null={not_null}): revision is bigint NOT NULL"
            )),
            _ => {}
        }
        tables.entry(table).or_default().insert(col, (ty, not_null));
    }
    let triggers = sqlx::query(
        "SELECT c.relname, pg_get_triggerdef(t.oid)
           FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
          WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal
            AND t.tgname = 'towhom_row_conventions'",
    )
    .fetch_all(pool)
    .await?;
    let mut trig: BTreeMap<String, String> = BTreeMap::new();
    for row in triggers {
        trig.insert(row.try_get(0)?, row.try_get(1)?);
    }
    for (table, cols) in &tables {
        let flag = |c: &str| if cols.contains_key(c) { 't' } else { 'f' };
        if cols.contains_key("deleted_at") && !cols.contains_key("revision") {
            out.push(format!(
                "{table} has deleted_at but no revision: tombstones follow the row conventions"
            ));
        }
        if !cols.contains_key("revision") {
            continue;
        }
        let want = format!(
            "BEFORE UPDATE ON public.{table} FOR EACH ROW EXECUTE FUNCTION towhom_row_conventions('{}', '{}')",
            flag("updated_at"),
            flag("deleted_at")
        );
        match trig.get(table) {
            None => out.push(format!(
                "{table} has revision but no towhom_row_conventions trigger: SELECT towhom_attach_row_conventions('{table}')"
            )),
            Some(def) if !def.contains(&want) => out.push(format!(
                "{table}: towhom_row_conventions flags are stale ({def}); re-run towhom_attach_row_conventions('{table}')"
            )),
            Some(_) => {}
        }
    }
    out.extend(tenant_violations(pool).await?);
    out.extend(role_violations(pool).await?);
    out.extend(append_only_violations(pool).await?);
    Ok(out)
}

/// Append-only lint (docs/architecture/data-model.md#remaining-schema): every existing table of
/// [`crate::APPEND_ONLY_TABLES`] has the `towhom_append_only` BEFORE UPDATE trigger, and [`crate::APP_ROLE`] holds
/// no UPDATE, DELETE or TRUNCATE on it.
async fn append_only_violations(pool: &PgPool) -> Result<Vec<String>, HarnessError> {
    let mut out = Vec::new();
    let rows = sqlx::query(
        "SELECT c.relname::text,
                EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgrelid = c.oid AND t.tgname = 'towhom_append_only'
                          AND t.tgenabled <> 'D'
                          AND pg_get_triggerdef(t.oid) LIKE '%BEFORE UPDATE%EXECUTE FUNCTION towhom_append_only()'),
                coalesce((SELECT string_agg(a.privilege_type, ',' ORDER BY a.privilege_type)
                            FROM aclexplode(c.relacl) a
                           WHERE a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $2)
                             AND a.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE')), '')
           FROM pg_class c
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND c.relname = ANY($1)
          ORDER BY 1",
    )
    .bind(crate::APPEND_ONLY_TABLES)
    .bind(crate::APP_ROLE)
    .fetch_all(pool)
    .await?;
    for row in rows {
        let (table, guarded, privileges): (String, bool, String) =
            (row.try_get(0)?, row.try_get(1)?, row.try_get(2)?);
        if !guarded {
            out.push(format!(
                "{table}: append-only table has no towhom_append_only BEFORE UPDATE trigger"
            ));
        }
        if !privileges.is_empty() {
            out.push(format!(
                "{table}: {} holds {privileges}: append-only tables are SELECT, INSERT only",
                crate::APP_ROLE
            ));
        }
    }
    Ok(out)
}

/// Role-separation lint (I-10, docs/architecture/data-model.md#role-separation): only [`crate::VAULT_ROLE`] (besides
/// the owner) holds privileges on a vault table ([`crate::VAULT_TABLES`]), the vault role holds none on any other
/// table, the operator role ([`crate::audit::OPERATOR_ROLE`], P5.15) holds none on any table (it reaches data only
/// through the audited operator functions), and none of the three is a superuser or bypasses row-level security.
async fn role_violations(pool: &PgPool) -> Result<Vec<String>, HarnessError> {
    let mut out = Vec::new();
    let grants = sqlx::query(
        "SELECT c.relname::text,
                CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee)::text END,
                string_agg(a.privilege_type, ',' ORDER BY a.privilege_type)
           FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND c.relname <> $1
            AND a.grantee <> c.relowner
          GROUP BY 1, 2 ORDER BY 1, 2",
    )
    .bind(BOOKKEEPING)
    .fetch_all(pool)
    .await?;
    for row in grants {
        let (table, grantee, privileges): (String, String, String) =
            (row.try_get(0)?, row.try_get(1)?, row.try_get(2)?);
        let vault_table = crate::VAULT_TABLES.contains(&table.as_str());
        if vault_table && grantee != crate::VAULT_ROLE {
            out.push(format!(
                "{table}: {grantee} holds {privileges}: only {} reaches the vault table (I-10)",
                crate::VAULT_ROLE
            ));
        } else if grantee == crate::audit::OPERATOR_ROLE {
            out.push(format!(
                "{table}: {grantee} holds {privileges}: the operator role reaches data only through audited functions"
            ));
        } else if !vault_table && grantee == crate::VAULT_ROLE {
            out.push(format!(
                "{table}: {grantee} holds {privileges}: the vault role reaches only the vault table (I-10)"
            ));
        }
    }
    let roles = sqlx::query(
        "SELECT rolname::text, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1",
    )
    .bind([crate::APP_ROLE, crate::VAULT_ROLE, crate::audit::OPERATOR_ROLE])
    .fetch_all(pool)
    .await?;
    for row in roles {
        let (role, superuser, bypass): (String, bool, bool) =
            (row.try_get(0)?, row.try_get(1)?, row.try_get(2)?);
        if superuser || bypass {
            out.push(format!(
                "role {role} is superuser={superuser} bypassrls={bypass}: row-level security must apply to it (I-09)"
            ));
        }
    }
    Ok(out)
}

/// Tenant lint (I-09, docs/architecture/data-model.md#tenancy-model): a table with `organization_id` has row-level
/// security enabled **and** forced with at least one policy, and every foreign key between two such tables pairs
/// `organization_id` with `organization_id` (composite foreign keys include the tenant).
async fn tenant_violations(pool: &PgPool) -> Result<Vec<String>, HarnessError> {
    let mut out = Vec::new();
    let rls = sqlx::query(
        "SELECT c.relname::text, c.relrowsecurity, c.relforcerowsecurity,
                (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)
           FROM pg_class c
          WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p') AND c.relname <> $1
            AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id'
                          AND NOT a.attisdropped)
          ORDER BY 1",
    )
    .bind(BOOKKEEPING)
    .fetch_all(pool)
    .await?;
    for row in rls {
        let (table, enabled, forced, policies): (String, bool, bool, i64) = (
            row.try_get(0)?,
            row.try_get(1)?,
            row.try_get(2)?,
            row.try_get(3)?,
        );
        if !enabled || !forced || policies == 0 {
            out.push(format!(
                "{table} has organization_id but no forced row-level security with a policy \
                 (enabled={enabled} forced={forced} policies={policies}) (I-09)"
            ));
        }
    }
    // For each FK whose both ends carry organization_id: is the referencing organization_id paired with the
    // referenced organization_id?
    let fks = sqlx::query(
        "SELECT con.conname::text, src.relname::text, dst.relname::text,
                EXISTS (SELECT 1 FROM unnest(con.conkey, con.confkey) AS k(s, d)
                          JOIN pg_attribute sa ON sa.attrelid = con.conrelid AND sa.attnum = k.s
                          JOIN pg_attribute da ON da.attrelid = con.confrelid AND da.attnum = k.d
                         WHERE sa.attname = 'organization_id' AND da.attname = 'organization_id')
           FROM pg_constraint con
           JOIN pg_class src ON src.oid = con.conrelid
           JOIN pg_class dst ON dst.oid = con.confrelid
          WHERE con.contype = 'f' AND con.connamespace = 'public'::regnamespace
            AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = con.conrelid
                          AND a.attname = 'organization_id' AND NOT a.attisdropped)
            AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = con.confrelid
                          AND a.attname = 'organization_id' AND NOT a.attisdropped)
          ORDER BY 2, 1",
    )
    .fetch_all(pool)
    .await?;
    for row in fks {
        let (name, src, dst, paired): (String, String, String, bool) = (
            row.try_get(0)?,
            row.try_get(1)?,
            row.try_get(2)?,
            row.try_get(3)?,
        );
        if !paired {
            out.push(format!(
                "{src}.{name} references tenant table {dst} without organization_id: \
                 composite foreign keys include the tenant (I-09)"
            ));
        }
    }
    Ok(out)
}

/// Row count of every `public` table except the SQLx bookkeeping table.
pub async fn row_counts(pool: &PgPool) -> Result<BTreeMap<String, i64>, HarnessError> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT relname::text FROM pg_class
          WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p') AND relname <> $1",
    )
    .bind(BOOKKEEPING)
    .fetch_all(pool)
    .await?;
    let mut counts = BTreeMap::new();
    for t in tables {
        let n: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT count(*) FROM public.\"{t}\""
        )))
        .fetch_one(pool)
        .await?;
        counts.insert(t, n);
    }
    Ok(counts)
}

/// Column-name tokens that mean mail content or AI content (I-06): a column carrying one of them persists a body,
/// raw MIME, attachment bytes, a prompt/response or an embedding — encrypted or not.
const NO_BODY_TOKENS: &[&str] = &[
    "body",
    "bodies",
    "mime",
    "eml",
    "rfc822",
    "html",
    "prompt",
    "prompts",
    "completion",
    "completions",
    "embedding",
    "embeddings",
];
/// Whole column names that are content even without a token above.
const NO_BODY_NAMES: &[&str] = &[
    "raw",
    "raw_message",
    "raw_source",
    "attachment_bytes",
    "attachment_data",
    "attachment_content",
    "content_bytes",
    "plain_text",
    "text_body",
    "ai_response",
    "model_response",
];
/// Metadata columns whose names contain a token above but hold no content (blueprint §9.4): the MIME type of an
/// attachment, and the encrypted internal comment of a team (not mail; the one allowed `body_*` column, mirrored
/// by `invariants_check.py` COL_ALLOW).
const NO_BODY_ALLOW: &[&str] = &["attachment_meta.mime_type", "internal_comments.body_enc"];
/// Column types of backend full-text or vector search (`tsvector`, `tsquery`; pgvector `vector`, `halfvec`,
/// `sparsevec`). Search runs on the client's local store and through the provider (ADR-0002, I-06).
const NO_BODY_TYPES: &[&str] = &["tsvector", "tsquery", "vector", "halfvec", "sparsevec"];
/// Extensions that index or embed text on the backend.
const NO_BODY_EXTENSIONS: &[&str] = &[
    "vector",
    "vectorscale",
    "vchord",
    "pg_trgm",
    "pg_bigm",
    "pgroonga",
    "rum",
    "zhparser",
    "pg_search",
    "pg_jieba",
];
/// Expression fragments of a backend full-text index or generated search column.
const NO_BODY_EXPR: &[&str] = &[
    "to_tsvector",
    "tsvector",
    "gin_trgm_ops",
    "gist_trgm_ops",
    "websearch_to_tsquery",
];

/// No-body schema scan of the live catalog (P5.14; I-06, E08 schema part). Every user schema (not only `public`):
///
/// * no column whose name means content ([`NO_BODY_TOKENS`] as a `_`-separated token, [`NO_BODY_NAMES`]) unless
///   allowlisted ([`NO_BODY_ALLOW`]) — `body_enc` is still a body;
/// * no column of a full-text or vector type ([`NO_BODY_TYPES`]), no generated column, index or text-search
///   configuration of backend full-text search ([`NO_BODY_EXPR`]), no search/embedding extension
///   ([`NO_BODY_EXTENSIONS`]).
///
/// Complements the static migration scan `invariants:check` INV-NO-BODY-COLS: this one sees what the migrations
/// really built (dynamic SQL, functions, extensions). Returns readable violations; empty = pass.
pub async fn no_body_violations(pool: &PgPool) -> Result<Vec<String>, HarnessError> {
    let mut out = Vec::new();
    let cols = sqlx::query(
        "SELECT n.nspname, c.relname, a.attname, t.typname, coalesce(pg_get_expr(d.adbin, d.adrelid), '')
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_type t ON t.oid = a.atttypid
           LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
          WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
            AND c.relname <> $1 AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY 1, 2, a.attnum",
    )
    .bind(BOOKKEEPING)
    .fetch_all(pool)
    .await?;
    for row in cols {
        let (schema, table, col, ty, default): (String, String, String, String, String) = (
            row.try_get(0)?,
            row.try_get(1)?,
            row.try_get(2)?,
            row.try_get(3)?,
            row.try_get(4)?,
        );
        let at = format!("{table}.{col}");
        let name = col.to_lowercase();
        let token = name
            .split('_')
            .find(|t| NO_BODY_TOKENS.contains(t))
            .map(str::to_owned);
        if !NO_BODY_ALLOW.contains(&at.as_str())
            && (token.is_some() || NO_BODY_NAMES.contains(&name.as_str()))
        {
            out.push(format!(
                "{schema}.{at}: column name means mail or AI content ({}) — the backend never persists bodies, raw \
                 MIME, attachments, prompts/responses or embeddings (I-06)",
                token.unwrap_or(name)
            ));
        }
        let base = ty.trim_start_matches('_');
        if NO_BODY_TYPES.contains(&base) {
            out.push(format!(
                "{schema}.{at} is {ty}: no backend full-text or vector search (I-06)"
            ));
        }
        let lower = default.to_lowercase();
        if let Some(f) = NO_BODY_EXPR.iter().find(|f| lower.contains(*f)) {
            out.push(format!(
                "{schema}.{at} is computed with {f}: no backend full-text search (I-06)"
            ));
        }
    }
    let indexes = sqlx::query(
        "SELECT n.nspname, c.relname, pg_get_indexdef(c.oid)
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('i', 'I') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
            AND n.nspname NOT LIKE 'pg\\_%'",
    )
    .fetch_all(pool)
    .await?;
    for row in indexes {
        let (schema, index, def): (String, String, String) =
            (row.try_get(0)?, row.try_get(1)?, row.try_get(2)?);
        let lower = def.to_lowercase();
        if let Some(f) = NO_BODY_EXPR.iter().find(|f| lower.contains(*f)) {
            out.push(format!(
                "{schema}.{index}: index uses {f}: no backend full-text search (I-06)"
            ));
        }
    }
    let extensions: Vec<String> = sqlx::query_scalar("SELECT extname::text FROM pg_extension")
        .fetch_all(pool)
        .await?;
    for e in extensions {
        if NO_BODY_EXTENSIONS.contains(&e.as_str()) {
            out.push(format!(
                "extension {e}: no backend full-text, trigram or vector search (I-06)"
            ));
        }
    }
    let configs: Vec<String> = sqlx::query_scalar(
        "SELECT n.nspname || '.' || x.name FROM (
             SELECT cfgname::text AS name, cfgnamespace AS ns FROM pg_ts_config
             UNION ALL SELECT dictname::text, dictnamespace FROM pg_ts_dict
         ) x JOIN pg_namespace n ON n.oid = x.ns
         WHERE n.nspname <> 'pg_catalog'",
    )
    .fetch_all(pool)
    .await?;
    for c in configs {
        out.push(format!(
            "text search configuration/dictionary {c}: no backend full-text search (I-06)"
        ));
    }
    out.sort();
    out.dedup();
    Ok(out)
}

/// Canary leak scan of a whole database (P5.14; I-06, E08): every row of every relation outside the system
/// schemas (tables, partitions, materialized views — jobs, dead letters, the change feed, audit, the vault) and
/// every large object, rendered as text, is searched for each canary raw, lower-cased, hex (how `bytea` renders),
/// base64 or percent-encoded (`domain::log::contains_canary`). Run it on an owner/superuser pool so row-level
/// security hides nothing. Returns `"<schema>.<table>: canary #<i>"` per hit; empty = clean.
pub async fn canary_hits(pool: &PgPool, canaries: &[&str]) -> Result<Vec<String>, HarnessError> {
    let relations: Vec<(String, String)> = sqlx::query_as(
        "SELECT n.nspname::text, c.relname::text
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'm')
            AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
          ORDER BY 1, 2",
    )
    .fetch_all(pool)
    .await?;
    let mut out = Vec::new();
    let mut check = |place: &str, text: &str| {
        for (i, c) in canaries.iter().enumerate() {
            let hit = format!("{place}: canary #{i}");
            if domain::log::contains_canary(text, c) && !out.contains(&hit) {
                out.push(hit);
            }
        }
    };
    for (schema, table) in relations {
        let quote = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
        let rows: Vec<String> = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT row_to_json(t)::text FROM {}.{} t",
            quote(&schema),
            quote(&table)
        )))
        .fetch_all(pool)
        .await?;
        let place = format!("{schema}.{table}");
        for row in rows {
            check(&place, &row);
        }
    }
    let blobs: Vec<String> =
        sqlx::query_scalar("SELECT encode(data, 'escape') FROM pg_largeobject")
            .fetch_all(pool)
            .await?;
    for b in blobs {
        check("pg_largeobject", &b);
    }
    Ok(out)
}

fn push_diff(failures: &mut Vec<String>, what: String, diff: Vec<String>) {
    if !diff.is_empty() {
        failures.push(format!("{what}:\n    {}", diff.join("\n    ")));
    }
}

/// Runs the fresh, upgrade and down proofs (module docs) for `migrator` and returns every failure.
pub async fn check_migrations(
    server: &TestServer,
    migrator: &Migrator,
    seeds: &Seeds,
) -> Result<Vec<String>, HarnessError> {
    let mut failures = Vec::new();
    let ups: Vec<i64> = migrator
        .iter()
        .filter(|m| m.migration_type.is_up_migration())
        .map(|m| m.version)
        .collect();
    for v in &ups {
        if !migrator
            .iter()
            .any(|m| m.version == *v && m.migration_type.is_down_migration())
        {
            failures.push(format!(
                "down: migration {v} has no down migration (<version>_<name>.down.sql)"
            ));
        }
    }
    for v in seeds.0.keys() {
        if !ups.contains(v) {
            failures.push(format!(
                "upgrade: seed for version {v} matches no migration"
            ));
        }
    }

    // fresh
    let fresh_db = server.fresh_db().await?;
    let empty = snapshot(&fresh_db).await?;
    if let Err(e) = migrator.run(&fresh_db).await {
        failures.push(format!("fresh: migrations fail on an empty database: {e}"));
        return Ok(failures);
    }
    let fresh = snapshot(&fresh_db).await?;
    for v in convention_violations(&fresh_db).await? {
        failures.push(format!("fresh: convention: {v}"));
    }
    for v in no_body_violations(&fresh_db).await? {
        failures.push(format!("fresh: no-body: {v}"));
    }

    // upgrade, one version at a time, with seed data
    let up_db = server.fresh_db().await?;
    let mut per_version: Vec<(i64, Snapshot)> = Vec::new();
    let mut counts: BTreeMap<String, i64> = BTreeMap::new();
    for v in &ups {
        if let Err(e) = migrator.run_to(*v, &up_db).await {
            failures.push(format!(
                "upgrade: migration {v} fails on a seeded database at the previous version: {e}"
            ));
            return Ok(failures);
        }
        per_version.push((*v, snapshot(&up_db).await?));
        let after_migration = row_counts(&up_db).await?;
        for (table, before) in &counts {
            match after_migration.get(table) {
                None => {}
                Some(now) if now < before => failures.push(format!(
                    "upgrade: migration {v} lost rows in {table} ({before} → {now})"
                )),
                Some(_) => {}
            }
        }
        if let Some(sql) = seeds.0.get(v)
            && let Err(e) = up_db.execute(AssertSqlSafe(sql.clone())).await
        {
            failures.push(format!("upgrade: seed for version {v} fails: {e}"));
        }
        counts = row_counts(&up_db).await?;
        for (table, n) in &counts {
            if *n == 0 {
                failures.push(format!(
                    "upgrade: table {table} has no seed rows at version {v} (add a seed <version>_<name>.sql)"
                ));
            }
        }
    }
    push_diff(
        &mut failures,
        "upgrade: schema after a stepwise upgrade differs from fresh".into(),
        per_version
            .last()
            .map(|(_, s)| s.diff(&fresh))
            .unwrap_or_default(),
    );

    // down, one version at a time, then up again
    for (i, (v, _)) in per_version.iter().enumerate().rev() {
        let (target, expected) = match i {
            0 => (0, &empty),
            _ => (per_version[i - 1].0, &per_version[i - 1].1),
        };
        if let Err(e) = migrator.undo(&fresh_db, target).await {
            failures.push(format!("down: undoing migration {v} fails: {e}"));
            return Ok(failures);
        }
        let got = snapshot(&fresh_db).await?;
        push_diff(
            &mut failures,
            format!("down: undoing migration {v} does not restore the previous schema"),
            expected.diff(&got),
        );
    }
    if let Err(e) = migrator.run(&fresh_db).await {
        failures.push(format!("down: re-applying after a full undo fails: {e}"));
    } else {
        push_diff(
            &mut failures,
            "down: re-applying after a full undo differs from fresh".into(),
            fresh.diff(&snapshot(&fresh_db).await?),
        );
    }
    fresh_db.close().await;
    up_db.close().await;
    Ok(failures)
}
