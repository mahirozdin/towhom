// SPDX-License-Identifier: AGPL-3.0-only
//! P14.21 acceptance (a removed member keeps nothing) over HTTP against PostgreSQL.
//!
//! Expected behaviour comes from the P14 phase review finding P14-R1-1, blueprint §13.2, ADR-0010 and ADR-0011 —
//! not from the implementation:
//!
//! * removing a member (`DELETE /v1/memberships/{id}`) revokes, in the same transaction, every live account grant
//!   held by that membership, its team memberships (team grants reach accounts too), every live agent grant
//!   (their tokens stop working at once) and deletes its webhook endpoints (an agent's included);
//! * withdrawing an invitation is a removal too, with the same effect;
//! * a re-invited and re-accepted member starts with nothing: no account is readable, the old agent token stays
//!   refused, the old grants stay revoked and no endpoint comes back;
//! * nothing of another member, and nothing of the same person in another organization, changes.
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
    fn ok<T>(&self, decode: fn(&wire::Response<'_>) -> Result<T, wire::ClientError>) -> T {
        assert!(
            (200..300).contains(&self.status),
            "{} {}",
            self.status,
            String::from_utf8_lossy(&self.body)
        );
        decode(&wire::Response {
            status: self.status,
            headers: &[],
            body: &self.body,
        })
        .expect("decode")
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

const M_OWNER_A: &str = "01900000-0000-7000-8000-00000003a001";
const M_READER_A: &str = "01900000-0000-7000-8000-00000003a002";
const M_TEAM_A: &str = "01900000-0000-7000-8000-00000003a003";
const M_READER_B: &str = "01900000-0000-7000-8000-00000003b004";
const TEAM_A: &str = "01900000-0000-7000-8000-00000005a001";

async fn issue_agent(app: &Router, user: &str, org: &str, account: &str, key: &str) -> String {
    call(
        app,
        wire::create_agent_grant_request(
            key,
            None,
            Some(org),
            &wire::AgentGrantCreate {
                principal_id: "Helper — Yardımcı".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["accounts:read".to_owned()],
                account_ids: vec![account.to_owned()],
                expires_at: None,
            },
        ),
        &token(user),
    )
    .await
    .ok(wire::create_agent_grant_decode)
    .token
}

async fn accounts(app: &Router, bearer: &str, org: &str) -> (u16, Vec<String>) {
    let r = call(app, wire::list_accounts_request(None, Some(org)), bearer).await;
    if r.status != 200 {
        return (r.status, Vec::new());
    }
    let list = r.ok(wire::list_accounts_decode);
    (
        200,
        list.accounts.into_iter().map(|a| a.account_id).collect(),
    )
}

/// Inserts a webhook endpoint for `membership` (optionally created by `grant`) directly; the URL ciphertext is a
/// well-formed placeholder (only its existence matters here).
async fn endpoint(f: &ApiFixture, org: &str, membership: &str, grant: Option<&str>, n: u32) {
    let grant = grant.map_or("NULL".to_owned(), |g| format!("'{g}'"));
    f.exec(&format!(
        "INSERT INTO webhook_endpoints (id, organization_id, membership_id, url_enc, secret_ref, agent_grant_id)
         VALUES ('01900000-0000-7000-8000-0000000990{n:02}', '{org}', '{membership}',
                 decode('01' || repeat('ab', 48), 'hex'), 'gen:1', {grant})"
    ))
    .await;
}

async fn live_grants(f: &ApiFixture, membership: &str) -> (i64, i64, i64, i64) {
    (
        f.count(&format!(
            "SELECT count(*) FROM mailbox_grants
              WHERE grantee_membership_id = '{membership}' AND revoked_at IS NULL"
        ))
        .await,
        f.count(&format!(
            "SELECT count(*) FROM agent_grants WHERE membership_id = '{membership}' AND revoked_at IS NULL"
        ))
        .await,
        f.count(&format!(
            "SELECT count(*) FROM webhook_endpoints WHERE membership_id = '{membership}'"
        ))
        .await,
        f.count(&format!(
            "SELECT count(*) FROM team_members WHERE membership_id = '{membership}'"
        ))
        .await,
    )
}

async fn remove(app: &Router, membership: &str, key: &str) {
    let removed = call(
        app,
        wire::remove_membership_request(membership, key, None, Some(ORG_A)),
        &token(U_OWNER_A),
    )
    .await
    .ok(wire::remove_membership_decode);
    assert_eq!(removed.status, wire::MembershipStatus::Removed);
}

async fn reinvite_and_accept(app: &Router, user: &str, membership: &str, key: &str) {
    let invited = call(
        app,
        wire::invite_member_request(
            &format!("{key}-i"),
            None,
            Some(ORG_A),
            &wire::MemberInvite {
                user_id: user.to_owned(),
                role: wire::AssignableRole::Member,
            },
        ),
        &token(U_OWNER_A),
    )
    .await
    .ok(wire::invite_member_decode);
    assert_eq!(invited.membership_id, membership, "same membership row");
    call(
        app,
        wire::accept_membership_request(membership, &format!("{key}-a"), None, None),
        &token(user),
    )
    .await
    .ok(wire::accept_membership_decode);
}

#[tokio::test(flavor = "multi_thread")]
async fn removal_revokes_grants_tokens_and_webhooks_and_a_reinvite_restores_nothing() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());

    // Before: the reader reads ACCT_A directly, the team member through the Support team; both hold an agent
    // token that works, and endpoints (one created by the reader's agent).
    let reader_agent = issue_agent(&app, U_READER_A, ORG_A, ACCT_A, "ag-r").await;
    let team_agent = issue_agent(&app, U_TEAM_A, ORG_A, ACCT_A, "ag-t").await;
    let owner_agent = issue_agent(&app, U_OWNER_A, ORG_A, ACCT_A, "ag-o").await;
    // The same person in Beta reads Beta's account.
    f.exec(&format!(
        "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     scope, granted_by_membership_id)
         VALUES ('01900000-0000-7000-8000-00000006b0f1', '{ORG_B}', '{ACCT_B}', 'member', '{M_READER_B}', 'read',
                 '01900000-0000-7000-8000-00000003b001');"
    ))
    .await;
    let reader_b_agent = issue_agent(&app, U_READER_A, ORG_B, ACCT_B, "ag-b").await;
    let reader_grant: String = f
        .texts(&format!(
            "SELECT id::text FROM agent_grants WHERE membership_id = '{M_READER_A}'"
        ))
        .await
        .remove(0);
    endpoint(&f, ORG_A, M_READER_A, None, 1).await;
    endpoint(&f, ORG_A, M_READER_A, Some(&reader_grant), 2).await;
    endpoint(&f, ORG_A, M_TEAM_A, None, 3).await;
    endpoint(&f, ORG_A, M_OWNER_A, None, 4).await;
    endpoint(&f, ORG_B, M_READER_B, None, 5).await;
    for bearer in [
        &token(U_READER_A),
        &reader_agent,
        &token(U_TEAM_A),
        &team_agent,
    ] {
        assert_eq!(
            accounts(&app, bearer, ORG_A).await,
            (200, vec![ACCT_A.to_owned()]),
            "before removal"
        );
    }
    assert_eq!(live_grants(&f, M_READER_A).await, (1, 1, 2, 0));
    assert_eq!(live_grants(&f, M_TEAM_A).await, (0, 1, 1, 1));

    // Remove both members: everything they held is gone in the same request.
    remove(&app, M_READER_A, "rm-r").await;
    remove(&app, M_TEAM_A, "rm-t").await;
    assert_eq!(live_grants(&f, M_READER_A).await, (0, 0, 0, 0), "reader");
    assert_eq!(live_grants(&f, M_TEAM_A).await, (0, 0, 0, 0), "team member");
    for bearer in [&reader_agent, &team_agent] {
        assert_eq!(accounts(&app, bearer, ORG_A).await.0, 401, "revoked token");
    }

    // Re-invited and accepted: the same membership row starts with nothing.
    reinvite_and_accept(&app, U_READER_A, M_READER_A, "re-r").await;
    reinvite_and_accept(&app, U_TEAM_A, M_TEAM_A, "re-t").await;
    for (user, membership) in [(U_READER_A, M_READER_A), (U_TEAM_A, M_TEAM_A)] {
        assert_eq!(
            accounts(&app, &token(user), ORG_A).await,
            (200, Vec::new()),
            "{user} reads no account after re-invite"
        );
        assert_eq!(live_grants(&f, membership).await, (0, 0, 0, 0), "{user}");
        let grants = call(
            &app,
            wire::list_agent_grants_request(None, Some(ORG_A)),
            &token(user),
        )
        .await
        .ok(wire::list_agent_grants_decode)
        .grants;
        assert_eq!(grants.len(), 1, "{user}");
        assert!(grants.iter().all(|g| g.revoked_at.is_some()), "{user}");
    }
    for bearer in [&reader_agent, &team_agent] {
        assert_eq!(
            accounts(&app, bearer, ORG_A).await.0,
            401,
            "old token after re-invite"
        );
    }

    // Untouched: the owner's grants, token, team grant and endpoint; the reader's Beta membership.
    assert_eq!(
        accounts(&app, &owner_agent, ORG_A).await,
        (200, vec![ACCT_A.to_owned()])
    );
    assert_eq!(live_grants(&f, M_OWNER_A).await, (2, 1, 1, 0));
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM mailbox_grants WHERE grantee_team_id = '{TEAM_A}' AND revoked_at IS NULL"
        ))
        .await,
        1
    );
    assert_eq!(
        accounts(&app, &reader_b_agent, ORG_B).await,
        (200, vec![ACCT_B.to_owned()])
    );
    assert_eq!(live_grants(&f, M_READER_B).await, (1, 1, 1, 0));

    // Withdrawing an invitation is a removal too: an invitation re-granted in between is revoked again.
    remove(&app, M_READER_A, "rm-r2").await;
    f.exec(&format!(
        "UPDATE memberships SET status = 'invited' WHERE id = '{M_READER_A}';
         INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     scope, granted_by_membership_id)
         VALUES ('01900000-0000-7000-8000-00000006a0f1', '{ORG_A}', '{ACCT_A2}', 'member', '{M_READER_A}', 'read',
                 '{M_OWNER_A}');"
    ))
    .await;
    endpoint(&f, ORG_A, M_READER_A, None, 6).await;
    remove(&app, M_READER_A, "rm-r3").await;
    assert_eq!(live_grants(&f, M_READER_A).await, (0, 0, 0, 0), "withdrawn");
}

