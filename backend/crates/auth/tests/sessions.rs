// SPDX-License-Identifier: AGPL-3.0-only
//! P5.07 acceptance, session leg (database): the backend as OAuth 2.1 server of its own clients (blueprint
//! §14.3; threat model "OAuth CSRF / token substitution", "Device theft / shared browser").
//!
//! * Codes: bound to the client's PKCE S256 challenge and exact redirect URI; a wrong verifier or redirect URI
//!   burns the code; a second redemption revokes the session the first one created (OAuth 2.1 §4.1.3).
//! * Tokens: access tokens are short-lived; a refresh rotates the pair and kills the old access token; a rotated
//!   refresh token presented again revokes the session (also under a concurrent double refresh).
//! * Step-up: high-risk actions need a recent authentication of the session's own identity.
//! * Revocation: per session, per device, all but the current; another user's session is never visible.
//! * Storage: only hashes (no token or code text in any row); the application role reaches only the acting
//!   user's rows and cannot change codes or tokens except through the resolver functions.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.
//! One test function, so one server per run; it never passes silently.

use auth::oidc::VerifiedIdentity;
use auth::pkce;
use auth::session::{
    self, ClientRequest, CodeRedemption, Device, NewAccountDefaults, RedirectUris, SessionError,
    SessionPolicy, SignInIds, SignInRequest, TokenPair,
};
use domain::id::{UserId, Uuid};
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::{AssertSqlSafe, Executor};
use storage::harness::TestServer;

const NOW: i64 = 1_796_000_000;
const LOOPBACK: &str = "http://127.0.0.1/callback";
const MOBILE: &str = "towhom://auth/callback";

struct Ids(u64);

impl Ids {
    fn next(&mut self) -> Uuid {
        self.0 += 1;
        format!("01900000-0000-7000-8000-{:012x}", 0x5e55_0000_0000 + self.0)
            .parse()
            .expect("uuid")
    }
    fn sign_in(&mut self) -> SignInIds {
        SignInIds {
            code: self.next(),
            user: UserId::from_uuid(self.next()),
            organization: domain::id::OrganizationId::from_uuid(self.next()),
            membership: domain::id::MembershipId::from_uuid(self.next()),
        }
    }
}

fn identity(subject: &str, authenticated_at: i64) -> VerifiedIdentity {
    VerifiedIdentity {
        issuer: "https://id.example.test".into(),
        subject: subject.into(),
        authenticated_at,
    }
}

fn defaults() -> NewAccountDefaults {
    NewAccountDefaults {
        locale: "tr".into(),
        organization_name: "Kişisel".into(),
        data_region: "eu".into(),
    }
}

fn uris() -> RedirectUris {
    RedirectUris(vec![LOOPBACK.into(), MOBILE.into()])
}

struct Client {
    verifier: String,
    request: ClientRequest,
}

fn client(device: &str, redirect: &str) -> Client {
    let verifier = pkce::generate_verifier().expect("rng").expose().to_owned();
    let request = ClientRequest {
        redirect_uri: redirect.into(),
        code_challenge: pkce::challenge_s256(&verifier),
        code_challenge_method: "S256".into(),
        device: Device {
            device_id: device.into(),
            platform: "linux".into(),
        },
    };
    Client { verifier, request }
}

struct Ctx {
    app: PgPool,
    admin: PgPool,
    policy: SessionPolicy,
    ids: Ids,
}

impl Ctx {
    async fn code(&mut self, id: &VerifiedIdentity, c: &Client, now: i64) -> (UserId, String) {
        let ids = self.ids.sign_in();
        let s = session::sign_in(
            &self.app,
            &self.policy,
            &uris(),
            &SignInRequest {
                identity: id,
                client: &c.request,
                defaults: &defaults(),
                ids,
                new_users: auth::session::NewUsers::Open,
                bootstrap_code: None,
                now,
            },
        )
        .await
        .expect("sign in");
        (s.user, s.code.expose().to_owned())
    }

    async fn redeem(
        &mut self,
        code: &str,
        redirect: &str,
        verifier: &str,
        now: i64,
    ) -> Result<TokenPair, SessionError> {
        let (session_id, token_id) = (self.ids.next(), self.ids.next());
        session::exchange_code(
            &self.app,
            &self.policy,
            &CodeRedemption {
                code,
                redirect_uri: redirect,
                code_verifier: verifier,
                session_id,
                token_id,
                idempotency_key: None,
                now,
            },
        )
        .await
    }

    async fn redeem_keyed(
        &mut self,
        code: &str,
        verifier: &str,
        key: Option<&str>,
        now: i64,
    ) -> Result<TokenPair, SessionError> {
        let (session_id, token_id) = (self.ids.next(), self.ids.next());
        session::exchange_code(
            &self.app,
            &self.policy,
            &CodeRedemption {
                code,
                redirect_uri: MOBILE,
                code_verifier: verifier,
                session_id,
                token_id,
                idempotency_key: key,
                now,
            },
        )
        .await
    }

    async fn login(&mut self, subject: &str, device: &str, now: i64) -> TokenPair {
        let c = client(device, MOBILE);
        let (_, code) = self.code(&identity(subject, now - 2), &c, now).await;
        self.redeem(&code, MOBILE, &c.verifier, now + 1)
            .await
            .expect("redeem")
    }

    async fn auth(
        &self,
        pair: &TokenPair,
        now: i64,
    ) -> Result<session::SessionContext, SessionError> {
        session::authenticate(&self.app, pair.access_token.expose(), now).await
    }

    async fn refresh(&mut self, token: &str, now: i64) -> Result<TokenPair, SessionError> {
        let id = self.ids.next();
        session::refresh(&self.app, &self.policy, token, id, now).await
    }
}

async fn setup() -> (TestServer, Ctx) {
    let server = TestServer::start()
        .await
        .expect("database tests need PostgreSQL");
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
    let ctx = Ctx {
        app,
        admin,
        policy: SessionPolicy::default(),
        ids: Ids(0),
    };
    (server, ctx)
}

