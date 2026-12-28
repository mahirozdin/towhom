// SPDX-License-Identifier: AGPL-3.0-only
//! P17.03 acceptance — the privacy lifecycle (E08): account deletion from request to erase, sign-in while a request
//! is pending, the organization rule of owner decision KR44, and the full leak scan including a backup, against
//! PostgreSQL.
//!
//! Expected behaviour comes from the task and its sources, not from the implementation: ADR-0015 (deletion
//! completed within 30 days, legal exceptions: billing ledger, audit window; a restore re-applies tombstones and
//! revocations), blueprint §9.2 (account deletion and export are tested end to end; disconnect cascade), KR44
//! ("a personal organization and a single-member team organization are deleted whole, from other organizations
//! only the membership is removed; the owner of a team organization with other active or invited members gets
//! `409 owner_of_team` and must remove them first") and docs/architecture/data-model.md (tenancy, retention):
//!
//! * the owner of a team organization that still has other members (active or only invited) is refused with
//!   `409 owner_of_team`; nothing is recorded and nobody is signed out;
//! * from an accepted request on the account is pending deletion: the caller's tokens are refused and a new
//!   sign-in with the same identity is refused;
//! * the runner erases a member of two team organizations by removing only their memberships (the
//!   organizations, their accounts and the other members are untouched) and erases a personal organization whole
//!   (its mailbox accounts with the disconnect cascade, every tenant row deleted, tombstoned or revoked); the
//!   billing ledger and the audit trail stay (legal exceptions); the user's BYOK keys, consent records and
//!   sessions are gone, the user is a tombstone without its identity, and every request completes;
//! * once erased, the same identity signs up as a new, empty account;
//! * when an owner's last other member (an invitation) is withdrawn, their request is accepted and the now
//!   single-member team organization is erased whole;
//! * when an owner's team gains a member again between the request and the runner, the requests fail and the
//!   account is `active` again (the owner signs in), not locked in pending deletion; both commit in one
//!   transaction, so a failure in between leaves the requests `running` for a retry (P17.19);
//! * leak scan: no canary of the erased users is in the database, and none is in a backup taken after the erase
//!   (decrypted by restoring it); a backup taken before the erase, restored with a later replay set, does not
//!   bring a session, key, membership or the account of an erased user back to life.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use auth::oidc::VerifiedIdentity;
use auth::session::{
    ClientRequest, Device, NewAccountDefaults, RedirectUris, SessionError, SessionPolicy,
    SignInIds, SignInRequest,
};
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use domain::id::{MembershipId, OrganizationId, UserId, Uuid};
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

const BYOK_KEY: &str = "canary-BYOK-p1703-41c9e7";
const CONSENT_CANARY: &str = "canary-consent-p1703-7c1e";
const ISSUER: &str = "https://id.example.test";
const CREDIT_P: &str = "01900000-0000-7000-8000-0000017030c1";
const INVITE_B: &str = "01900000-0000-7000-8000-00000003b0e1";

/// Tables whose rows stay after an organization is erased (ADR-0015 legal exceptions and the request records).
const RETAINED: &[&str] = &[
    "audit_events",
    "credit_ledger",
    "subscriptions",
    "entitlements",
    "deletion_jobs",
];

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> (u16, String) {
        let v: serde_json::Value = serde_json::from_slice(&self.body).unwrap_or_default();
        (
            self.status,
            v["error"]["code"].as_str().unwrap_or_default().to_owned(),
        )
    }

    fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

async fn call(app: &Router, req: wire::Request, bearer: &str) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {bearer}"));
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

fn uuid(s: &str) -> Uuid {
    s.parse().expect("uuid")
}

