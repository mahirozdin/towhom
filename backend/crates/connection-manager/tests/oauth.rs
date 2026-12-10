// SPDX-License-Identifier: AGPL-3.0-only
//! P8.05 acceptance, refresh leg: XOAUTH2 access tokens with single-flight refresh against a mock token endpoint
//! that rotates refresh tokens and refuses a reused one (`invalid_grant`, as RFC 9700 §4.14.2 recommends and
//! Microsoft does for revoked grants). Expected values come from the request (one refresh however many callers,
//! reconnect on a dead grant, admin consent named, transient retried), never from the code.
//!
//! * 32 concurrent callers on an expiring token → exactly one refresh; all get the new token.
//! * A fresh token → no refresh. A token inside the refresh margin → refresh.
//! * 16 concurrent "token rejected" reports of the same token → one refresh; a report of an already replaced
//!   token → no refresh.
//! * `invalid_grant` → reconnect required, row `revoked`; `AADSTS90094` → admin consent required, `revoked`; no
//!   answer or `503` → transient, `failed`; another account refreshes independently.
//! * Vault-backed (PostgreSQL): the token set round-trips through the vault, a refresh re-seals it with
//!   `refresh_status = ok`, a dead grant sets `revoked`, a password credential is not an OAuth token set.

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use auth::mailbox_oauth::{MailOAuthClient, TokenSet};
use connection_manager::oauth::{
    AccessError, TokenEndpoint, TokenRefresher, TokenStore, VaultTokens,
};
use domain::id::{MailboxAccountId, OrganizationId};
use sqlx::{AssertSqlSafe, Executor, Row};
use storage::VAULT_ROLE;
use storage::harness::{self, TestServer};
use storage::vault::{AuthMethod, FileKek, RefreshStatus, SecretBytes, VaultWriter};

const ORG: &str = "01900000-0000-7000-8000-0000000000a0";
const ACCT: &str = "01900000-0000-7000-8000-0000000000a1";
const ACCT2: &str = "01900000-0000-7000-8000-0000000000a2";
const NOW: i64 = 1_796_000_000;
const IMAP: &str = "https://outlook.office.com/IMAP.AccessAsUser.All";
const SMTP: &str = "https://outlook.office.com/SMTP.Send";

fn org() -> OrganizationId {
    ORG.parse().unwrap()
}
fn acct(s: &str) -> MailboxAccountId {
    s.parse().unwrap()
}

fn client() -> MailOAuthClient {
    MailOAuthClient::new(
        "https://login.example.test/{tenantid}/v2.0",
        "towhom-mail-client",
        "https://login.example.test/common/oauth2/v2.0/authorize",
        "https://login.example.test/common/oauth2/v2.0/token",
        "https://api.towhom.test/v1/oauth/mail/callback",
        &[IMAP, SMTP, "offline_access"],
    )
    .unwrap()
}

fn tokens(access: &str, refresh: &str, expires_at: i64) -> TokenSet {
    TokenSet::from_vault_bytes(
        format!(r#"{{"v":1,"access_token":"{access}","refresh_token":"{refresh}","expires_at":{expires_at}}}"#)
            .as_bytes(),
    )
    .unwrap()
}

fn form_value(form: &str, name: &str) -> String {
    form.split('&')
        .find_map(|kv| {
            kv.split_once('=')
                .filter(|(k, _)| *k == name)
                .map(|(_, v)| v.to_owned())
        })
        .unwrap_or_default()
}

/// How the mock token endpoint answers.
#[derive(Clone)]
enum Mode {
    /// Rotate: the presented refresh token must be the current one (reuse → `invalid_grant`).
    Rotate,
    /// A fixed answer.
    Fixed(u16, &'static str),
    /// No answer at all (network failure).
    Down,
}

/// A mock IdP token endpoint: counts calls, takes a while to answer (so concurrent callers overlap).
struct MockTokenEndpoint {
    calls: AtomicUsize,
    mode: Mutex<Mode>,
    valid_refresh: Mutex<HashMap<String, u32>>,
    next: AtomicUsize,
}

impl MockTokenEndpoint {
    fn new(valid: &[&str]) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            mode: Mutex::new(Mode::Rotate),
            valid_refresh: Mutex::new(valid.iter().map(|r| ((*r).to_owned(), 0)).collect()),
            next: AtomicUsize::new(100),
        }
    }
    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl TokenEndpoint for MockTokenEndpoint {
    async fn post_form(&self, form: &str) -> Result<(u16, String), ()> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(form_value(form, "grant_type"), "refresh_token");
        let mode = self.mode.lock().unwrap().clone();
        match mode {
            Mode::Down => Err(()),
            Mode::Fixed(status, body) => Ok((status, body.to_owned())),
            Mode::Rotate => {
                let presented = form_value(form, "refresh_token");
                let mut valid = self.valid_refresh.lock().unwrap();
                if valid.remove(&presented).is_none() {
                    return Ok((
                        400,
                        r#"{"error":"invalid_grant","error_description":"AADSTS70008: expired","error_codes":[70008]}"#
                            .into(),
                    ));
                }
                let n = self.next.fetch_add(1, Ordering::SeqCst);
                let refresh = format!("refresh-{n}");
                valid.insert(refresh.clone(), 0);
                Ok((
                    200,
                    format!(
                        r#"{{"token_type":"Bearer","expires_in":3600,"scope":"{IMAP} {SMTP}","access_token":"access-{n}","refresh_token":"{refresh}"}}"#
                    ),
                ))
            }
        }
    }
}

