// SPDX-License-Identifier: AGPL-3.0-only
//! P12.21 acceptance: From aliases (owner decision KR39, ADR-0027) over the REST surface, against PostgreSQL and a
//! fake mail provider behind the seeded accounts.
//!
//! Expected behaviour comes from the owner decision (docs/todo/open-detail.md#p1201: "JMAP identities offered
//! automatically, user-declared aliases for IMAP/SMTP accounts, each verified once before use"), ADR-0027 and
//! contracts/openapi.yaml, not from the implementation:
//!
//! * a JMAP account lists its own address and the provider's identities (usable at once, never stored); a draft may
//!   use an identity as From (any letter case, Unicode included) and nothing else; a JMAP account declares no alias;
//! * an IMAP/SMTP account declares aliases: unverified and unusable until one test submission From the alias To the
//!   account's own address is accepted; a refused sender is `failed` and stays unusable; a transient answer is 503
//!   and changes nothing; a verified alias is never checked again; a removed alias is gone and unusable;
//! * duplicates (case-insensitive), the own address, malformed addresses and more than 20 aliases are refused;
//! * no alias address reaches the database in plaintext or the audit trail (I-06, field encryption);
//! * a read-only grantee is 403, an ungranted member, another tenant or a foreign alias 404 (cross-tenant negatives).
//! * P21.07: the account's name (docs/development/live-mvp/p21-wiring.md): set, read and removed by a manage grantee
//!   only; it goes into `From` of every address without a name of its own; the database and the audit trail never hold
//!   it in plain form; a name that could open a header is refused and changes nothing.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> String {
        serde_json::from_slice::<serde_json::Value>(&self.body)
            .ok()
            .and_then(|v| v["error"]["code"].as_str().map(str::to_owned))
            .unwrap_or_default()
    }

    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).expect("json")
    }

    fn show(&self) -> String {
        format!("{} {}", self.status, String::from_utf8_lossy(&self.body))
    }
}

async fn call(app: &Router, req: wire::Request, user: &str) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {}", token(user)));
    let body = match req.body {
        Some(json) => {
            b = b.header("content-type", "application/json");
            Body::from(json)
        }
        None => Body::empty(),
    };
    let res = tower::ServiceExt::oneshot(app.clone(), b.body(body).expect("request"))
        .await
        .expect("infallible");
    let status = res.status().as_u16();
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply { status, body }
}

/// ACCT_A (JMAP) is the owner's first account; ACCT_A2 becomes an IMAP/SMTP account here.
const OWN_A: &str = "gönderen@örnek.test";
const OWN_A2: &str = "imap-owner@alpha.test";
const ALIAS: &str = "Satış@Örnek.test";
const D1: &str = "01900000-0000-7000-8000-0000000da001";
const D2: &str = "01900000-0000-7000-8000-0000000da002";
const D3: &str = "01900000-0000-7000-8000-0000000da003";
const D4: &str = "01900000-0000-7000-8000-0000000da004";
const D5: &str = "01900000-0000-7000-8000-0000000da005";
const D6: &str = "01900000-0000-7000-8000-0000000da006";

struct Env {
    f: ApiFixture,
    mail: FakeMail,
    app: Router,
}

async fn env() -> Env {
    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, OWN_A).await;
    f.store_email(ORG_A, ACCT_A2, OWN_A2).await;
    f.store_email(ORG_B, ACCT_B, "b-owner@example.test").await;
    f.exec(&format!(
        "UPDATE mailbox_accounts SET protocol = 'imap' WHERE id = '{ACCT_A2}'"
    ))
    .await;
    let mail = FakeMail::new();
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()));
    let app = router(service, InstanceConfig::default());
    Env { f, mail, app }
}

fn draft(id: &str, account: &str, from: Option<&str>) -> wire::CreateDraftRequest {
    wire::CreateDraftRequest {
        attachments: None,
        original_message_id: None,
        draft_id: id.to_owned(),
        account_id: account.to_owned(),
        content: wire::DraftContent {
            to: vec!["friend@example.test".to_owned()],
            cc: Vec::new(),
            bcc: None,
            subject: "Hello".to_owned(),
            body_text: "Hi".to_owned(),
            body_html: None,
            inline_parts: None,
            from: from.map(str::to_owned),
        },
    }
}