#[tokio::test(flavor = "multi_thread")]
async fn sessions() {
    let (_server, mut ctx) = setup().await;
    redirect_uris_are_exact();
    sign_in_provisions_once_and_validates_the_client(&mut ctx).await;
    codes_are_pkce_and_redirect_bound_and_single_use(&mut ctx).await;
    access_tokens_are_short_lived(&mut ctx).await;
    refresh_rotates_and_reuse_revokes(&mut ctx).await;
    concurrent_double_refresh_is_reuse(&mut ctx).await;
    a_retry_with_the_same_key_is_not_reuse_within_the_window(&mut ctx).await;
    a_duplicate_code_redemption_keeps_the_first_answer(&mut ctx).await;
    a_superseded_sibling_is_refused_once_without_revocation(&mut ctx).await;
    refresh_and_redemption_retry_share_one_lock_order(&mut ctx).await;
    session_lifetime_caps_refresh(&mut ctx).await;
    step_up(&mut ctx).await;
    an_unknown_authentication_time_is_never_recent(&mut ctx).await;
    revocation(&mut ctx).await;
    a_session_the_user_ended_answers_revoked(&mut ctx).await;
    inactive_users_lose_access(&mut ctx).await;
    storage_holds_hashes_and_rls_scopes_rows(&mut ctx).await;
}

fn redirect_uris_are_exact() {
    let u = uris();
    assert!(u.allows(MOBILE));
    assert!(u.allows("http://127.0.0.1:53682/callback"));
    assert!(u.allows("http://127.0.0.1/callback"));
    for bad in [
        "towhom://auth/callback/",
        "towhom://auth/callback?x=1",
        "TOWHOM://auth/callback",
        "http://127.0.0.1:53682/callback/evil",
        "http://127.0.0.1:0/callback",
        "http://127.0.0.1:99999/callback",
        "http://127.0.0.1:80@evil.test/callback",
        "http://localhost:53682/callback",
        "https://evil.test/callback",
        "",
    ] {
        assert!(!u.allows(bad), "{bad}");
    }
}

async fn sign_in_provisions_once_and_validates_the_client(ctx: &mut Ctx) {
    let c = client("laptop", LOOPBACK);
    let id = identity("alice", NOW - 5);
    let ids = ctx.ids.sign_in();
    let first = session::sign_in(
        &ctx.app,
        &ctx.policy,
        &uris(),
        &SignInRequest {
            identity: &id,
            client: &c.request,
            defaults: &defaults(),
            ids,
            new_users: auth::session::NewUsers::Open,
            bootstrap_code: None,
            now: NOW,
        },
    )
    .await
    .expect("first sign-in");
    assert!(first.created);
    assert_eq!(first.user, ids.user);
    assert!(first.code.expose().starts_with("twc_"));
    // The personal organization exists with the user as its owner (one code path, D-23).
    let owners: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM memberships m JOIN organizations o ON o.id = m.organization_id
          WHERE m.user_id = $1::uuid AND m.role = 'owner' AND o.kind = 'personal'",
    )
    .bind(ids.user.to_string())
    .fetch_one(&ctx.admin)
    .await
    .expect("owners");
    assert_eq!(owners, 1);
    let again = ctx.ids.sign_in();
    let second = session::sign_in(
        &ctx.app,
        &ctx.policy,
        &uris(),
        &SignInRequest {
            identity: &id,
            client: &c.request,
            defaults: &defaults(),
            ids: again,
            new_users: auth::session::NewUsers::Open,
            bootstrap_code: None,
            now: NOW,
        },
    )
    .await
    .expect("second sign-in");
    assert!(!second.created);
    assert_eq!(second.user, ids.user);

    let refuse = |mut request: ClientRequest, edit: fn(&mut ClientRequest)| {
        edit(&mut request);
        request
    };
    for (case, request) in [
        (
            "unregistered redirect",
            refuse(c.request.clone(), |r| {
                r.redirect_uri = "https://evil.test/cb".into()
            }),
        ),
        (
            "plain PKCE",
            refuse(c.request.clone(), |r| {
                r.code_challenge_method = "plain".into()
            }),
        ),
        (
            "malformed challenge",
            refuse(c.request.clone(), |r| r.code_challenge = "short".into()),
        ),
        (
            "empty device",
            refuse(c.request.clone(), |r| r.device.device_id = String::new()),
        ),
        (
            "unknown platform",
            refuse(c.request.clone(), |r| r.device.platform = "beos".into()),
        ),
    ] {
        let ids = ctx.ids.sign_in();
        let r = session::sign_in(
            &ctx.app,
            &ctx.policy,
            &uris(),
            &SignInRequest {
                identity: &id,
                client: &request,
                defaults: &defaults(),
                ids,
                new_users: auth::session::NewUsers::Open,
                bootstrap_code: None,
                now: NOW,
            },
        )
        .await;
        assert!(
            matches!(r, Err(SessionError::InvalidRequest(_))),
            "{case}: {r:?}"
        );
    }
}