/// An in-memory token store that records the refresh states it was given.
#[derive(Default)]
struct MemoryStore {
    sets: Mutex<HashMap<MailboxAccountId, TokenSet>>,
    marks: Mutex<Vec<(MailboxAccountId, RefreshStatus)>>,
    saves: AtomicUsize,
}

impl MemoryStore {
    fn with(sets: &[(&str, TokenSet)]) -> Self {
        let s = Self::default();
        for (a, t) in sets {
            s.sets.lock().unwrap().insert(acct(a), t.clone());
        }
        s
    }
    fn last_mark(&self, a: &str) -> Option<RefreshStatus> {
        self.marks
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(x, _)| *x == acct(a))
            .map(|(_, s)| *s)
    }
}

impl TokenStore for MemoryStore {
    async fn load(
        &self,
        _: OrganizationId,
        account: MailboxAccountId,
    ) -> Result<TokenSet, AccessError> {
        self.sets
            .lock()
            .unwrap()
            .get(&account)
            .cloned()
            .ok_or(AccessError::NotOAuth)
    }
    async fn save(
        &self,
        _: OrganizationId,
        account: MailboxAccountId,
        tokens: &TokenSet,
    ) -> Result<(), AccessError> {
        self.saves.fetch_add(1, Ordering::SeqCst);
        self.sets.lock().unwrap().insert(account, tokens.clone());
        self.marks
            .lock()
            .unwrap()
            .push((account, RefreshStatus::Ok));
        Ok(())
    }
    async fn mark(
        &self,
        _: OrganizationId,
        account: MailboxAccountId,
        status: RefreshStatus,
    ) -> Result<(), AccessError> {
        self.marks.lock().unwrap().push((account, status));
        Ok(())
    }
}

type Refresher = TokenRefresher<Arc<MockTokenEndpoint>, MemoryStore>;

fn refresher(endpoint: &Arc<MockTokenEndpoint>, store: MemoryStore) -> Arc<Refresher> {
    Arc::new(TokenRefresher::new(client(), endpoint.clone(), store))
}

#[tokio::test]
async fn concurrent_callers_share_one_refresh() {
    let endpoint = Arc::new(MockTokenEndpoint::new(&["refresh-1"]));
    // Expires in 60 s: inside the 5-minute margin.
    let r = refresher(
        &endpoint,
        MemoryStore::with(&[(ACCT, tokens("access-1", "refresh-1", NOW + 60))]),
    );
    let mut tasks = Vec::new();
    for _ in 0..32 {
        let r = r.clone();
        tasks.push(tokio::spawn(async move {
            r.access_token(org(), acct(ACCT), NOW).await
        }));
    }
    for t in tasks {
        assert_eq!(t.await.unwrap().expect("token").expose(), "access-100");
    }
    assert_eq!(endpoint.calls(), 1, "single flight");
    assert_eq!(r.store().saves.load(Ordering::SeqCst), 1);
    assert_eq!(r.store().last_mark(ACCT), Some(RefreshStatus::Ok));
    // The rotated refresh token is the one stored.
    let stored = r.store().sets.lock().unwrap()[&acct(ACCT)].clone();
    assert_eq!(stored.expires_at(), NOW + 3600);
    let debug = format!(
        "{:?}",
        r.access_token(org(), acct(ACCT), NOW).await.unwrap()
    );
    assert!(!debug.contains("access-100"), "{debug}");
    assert_eq!(endpoint.calls(), 1, "now fresh: no refresh");
}