fn header(raw: &str, name: &str) -> Vec<String> {
    let head = raw.split_once("\r\n\r\n").expect("head").0;
    head.replace("\r\n ", " ")
        .split("\r\n")
        .filter_map(|l| {
            let (n, v) = l.split_once(": ")?;
            n.eq_ignore_ascii_case(name).then(|| v.to_owned())
        })
        .collect()
}

impl Env {
    async fn list(&self, account: &str, user: &str) -> Reply {
        call(
            &self.app,
            wire::list_sender_addresses_request(account, None, Some(ORG_A)),
            user,
        )
        .await
    }

    async fn add(&self, account: &str, key: &str, address: &str, user: &str) -> Reply {
        call(
            &self.app,
            wire::add_sender_alias_request(
                account,
                key,
                None,
                Some(ORG_A),
                &wire::AddSenderAliasRequest {
                    address: address.to_owned(),
                },
            ),
            user,
        )
        .await
    }

    async fn name(&self, account: &str, name: &str, user: &str) -> Reply {
        call(
            &self.app,
            wire::set_sender_name_request(
                account,
                "k-name",
                None,
                Some(ORG_A),
                &wire::SetSenderNameRequest {
                    name: name.to_owned(),
                },
            ),
            user,
        )
        .await
    }

    async fn verify(&self, account: &str, alias: &str, key: &str, user: &str) -> Reply {
        call(
            &self.app,
            wire::verify_sender_alias_request(account, alias, key, None, Some(ORG_A)),
            user,
        )
        .await
    }

    async fn create(&self, id: &str, account: &str, from: Option<&str>) -> Reply {
        call(
            &self.app,
            wire::create_draft_request(
                &format!("k-{id}"),
                None,
                Some(ORG_A),
                &draft(id, account, from),
            ),
            U_OWNER_A,
        )
        .await
    }

    async fn draft_from(&self, id: &str, account: &str) -> Vec<String> {
        let key = self.f.draft_key(id).await;
        let raw = self
            .mail
            .raw(ORG_A, account, &key)
            .await
            .expect("provider copy");
        header(&String::from_utf8(raw).expect("utf-8"), "From")
    }
}

/// (address, source, status, usable) of a list answer.
fn rows(r: &Reply) -> Vec<(String, String, String, bool)> {
    r.json()["addresses"]
        .as_array()
        .expect("addresses")
        .iter()
        .map(|a| {
            (
                a["address"].as_str().unwrap_or_default().to_owned(),
                a["source"].as_str().unwrap_or_default().to_owned(),
                a["status"].as_str().unwrap_or_default().to_owned(),
                a["usable"].as_bool().unwrap_or_default(),
            )
        })
        .collect()
}