/// A product sign-in of the fixture identity `subject` (the identity provider already verified it).
async fn sign_in(
    f: &ApiFixture,
    subject: &str,
    n: u8,
) -> Result<auth::session::SignIn, SessionError> {
    let identity = VerifiedIdentity {
        issuer: ISSUER.to_owned(),
        subject: subject.to_owned(),
        authenticated_at: 1_800_000_000,
    };
    let client = ClientRequest {
        redirect_uri: "https://app.example.test/callback".to_owned(),
        code_challenge: "A".repeat(43),
        code_challenge_method: "S256".to_owned(),
        device: Device {
            device_id: format!("p1703-device-{n}"),
            platform: "web".to_owned(),
        },
    };
    let defaults = NewAccountDefaults {
        locale: "en".to_owned(),
        organization_name: "Personal".to_owned(),
        data_region: "eu".to_owned(),
    };
    let ids = SignInIds {
        code: uuid(&format!("01900000-0000-7000-8000-0000017031{n:02x}")),
        user: UserId::from_uuid(uuid(&format!("01900000-0000-7000-8000-0000017032{n:02x}"))),
        organization: OrganizationId::from_uuid(uuid(&format!(
            "01900000-0000-7000-8000-0000017033{n:02x}"
        ))),
        membership: MembershipId::from_uuid(uuid(&format!(
            "01900000-0000-7000-8000-0000017034{n:02x}"
        ))),
    };
    auth::session::sign_in(
        f.app_pool(),
        &SessionPolicy::default(),
        &RedirectUris(vec!["https://app.example.test/callback".to_owned()]),
        &SignInRequest {
            identity: &identity,
            client: &client,
            defaults: &defaults,
            ids,
            new_users: auth::session::NewUsers::Open,
            bootstrap_code: None,
            now: 1_800_000_000,
        },
    )
    .await
}

fn put_body() -> wire::ByokKeyPut {
    wire::ByokKeyPut {
        key: BYOK_KEY.to_owned(),
        base_url: None,
        consent: wire::ByokConsentInput {
            accepted: true,
            version: "byok-consent-2026-12".to_owned(),
        },
    }
}

/// The tables with column `column`, as `(table, has deleted_at, has revoked_at)` (from the catalog, so a table
/// added later is covered).
async fn tables_with(f: &ApiFixture, column: &str) -> Vec<(String, bool, bool)> {
    f.texts(&format!(
        "SELECT c.table_name::text || '|' || bool_or(c.column_name = 'deleted_at')::text || '|'
                || bool_or(c.column_name = 'revoked_at')::text
           FROM information_schema.columns c
           JOIN information_schema.tables t USING (table_schema, table_name)
          WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
            AND c.table_name IN (SELECT table_name FROM information_schema.columns
                                  WHERE table_schema = 'public' AND column_name = '{column}')
          GROUP BY c.table_name ORDER BY 1"
    ))
    .await
    .into_iter()
    .map(|row| {
        let mut p = row.split('|');
        let t = p.next().unwrap_or_default().to_owned();
        (t, p.next() == Some("true"), p.next() == Some("true"))
    })
    .collect()
}

/// `"<table>: <n>"` for every table with `column` where rows with `column = value` are still live (neither
/// deleted, tombstoned nor revoked), skipping `skip`.
async fn live_rows(f: &ApiFixture, column: &str, value: &str, skip: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    for (t, deleted, revoked) in tables_with(f, column).await {
        if skip.contains(&t.as_str()) {
            continue;
        }
        let mut sql = format!("SELECT count(*) FROM \"{t}\" WHERE {column} = '{value}'");
        if deleted {
            sql += " AND deleted_at IS NULL";
        }
        if revoked {
            sql += " AND revoked_at IS NULL";
        }
        let n = f.count(&sql).await;
        if n > 0 {
            out.push(format!("{t}: {n}"));
        }
    }
    out
}

/// Live rows of organization `org` in every tenant table outside [`RETAINED`], and the organization itself.
async fn live_rows_of_org(f: &ApiFixture, org: &str) -> Vec<String> {
    let mut out = live_rows(f, "organization_id", org, RETAINED).await;
    if f.count(&format!(
        "SELECT count(*) FROM organizations WHERE id = '{org}' AND deleted_at IS NULL"
    ))
    .await
        > 0
    {
        out.push("organizations: 1".to_owned());
    }
    out
}

/// Live rows about `user` in every table with a `user_id` (sessions must be revoked, memberships tombstoned,
/// devices revoked; the auth code and token rows hang off revoked sessions), and the user itself.
async fn live_rows_of_user(f: &ApiFixture, user: &str) -> Vec<String> {
    let mut out = live_rows(f, "user_id", user, &["auth_tokens", "auth_codes"]).await;
    if f.count(&format!(
        "SELECT count(*) FROM users WHERE id = '{user}' AND deleted_at IS NULL"
    ))
    .await
        > 0
    {
        out.push("users: 1".to_owned());
    }
    out
}

