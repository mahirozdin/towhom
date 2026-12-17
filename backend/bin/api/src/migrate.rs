// SPDX-License-Identifier: AGPL-3.0-only
//! `towhom-migrate`: the one-shot step before the API and worker start (P16.01, blueprint §15.2 "one-shot
//! migrations before start", docs/self-hosting/deployment.md#one-shot-migration).
//!
//! 1. Connects as the database owner (`DATABASE_URL` or `DATABASE_URL_FILE`) and applies every pending migration
//!    ([`storage::migrate`]: under SQLx's advisory lock, refuses a changed or dirty applied migration).
//! 2. Provisions the login roles the processes connect with, taken from their own connection URLs, so an operator
//!    writes each password exactly once:
//!    * `TOWHOM_APP_DATABASE_URL_FILE` → a `LOGIN NOINHERIT` role that is a member of [`storage::APP_ROLE`] only
//!      (the API and worker `DATABASE_URL_FILE`);
//!    * `TOWHOM_VAULT_DATABASE_URL_FILE` → a `LOGIN NOINHERIT` role that is a member of [`storage::VAULT_ROLE`] only
//!      (the worker's and `--real-providers` API's vault URL, I-10).
//!
//!    Both roles are `NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB` (I-09). An existing role gets these
//!    attributes, the URL's password and the membership again (password rotation = edit the file, rerun).
//!    The app and the vault login must be different roles, and neither may be the owner, a built-in role, an
//!    existing NOLOGIN role (the product roles) or a superuser.
//!
//! 3. Installs the instance's one-time admin bootstrap credential (P16.10, owner decision KR42,
//!    [`auth::session::install_bootstrap`]): on a fresh instance (no user yet) a random code is generated, only its
//!    SHA-256 is stored, and the code is returned once for the caller to print ([`BootstrapOutcome::code`]); product
//!    sign-in then refuses every identity until the first one that presents the code, which becomes the instance
//!    admin. A rerun never shows the code again; `reissue_bootstrap` (`towhom-migrate --new-bootstrap-code`) replaces
//!    the code of a still unclaimed instance. An instance that already has users is adopted as claimed.
//!
//! Exit codes: 0 done, 2 configuration error, 1 database failure. Messages name variables, never a value, a URL,
//! a password or a database error (which can echo the URL).

use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor, PgPool};

/// What the one-shot step does.
#[derive(Clone, PartialEq, Eq)]
pub struct MigrateConfig {
    /// The owner connection URL.
    pub owner_url: String,
    /// The application login (`towhom_app` member), when configured.
    pub app_login: Option<Login>,
    /// The vault login (`towhom_vault` member), when configured.
    pub vault_login: Option<Login>,
    /// Replace the bootstrap code of a still unclaimed instance (`--new-bootstrap-code`).
    pub reissue_bootstrap: bool,
}

/// What step 3 found or did; never `Debug`-prints the code.
pub use auth::session::BootstrapInstall as BootstrapOutcome;

impl std::fmt::Debug for MigrateConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MigrateConfig")
            .field("owner_url", &"<redacted>")
            .field("app_login", &self.app_login)
            .field("vault_login", &self.vault_login)
            .field("reissue_bootstrap", &self.reissue_bootstrap)
            .finish()
    }
}

/// A login role named in a connection URL. `Debug` never shows the password.
#[derive(Clone, PartialEq, Eq)]
pub struct Login {
    /// Role name.
    pub role: String,
    /// Password from the URL.
    pub password: String,
}

impl std::fmt::Debug for Login {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Login")
            .field("role", &self.role)
            .field("password", &"<redacted>")
            .finish()
    }
}

/// Why the one-shot step failed.
#[derive(Debug, PartialEq, Eq)]
pub enum MigrateError {
    /// Bad configuration (exit 2).
    Config(String),
    /// The database refused or was unreachable (exit 1); the message names the step only.
    Database(&'static str),
}

impl std::fmt::Display for MigrateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MigrateError::Config(m) => f.write_str(m),
            MigrateError::Database(step) => write!(f, "{step} failed (check the owner connection)"),
        }
    }
}

const RESERVED: &[&str] = &["postgres", "public", "none", "current_user", "session_user"];

impl MigrateConfig {
    /// Reads the configuration through `var` (the process environment in production); empty values count as unset.
    pub fn from_env(var: impl Fn(&str) -> Option<String>) -> Result<MigrateConfig, String> {
        let var = |name: &str| var(name).filter(|v| !v.trim().is_empty());
        let owner_url = match (var("DATABASE_URL"), var("DATABASE_URL_FILE")) {
            (None, None) => {
                return Err(
                    "DATABASE_URL or DATABASE_URL_FILE (the database owner) is required".to_owned(),
                );
            }
            (Some(_), Some(_)) => {
                return Err("set DATABASE_URL or DATABASE_URL_FILE, not both".to_owned());
            }
            (Some(url), None) => url,
            (None, Some(path)) => read(&path, "DATABASE_URL_FILE")?,
        };
        let owner_url = owner_url.trim().to_owned();
        let owner = login_from_url(&owner_url, "DATABASE_URL")?;
        let login = |name: &str| -> Result<Option<Login>, String> {
            let Some(path) = var(name) else {
                return Ok(None);
            };
            let login = login_from_url(read(&path, name)?.trim(), name)?;
            if login.password.is_empty() {
                return Err(format!("{name}: the URL has no password"));
            }
            if login.role == owner.role {
                return Err(format!("{name}: the login must not be the database owner"));
            }
            Ok(Some(login))
        };
        let app_login = login("TOWHOM_APP_DATABASE_URL_FILE")?;
        let vault_login = login("TOWHOM_VAULT_DATABASE_URL_FILE")?;
        if let (Some(a), Some(v)) = (&app_login, &vault_login)
            && a.role == v.role
        {
            return Err(
                "TOWHOM_APP_DATABASE_URL_FILE and TOWHOM_VAULT_DATABASE_URL_FILE must name different roles"
                    .to_owned(),
            );
        }
        Ok(MigrateConfig {
            owner_url,
            app_login,
            vault_login,
            reissue_bootstrap: false,
        })
    }
}

