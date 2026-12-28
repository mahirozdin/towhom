// SPDX-License-Identifier: AGPL-3.0-only
//! P16.10 acceptance, sign-in leg (database): the one-time admin bootstrap credential of a fresh self-hosted
//! instance (blueprint §15.2 "one-time admin bootstrap credential", "no default passwords"; owner decision KR42).
//!
//! Expected behaviour (from the owner's decision, not from the code):
//! * a fresh instance (no user) gets a code generated once; only its SHA-256 is stored; a second install neither
//!   shows it again nor changes it;
//! * until the instance is claimed, every sign-in is refused — without a code, with a wrong code, with an empty or
//!   look-alike code — and nothing is created;
//! * the first sign-in presenting the code succeeds and its user becomes the instance admin; the hash is erased;
//! * afterwards the provider's users sign in freely as before (the old code is neither needed nor harmful);
//! * concurrent sign-ins with the right code: exactly one claims; a racer that lost the claim is refused and creates
//!   nothing;
//! * a still unclaimed instance can get a new code (the old one dies); a claimed one cannot;
//! * an instance that already has users when the row is installed is adopted as claimed (no lock-out on upgrade);
//! * no row at all (a database `towhom-migrate` never prepared) is not gated;
//! * the application role cannot read the bootstrap row or install/reissue a code.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use auth::oidc::VerifiedIdentity;
use auth::pkce;
use auth::session::{
    self, BootstrapInstall, BootstrapState, ClientRequest, Device, NewAccountDefaults,
    RedirectUris, SessionError, SessionPolicy, SignInIds, SignInRequest,
};
use domain::id::{MembershipId, OrganizationId, UserId, Uuid};
use sqlx::Executor;
use sqlx::postgres::{PgPool, PgPoolOptions};
use storage::harness::TestServer;

const NOW: i64 = 1_796_000_000;
const MOBILE: &str = "towhom://auth/callback";

struct Ids(u64);

impl Ids {
    fn next(&mut self) -> Uuid {
        self.0 += 1;
        format!("01900000-0000-7000-8000-{:012x}", 0xb007_0000_0000 + self.0)
            .parse()
            .expect("uuid")
    }
    fn sign_in(&mut self) -> SignInIds {
        SignInIds {
            code: self.next(),
            user: UserId::from_uuid(self.next()),
            organization: OrganizationId::from_uuid(self.next()),
            membership: MembershipId::from_uuid(self.next()),
        }
    }
}

fn client() -> ClientRequest {
    let verifier = pkce::generate_verifier().expect("rng").expose().to_owned();
    ClientRequest {
        redirect_uri: MOBILE.into(),
        code_challenge: pkce::challenge_s256(&verifier),
        code_challenge_method: "S256".into(),
        device: Device {
            device_id: "phone".into(),
            platform: "ios".into(),
        },
    }
}

struct Db {
    app: PgPool,
    admin: PgPool,
    ids: Ids,
}

impl Db {
    async fn sign_in(&mut self, subject: &str, code: Option<&str>) -> Result<UserId, SessionError> {
        let ids = self.ids.sign_in();
        let c = client();
        session::sign_in(
            &self.app,
            &SessionPolicy::default(),
            &RedirectUris(vec![MOBILE.into()]),
            &SignInRequest {
                identity: &VerifiedIdentity {
                    issuer: "https://id.example.test".into(),
                    subject: subject.into(),
                    authenticated_at: NOW,
                },
                client: &c,
                defaults: &NewAccountDefaults {
                    locale: "en".into(),
                    organization_name: "Personal".into(),
                    data_region: "eu".into(),
                },
                ids,
                new_users: auth::session::NewUsers::Open,
                bootstrap_code: code,
                now: NOW,
            },
        )
        .await
        .map(|s| s.user)
    }

    async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sqlx::AssertSqlSafe(sql.to_owned()))
            .fetch_one(&self.admin)
            .await
            .expect(sql)
    }

    async fn users(&self) -> i64 {
        self.count("SELECT count(*) FROM users").await
    }

    async fn state(&self) -> BootstrapState {
        session::bootstrap_state(&self.app).await.expect("state")
    }
}

async fn db(server: &TestServer) -> Db {
    let admin = server.fresh_db().await.expect("db");
    storage::migrate(&admin).await.expect("migrate");
    let options = admin.connect_options().as_ref().clone();
    let app = PgPoolOptions::new()
        .max_connections(4)
        .after_connect(|conn, _| {
            Box::pin(async move { conn.execute("SET ROLE towhom_app").await.map(|_| ()) })
        })
        .connect_with(options)
        .await
        .expect("app pool");
    Db {
        app,
        admin,
        ids: Ids(0),
    }
}