#[tokio::test]
async fn a_fresh_token_is_used_as_is_and_the_margin_triggers_refresh() {
    let endpoint = Arc::new(MockTokenEndpoint::new(&["refresh-1"]));
    let r = refresher(
        &endpoint,
        MemoryStore::with(&[(ACCT, tokens("access-1", "refresh-1", NOW + 301))]),
    );
    assert_eq!(
        r.access_token(org(), acct(ACCT), NOW)
            .await
            .unwrap()
            .expose(),
        "access-1"
    );
    assert_eq!(endpoint.calls(), 0);
    assert_eq!(
        r.access_token(org(), acct(ACCT), NOW + 1)
            .await
            .unwrap()
            .expose(),
        "access-100"
    );
    assert_eq!(endpoint.calls(), 1);
}

#[tokio::test]
async fn rejected_token_reports_refresh_once() {
    let endpoint = Arc::new(MockTokenEndpoint::new(&["refresh-1"]));
    let r = refresher(
        &endpoint,
        MemoryStore::with(&[(ACCT, tokens("access-1", "refresh-1", NOW + 3000))]),
    );
    let mut tasks = Vec::new();
    for _ in 0..16 {
        let r = r.clone();
        tasks.push(tokio::spawn(async move {
            r.after_rejection(org(), acct(ACCT), "access-1", NOW).await
        }));
    }
    for t in tasks {
        assert_eq!(t.await.unwrap().expect("token").expose(), "access-100");
    }
    assert_eq!(endpoint.calls(), 1);
    // A late report of the old token gets the new one without another refresh.
    assert_eq!(
        r.after_rejection(org(), acct(ACCT), "access-1", NOW)
            .await
            .unwrap()
            .expose(),
        "access-100"
    );
    assert_eq!(endpoint.calls(), 1);
}