fn read(path: &str, var: &str) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|_| format!("{var}: cannot read the file it names"))
}

/// The role and password of a `postgres://user:password@host/db` URL (percent-decoded). The role must be a plain
/// lower-case identifier (`[a-z_][a-z0-9_]{0,62}`) that is not a built-in name.
pub fn login_from_url(url: &str, var: &str) -> Result<Login, String> {
    let rest = url
        .strip_prefix("postgres://")
        .or_else(|| url.strip_prefix("postgresql://"))
        .ok_or_else(|| format!("{var} must be a postgres:// URL"))?;
    let authority = rest.split(['/', '?']).next().unwrap_or("");
    let (userinfo, _host) = authority
        .rsplit_once('@')
        .ok_or_else(|| format!("{var}: the URL names no user"))?;
    let (user, password) = match userinfo.split_once(':') {
        Some((u, p)) => (u, p),
        None => (userinfo, ""),
    };
    let role = percent_decode(user).ok_or_else(|| format!("{var}: the user is not valid"))?;
    let password =
        percent_decode(password).ok_or_else(|| format!("{var}: the password is not valid"))?;
    let valid = role.len() <= 63
        && role
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c == '_')
        && role
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
        && !role.starts_with("pg_")
        && !RESERVED.contains(&role.as_str());
    if !valid {
        return Err(format!(
            "{var}: the user must be a lower-case identifier [a-z_][a-z0-9_]* and not a built-in role"
        ));
    }
    Ok(Login { role, password })
}

fn percent_decode(s: &str) -> Option<String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Applies the migrations, provisions the logins and installs the admin bootstrap credential.
pub async fn run(config: &MigrateConfig) -> Result<BootstrapOutcome, MigrateError> {
    let options: PgConnectOptions = config.owner_url.parse().map_err(|_| {
        MigrateError::Config("DATABASE_URL is not a valid PostgreSQL URL".to_owned())
    })?;
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(std::time::Duration::from_secs(30))
        .connect_with(options)
        .await
        .map_err(|_| MigrateError::Database("connecting to the database"))?;
    let result = async {
        storage::migrate(&pool)
            .await
            .map_err(|_| MigrateError::Database("applying the migrations"))?;
        if let Some(login) = &config.app_login {
            provision(&pool, login, storage::APP_ROLE).await?;
        }
        if let Some(login) = &config.vault_login {
            provision(&pool, login, storage::VAULT_ROLE).await?;
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs() as i64)
            .unwrap_or_default();
        auth::session::install_bootstrap(&pool, config.reissue_bootstrap, now)
            .await
            .map_err(|_| MigrateError::Database("installing the admin bootstrap code"))
    }
    .await;
    pool.close().await;
    result
}

/// Creates or updates `login` as a `LOGIN NOINHERIT` member of `member_of` only.
async fn provision(pool: &PgPool, login: &Login, member_of: &str) -> Result<(), MigrateError> {
    const STEP: &str = "provisioning a login role";
    let db = |_| MigrateError::Database(STEP);
    // The role name is a validated plain identifier; the password goes through quote_literal on the server.
    let literal: String = sqlx::query_scalar("SELECT quote_literal($1)")
        .bind(&login.password)
        .fetch_one(pool)
        .await
        .map_err(db)?;
    // (can log in, superuser) of an existing role.
    let existing: Option<(bool, bool)> =
        sqlx::query_as("SELECT rolcanlogin, rolsuper FROM pg_roles WHERE rolname = $1")
            .bind(&login.role)
            .fetch_optional(pool)
            .await
            .map_err(db)?;
    // Never turn a NOLOGIN product role (towhom_app, towhom_vault, …) or a superuser into a process login.
    if existing.is_some_and(|(can_login, superuser)| !can_login || superuser) {
        return Err(MigrateError::Config(format!(
            "the login role for {member_of} is an existing NOLOGIN or superuser role; name a dedicated login"
        )));
    }
    let exists = existing.is_some();
    let role = &login.role;
    let attributes =
        "LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT NOCREATEROLE NOCREATEDB NOREPLICATION";
    let mut tx = pool.begin().await.map_err(db)?;
    if exists {
        tx.execute(AssertSqlSafe(format!(
            "ALTER ROLE \"{role}\" {attributes} PASSWORD {literal}"
        )))
        .await
        .map_err(db)?;
        // Membership in exactly the one product role: drop any other granted product membership.
        let others: Vec<String> = sqlx::query_scalar(
            "SELECT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid \
             JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1 AND g.rolname <> $2",
        )
        .bind(role)
        .bind(member_of)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        for other in others {
            tx.execute(AssertSqlSafe(format!(
                "REVOKE \"{}\" FROM \"{role}\"",
                other.replace('"', "\"\"")
            )))
            .await
            .map_err(db)?;
        }
        tx.execute(AssertSqlSafe(format!("GRANT {member_of} TO \"{role}\"")))
            .await
            .map_err(db)?;
    } else {
        tx.execute(AssertSqlSafe(format!(
            "CREATE ROLE \"{role}\" {attributes} PASSWORD {literal} IN ROLE {member_of}"
        )))
        .await
        .map_err(db)?;
    }
    tx.commit().await.map_err(db)
}