#[tokio::test(flavor = "multi_thread")]
async fn e08_account_deletion_lifecycle() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.with_byok().await.expect("byok service");
    let app = router(service.clone(), InstanceConfig::default());
    let owner_a = token(U_OWNER_A);
    let owner_b = token(U_OWNER_B);
    let reader = token(U_READER_A);
    let personal = token(U_PERSONAL);
    let jobs = || f.count("SELECT count(*) FROM deletion_jobs");
    for u in [U_OWNER_A, U_OWNER_B, U_READER_A, U_PERSONAL] {
        f.set_authenticated_ago(u, 0).await;
    }

    // Seed: ORG_B has an open invitation; consent records, a billing entry and devices of the users to erase.
    f.exec(&format!(
        "INSERT INTO memberships (id, organization_id, user_id, role, status)
         VALUES ('{INVITE_B}', '{ORG_B}', '{U_OUTSIDER}', 'member', 'invited');
         INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES (uuidv7(), '{ORG_A}', '{U_READER_A}', 'ai_processing', '{CONSENT_CANARY}', 'granted'),
                (uuidv7(), '{ORG_B}', '{U_READER_A}', 'notification_previews', '{CONSENT_CANARY}', 'granted'),
                (uuidv7(), '{ORG_P}', '{U_PERSONAL}', 'ai_processing', '{CONSENT_CANARY}', 'granted'),
                (uuidv7(), '{ORG_A}', '{U_OWNER_A}', 'ai_processing', 'kept-1', 'granted');
         INSERT INTO credit_ledger (id, organization_id, event_id, idempotency_ref, amount_units, type)
         VALUES ('{CREDIT_P}', '{ORG_P}', uuidv7(), 'p1703-grant', 100, 'grant');
         INSERT INTO devices (id, organization_id, user_id, device_id, platform)
         VALUES (uuidv7(), '{ORG_A}', '{U_READER_A}', 'p1703-reader', 'android'),
                (uuidv7(), '{ORG_P}', '{U_PERSONAL}', 'p1703-personal', 'ios');"
    ))
    .await;
    for (org, t) in [(ORG_A, &reader), (ORG_B, &reader), (ORG_P, &personal)] {
        let r = call(
            &app,
            wire::put_byok_key_request(
                "own",
                &format!("byok-{org}-{t}"),
                None,
                Some(org),
                &put_body(),
            ),
            t,
        )
        .await;
        assert_eq!(r.status, 200, "{}", r.text());
    }
    assert_eq!(f.count("SELECT count(*) FROM byok_secrets").await, 3);

    // A backup before any erase, for the restore-with-purge check at the end.
    let before = f.backup().await;

    // ---------------------------------------------------------------- KR44: owners of a team with other members
    for (t, org) in [(&owner_a, ORG_A), (&owner_b, ORG_B)] {
        let r = call(
            &app,
            wire::request_account_deletion_request("del-owner", None, Some(org)),
            t,
        )
        .await;
        assert_eq!(r.code(), (409, "owner_of_team".to_owned()), "{}", r.text());
    }
    assert_eq!(jobs().await, 0, "a refused owner records nothing");
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'privacy.deletion.request' AND outcome = 'denied'"
        )
        .await,
        2
    );
    for (t, org) in [(&owner_a, ORG_A), (&owner_b, ORG_B), (&reader, ORG_A)] {
        assert_eq!(
            call(&app, wire::get_me_request(None, Some(org)), t)
                .await
                .status,
            200,
            "a refused request signs nobody out"
        );
    }

    // ---------------------------------------------------------------- requests: pending deletion
    let r = call(
        &app,
        wire::request_account_deletion_request("del-reader", None, Some(ORG_A)),
        &reader,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.text());
    let r = call(
        &app,
        wire::request_account_deletion_request("del-personal", None, None),
        &personal,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.text());
    assert_eq!(jobs().await, 2);

    // While pending: tokens refused (also one issued behind the back), a new sign-in refused.
    let sneaky = f.sign_in_device(U_READER_A, "p1703-sneaky").await;
    f.exec(&format!(
        "INSERT INTO auth_tokens (id, session_id, user_id, access_hash, access_expires_at, refresh_hash,
                                  refresh_expires_at)
         VALUES (uuidv7(), '{sneaky}', '{U_READER_A}', sha256(convert_to('{}p1703_sneaky', 'UTF8')),
                 now() + interval '1 day', sha256(convert_to('twr_p1703_sneaky', 'UTF8')), now() + interval '1 day')",
        auth::session::ACCESS_PREFIX
    ))
    .await;
    let sneaky_token = format!("{}p1703_sneaky", auth::session::ACCESS_PREFIX);
    for t in [&reader, &sneaky_token] {
        assert_eq!(
            call(&app, wire::get_me_request(None, Some(ORG_B)), t)
                .await
                .code(),
            (401, "unauthorized".to_owned())
        );
    }
    for (subject, n) in [("reader_a", 1u8), ("personal", 2)] {
        assert!(
            matches!(
                sign_in(&f, subject, n).await,
                Err(SessionError::UserInactive)
            ),
            "sign-in of {subject} while the deletion is pending"
        );
    }

    // ---------------------------------------------------------------- the runner
    let run = service.run_account_deletions(100).await.expect("runner");
    assert_eq!((run.completed, run.failed), (2, 0), "{run:?}");
    assert_eq!(
        f.count(
            "SELECT count(*) FROM deletion_jobs WHERE state = 'completed' AND completed_at IS NOT NULL"
        )
        .await,
        2
    );
    assert_eq!(
        service
            .run_account_deletions(100)
            .await
            .expect("idle")
            .completed,
        0,
        "nothing left to run"
    );

    // The member: only the memberships go; both team organizations and their other members stay.
    assert_eq!(
        live_rows_of_user(&f, U_READER_A).await,
        Vec::<String>::new()
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM memberships WHERE user_id = '{U_READER_A}' AND status = 'removed'
                AND deleted_at IS NOT NULL"
        ))
        .await,
        2
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM users WHERE id = '{U_READER_A}'
                AND (identity_subject = 'reader_a' OR identity_issuer = '{ISSUER}')"
        ))
        .await,
        0,
        "the erased user keeps no identity"
    );
    for org in [ORG_A, ORG_B] {
        assert_eq!(
            f.count(&format!(
                "SELECT count(*) FROM organizations WHERE id = '{org}' AND deleted_at IS NULL"
            ))
            .await,
            1
        );
    }
    for (t, org) in [(&owner_a, ORG_A), (&owner_b, ORG_B)] {
        assert_eq!(
            call(&app, wire::get_me_request(None, Some(org)), t)
                .await
                .status,
            200
        );
    }
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_accounts WHERE id IN ('{ACCT_A}', '{ACCT_A2}', '{ACCT_B}')"
        ))
        .await,
        3,
        "a member's erase leaves the organization's mailboxes"
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM consent_records WHERE user_id = '{U_OWNER_A}'"
        ))
        .await,
        1,
        "another member's consent stays"
    );

    // The personal organization: erased whole; billing ledger and audit trail stay.
    assert_eq!(
        live_rows_of_user(&f, U_PERSONAL).await,
        Vec::<String>::new()
    );
    assert_eq!(live_rows_of_org(&f, ORG_P).await, Vec::<String>::new());
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_accounts WHERE id = '{ACCT_P}'"
        ))
        .await,
        0
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM credit_ledger WHERE id = '{CREDIT_P}'"
        ))
        .await,
        1,
        "the billing ledger keeps its statutory retention"
    );
    assert!(
        f.count(&format!(
            "SELECT count(*) FROM audit_events WHERE organization_id = '{ORG_P}'
                AND action = 'privacy.deletion.request'"
        ))
        .await
            == 1,
        "the audit trail keeps its retention window"
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'privacy.deletion.complete' AND outcome = 'succeeded'"
        )
        .await,
        2
    );
    assert_eq!(f.count("SELECT count(*) FROM byok_secrets").await, 0);

    // Once erased, the same identity signs up as a new, empty account.
    let again = sign_in(&f, "reader_a", 3).await.expect("new sign-up");
    assert!(again.created);
    assert_ne!(again.user.to_string(), U_READER_A);

    // ---------------------------------------------------------------- KR44: the last invitation withdrawn
    let r = call(
        &app,
        wire::request_account_deletion_request("del-b-1", None, Some(ORG_B)),
        &owner_b,
    )
    .await;
    assert_eq!(
        r.code(),
        (409, "owner_of_team".to_owned()),
        "an open invitation still counts as a member"
    );
    f.exec(&format!(
        "UPDATE memberships SET status = 'removed' WHERE id = '{INVITE_B}'"
    ))
    .await;
    let r = call(
        &app,
        wire::request_account_deletion_request("del-b-2", None, Some(ORG_B)),
        &owner_b,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.text());
    let run = service.run_account_deletions(100).await.expect("runner");
    assert_eq!((run.completed, run.failed), (1, 0), "{run:?}");
    assert_eq!(live_rows_of_org(&f, ORG_B).await, Vec::<String>::new());
    assert_eq!(live_rows_of_user(&f, U_OWNER_B).await, Vec::<String>::new());
    assert!(
        !live_rows_of_org(&f, ORG_A).await.is_empty(),
        "the team organization the member left is untouched"
    );

    // ---------------------------------------------------------------- full leak scan, backups included
    let canaries = [BYOK_KEY, CONSENT_CANARY];
    assert_eq!(f.canary_hits(&canaries).await, Vec::<String>::new());
    let after = f.backup().await;
    for c in canaries {
        assert!(
            !after.windows(c.len()).any(|w| w == c.as_bytes()),
            "the backup file holds a canary"
        );
    }
    let restored = f.restore(&after, &[]).await.expect("restore after");
    assert_eq!(
        restored.canary_hits(&canaries).await,
        Vec::<String>::new(),
        "the decrypted backup holds no canary of the erased users"
    );

    // A backup from before the erase, restored with a later replay set: no erased account comes back to life.
    let replay = f.replay().await;
    let old = f
        .restore(&before, &[replay.as_slice()])
        .await
        .expect("restore before");
    for user in [U_READER_A, U_PERSONAL, U_OWNER_B] {
        for (what, sql) in [
            (
                "user",
                format!("SELECT count(*) FROM users WHERE id = '{user}' AND deleted_at IS NULL"),
            ),
            (
                "membership",
                format!(
                    "SELECT count(*) FROM memberships WHERE user_id = '{user}' AND deleted_at IS NULL"
                ),
            ),
            (
                "session",
                format!(
                    "SELECT count(*) FROM auth_sessions WHERE user_id = '{user}' AND revoked_at IS NULL"
                ),
            ),
            (
                "BYOK key",
                format!("SELECT count(*) FROM byok_secrets WHERE user_id = '{user}'"),
            ),
        ] {
            assert_eq!(
                old.count(&sql).await,
                0,
                "a restore brought back the {what} of {user}"
            );
        }
    }
    for org in [ORG_P, ORG_B] {
        assert_eq!(
            old.count(&format!(
                "SELECT count(*) FROM organizations WHERE id = '{org}' AND deleted_at IS NULL"
            ))
            .await,
            0,
            "a restore brought back the erased organization {org}"
        );
    }
}