async fn codes_are_pkce_and_redirect_bound_and_single_use(ctx: &mut Ctx) {
    let id = identity("bob", NOW - 5);
    // A wrong verifier (an intercepted code redeemed by an attacker) burns the code: the right one fails after.
    let c = client("phone", MOBILE);
    let (_, code) = ctx.code(&id, &c, NOW).await;
    let attacker = pkce::generate_verifier().expect("rng").expose().to_owned();
    assert_eq!(
        ctx.redeem(&code, MOBILE, &attacker, NOW + 1)
            .await
            .unwrap_err(),
        SessionError::InvalidGrant
    );
    assert_eq!(
        ctx.redeem(&code, MOBILE, &c.verifier, NOW + 2)
            .await
            .unwrap_err(),
        SessionError::InvalidGrant
    );
    // A malformed verifier and the challenge itself ("plain") fail too.
    let c = client("phone", MOBILE);
    let (_, code) = ctx.code(&id, &c, NOW).await;
    let challenge = c.request.code_challenge.clone();
    assert_eq!(
        ctx.redeem(&code, MOBILE, &challenge, NOW + 1)
            .await
            .unwrap_err(),
        SessionError::InvalidGrant
    );
    // Another redirect URI than the authorization request's.
    let c = client("laptop", LOOPBACK);
    let (_, code) = ctx.code(&id, &c, NOW).await;
    assert_eq!(
        ctx.redeem(
            &code,
            "http://127.0.0.1:1234/callback",
            &c.verifier,
            NOW + 1
        )
        .await
        .unwrap_err(),
        SessionError::InvalidGrant
    );
    // Expired (60 s).
    let c = client("phone", MOBILE);
    let (_, code) = ctx.code(&id, &c, NOW).await;
    assert_eq!(
        ctx.redeem(&code, MOBILE, &c.verifier, NOW + 61)
            .await
            .unwrap_err(),
        SessionError::InvalidGrant
    );
    // Unknown code.
    assert_eq!(
        ctx.redeem("twc_unknown", MOBILE, &c.verifier, NOW)
            .await
            .unwrap_err(),
        SessionError::InvalidGrant
    );
    // Success; then a second redemption revokes the session the first one created.
    let c = client("phone", MOBILE);
    let (user, code) = ctx.code(&id, &c, NOW).await;
    let pair = ctx
        .redeem(&code, MOBILE, &c.verifier, NOW + 1)
        .await
        .expect("redeem");
    assert_eq!(pair.user, user);
    assert!(pair.access_token.expose().starts_with("twa_"));
    assert!(pair.refresh_token.expose().starts_with("twr_"));
    let auth = ctx.auth(&pair, NOW + 2).await.expect("authenticated");
    assert_eq!(
        (auth.user, auth.device_id.as_str(), auth.authenticated_at),
        (user, "phone", NOW - 5)
    );
    assert_eq!(
        ctx.redeem(&code, MOBILE, &c.verifier, NOW + 3)
            .await
            .unwrap_err(),
        SessionError::CodeReused
    );
    assert_eq!(
        ctx.auth(&pair, NOW + 4).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    assert_eq!(
        ctx.refresh(pair.refresh_token.expose(), NOW + 4)
            .await
            .unwrap_err(),
        SessionError::Unauthenticated
    );
}

async fn access_tokens_are_short_lived(ctx: &mut Ctx) {
    let pair = ctx.login("carol", "phone", NOW).await;
    assert_eq!(pair.access_expires_at, NOW + 1 + 600);
    assert!(ctx.auth(&pair, NOW + 600).await.is_ok());
    assert_eq!(
        ctx.auth(&pair, NOW + 601).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    for bogus in [
        "",
        "twa_",
        "twa_nottherealtoken",
        "Bearer x",
        pair.refresh_token.expose(),
    ] {
        assert_eq!(
            session::authenticate(&ctx.app, bogus, NOW + 2)
                .await
                .unwrap_err(),
            SessionError::Unauthenticated,
            "{bogus:?}"
        );
    }
}

async fn refresh_rotates_and_reuse_revokes(ctx: &mut Ctx) {
    let first = ctx.login("dave", "phone", NOW).await;
    let second = ctx
        .refresh(first.refresh_token.expose(), NOW + 300)
        .await
        .expect("rotate");
    assert_eq!(second.session, first.session);
    assert_ne!(second.refresh_token.expose(), first.refresh_token.expose());
    assert_eq!(second.access_expires_at, NOW + 900);
    // The rotated pair is dead at once, its unexpired access token included.
    assert_eq!(
        ctx.auth(&first, NOW + 301).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    assert!(ctx.auth(&second, NOW + 301).await.is_ok());
    let third = ctx
        .refresh(second.refresh_token.expose(), NOW + 400)
        .await
        .expect("rotate again");
    // A stolen, already-rotated refresh token comes back: the whole session ends, the legitimate pair too.
    assert_eq!(
        ctx.refresh(first.refresh_token.expose(), NOW + 500)
            .await
            .unwrap_err(),
        SessionError::RefreshReused
    );
    assert_eq!(
        ctx.auth(&third, NOW + 501).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    assert_eq!(
        ctx.refresh(third.refresh_token.expose(), NOW + 502)
            .await
            .unwrap_err(),
        SessionError::Unauthenticated
    );
    let reason: String =
        sqlx::query_scalar("SELECT revoke_reason FROM auth_sessions WHERE id = $1::uuid")
            .bind(first.session.to_string())
            .fetch_one(&ctx.admin)
            .await
            .expect("reason");
    assert_eq!(reason, "refresh_reuse");
    // Garbage refresh tokens.
    for bogus in ["", "twr_unknown", first.access_token.expose()] {
        assert_eq!(
            ctx.refresh(bogus, NOW).await.unwrap_err(),
            SessionError::Unauthenticated,
            "{bogus:?}"
        );
    }
}

async fn concurrent_double_refresh_is_reuse(ctx: &mut Ctx) {
    let pair = ctx.login("erin", "phone", NOW).await;
    let token = pair.refresh_token.expose().to_owned();
    let (a, b) = (ctx.ids.next(), ctx.ids.next());
    let (p1, p2) = (ctx.app.clone(), ctx.app.clone());
    let (t1, t2) = (token.clone(), token.clone());
    let policy = ctx.policy.clone();
    let policy2 = ctx.policy.clone();
    let (r1, r2) = tokio::join!(
        tokio::spawn(async move { session::refresh(&p1, &policy, &t1, a, NOW + 10).await }),
        tokio::spawn(async move { session::refresh(&p2, &policy2, &t2, b, NOW + 10).await }),
    );
    let results = [r1.expect("join"), r2.expect("join")];
    let rotated: Vec<&TokenPair> = results.iter().filter_map(|r| r.as_ref().ok()).collect();
    assert_eq!(rotated.len(), 1, "exactly one refresh rotates: {results:?}");
    assert!(
        results
            .iter()
            .any(|r| matches!(r, Err(SessionError::RefreshReused)))
    );
    assert_eq!(
        ctx.auth(rotated[0], NOW + 11).await.unwrap_err(),
        SessionError::Unauthenticated
    );
}

/// P6 review r1: the same refresh retried with the same `Idempotency-Key` after a lost answer is a retry within
/// `RETRY_WINDOW_S`; after the window, or under another key, it is reuse.
/// P6 review r2: a retry never invalidates an answer that may have arrived (a duplicate of a request whose first
/// answer the client did receive): the pairs both answers carried stay valid until the client uses one of them;
/// the first refresh of either kills the others. A duplicate that arrives after the client has moved on is refused
/// without ending the session.
async fn a_retry_with_the_same_key_is_not_reuse_within_the_window(ctx: &mut Ctx) {
    let keyed = |ctx: &mut Ctx, token: String, key: &'static str, now: i64| {
        let (app, policy, id) = (ctx.app.clone(), ctx.policy.clone(), ctx.ids.next());
        async move { session::refresh_with_key(&app, &policy, &token, Some(key), id, now).await }
    };
    let first = ctx.login("rhea", "phone", NOW).await;
    let t1 = first.refresh_token.expose().to_owned();
    let answered = keyed(ctx, t1.clone(), "k-1", NOW + 10)
        .await
        .expect("rotate");
    let duplicate = keyed(ctx, t1.clone(), "k-1", NOW + 10 + session::RETRY_WINDOW_S)
        .await
        .expect("a retry within the window");
    assert_eq!(duplicate.session, first.session);
    assert!(ctx.auth(&duplicate, NOW + 20).await.is_ok());
    assert!(
        ctx.auth(&answered, NOW + 20).await.is_ok(),
        "the first answer may have arrived: its pair stays valid"
    );
    // The client got the first answer and refreshes with it: the duplicate's pair dies, the session lives.
    let next = keyed(
        ctx,
        answered.refresh_token.expose().to_owned(),
        "k-1b",
        NOW + 30,
    )
    .await
    .expect("the first answer's refresh token works after a duplicate");
    assert!(ctx.auth(&next, NOW + 31).await.is_ok());
    assert_eq!(
        ctx.auth(&duplicate, NOW + 31).await.unwrap_err(),
        SessionError::Unauthenticated,
        "the unused sibling dies once one pair is used"
    );
    // Another copy of the original request after the client moved on: refused, the session survives.
    assert_eq!(
        keyed(ctx, t1.clone(), "k-1", NOW + 40).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    assert!(
        ctx.auth(&next, NOW + 41).await.is_ok(),
        "a late duplicate within the window does not revoke the session"
    );
    // Past the window the same key is reuse.
    assert_eq!(
        keyed(ctx, t1.clone(), "k-1", NOW + 11 + session::RETRY_WINDOW_S)
            .await
            .unwrap_err(),
        SessionError::RefreshReused
    );
    assert_eq!(
        ctx.auth(&next, NOW + 42).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    // The duplicate's pair, used first, wins the same way.
    let fourth = ctx.login("rhea", "watch", NOW).await;
    let t4 = fourth.refresh_token.expose().to_owned();
    let a = keyed(ctx, t4.clone(), "k-4", NOW + 10)
        .await
        .expect("rotate");
    let b = keyed(ctx, t4.clone(), "k-4", NOW + 11)
        .await
        .expect("retry");
    let b2 = keyed(ctx, b.refresh_token.expose().to_owned(), "k-4b", NOW + 12)
        .await
        .expect("the retry's refresh token works");
    assert!(ctx.auth(&a, NOW + 13).await.is_err());
    assert!(ctx.auth(&b2, NOW + 13).await.is_ok());
    // Another key is reuse at once; no key (the old call) too.
    let second = ctx.login("rhea", "tablet", NOW).await;
    let t2 = second.refresh_token.expose().to_owned();
    let b = keyed(ctx, t2.clone(), "k-2", NOW + 10)
        .await
        .expect("rotate");
    assert_eq!(
        keyed(ctx, t2.clone(), "k-3", NOW + 11).await.unwrap_err(),
        SessionError::RefreshReused
    );
    assert!(ctx.auth(&b, NOW + 12).await.is_err());
    let third = ctx.login("rhea", "laptop", NOW).await;
    let t3 = third.refresh_token.expose().to_owned();
    ctx.refresh(&t3, NOW + 10).await.expect("rotate");
    assert_eq!(
        ctx.refresh(&t3, NOW + 11).await.unwrap_err(),
        SessionError::RefreshReused
    );
}

/// P6 review r2: the same for a code redemption — a duplicate redemption with the same key keeps the first
/// answer's pair valid; once the client has refreshed, a late duplicate is refused without revoking the session.
async fn a_duplicate_code_redemption_keeps_the_first_answer(ctx: &mut Ctx) {
    let c = client("phone", MOBILE);
    let (_, code) = ctx.code(&identity("sami", NOW - 2), &c, NOW).await;
    let first = ctx
        .redeem_keyed(&code, &c.verifier, Some("redeem-k"), NOW + 1)
        .await
        .expect("redeem");
    let duplicate = ctx
        .redeem_keyed(&code, &c.verifier, Some("redeem-k"), NOW + 2)
        .await
        .expect("a retry");
    assert_eq!(duplicate.session, first.session);
    assert!(
        ctx.auth(&first, NOW + 3).await.is_ok(),
        "the first answer stays valid"
    );
    assert!(ctx.auth(&duplicate, NOW + 3).await.is_ok());
    let next = ctx
        .refresh(first.refresh_token.expose(), NOW + 4)
        .await
        .expect("the first answer's refresh token works");
    assert!(
        ctx.auth(&duplicate, NOW + 5).await.is_err(),
        "the sibling dies"
    );
    assert_eq!(
        ctx.redeem_keyed(&code, &c.verifier, Some("redeem-k"), NOW + 6)
            .await
            .unwrap_err(),
        SessionError::InvalidGrant
    );
    assert!(
        ctx.auth(&next, NOW + 7).await.is_ok(),
        "a late duplicate does not revoke the session"
    );
    // Another key is still reuse.
    assert_eq!(
        ctx.redeem_keyed(&code, &c.verifier, Some("other"), NOW + 8)
            .await
            .unwrap_err(),
        SessionError::CodeReused
    );
    assert!(ctx.auth(&next, NOW + 9).await.is_err());
}

/// P6.15: both pairs of a same-key retry reach the client (or two of its tasks); it refreshes with one, then the
/// other. The second is a pair the first use superseded, not a stolen rotated token: it is refused and the session
/// (the winning branch) lives. One such use is allowed (plus a same-key retry of it within the window); presenting
/// the superseded pair again is reuse and revokes the session.
async fn a_superseded_sibling_is_refused_once_without_revocation(ctx: &mut Ctx) {
    let keyed = |ctx: &mut Ctx, token: String, key: Option<&'static str>, now: i64| {
        let (app, policy, id) = (ctx.app.clone(), ctx.policy.clone(), ctx.ids.next());
        async move { session::refresh_with_key(&app, &policy, &token, key, id, now).await }
    };
    // A refresh retried with the same key: two sibling pairs.
    let start = ctx.login("tara", "phone", NOW).await;
    let t = start.refresh_token.expose().to_owned();
    let a = keyed(ctx, t.clone(), Some("s-1"), NOW + 10)
        .await
        .expect("rotate");
    let b = keyed(ctx, t.clone(), Some("s-1"), NOW + 11)
        .await
        .expect("retry");
    let next = keyed(
        ctx,
        a.refresh_token.expose().to_owned(),
        Some("s-a"),
        NOW + 20,
    )
    .await
    .expect("the first sibling refreshes");
    let b_token = b.refresh_token.expose().to_owned();
    assert_eq!(
        keyed(ctx, b_token.clone(), Some("s-b"), NOW + 21)
            .await
            .unwrap_err(),
        SessionError::Unauthenticated,
        "the superseded sibling is refused, not reuse"
    );
    assert!(
        ctx.auth(&next, NOW + 22).await.is_ok(),
        "the winning branch survives the superseded sibling"
    );
    // The client retries that refused request with its key: still refused, the session lives.
    assert_eq!(
        keyed(ctx, b_token.clone(), Some("s-b"), NOW + 23)
            .await
            .unwrap_err(),
        SessionError::Unauthenticated
    );
    let after = keyed(
        ctx,
        next.refresh_token.expose().to_owned(),
        Some("s-n"),
        NOW + 24,
    )
    .await
    .expect("the winning branch keeps rotating");
    assert!(ctx.auth(&after, NOW + 25).await.is_ok());
    // A second use of the superseded pair (another key) is reuse: the session ends.
    assert_eq!(
        keyed(ctx, b_token, Some("s-x"), NOW + 26)
            .await
            .unwrap_err(),
        SessionError::RefreshReused
    );
    assert_eq!(
        ctx.auth(&after, NOW + 27).await.unwrap_err(),
        SessionError::Unauthenticated
    );

    // The same for the two first pairs of a same-key code redemption; the uses carry no key.
    let c = client("tablet", MOBILE);
    let (_, code) = ctx.code(&identity("tara", NOW - 2), &c, NOW).await;
    let first = ctx
        .redeem_keyed(&code, &c.verifier, Some("s-code"), NOW + 1)
        .await
        .expect("redeem");
    let duplicate = ctx
        .redeem_keyed(&code, &c.verifier, Some("s-code"), NOW + 2)
        .await
        .expect("a retry");
    let next = ctx
        .refresh(duplicate.refresh_token.expose(), NOW + 3)
        .await
        .expect("the duplicate's pair refreshes");
    assert_eq!(
        ctx.refresh(first.refresh_token.expose(), NOW + 4)
            .await
            .unwrap_err(),
        SessionError::Unauthenticated,
        "the superseded first pair is refused, not reuse"
    );
    assert!(ctx.auth(&next, NOW + 5).await.is_ok());
    assert_eq!(
        ctx.refresh(first.refresh_token.expose(), NOW + 6)
            .await
            .unwrap_err(),
        SessionError::RefreshReused,
        "a second use without the same key is reuse"
    );
    assert_eq!(
        ctx.auth(&next, NOW + 7).await.unwrap_err(),
        SessionError::Unauthenticated
    );
}

/// Waits until a backend running `function` is blocked on a lock.
async fn wait_blocked(admin: &PgPool, function: &str) {
    for _ in 0..200 {
        let (n,): (i64,) = sqlx::query_as(
            "SELECT count(*) FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%' || $1 || '%'",
        )
        .bind(function)
        .fetch_one(admin)
        .await
        .expect("pg_stat_activity");
        if n > 0 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("{function} never blocked");
}

/// P6 review r2: one lock order (session, then token rows) for a refresh and a code-redemption retry, so the two
/// racing on one session never deadlock (a deadlock aborts one valid token request with HTTP 500).
async fn refresh_and_redemption_retry_share_one_lock_order(ctx: &mut Ctx) {
    let c = client("phone", MOBILE);
    let (_, code) = ctx.code(&identity("tara", NOW - 2), &c, NOW).await;
    let first = ctx
        .redeem_keyed(&code, &c.verifier, Some("lock-k"), NOW + 1)
        .await
        .expect("redeem");
    let session_id = first.session.to_string();

    // A refresh waiting for its session holds no token row lock yet.
    let mut hold = ctx.admin.begin().await.expect("tx");
    sqlx::query("SELECT 1 FROM auth_sessions WHERE id = $1::uuid FOR UPDATE")
        .bind(&session_id)
        .execute(&mut *hold)
        .await
        .expect("lock session");
    let (app, policy, id) = (ctx.app.clone(), ctx.policy.clone(), ctx.ids.next());
    let token = first.refresh_token.expose().to_owned();
    let refresh = tokio::spawn(async move {
        session::refresh_with_key(&app, &policy, &token, Some("lock-r"), id, NOW + 2).await
    });
    wait_blocked(&ctx.admin, "towhom_auth_rotate_refresh").await;
    let free = sqlx::query(
        "SELECT 1 FROM auth_tokens WHERE session_id = $1::uuid AND rotated_at IS NULL FOR UPDATE NOWAIT",
    )
    .bind(&session_id)
    .execute(&mut *hold)
    .await;
    assert!(
        free.is_ok(),
        "a refresh must lock the session before the token row: {free:?}"
    );
    hold.rollback().await.expect("rollback");
    let rotated = refresh.await.expect("join").expect("the refresh completes");

    // A redemption retry waiting on the session never holds a token row another transaction waits for: with the
    // session's token rows locked elsewhere, it still completes.
    let c = client("phone", MOBILE);
    let (_, code) = ctx.code(&identity("tara", NOW - 2), &c, NOW).await;
    let first = ctx
        .redeem_keyed(&code, &c.verifier, Some("lock-k2"), NOW + 1)
        .await
        .expect("redeem");
    let mut hold = ctx.admin.begin().await.expect("tx");
    sqlx::query("SELECT 1 FROM auth_tokens WHERE session_id = $1::uuid FOR UPDATE")
        .bind(first.session.to_string())
        .execute(&mut *hold)
        .await
        .expect("lock tokens");
    let retry = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        ctx.redeem_keyed(&code, &c.verifier, Some("lock-k2"), NOW + 2),
    )
    .await;
    hold.rollback().await.expect("rollback");
    let retry = retry.expect("a redemption retry must not wait for the session's token rows");
    assert!(retry.is_ok(), "{retry:?}");
    assert!(ctx.auth(&rotated, NOW + 3).await.is_ok());
}

async fn session_lifetime_caps_refresh(ctx: &mut Ctx) {
    ctx.policy = SessionPolicy {
        session_ttl_s: 1000,
        ..SessionPolicy::default()
    };
    let pair = ctx.login("frank", "phone", NOW).await;
    assert_eq!(pair.refresh_expires_at, NOW + 1 + 1000);
    let next = ctx
        .refresh(pair.refresh_token.expose(), NOW + 800)
        .await
        .expect("rotate");
    assert_eq!(
        next.access_expires_at,
        NOW + 1001,
        "access never outlives the session"
    );
    assert_eq!(
        ctx.refresh(next.refresh_token.expose(), NOW + 1001)
            .await
            .unwrap_err(),
        SessionError::Unauthenticated
    );
    ctx.policy = SessionPolicy::default();
}

/// P20.15: a session whose provider named no authentication time (0) works, never passes step-up, and is listed with
/// its creation time, never 1970; a step-up that names one makes it recent again.
async fn an_unknown_authentication_time_is_never_recent(ctx: &mut Ctx) {
    let c = client("tablet", LOOPBACK);
    let (user, code) = ctx.code(&identity("olga", 0), &c, NOW).await;
    let pair = ctx
        .redeem(&code, LOOPBACK, &c.verifier, NOW + 5)
        .await
        .expect("signed in");
    let auth = ctx.auth(&pair, NOW + 6).await.expect("auth");
    assert_eq!(
        session::require_recent_auth(&auth, &ctx.policy, NOW + 6).unwrap_err(),
        SessionError::StepUpRequired
    );
    let listed = session::list_sessions(&ctx.app, user, NOW + 6)
        .await
        .expect("list");
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].authenticated_at, NOW + 5);

    session::complete_step_up(&ctx.app, &auth, &identity("olga", NOW + 7))
        .await
        .expect("step-up");
    let auth = ctx.auth(&pair, NOW + 8).await.expect("auth");
    assert!(session::require_recent_auth(&auth, &ctx.policy, NOW + 8).is_ok());
    let listed = session::list_sessions(&ctx.app, user, NOW + 8)
        .await
        .expect("list");
    assert_eq!(listed[0].authenticated_at, NOW + 7);
}

async fn step_up(ctx: &mut Ctx) {
    let pair = ctx.login("grace", "phone", NOW).await;
    let auth = ctx.auth(&pair, NOW + 10).await.expect("auth");
    assert!(session::require_recent_auth(&auth, &ctx.policy, NOW + 10).is_ok());
    let later = NOW + 3600;
    let rotated = ctx
        .refresh(pair.refresh_token.expose(), later)
        .await
        .expect("rotate");
    let auth = ctx.auth(&rotated, later).await.expect("auth");
    assert_eq!(
        session::require_recent_auth(&auth, &ctx.policy, later).unwrap_err(),
        SessionError::StepUpRequired
    );
    // Another identity cannot complete this session's step-up (substitution), nor can another issuer.
    let mallory = ctx.login("mallory", "laptop", NOW).await;
    assert_eq!(
        session::complete_step_up(&ctx.app, &auth, &identity("mallory", later))
            .await
            .unwrap_err(),
        SessionError::IdentityMismatch
    );
    let mut other_issuer = identity("grace", later);
    other_issuer.issuer = "https://evil.example.test".into();
    assert_eq!(
        session::complete_step_up(&ctx.app, &auth, &other_issuer)
            .await
            .unwrap_err(),
        SessionError::IdentityMismatch
    );
    session::complete_step_up(&ctx.app, &auth, &identity("grace", later - 1))
        .await
        .expect("step-up");
    let fresh = ctx.auth(&rotated, later + 1).await.expect("auth");
    assert_eq!(fresh.authenticated_at, later - 1);
    assert!(session::require_recent_auth(&fresh, &ctx.policy, later + 1).is_ok());
    assert_eq!(
        session::require_recent_auth(&fresh, &ctx.policy, later + 300).unwrap_err(),
        SessionError::StepUpRequired
    );
    // An older authentication never moves `authenticated_at` back; another user's session is untouched.
    session::complete_step_up(&ctx.app, &fresh, &identity("grace", NOW))
        .await
        .expect("noop");
    assert_eq!(
        ctx.auth(&rotated, later + 2)
            .await
            .expect("auth")
            .authenticated_at,
        later - 1
    );
    assert_eq!(
        ctx.auth(&mallory, NOW + 5)
            .await
            .expect("mallory")
            .authenticated_at,
        NOW - 2
    );
    // A revoked session cannot be stepped up.
    assert!(
        session::revoke_session(&ctx.app, fresh.user, fresh.session, true, later + 3)
            .await
            .expect("revoke")
    );
    assert_eq!(
        session::complete_step_up(&ctx.app, &fresh, &identity("grace", later + 3))
            .await
            .unwrap_err(),
        SessionError::Unauthenticated
    );
}

async fn revocation(ctx: &mut Ctx) {
    let p1 = ctx.login("heidi", "phone", NOW).await;
    let p2 = ctx.login("heidi", "phone", NOW + 10).await;
    let laptop = ctx.login("heidi", "laptop", NOW + 20).await;
    let tablet = ctx.login("heidi", "tablet", NOW + 30).await;
    let other = ctx.login("ivan", "phone", NOW).await;
    let user = p1.user;
    let listed = session::list_sessions(&ctx.app, user, NOW + 40)
        .await
        .expect("list");
    assert_eq!(listed.len(), 4);
    assert_eq!(listed[0].session, tablet.session, "newest first");
    assert!(listed.iter().all(|s| s.session != other.session));
    // Another user cannot revoke (or see) heidi's session: same answer as an unknown session.
    assert!(
        !session::revoke_session(&ctx.app, other.user, laptop.session, false, NOW + 41)
            .await
            .expect("foreign")
    );
    assert!(ctx.auth(&laptop, NOW + 42).await.is_ok());
    assert_eq!(
        session::revoke_device(&ctx.app, other.user, "laptop", NOW + 42)
            .await
            .expect("foreign device"),
        0
    );
    assert!(ctx.auth(&laptop, NOW + 42).await.is_ok());
    // Device revocation ends every session on that device and nothing else.
    assert_eq!(
        session::revoke_device(&ctx.app, user, "phone", NOW + 43)
            .await
            .expect("device"),
        2
    );
    for p in [&p1, &p2] {
        assert_eq!(
            ctx.auth(p, NOW + 44).await.unwrap_err(),
            SessionError::Unauthenticated
        );
        assert_eq!(
            ctx.refresh(p.refresh_token.expose(), NOW + 44)
                .await
                .unwrap_err(),
            SessionError::SessionRevoked
        );
    }
    assert!(ctx.auth(&laptop, NOW + 44).await.is_ok());
    assert!(
        ctx.auth(&other, NOW + 44).await.is_ok(),
        "another user's phone session stays"
    );
    // Revoke one session (not the current); revoking it again reports not-found.
    assert!(
        session::revoke_session(&ctx.app, user, tablet.session, false, NOW + 45)
            .await
            .expect("one")
    );
    assert!(
        !session::revoke_session(&ctx.app, user, tablet.session, false, NOW + 46)
            .await
            .expect("again")
    );
    assert_eq!(
        ctx.auth(&tablet, NOW + 46).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    // Sign out everywhere else.
    let current = ctx.login("heidi", "desktop", NOW + 50).await;
    assert_eq!(
        session::revoke_all(&ctx.app, user, Some(current.session), NOW + 51)
            .await
            .expect("all"),
        1
    );
    assert_eq!(
        ctx.auth(&laptop, NOW + 52).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    assert!(ctx.auth(&current, NOW + 52).await.is_ok());
    let listed = session::list_sessions(&ctx.app, user, NOW + 52)
        .await
        .expect("list");
    assert_eq!(
        listed.iter().map(|s| s.session).collect::<Vec<_>>(),
        vec![current.session]
    );
    assert_eq!(
        session::revoke_all(&ctx.app, user, None, NOW + 53)
            .await
            .expect("all"),
        1
    );
    assert!(
        session::list_sessions(&ctx.app, user, NOW + 53)
            .await
            .expect("list")
            .is_empty()
    );
    assert!(ctx.auth(&other, NOW + 53).await.is_ok());
}

/// Every stored column of the session and its token rows.
async fn session_state(admin: &PgPool, pair: &TokenPair) -> (String, String) {
    sqlx::query_as(
        "SELECT (SELECT s::text FROM auth_sessions s WHERE s.id = $1::uuid),
                (SELECT string_agg(t::text, ';' ORDER BY t.id) FROM auth_tokens t WHERE t.session_id = $1::uuid)",
    )
    .bind(pair.session.to_string())
    .fetch_one(admin)
    .await
    .expect("session state")
}

/// P20.02a (ADR-0029): the user ended the session, so its device must wipe. Only the caller holding the session's
/// newest refresh token (or retrying its rotation with the same key, at any time: P20.17) learns it; expiry, reuse,
/// unknown tokens and inactive users stay `Unauthenticated` / `RefreshReused`.
async fn a_session_the_user_ended_answers_revoked(ctx: &mut Ctx) {
    let keyed = |ctx: &mut Ctx, token: &TokenPair, key: &'static str, now: i64| {
        let (app, policy, id) = (ctx.app.clone(), ctx.policy.clone(), ctx.ids.next());
        let token = token.refresh_token.expose().to_owned();
        async move { session::refresh_with_key(&app, &policy, &token, Some(key), id, now).await }
    };
    let later = NOW + 200 * 86_400;
    for reason in ["sign_out", "session", "device", "all_sessions"] {
        let first = ctx.login("lena", reason, NOW).await;
        let newest = keyed(ctx, &first, "r-1", NOW + 10).await.expect("rotate");
        match reason {
            "sign_out" | "session" => assert!(
                session::revoke_session(
                    &ctx.app,
                    first.user,
                    first.session,
                    reason == "sign_out",
                    NOW + 20
                )
                .await
                .expect("revoke")
            ),
            "device" => assert_eq!(
                session::revoke_device(&ctx.app, first.user, reason, NOW + 20)
                    .await
                    .expect("revoke"),
                1
            ),
            _ => assert_eq!(
                session::revoke_all(&ctx.app, first.user, None, NOW + 20)
                    .await
                    .expect("revoke"),
                1
            ),
        }
        assert_eq!(
            keyed(ctx, &newest, "r-2", NOW + 30).await.unwrap_err(),
            SessionError::SessionRevoked,
            "{reason}: the newest refresh token"
        );
        assert_eq!(
            keyed(ctx, &newest, "r-2", NOW + 31).await.unwrap_err(),
            SessionError::SessionRevoked,
            "{reason}: asked again"
        );
        // The answer to the rotation was lost, then the user ended the session: the same-key retry learns it too,
        // however late (P20.17), also after expiry. The answer issues and writes nothing.
        let before = session_state(&ctx.admin, &first).await;
        let window = NOW + 10 + session::RETRY_WINDOW_S;
        for at in [window, window + 1, NOW + 7 * 86_400, later] {
            assert_eq!(
                keyed(ctx, &first, "r-1", at).await.unwrap_err(),
                SessionError::SessionRevoked,
                "{reason}: the rotation retried at +{} s",
                at - NOW
            );
        }
        assert_eq!(
            session_state(&ctx.admin, &first).await,
            before,
            "{reason}: nothing issued, nothing written"
        );
        for at in [NOW + 30, window + 1, later] {
            assert_eq!(
                keyed(ctx, &first, "r-x", at).await.unwrap_err(),
                SessionError::RefreshReused,
                "{reason}: another key learns nothing"
            );
            assert_eq!(
                ctx.refresh(first.refresh_token.expose(), at)
                    .await
                    .unwrap_err(),
                SessionError::RefreshReused,
                "{reason}: no key learns nothing"
            );
        }
        assert_eq!(
            keyed(ctx, &newest, "r-2", later).await.unwrap_err(),
            SessionError::SessionRevoked,
            "{reason}: the user's decision wins over expiry"
        );
    }

    // A rotation the client already moved on from is not the newest one, even with its key inside the window.
    let first = ctx.login("lena", "moved-on", NOW).await;
    let second = keyed(ctx, &first, "m-1", NOW + 10).await.expect("rotate");
    keyed(ctx, &second, "m-2", NOW + 11).await.expect("rotate");
    session::revoke_all(&ctx.app, first.user, None, NOW + 12)
        .await
        .expect("revoke");
    for at in [NOW + 13, NOW + 11 + session::RETRY_WINDOW_S, later] {
        assert_eq!(
            keyed(ctx, &first, "m-1", at).await.unwrap_err(),
            SessionError::RefreshReused
        );
    }
    assert_eq!(
        keyed(ctx, &second, "m-2", NOW + 13).await.unwrap_err(),
        SessionError::SessionRevoked
    );

    // Sibling pairs of a retried rotation: either may be the one the client holds; the unused one a sibling's
    // first use superseded is not.
    let first = ctx.login("lena", "siblings", NOW).await;
    let a = keyed(ctx, &first, "s-1", NOW + 10).await.expect("rotate");
    let b = keyed(ctx, &first, "s-1", NOW + 11).await.expect("retry");
    let next = keyed(ctx, &a, "s-2", NOW + 12).await.expect("rotate");
    session::revoke_all(&ctx.app, first.user, None, NOW + 13)
        .await
        .expect("revoke");
    assert_ne!(
        keyed(ctx, &b, "s-3", NOW + 14).await.unwrap_err(),
        SessionError::SessionRevoked
    );
    assert_eq!(
        keyed(ctx, &next, "s-4", NOW + 14).await.unwrap_err(),
        SessionError::SessionRevoked
    );

    // Expired, never ended by the user; an unknown token.
    let expired = ctx.login("lena", "expired", NOW).await;
    assert_eq!(
        keyed(ctx, &expired, "e-1", later).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    assert_eq!(
        ctx.refresh("twr_unknown", NOW + 1).await.unwrap_err(),
        SessionError::Unauthenticated
    );

    // Sessions reuse detection ended: nobody decided to wipe this device.
    let first = ctx.login("lena", "reused", NOW).await;
    let stolen = keyed(ctx, &first, "u-1", NOW + 10).await.expect("rotate");
    assert_eq!(
        keyed(ctx, &first, "u-2", NOW + 11).await.unwrap_err(),
        SessionError::RefreshReused
    );
    assert_eq!(
        keyed(ctx, &stolen, "u-3", NOW + 12).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    let c = client("code-reused", MOBILE);
    let (_, code) = ctx.code(&identity("lena", NOW - 2), &c, NOW).await;
    let pair = ctx
        .redeem(&code, MOBILE, &c.verifier, NOW + 1)
        .await
        .expect("redeem");
    assert_eq!(
        ctx.redeem(&code, MOBILE, &c.verifier, NOW + 2)
            .await
            .unwrap_err(),
        SessionError::CodeReused
    );
    assert_eq!(
        keyed(ctx, &pair, "c-1", NOW + 3).await.unwrap_err(),
        SessionError::Unauthenticated
    );
}

async fn inactive_users_lose_access(ctx: &mut Ctx) {
    let pair = ctx.login("judy", "phone", NOW).await;
    ctx.admin
        .execute(AssertSqlSafe(format!(
            "UPDATE users SET status = 'suspended' WHERE id = '{}'",
            pair.user
        )))
        .await
        .expect("suspend");
    assert_eq!(
        ctx.auth(&pair, NOW + 5).await.unwrap_err(),
        SessionError::Unauthenticated
    );
    assert_eq!(
        ctx.refresh(pair.refresh_token.expose(), NOW + 5)
            .await
            .unwrap_err(),
        SessionError::Unauthenticated
    );
    let c = client("phone", MOBILE);
    let ids = ctx.ids.sign_in();
    let r = session::sign_in(
        &ctx.app,
        &ctx.policy,
        &uris(),
        &SignInRequest {
            identity: &identity("judy", NOW),
            client: &c.request,
            defaults: &defaults(),
            ids,
            new_users: auth::session::NewUsers::Open,
            bootstrap_code: None,
            now: NOW,
        },
    )
    .await;
    assert_eq!(r.unwrap_err(), SessionError::UserInactive);
}

async fn storage_holds_hashes_and_rls_scopes_rows(ctx: &mut Ctx) {
    let c = client("phone", MOBILE);
    let (user, code) = ctx.code(&identity("kim", NOW - 1), &c, NOW).await;
    let pair = ctx
        .redeem(&code, MOBILE, &c.verifier, NOW + 1)
        .await
        .expect("redeem");
    // No row of any auth table, nor the users table, holds a token, code or verifier as text.
    let dump: Vec<String> = sqlx::query_scalar(
        "SELECT row_to_json(t)::text FROM auth_tokens t UNION ALL SELECT row_to_json(c)::text FROM auth_codes c
         UNION ALL SELECT row_to_json(s)::text FROM auth_sessions s",
    )
    .fetch_all(&ctx.admin)
    .await
    .expect("dump");
    let dump = dump.join("\n");
    for secret in [
        pair.access_token.expose(),
        pair.refresh_token.expose(),
        code.as_str(),
        c.verifier.as_str(),
    ] {
        assert!(!dump.contains(secret), "plaintext secret stored");
        assert!(!dump.contains(&secret[4..]), "plaintext secret stored");
    }
    let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM auth_tokens WHERE access_hash = $1")
        .bind(pair.access_token.hash().to_vec())
        .fetch_one(&ctx.admin)
        .await
        .expect("hash");
    assert_eq!(stored, 1);

    // RLS: the application sees only the acting user's rows; no user bound → nothing.
    let count = |user: Option<UserId>, table: &'static str| {
        let app = ctx.app.clone();
        async move {
            let mut tx = app.begin().await.expect("tx");
            if let Some(u) = user {
                sqlx::query("SELECT set_config('towhom.user_id', $1, true)")
                    .bind(u.to_string())
                    .execute(&mut *tx)
                    .await
                    .expect("bind");
            }
            let n: i64 = sqlx::query_scalar(AssertSqlSafe(format!("SELECT count(*) FROM {table}")))
                .fetch_one(&mut *tx)
                .await
                .expect("count");
            let foreign: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
                "SELECT count(*) FROM {table} WHERE user_id IS DISTINCT FROM nullif(current_setting('towhom.user_id', true), '')::uuid"
            )))
            .fetch_one(&mut *tx)
            .await
            .expect("foreign");
            (n, foreign)
        }
    };
    for table in ["auth_sessions", "auth_codes", "auth_tokens"] {
        assert_eq!(count(None, table).await, (0, 0), "{table} without a user");
        let (n, foreign) = count(Some(user), table).await;
        assert!(n >= 1, "{table}: own rows visible");
        assert_eq!(foreign, 0, "{table}: no other user's rows");
    }

    // Privileges: codes and tokens change only through the resolver functions; inserting a row for another
    // user is refused by RLS; the resolver role cannot be assumed.
    let mut tx = ctx.app.begin().await.expect("tx");
    sqlx::query("SELECT set_config('towhom.user_id', $1, true)")
        .bind(user.to_string())
        .execute(&mut *tx)
        .await
        .expect("bind");
    for stmt in [
        "UPDATE auth_tokens SET rotated_at = NULL",
        "UPDATE auth_codes SET redeemed_at = NULL",
        "DELETE FROM auth_sessions",
    ] {
        let r = sqlx::query(stmt).execute(&mut *tx).await;
        let msg = r.expect_err(stmt).to_string();
        assert!(msg.contains("permission denied"), "{stmt}: {msg}");
        tx.rollback().await.expect("rollback");
        tx = ctx.app.begin().await.expect("tx");
        sqlx::query("SELECT set_config('towhom.user_id', $1, true)")
            .bind(user.to_string())
            .execute(&mut *tx)
            .await
            .expect("bind");
    }
    // The test pool's session user is a superuser, so `SET ROLE` cannot be probed here: check membership.
    let member: bool = sqlx::query_scalar(
        "SELECT pg_has_role('towhom_app', 'towhom_auth_resolver', 'MEMBER')
             OR pg_has_role('towhom_app', 'towhom_auth_resolver', 'USAGE')",
    )
    .fetch_one(&ctx.admin)
    .await
    .expect("membership");
    assert!(
        !member,
        "the application role must not be able to act as the resolver"
    );
    let foreign_user = pair.user.to_string().replace("5e55", "5e56");
    let r = sqlx::query(
        "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at)
         VALUES ('01900000-0000-7000-8000-0000000fffff', $1::uuid, 'x', 'web', now(), now() + interval '1 day')",
    )
    .bind(foreign_user)
    .execute(&mut *tx)
    .await;
    assert!(
        r.expect_err("foreign insert")
            .to_string()
            .contains("row-level security")
    );
}