fn row(address: &str, source: &str, status: &str, usable: bool) -> (String, String, String, bool) {
    (
        address.to_owned(),
        source.to_owned(),
        status.to_owned(),
        usable,
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn jmap_identities_are_offered_and_only_they_may_be_from() {
    let e = env().await;
    e.mail.set_identities(
        ORG_A,
        ACCT_A,
        &[
            // The own address again (listed once), an alias with a name, one in other letter case.
            ("GÖNDEREN@ÖRNEK.test", ""),
            ("satış@örnek.test", "Satış Ekibi"),
            ("billing@example.test", ""),
        ],
    );

    let r = e.list(ACCT_A, U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(
        rows(&r),
        vec![
            row(OWN_A, "account", "verified", true),
            row("satış@örnek.test", "provider", "verified", true),
            row("billing@example.test", "provider", "verified", true),
        ]
    );
    assert_eq!(r.json()["addresses"][1]["name"], "Satış Ekibi");
    assert_eq!(
        r.json()["declarable"],
        false,
        "a JMAP account's aliases are its identities"
    );
    assert!(r.json()["addresses"][1].get("alias_id").is_none());

    // A draft From an identity, named in another letter case: the provider's own spelling is written,
    // with the name it carries (P21.07: "Satış Ekibi" as an encoded word).
    let r = e.create(D1, ACCT_A, Some(ALIAS)).await;
    assert_eq!(r.status, 201, "{}", r.show());
    assert_eq!(
        e.draft_from(D1, ACCT_A).await,
        vec!["=?UTF-8?B?U2F0xLHFnyBFa2liaQ==?= <satış@örnek.test>"]
    );
    // No from, or the own address: the own address.
    let r = e.create(D2, ACCT_A, None).await;
    assert_eq!(r.status, 201, "{}", r.show());
    assert_eq!(e.draft_from(D2, ACCT_A).await, vec![OWN_A]);

    // Anything else is 400 and nothing reaches the provider.
    let before = e.mail.draft_count(ORG_A, ACCT_A);
    for (id, from) in [
        (D3, "stranger@example.test"),
        (D4, "not an address"),
        (D5, "a@b\r\nBcc: x@y.test"),
    ] {
        let r = e.create(id, ACCT_A, Some(from)).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{from:?}: {}",
            r.show()
        );
    }
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), before);

    // The provider cannot be asked: listing and an identity From are 503, nothing saved.
    e.mail.fail_next_identities(ORG_A, ACCT_A);
    let r = e.list(ACCT_A, U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (503, "provider_unavailable"),
        "{}",
        r.show()
    );
    e.mail.fail_next_identities(ORG_A, ACCT_A);
    let r = e.create(D6, ACCT_A, Some("billing@example.test")).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (503, "provider_unavailable"),
        "{}",
        r.show()
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A), before);

    // A JMAP account declares no aliases; nothing was stored for it.
    let r = e
        .add(ACCT_A, "k-jmap", "extra@example.test", U_OWNER_A)
        .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );
    assert_eq!(e.f.count("SELECT count(*) FROM sender_aliases").await, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_imap_alias_is_usable_only_after_one_accepted_test_submission() {
    let e = env().await;
    // Only the own address at first.
    let r = e.list(ACCT_A2, U_OWNER_A).await;
    assert_eq!(rows(&r), vec![row(OWN_A2, "account", "verified", true)]);
    assert_eq!(r.json()["declarable"], true);

    // Declare: 201, unverified, not usable.
    let r = e.add(ACCT_A2, "k-a1", ALIAS, U_OWNER_A).await;
    assert_eq!(r.status, 201, "{}", r.show());
    let alias = r.json()["alias_id"].as_str().expect("alias id").to_owned();
    assert_eq!(
        (
            r.json()["status"].as_str(),
            r.json()["usable"].as_bool(),
            r.json()["source"].as_str()
        ),
        (Some("unverified"), Some(false), Some("declared"))
    );
    let r = e.list(ACCT_A2, U_OWNER_A).await;
    assert_eq!(
        rows(&r),
        vec![
            row(OWN_A2, "account", "verified", true),
            row(ALIAS, "declared", "unverified", false),
        ]
    );

    // Refused declarations: the same address in another case, the own address, malformed ones.
    let r = e.add(ACCT_A2, "k-a2", "satış@örnek.TEST", U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (409, "conflict"),
        "{}",
        r.show()
    );
    for (k, bad) in [
        ("k-a3", "IMAP-Owner@Alpha.test"),
        ("k-a4", "no-at-sign"),
        ("k-a5", "a@b\r\nX: y"),
        ("k-a6", ""),
    ] {
        let r = e.add(ACCT_A2, k, bad, U_OWNER_A).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{bad:?}: {}",
            r.show()
        );
    }

    // Unverified: a draft From it is 400, nothing at the provider.
    let r = e.create(D1, ACCT_A2, Some(ALIAS)).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );
    assert_eq!(e.mail.draft_count(ORG_A, ACCT_A2), 0);

    // A transient answer: 503, still unverified, nothing accepted.
    e.mail.fail_next_sender_check(ORG_A, ACCT_A2);
    let r = e.verify(ACCT_A2, &alias, "k-v0", U_OWNER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (503, "provider_unavailable"),
        "{}",
        r.show()
    );
    assert_eq!(rows(&e.list(ACCT_A2, U_OWNER_A).await)[1].2, "unverified");

    // Verify: one test message From the alias To the own address only; the alias is usable.
    let r = e.verify(ACCT_A2, &alias, "k-v1", U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(
        (r.json()["status"].as_str(), r.json()["usable"].as_bool()),
        (Some("verified"), Some(true))
    );
    assert!(
        r.json()["verified_at"]
            .as_str()
            .is_some_and(|t| t.ends_with('Z'))
    );
    let checks = e.mail.sender_checks(ORG_A, ACCT_A2);
    assert_eq!(checks.len(), 1);
    let check = String::from_utf8(checks[0].clone()).expect("utf-8");
    assert_eq!(header(&check, "From"), vec![ALIAS]);
    assert_eq!(header(&check, "To"), vec![OWN_A2]);
    assert!(header(&check, "Cc").is_empty() && header(&check, "Bcc").is_empty());

    // Verified once: a repeat answers at once, no second submission.
    let r = e.verify(ACCT_A2, &alias, "k-v2", U_OWNER_A).await;
    assert_eq!(
        (r.status, r.json()["status"].as_str()),
        (200, Some("verified"))
    );
    assert_eq!(e.mail.sender_checks(ORG_A, ACCT_A2).len(), 1);

    // A draft From the alias (named in another case; folding is locale-independent, so `I` stays `i`, never the
    // Turkish dotless `ı`): its stored spelling is written.
    let r = e.create(D2, ACCT_A2, Some("satış@ÖRNEK.TEST")).await;
    assert_eq!(r.status, 201, "{}", r.show());
    assert_eq!(e.draft_from(D2, ACCT_A2).await, vec![ALIAS]);

    // A refused sender: failed, unusable, verifiable again later.
    let r = e
        .add(ACCT_A2, "k-b1", "ceo@elsewhere.test", U_OWNER_A)
        .await;
    let refused = r.json()["alias_id"].as_str().expect("alias id").to_owned();
    e.mail.refuse_sender(ORG_A, ACCT_A2, "ceo@elsewhere.test");
    let r = e.verify(ACCT_A2, &refused, "k-v3", U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(
        (r.json()["status"].as_str(), r.json()["usable"].as_bool()),
        (Some("failed"), Some(false))
    );
    let r = e.create(D3, ACCT_A2, Some("ceo@elsewhere.test")).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );

    // Remove: gone from the list, unusable, a repeat is 404.
    let r = call(
        &e.app,
        wire::remove_sender_alias_request(ACCT_A2, &alias, "k-r1", None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!(
        (r.status, r.json()["alias_id"].as_str()),
        (200, Some(alias.as_str())),
        "{}",
        r.show()
    );
    let r = call(
        &e.app,
        wire::remove_sender_alias_request(ACCT_A2, &alias, "k-r2", None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    assert_eq!(
        rows(&e.list(ACCT_A2, U_OWNER_A).await),
        vec![
            row(OWN_A2, "account", "verified", true),
            row("ceo@elsewhere.test", "declared", "failed", false),
        ]
    );
    let r = e.create(D4, ACCT_A2, Some(ALIAS)).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );
    // Declared again after removal: a new, unverified alias.
    let r = e.add(ACCT_A2, "k-a7", ALIAS, U_OWNER_A).await;
    assert_eq!(
        (r.status, r.json()["status"].as_str()),
        (201, Some("unverified"))
    );

    // Audited (add, verify, remove) without the address; no address in plaintext anywhere in the database.
    assert!(
        e.f.count("SELECT count(*) FROM audit_events WHERE action LIKE 'account.alias.%'")
            .await
            >= 6
    );
    let hits =
        e.f.canary_hits(&["Satış@", "satış@", "ceo@elsewhere"])
            .await;
    assert!(hits.is_empty(), "alias stored in plaintext: {hits:?}");
}

/// The names of a list answer, in its order.
fn names(r: &Reply) -> Vec<Option<String>> {
    r.json()["addresses"]
        .as_array()
        .expect("addresses")
        .iter()
        .map(|a| a["name"].as_str().map(str::to_owned))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_account_name_is_set_read_sent_and_removed() {
    let e = env().await;
    let named = |n: &str| Some(n.to_owned());
    assert_eq!(names(&e.list(ACCT_A2, U_OWNER_A).await), vec![None]);

    let r = e.name(ACCT_A2, "  Canary-Ad Yilmaz ", U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert_eq!(
        (
            r.json()["name"].as_str(),
            r.json()["address"].as_str(),
            r.json()["source"].as_str()
        ),
        (Some("Canary-Ad Yilmaz"), Some(OWN_A2), Some("account"))
    );
    // A declared alias has no name of its own: it shows, and sends, the account's.
    let r = e.add(ACCT_A2, "k-n1", ALIAS, U_OWNER_A).await;
    let alias = r.json()["alias_id"].as_str().expect("alias id").to_owned();
    assert_eq!(r.json()["name"], "Canary-Ad Yilmaz");
    assert_eq!(
        e.verify(ACCT_A2, &alias, "k-n2", U_OWNER_A).await.status,
        200
    );
    assert_eq!(
        names(&e.list(ACCT_A2, U_OWNER_A).await),
        vec![named("Canary-Ad Yilmaz"); 2]
    );
    for (id, from, address) in [(D1, None, OWN_A2), (D2, Some(ALIAS), ALIAS)] {
        let r = e.create(id, ACCT_A2, from).await;
        assert_eq!(r.status, 201, "{}", r.show());
        assert_eq!(
            e.draft_from(id, ACCT_A2).await,
            vec![format!("\"Canary-Ad Yilmaz\" <{address}>")]
        );
    }

    // Refused names change nothing.
    for bad in [
        "Ayşe\r\nBcc: x@evil.test".to_owned(),
        "a\u{0}b".to_owned(),
        "a".repeat(257),
    ] {
        let r = e.name(ACCT_A2, &bad, U_OWNER_A).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "{bad:?}: {}",
            r.show()
        );
    }
    assert_eq!(
        names(&e.list(ACCT_A2, U_OWNER_A).await)[0],
        named("Canary-Ad Yilmaz")
    );
    // Another account of the same owner is untouched.
    assert_eq!(names(&e.list(ACCT_A, U_OWNER_A).await), vec![None]);

    // In no column in plain form, and audited without it; the same name again is no change.
    let hits = e.f.canary_hits(&["Canary-Ad"]).await;
    assert!(hits.is_empty(), "name stored in plaintext: {hits:?}");
    e.name(ACCT_A2, "Canary-Ad Yilmaz", U_OWNER_A).await;
    let events = "SELECT count(*) FROM audit_events WHERE action LIKE 'account.sender_name.%'";
    assert_eq!(e.f.count(events).await, 1);

    // Removed: the bare address again.
    let r = e.name(ACCT_A2, " ", U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    assert!(r.json().get("name").is_none(), "{}", r.show());
    assert_eq!(names(&e.list(ACCT_A2, U_OWNER_A).await), vec![None; 2]);
    let r = e.create(D3, ACCT_A2, None).await;
    assert_eq!(r.status, 201, "{}", r.show());
    assert_eq!(e.draft_from(D3, ACCT_A2).await, vec![OWN_A2]);
    assert_eq!(e.f.count(events).await, 2);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jmap_identity_keeps_its_own_name_and_the_others_use_the_accounts() {
    let e = env().await;
    e.mail.set_identities(
        ORG_A,
        ACCT_A,
        &[
            ("sales@example.test", "Sales Team"),
            ("billing@example.test", ""),
        ],
    );
    let r = e.name(ACCT_A, "Ayse", U_OWNER_A).await;
    assert_eq!(r.status, 200, "{}", r.show());
    let list = names(&e.list(ACCT_A, U_OWNER_A).await);
    let shown: Vec<_> = list.iter().map(|n| n.as_deref().unwrap_or("")).collect();
    assert_eq!(shown, vec!["Ayse", "Sales Team", "Ayse"]);
    for (id, from, name) in [
        (D1, None, "Ayse"),
        (D2, Some("sales@example.test"), "Sales Team"),
        (D3, Some("billing@example.test"), "Ayse"),
    ] {
        let r = e.create(id, ACCT_A, from).await;
        assert_eq!(r.status, 201, "{}", r.show());
        assert_eq!(
            e.draft_from(id, ACCT_A).await,
            vec![format!("\"{name}\" <{}>", from.unwrap_or(OWN_A))]
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_a_manage_grantee_names_an_account() {
    let e = env().await;
    // A read-only grantee: 403. An ungranted member, and a member who manages another account only: 404.
    let r = e.name(ACCT_A, "X", U_READER_A).await;
    assert_eq!((r.status, r.code().as_str()), (403, "scope_required"));
    for user in [U_TEAM_A, U_NOGRANT_A] {
        let r = e.name(ACCT_A2, "X", user).await;
        assert_eq!((r.status, r.code().as_str()), (404, "not_found"), "{user}");
    }
    // Another tenant, naming A or its own organization.
    for org in [Some(ORG_A), Some(ORG_B)] {
        let r = call(
            &e.app,
            wire::set_sender_name_request(
                ACCT_A2,
                "k-x",
                None,
                org,
                &wire::SetSenderNameRequest {
                    name: "X".to_owned(),
                },
            ),
            U_OWNER_B,
        )
        .await;
        assert_eq!((r.status, r.code().as_str()), (404, "not_found"), "{org:?}");
    }
    assert_eq!(
        e.f.count("SELECT count(*) FROM mailbox_accounts WHERE sender_name_enc IS NOT NULL")
            .await,
        0
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn at_most_twenty_aliases_per_account() {
    let e = env().await;
    for i in 0..20 {
        let r = e
            .add(
                ACCT_A2,
                &format!("k-m{i}"),
                &format!("alias-{i}@alpha.test"),
                U_OWNER_A,
            )
            .await;
        assert_eq!(r.status, 201, "{i}: {}", r.show());
    }
    let r = e
        .add(ACCT_A2, "k-m20", "alias-20@alpha.test", U_OWNER_A)
        .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (400, "bad_request"),
        "{}",
        r.show()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn scopes_and_cross_tenant_negatives() {
    let e = env().await;
    let r = e.add(ACCT_A2, "k-own", ALIAS, U_OWNER_A).await;
    let alias = r.json()["alias_id"].as_str().expect("alias id").to_owned();

    // A read-only grantee: the picker and every change are 403.
    let r = e.list(ACCT_A, U_READER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );
    let r = e.add(ACCT_A, "k-rd", "x@alpha.test", U_READER_A).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );
    // A manage grantee of another account (team member, manage on ACCT_A only): ACCT_A2 is unknown to them.
    for r in [
        e.list(ACCT_A2, U_TEAM_A).await,
        e.add(ACCT_A2, "k-tm", "x@alpha.test", U_TEAM_A).await,
        e.verify(ACCT_A2, &alias, "k-tv", U_TEAM_A).await,
        e.list(ACCT_A2, U_NOGRANT_A).await,
    ] {
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{}",
            r.show()
        );
    }
    // Another tenant: naming A, or naming A's account and alias from its own organization.
    for org in [Some(ORG_A), Some(ORG_B)] {
        let r = call(
            &e.app,
            wire::list_sender_addresses_request(ACCT_A2, None, org),
            U_OWNER_B,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{}",
            r.show()
        );
        let r = call(
            &e.app,
            wire::remove_sender_alias_request(ACCT_A2, &alias, "k-x", None, org),
            U_OWNER_B,
        )
        .await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (404, "not_found"),
            "{}",
            r.show()
        );
    }
    // B's owner on its own account cannot reach A's alias through it.
    let r = call(
        &e.app,
        wire::verify_sender_alias_request(ACCT_B, &alias, "k-bv", None, Some(ORG_B)),
        U_OWNER_B,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (404, "not_found"),
        "{}",
        r.show()
    );
    // The owner's alias is still there and unverified; nothing was submitted.
    assert_eq!(rows(&e.list(ACCT_A2, U_OWNER_A).await)[1].2, "unverified");
    assert!(e.mail.sender_checks(ORG_A, ACCT_A2).is_empty());
}