/// KR44 at run time: the owner's team gained a member between the request and the runner. The requests fail and
/// the account is not left locked in `deleting`: the owner signs in again, removes the member and asks once more.
#[tokio::test(flavor = "multi_thread")]
async fn e08_runtime_owner_of_team_restores_the_account() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone();
    let app = router(service.clone(), InstanceConfig::default());
    let owner_b = token(U_OWNER_B);
    f.set_authenticated_ago(U_OWNER_B, 0).await;
    // ORG_B without its other member: the owner's request is accepted.
    f.exec(
        "UPDATE memberships SET status = 'removed', deleted_at = now()
          WHERE id = '01900000-0000-7000-8000-00000003b004'",
    )
    .await;
    let r = call(
        &app,
        wire::request_account_deletion_request("del-b-rt", None, Some(ORG_B)),
        &owner_b,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.text());

    // Before the runner claims it, an invitation reaches the team again.
    f.exec(&format!(
        "INSERT INTO memberships (id, organization_id, user_id, role, status)
         VALUES ('{INVITE_B}', '{ORG_B}', '{U_OUTSIDER}', 'member', 'invited')"
    ))
    .await;
    let run = service.run_account_deletions(100).await.expect("runner");
    assert_eq!((run.completed, run.failed), (0, 1), "{run:?}");
    assert_eq!(
        f.count("SELECT count(*) FROM deletion_jobs WHERE state = 'failed'")
            .await,
        1
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM users WHERE id = '{U_OWNER_B}' AND status = 'active' AND deleted_at IS NULL"
        ))
        .await,
        1,
        "a failed erase leaves the account active, not locked in deleting"
    );
    assert!(
        !live_rows_of_org(&f, ORG_B).await.is_empty(),
        "nothing of the team organization is erased"
    );
    let back = sign_in(&f, "owner_b", 1)
        .await
        .expect("the owner signs in again");
    assert!(!back.created);
    assert_eq!(back.user.to_string(), U_OWNER_B);

    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'privacy.deletion.complete' AND outcome = 'failed'"
        )
        .await,
        1
    );
    let run = service.run_account_deletions(100).await.expect("idle");
    assert_eq!(
        (run.claimed, run.completed, run.failed),
        (0, 0, 0),
        "a failed request is not claimed again"
    );
}