fn code_of(outcome: BootstrapInstall) -> String {
    match outcome {
        BootstrapInstall::Created(c) | BootstrapInstall::Reissued(c) => c.expose().to_owned(),
        other => panic!("expected a new code, got {other:?}"),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn admin_bootstrap_credential() {
    let server = TestServer::start()
        .await
        .expect("database tests need PostgreSQL");
    fresh_instance_is_closed_until_the_code_claims_it(&server).await;
    concurrent_claims_have_one_winner(&server).await;
    an_unclaimed_code_can_be_replaced(&server).await;
    an_instance_with_users_is_adopted(&server).await;
    a_database_without_the_row_is_not_gated(&server).await;
}

async fn fresh_instance_is_closed_until_the_code_claims_it(server: &TestServer) {
    let mut db = db(server).await;
    let code = code_of(
        session::install_bootstrap(&db.admin, false, NOW)
            .await
            .expect("install"),
    );
    assert!(code.starts_with(session::BOOTSTRAP_PREFIX), "prefix");
    assert!(code.len() >= 40, "a 256-bit random code");
    assert_eq!(db.state().await, BootstrapState::Unclaimed);
    // A rerun shows nothing and keeps the hash.
    let hash: Vec<u8> = sqlx::query_scalar("SELECT code_hash FROM instance_bootstrap")
        .fetch_one(&db.admin)
        .await
        .expect("hash");
    assert!(matches!(
        session::install_bootstrap(&db.admin, false, NOW + 1)
            .await
            .expect("rerun"),
        BootstrapInstall::Unclaimed
    ));
    let again: Vec<u8> = sqlx::query_scalar("SELECT code_hash FROM instance_bootstrap")
        .fetch_one(&db.admin)
        .await
        .expect("hash");
    assert_eq!(hash, again, "a rerun keeps the code");
    // Only the SHA-256 is stored, never the code text.
    assert_eq!(
        hash,
        auth::secret::Secret::from_presented(code.clone())
            .hash()
            .to_vec()
    );
    let dump: String = sqlx::query_scalar("SELECT row_to_json(b)::text FROM instance_bootstrap b")
        .fetch_one(&db.admin)
        .await
        .expect("dump");
    assert!(
        !dump.contains(&code) && !dump.contains(&code[4..]),
        "code stored as text"
    );

    // The application role neither reads the row nor installs a code.
    let mut tx = db.app.begin().await.expect("tx");
    let read = sqlx::query("SELECT * FROM instance_bootstrap")
        .execute(&mut *tx)
        .await;
    assert!(
        read.expect_err("app reads the row")
            .to_string()
            .contains("permission denied")
    );
    tx.rollback().await.expect("rollback");
    let install = session::install_bootstrap(&db.app, true, NOW).await;
    assert!(
        matches!(install, Err(SessionError::Database(ref m)) if m.contains("permission denied")),
        "app installs a code: {install:?}"
    );

    // Closed: no code, an empty code, a wrong code, a near miss, the hash itself — all refused, nothing created.
    let hex: String = hash.iter().map(|b| format!("{b:02x}")).collect();
    let near = format!("{}x", &code[..code.len() - 1]);
    for bad in [
        None,
        Some(""),
        Some("   "),
        Some("twb_wrong"),
        Some(near.as_str()),
        Some(hex.as_str()),
    ] {
        assert_eq!(
            db.sign_in("intruder", bad).await.unwrap_err(),
            SessionError::BootstrapRequired,
            "{bad:?}"
        );
    }
    assert_eq!(db.users().await, 0, "a refused sign-in creates nothing");
    assert_eq!(db.state().await, BootstrapState::Unclaimed);

    // The first sign-in with the code (surrounding spaces from a paste are fine) becomes the instance admin.
    let padded = format!(" {code}\n");
    let admin = db.sign_in("operator", Some(&padded)).await.expect("claim");
    assert_eq!(db.state().await, BootstrapState::Claimed);
    let (admin_id, hash_gone): (Option<String>, bool) =
        sqlx::query_as("SELECT admin_user_id::text, code_hash IS NULL FROM instance_bootstrap")
            .fetch_one(&db.admin)
            .await
            .expect("row");
    assert_eq!(admin_id, Some(admin.to_string()));
    assert!(hash_gone, "the hash is erased by the claim");

    // Afterwards sign-in is open again: the admin again, other provider users, with or without the old code.
    assert_eq!(
        db.sign_in("operator", None).await.expect("admin again"),
        admin
    );
    db.sign_in("alice", None).await.expect("open sign-in");
    db.sign_in("bob", Some(&code))
        .await
        .expect("old code is harmless");
    db.sign_in("carol", Some("twb_wrong"))
        .await
        .expect("ignored once claimed");
    assert_eq!(db.users().await, 4);
    // A claimed instance never gets a new code.
    assert!(matches!(
        session::install_bootstrap(&db.admin, true, NOW + 2)
            .await
            .expect("reissue"),
        BootstrapInstall::Claimed
    ));
    assert_eq!(
        db.count("SELECT count(*) FROM instance_bootstrap WHERE code_hash IS NULL")
            .await,
        1
    );
}

async fn concurrent_claims_have_one_winner(server: &TestServer) {
    let mut db = db(server).await;
    let code = code_of(
        session::install_bootstrap(&db.admin, false, NOW)
            .await
            .expect("install"),
    );
    let mut tasks = Vec::new();
    for i in 0..4 {
        let app = db.app.clone();
        let ids = db.ids.sign_in();
        let code = code.clone();
        tasks.push(tokio::spawn(async move {
            let c = client();
            session::sign_in(
                &app,
                &SessionPolicy::default(),
                &RedirectUris(vec![MOBILE.into()]),
                &SignInRequest {
                    identity: &VerifiedIdentity {
                        issuer: "https://id.example.test".into(),
                        subject: format!("racer-{i}"),
                        authenticated_at: NOW,
                    },
                    client: &c,
                    defaults: &NewAccountDefaults {
                        locale: "en".into(),
                        organization_name: "Personal".into(),
                        data_region: "eu".into(),
                    },
                    ids,
                    new_users: auth::session::NewUsers::Open,
                    bootstrap_code: Some(&code),
                    now: NOW,
                },
            )
            .await
            .map(|s| s.user)
        }));
    }
    let mut winners = Vec::new();
    for t in tasks {
        match t.await.expect("task") {
            Ok(user) => winners.push(user),
            Err(e) => assert_eq!(e, SessionError::BootstrapRequired),
        }
    }
    // Exactly one sign-in claims; a racer that still saw the instance unclaimed and lost the claim is refused and
    // creates nothing; one that started after the claim signs in like any provider user (sign-in is open by then).
    assert!(!winners.is_empty(), "one sign-in claims the instance");
    assert_eq!(
        db.users().await,
        winners.len() as i64,
        "refused racers create nothing"
    );
    let admins: Vec<Option<String>> =
        sqlx::query_scalar("SELECT admin_user_id::text FROM instance_bootstrap")
            .fetch_all(&db.admin)
            .await
            .expect("admin");
    assert_eq!(admins.len(), 1, "one bootstrap row");
    let admin = admins[0].clone().expect("an admin");
    assert!(
        winners.iter().any(|w| w.to_string() == admin),
        "the admin is a signed-in racer"
    );
    db.sign_in("racer-late", None)
        .await
        .expect("open afterwards");
}

async fn an_unclaimed_code_can_be_replaced(server: &TestServer) {
    let mut db = db(server).await;
    let old = code_of(
        session::install_bootstrap(&db.admin, false, NOW)
            .await
            .expect("install"),
    );
    let new = code_of(
        session::install_bootstrap(&db.admin, true, NOW + 1)
            .await
            .expect("reissue"),
    );
    assert_ne!(old, new);
    assert_eq!(
        db.sign_in("operator", Some(&old)).await.unwrap_err(),
        SessionError::BootstrapRequired,
        "the replaced code is dead"
    );
    db.sign_in("operator", Some(&new))
        .await
        .expect("new code claims");
    assert_eq!(db.state().await, BootstrapState::Claimed);
}

async fn an_instance_with_users_is_adopted(server: &TestServer) {
    let mut db = db(server).await;
    // An instance from before P16.10: users exist, no bootstrap row → not gated.
    let existing = db
        .sign_in("veteran", None)
        .await
        .expect("pre-bootstrap user");
    assert!(matches!(
        session::install_bootstrap(&db.admin, false, NOW)
            .await
            .expect("install"),
        BootstrapInstall::Adopted
    ));
    assert_eq!(db.state().await, BootstrapState::Claimed);
    let admin_id: Option<String> =
        sqlx::query_scalar("SELECT admin_user_id::text FROM instance_bootstrap")
            .fetch_one(&db.admin)
            .await
            .expect("admin");
    assert_eq!(admin_id, None, "adopted without an admin");
    assert_eq!(
        db.sign_in("veteran", None).await.expect("no lock-out"),
        existing
    );
    db.sign_in("newcomer", None).await.expect("open sign-in");
}

async fn a_database_without_the_row_is_not_gated(server: &TestServer) {
    let mut db = db(server).await;
    assert_eq!(db.state().await, BootstrapState::Open);
    db.sign_in("dev", None).await.expect("development database");
    assert_eq!(
        db.count("SELECT count(*) FROM instance_bootstrap").await,
        0,
        "sign-in never installs the row"
    );
}