/// P14 review r1 (P14-R0-1): an agent grant issued while the member is being removed never outlives the removal.
/// The issuance has passed its membership and account checks when the removal locks the membership row and revokes
/// what it sees; the issuance must then refuse rather than insert a live grant once the removal commits, so a
/// re-invite of the same row cannot revive a token.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_grant_issued_during_removal_does_not_survive_it() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());

    // The removal, as `DELETE /v1/memberships/{id}` runs it, held open: row locked, status flipped, grants revoked.
    let removal = f
        .exec_held(&format!(
            "SELECT id FROM memberships WHERE id = '{M_READER_A}' FOR UPDATE;
             UPDATE memberships SET status = 'removed' WHERE id = '{M_READER_A}';
             UPDATE agent_grants SET revoked_at = now() WHERE membership_id = '{M_READER_A}' AND revoked_at IS NULL;
             UPDATE mailbox_grants SET revoked_at = now()
              WHERE grantee_membership_id = '{M_READER_A}' AND revoked_at IS NULL;"
        ))
        .await;

    // The issuance runs concurrently: it still sees the active membership and its account grant.
    let issuing = {
        let app = app.clone();
        tokio::spawn(async move {
            call(
                &app,
                wire::create_agent_grant_request(
                    "ag-race",
                    None,
                    Some(ORG_A),
                    &wire::AgentGrantCreate {
                        principal_id: "Helper".to_owned(),
                        audience: wire::AgentAudience::Rest,
                        scopes: vec!["events:read".to_owned()],
                        account_ids: vec![ACCT_A.to_owned()],
                        expires_at: None,
                    },
                ),
                &token(U_READER_A),
            )
            .await
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    removal.commit().await.expect("commit removal");
    let issued = issuing.await.expect("join");
    assert!(
        !(200..300).contains(&issued.status),
        "issuance after removal must be refused: {} {}",
        issued.status,
        String::from_utf8_lossy(&issued.body)
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM agent_grants WHERE membership_id = '{M_READER_A}' AND revoked_at IS NULL"
        ))
        .await,
        0,
        "no live grant survives the removal"
    );

    // Re-invited and accepted, the member holds no working agent token.
    reinvite_and_accept(&app, U_READER_A, M_READER_A, "re-race").await;
    assert_eq!(live_grants(&f, M_READER_A).await, (0, 0, 0, 0));
}