/// P17.19 (KARAR-R1-1): when KR44 stops the erase, the requests become `failed` and the user `active` again in
/// the same transaction. A transient failure while the user is taken out of pending deletion must not leave the
/// requests `failed` (never claimed again) with the account locked in `deleting`: everything rolls back, the
/// requests stay `running` and a later pass (after the 15-minute reclaim) fails them and restores the account.
#[tokio::test(flavor = "multi_thread")]
async fn e08_runtime_owner_of_team_failure_and_unlock_commit_together() {
    let f = ApiFixture::start().await.expect("fixture");
    let service = f.service.clone();
    let app = router(service.clone(), InstanceConfig::default());
    let owner_b = token(U_OWNER_B);
    f.set_authenticated_ago(U_OWNER_B, 0).await;
    f.exec(
        "UPDATE memberships SET status = 'removed', deleted_at = now()
          WHERE id = '01900000-0000-7000-8000-00000003b004'",
    )
    .await;
    let r = call(
        &app,
        wire::request_account_deletion_request("del-b-tx", None, Some(ORG_B)),
        &owner_b,
    )
    .await;
    assert_eq!(r.status, 202, "{}", r.text());
    f.exec(&format!(
        "INSERT INTO memberships (id, organization_id, user_id, role, status)
         VALUES ('{INVITE_B}', '{ORG_B}', '{U_OUTSIDER}', 'member', 'invited')"
    ))
    .await;

    // A transient failure exactly where the account is taken out of pending deletion.
    f.exec(
        "CREATE FUNCTION p1719_unlock_fault() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'p1719 transient failure'; END; $$;
         CREATE TRIGGER p1719_unlock_fault BEFORE UPDATE OF status ON users FOR EACH ROW
           WHEN (OLD.status = 'deleting' AND NEW.status = 'active') EXECUTE FUNCTION p1719_unlock_fault();",
    )
    .await;
    let run = service.run_account_deletions(100).await.expect("runner");
    assert_eq!(
        (run.completed, run.failed, run.retried),
        (0, 0, 1),
        "the interrupted pass is a retry, not a failure: {run:?}"
    );
    assert_eq!(
        f.count("SELECT count(*) FROM deletion_jobs WHERE state = 'failed'")
            .await,
        0,
        "no request is failed while the account is still locked"
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM deletion_jobs WHERE target_kind = 'user' AND state = 'running'"
        )
        .await,
        1,
        "the request stays running and is claimed again"
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'privacy.deletion.complete' AND outcome = 'failed'"
        )
        .await,
        0,
        "no failure is audited for a rolled-back pass"
    );

    // The failure passes; after the reclaim window the next pass fails the request and unlocks the account.
    f.exec(
        "DROP TRIGGER p1719_unlock_fault ON users;
         DROP FUNCTION p1719_unlock_fault();
         ALTER TABLE deletion_jobs DISABLE TRIGGER USER;
         UPDATE deletion_jobs SET updated_at = now() - interval '16 minutes' WHERE state = 'running';
         ALTER TABLE deletion_jobs ENABLE TRIGGER USER;",
    )
    .await;
    let run = service.run_account_deletions(100).await.expect("runner");
    assert_eq!(
        (run.completed, run.failed, run.retried),
        (0, 1, 0),
        "{run:?}"
    );
    assert_eq!(
        f.count("SELECT count(*) FROM deletion_jobs WHERE state = 'failed'")
            .await,
        1
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM users WHERE id = '{U_OWNER_B}' AND status = 'active' AND deleted_at IS NULL"
        ))
        .await,
        1,
        "the account is active again"
    );
    let back = sign_in(&f, "owner_b", 1)
        .await
        .expect("the owner signs in again");
    assert_eq!(back.user.to_string(), U_OWNER_B);
}