#[tokio::test]
async fn a_dead_grant_requires_reconnect_and_marks_revoked() {
    // The stored refresh token is not valid at the IdP any more (revoked).
    let endpoint = Arc::new(MockTokenEndpoint::new(&[]));
    let r = refresher(
        &endpoint,
        MemoryStore::with(&[(ACCT, tokens("access-1", "refresh-1", NOW))]),
    );
    let err = r.access_token(org(), acct(ACCT), NOW).await.unwrap_err();
    assert_eq!(err, AccessError::ReconnectRequired);
    assert_eq!(err.code(), "oauth_reconnect_required");
    assert_eq!(r.store().last_mark(ACCT), Some(RefreshStatus::Revoked));
    assert_eq!(r.store().saves.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn admin_consent_transient_and_down_are_told_apart() {
    let cases: Vec<(Mode, AccessError, RefreshStatus)> = vec![
        (
            Mode::Fixed(
                400,
                r#"{"error":"invalid_grant","error_description":"AADSTS90094: The grant requires admin permission.","error_codes":[90094]}"#,
            ),
            AccessError::AdminConsentRequired,
            RefreshStatus::Revoked,
        ),
        (
            Mode::Fixed(503, r#"{"error":"temporarily_unavailable"}"#),
            AccessError::Transient,
            RefreshStatus::Failed,
        ),
        (Mode::Down, AccessError::Transient, RefreshStatus::Failed),
        (
            Mode::Fixed(401, r#"{"error":"invalid_client","error_codes":[7000215]}"#),
            AccessError::ClientRejected,
            RefreshStatus::Failed,
        ),
    ];
    for (mode, expected, mark) in cases {
        let endpoint = Arc::new(MockTokenEndpoint::new(&["refresh-1"]));
        *endpoint.mode.lock().unwrap() = mode;
        let r = refresher(
            &endpoint,
            MemoryStore::with(&[(ACCT, tokens("access-1", "refresh-1", NOW))]),
        );
        assert_eq!(
            r.access_token(org(), acct(ACCT), NOW).await.unwrap_err(),
            expected
        );
        assert_eq!(r.store().last_mark(ACCT), Some(mark), "{expected:?}");
    }
}

#[tokio::test]
async fn accounts_refresh_independently() {
    let endpoint = Arc::new(MockTokenEndpoint::new(&["refresh-1", "refresh-2"]));
    let r = refresher(
        &endpoint,
        MemoryStore::with(&[
            (ACCT, tokens("access-1", "refresh-1", NOW)),
            (ACCT2, tokens("access-2", "refresh-2", NOW)),
        ]),
    );
    let (a, b) = tokio::join!(
        r.access_token(org(), acct(ACCT), NOW),
        r.access_token(org(), acct(ACCT2), NOW)
    );
    assert_ne!(a.unwrap().expose(), b.unwrap().expose());
    assert_eq!(endpoint.calls(), 2);
}

const ROOT: &[u8] = b"vault-root-secret-version-1-0123456789";

#[tokio::test]
async fn vault_backed_refresh_reseals_and_marks() {
    let server = TestServer::start().await.expect("test database");
    let db = server.fresh_db().await.expect("db");
    storage::migrate(&db).await.expect("migrate");
    let mut sql = format!(
        "INSERT INTO organizations (id, kind, name, data_region) VALUES ('{ORG}', 'company', 'Org', 'eu');"
    );
    for (i, a) in [ACCT, ACCT2].iter().enumerate() {
        sql += &format!(
            "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol,
                 external_identity_hash, identity_key_version, email_enc)
             VALUES ('{a}', '{ORG}', 'personal', 'outlook', 'imap', decode(repeat('{i}{i}', 32), 'hex'), 1,
                     decode('01' || repeat('ab', 48), 'hex'));"
        );
    }
    db.execute(AssertSqlSafe(sql)).await.expect("fixture");
    let vault_login = harness::login_pool(&db, VAULT_ROLE)
        .await
        .expect("vault login");
    let kek = Arc::new(FileKek::from_roots(&[(1, ROOT)], 1).expect("kek"));
    let writer = VaultWriter::new(vault_login.clone(), kek.clone());
    let initial = tokens("access-1", "refresh-1", NOW + 10);
    writer
        .store(
            org(),
            acct(ACCT),
            AuthMethod::OAuth2,
            &SecretBytes::new(initial.to_vault_bytes().to_vec()),
        )
        .await
        .expect("store oauth");
    writer
        .store(
            org(),
            acct(ACCT2),
            AuthMethod::AppPassword,
            &SecretBytes::copy_from_str("app pw"),
        )
        .await
        .expect("store app password");

    let status = |a: &'static str| {
        let db = db.clone();
        async move {
            sqlx::query(
                "SELECT refresh_status FROM provider_secrets WHERE mailbox_account_id = $1::uuid",
            )
            .bind(a)
            .fetch_one(&db)
            .await
            .expect("status")
            .get::<String, _>(0)
        }
    };

    let endpoint = Arc::new(MockTokenEndpoint::new(&["refresh-1"]));
    let r = TokenRefresher::new(
        client(),
        endpoint.clone(),
        VaultTokens::new(vault_login.clone(), kek.clone()),
    );
    assert_eq!(r.store().load(org(), acct(ACCT)).await.unwrap(), initial);
    assert_eq!(
        r.access_token(org(), acct(ACCT), NOW)
            .await
            .unwrap()
            .expose(),
        "access-100"
    );
    assert_eq!(endpoint.calls(), 1);
    assert_eq!(status(ACCT).await, "ok");
    // The new set is what the vault holds now; the next call needs no refresh.
    assert_eq!(
        r.access_token(org(), acct(ACCT), NOW)
            .await
            .unwrap()
            .expose(),
        "access-100"
    );
    assert_eq!(endpoint.calls(), 1);
    // The ciphertext never contains the token in clear.
    let raw: Vec<u8> =
        sqlx::query("SELECT ciphertext FROM provider_secrets WHERE mailbox_account_id = $1::uuid")
            .bind(ACCT)
            .fetch_one(&db)
            .await
            .unwrap()
            .get(0);
    assert!(!raw.windows(10).any(|w| w == b"access-100"));

    // The grant dies at the IdP: reconnect required, row revoked.
    endpoint.valid_refresh.lock().unwrap().clear();
    let err = r
        .after_rejection(org(), acct(ACCT), "access-100", NOW)
        .await
        .unwrap_err();
    assert_eq!(err, AccessError::ReconnectRequired);
    assert_eq!(status(ACCT).await, "revoked");

    // An app-password account has no token set; its refresh state is untouched.
    assert_eq!(
        r.access_token(org(), acct(ACCT2), NOW).await.unwrap_err(),
        AccessError::NotOAuth
    );
    assert_eq!(status(ACCT2).await, "not_applicable");
    assert!(
        !writer
            .set_refresh_status(org(), acct(ACCT2), RefreshStatus::Revoked)
            .await
            .unwrap()
    );
}
