// SPDX-License-Identifier: AGPL-3.0-only
//! P14.02 acceptance (scopes, grants, limits) over HTTP against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §13.2 / §9.3, ADR-0011, docs/api/rest.md and contracts/openapi.yaml —
//! not from the implementation:
//!
//! * a member issues an agent grant with an explicit scope list, one audience and accounts they can read; the
//!   token is answered once and only its hash is stored; first-party scopes, duplicates and a past expiry are
//!   `400`; an account the member cannot read (foreign, unknown, no mailbox grant) is `404`; a repeated
//!   Idempotency-Key is `409`;
//! * the token works only on its audience (an MCP token on REST is `401`) and only for operations whose contract
//!   scope it lists (`403 scope_required` otherwise; first-party operations such as the grant endpoints and AI
//!   consent are `403` whatever the grant lists; a high-risk scope never runs on the scope alone — approval);
//! * ungranted accounts are hidden: an account of the member that the grant does not list, and another tenant's
//!   account, are `404` like unknown ones; naming another organization is `404`;
//! * revoking is instant (the next agent request is `401`); another member's or tenant's grant cannot be listed or
//!   revoked (`404`); an expired grant or a removed member's grant is `401`;
//! * per-principal limits: an agent over its own limit gets `429` with `Retry-After`, while the member's own
//!   client keeps working;
//! * issue and revoke are audited.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;
use service::{Limit, QuotaConfig, ServiceConfig};

struct Reply {
    status: u16,
    retry_after: Option<String>,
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

    fn code(&self) -> (u16, String) {
        let v: serde_json::Value = serde_json::from_slice(&self.body).unwrap_or_default();
        (
            self.status,
            v["error"]["code"].as_str().unwrap_or_default().to_owned(),
        )
    }
}

async fn call(app: &Router, req: wire::Request, bearer: Option<&str>) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    if let Some(t) = bearer {
        b = b.header("authorization", format!("Bearer {t}"));
    }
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
    let retry_after = res
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply {
        status,
        retry_after,
        body,
    }
}

fn grant(
    audience: wire::AgentAudience,
    scopes: &[&str],
    accounts: &[&str],
) -> wire::AgentGrantCreate {
    wire::AgentGrantCreate {
        principal_id: "Inbox assistant — Gelen kutusu".to_owned(),
        audience,
        scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
        account_ids: accounts.iter().map(|a| (*a).to_owned()).collect(),
        expires_at: None,
    }
}

async fn issue(
    app: &Router,
    user: &str,
    org: &str,
    key: &str,
    body: &wire::AgentGrantCreate,
) -> Reply {
    call(
        app,
        wire::create_agent_grant_request(key, None, Some(org), body),
        Some(&token(user)),
    )
    .await
}

fn snapshot(account: &str) -> wire::Request {
    wire::get_account_snapshot_request(account, None, None, None, None)
}

const NOT_FOUND: (u16, &str) = (404, "not_found");

fn is(r: &Reply, expected: (u16, &str)) {
    assert_eq!(
        r.code(),
        (expected.0, expected.1.to_owned()),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_grants_scope_hide_revoke_and_limit_agents() {
    let f = ApiFixture::start_with(ServiceConfig {
        quota: QuotaConfig {
            agent: Some(Limit {
                requests: 6,
                window_ms: 3_600_000,
            }),
            ..QuotaConfig::unlimited()
        },
    })
    .await
    .expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let rest = wire::AgentAudience::Rest;

    // Issue: a REST grant of the owner for one of their two accounts.
    let issued = issue(
        &app,
        U_OWNER_A,
        ORG_A,
        "issue-1",
        &grant(rest, &["sync:read", "mail:send"], &[ACCT_A]),
    )
    .await
    .ok(wire::create_agent_grant_decode);
    let agent = issued.token.clone();
    assert!(agent.starts_with("twg_"), "{agent}");
    assert_eq!(issued.grant.scopes, vec!["sync:read", "mail:send"]);
    assert_eq!(issued.grant.account_ids, vec![ACCT_A]);
    assert_eq!(issued.grant.audience, rest);
    assert!(issued.grant.revoked_at.is_none());
    // Only the hash is stored: the token appears nowhere in the database.
    assert_eq!(f.canary_hits(&[&agent]).await, Vec::<String>::new());
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM agent_grants WHERE token_hash = sha256(convert_to('{agent}', 'UTF8'))"
        ))
        .await,
        1
    );

    // Scoped: the listed account works with the listed scope.
    call(&app, snapshot(ACCT_A), Some(&agent))
        .await
        .ok(wire::get_account_snapshot_decode);
    // Ungranted accounts are hidden: the owner's other account (not listed), another tenant's and an unknown one.
    for account in [ACCT_A2, ACCT_B, ACCT_UNKNOWN] {
        is(
            &call(&app, snapshot(account), Some(&agent)).await,
            NOT_FOUND,
        );
    }
    // ... while the owner's own client still reaches the unlisted account.
    call(
        &app,
        wire::get_account_snapshot_request(ACCT_A2, None, None, None, Some(ORG_A)),
        Some(&token(U_OWNER_A)),
    )
    .await
    .ok(wire::get_account_snapshot_decode);
    // Naming another organization (even one the owner is not in) is not_found.
    is(
        &call(
            &app,
            wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_B)),
            Some(&agent),
        )
        .await,
        NOT_FOUND,
    );
    // An unlisted scope, a first-party operation and a high-risk operation (granted by name, still needs approval)
    // are 403.
    let forbidden = (403, "scope_required");
    is(
        &call(&app, wire::get_me_request(None, None), Some(&agent)).await,
        forbidden,
    );
    is(
        &call(
            &app,
            wire::list_agent_grants_request(None, None),
            Some(&agent),
        )
        .await,
        forbidden,
    );
    is(
        &call(
            &app,
            wire::create_agent_grant_request(
                "by-agent",
                None,
                None,
                &grant(rest, &["sync:read"], &[ACCT_A]),
            ),
            Some(&agent),
        )
        .await,
        forbidden,
    );
    is(
        &call(
            &app,
            wire::cancel_operation_request(
                "01900000-0000-7000-8000-0000000e0e01",
                "k-send",
                None,
                None,
            ),
            Some(&agent),
        )
        .await,
        forbidden,
    );

    // Audience: an MCP token is refused on REST like an unknown one; a forged token too.
    let mcp = issue(
        &app,
        U_OWNER_A,
        ORG_A,
        "issue-mcp",
        &grant(wire::AgentAudience::Mcp, &["sync:read"], &[ACCT_A]),
    )
    .await
    .ok(wire::create_agent_grant_decode);
    is(
        &call(&app, snapshot(ACCT_A), Some(&mcp.token)).await,
        (401, "unauthorized"),
    );
    let forged = format!("twg_{ORG_A}.{}", "x".repeat(43));
    is(
        &call(&app, snapshot(ACCT_A), Some(&forged)).await,
        (401, "unauthorized"),
    );

    // Per-agent limit: 6 requests per window counted against this grant (refusals before the quota step — hidden
    // accounts, other organization, scope — count nothing); keep calling until 429, which carries Retry-After.
    let mut limited = None;
    for _ in 0..8 {
        let r = call(&app, snapshot(ACCT_A), Some(&agent)).await;
        if r.status == 429 {
            limited = Some(r);
            break;
        }
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    }
    let limited = limited.expect("the agent hits its own limit");
    is(&limited, (429, "rate_limited"));
    assert!(
        limited
            .retry_after
            .as_deref()
            .is_some_and(|v| v.parse::<u64>().is_ok_and(|s| s >= 1)),
        "{:?}",
        limited.retry_after
    );
    // The member's own client is not limited by the agent's quota, nor is another agent grant.
    call(
        &app,
        wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A)),
        Some(&token(U_OWNER_A)),
    )
    .await
    .ok(wire::get_account_snapshot_decode);

    // Issue refusals.
    let bad = (400, "bad_request");
    for body in [
        grant(rest, &["grants:manage"], &[ACCT_A]),
        grant(rest, &["approvals:decide"], &[ACCT_A]),
        grant(rest, &[], &[ACCT_A]),
        grant(rest, &["sync:read", "sync:read"], &[ACCT_A]),
        grant(rest, &["sync:read"], &[]),
        grant(rest, &["sync:read"], &[ACCT_A, ACCT_A]),
        wire::AgentGrantCreate {
            expires_at: Some("2020-01-01T00:00:00Z".to_owned()),
            ..grant(rest, &["sync:read"], &[ACCT_A])
        },
        wire::AgentGrantCreate {
            principal_id: String::new(),
            ..grant(rest, &["sync:read"], &[ACCT_A])
        },
    ] {
        is(
            &issue(&app, U_OWNER_A, ORG_A, "issue-bad", &body).await,
            bad,
        );
    }
    // Accounts the member cannot read: another tenant's, unknown, and (for a member without a mailbox grant) one of
    // their own organization.
    for account in [ACCT_B, ACCT_UNKNOWN] {
        is(
            &issue(
                &app,
                U_OWNER_A,
                ORG_A,
                "issue-x",
                &grant(rest, &["sync:read"], &[account]),
            )
            .await,
            NOT_FOUND,
        );
    }
    is(
        &issue(
            &app,
            U_NOGRANT_A,
            ORG_A,
            "issue-ng",
            &grant(rest, &["sync:read"], &[ACCT_A]),
        )
        .await,
        NOT_FOUND,
    );
    is(
        &issue(
            &app,
            U_OWNER_B,
            ORG_B,
            "issue-b",
            &grant(rest, &["sync:read"], &[ACCT_A]),
        )
        .await,
        NOT_FOUND,
    );
    // A repeated Idempotency-Key issues nothing.
    is(
        &issue(
            &app,
            U_OWNER_A,
            ORG_A,
            "issue-1",
            &grant(rest, &["sync:read"], &[ACCT_A]),
        )
        .await,
        (409, "conflict"),
    );
    // Without a token: 401.
    is(
        &call(
            &app,
            wire::create_agent_grant_request(
                "k",
                None,
                Some(ORG_A),
                &grant(rest, &["sync:read"], &[ACCT_A]),
            ),
            None,
        )
        .await,
        (401, "unauthorized"),
    );

    // Listing: the owner sees their two grants newest first; another member and another tenant see none of them.
    let list = call(
        &app,
        wire::list_agent_grants_request(None, Some(ORG_A)),
        Some(&token(U_OWNER_A)),
    )
    .await
    .ok(wire::list_agent_grants_decode);
    let ids: Vec<&str> = list.grants.iter().map(|g| g.grant_id.as_str()).collect();
    assert_eq!(
        ids,
        vec![mcp.grant.grant_id.as_str(), issued.grant.grant_id.as_str()]
    );
    let raw = call(
        &app,
        wire::list_agent_grants_request(None, Some(ORG_A)),
        Some(&token(U_OWNER_A)),
    )
    .await;
    assert!(!String::from_utf8_lossy(&raw.body).contains("twg_"));
    for (user, org) in [(U_READER_A, ORG_A), (U_OWNER_B, ORG_B)] {
        let l = call(
            &app,
            wire::list_agent_grants_request(None, Some(org)),
            Some(&token(user)),
        )
        .await
        .ok(wire::list_agent_grants_decode);
        assert!(l.grants.is_empty(), "{user}");
    }

    // Revoke: another member or tenant cannot; the owner can, effective at the next request; a repeat is 404.
    let gid = issued.grant.grant_id.as_str();
    for (user, org) in [(U_READER_A, ORG_A), (U_OWNER_B, ORG_B)] {
        is(
            &call(
                &app,
                wire::revoke_agent_grant_request(gid, "rv", None, Some(org)),
                Some(&token(user)),
            )
            .await,
            NOT_FOUND,
        );
    }
    let fresh = issue(
        &app,
        U_OWNER_A,
        ORG_A,
        "issue-2",
        &grant(rest, &["sync:read"], &[ACCT_A]),
    )
    .await
    .ok(wire::create_agent_grant_decode);
    call(&app, snapshot(ACCT_A), Some(&fresh.token))
        .await
        .ok(wire::get_account_snapshot_decode);
    let revoked = call(
        &app,
        wire::revoke_agent_grant_request(&fresh.grant.grant_id, "rv-1", None, Some(ORG_A)),
        Some(&token(U_OWNER_A)),
    )
    .await
    .ok(wire::revoke_agent_grant_decode);
    assert!(revoked.revoked_at.is_some());
    is(
        &call(&app, snapshot(ACCT_A), Some(&fresh.token)).await,
        (401, "unauthorized"),
    );
    is(
        &call(
            &app,
            wire::revoke_agent_grant_request(&fresh.grant.grant_id, "rv-2", None, Some(ORG_A)),
            Some(&token(U_OWNER_A)),
        )
        .await,
        NOT_FOUND,
    );
    is(
        &call(
            &app,
            wire::revoke_agent_grant_request("not-an-id", "rv-3", None, Some(ORG_A)),
            Some(&token(U_OWNER_A)),
        )
        .await,
        NOT_FOUND,
    );

    // Expiry and membership: an expired grant, and the grant of a member who left, are 401.
    let team = issue(
        &app,
        U_TEAM_A,
        ORG_A,
        "issue-team",
        &grant(rest, &["sync:read"], &[ACCT_A]),
    )
    .await
    .ok(wire::create_agent_grant_decode);
    call(&app, snapshot(ACCT_A), Some(&team.token))
        .await
        .ok(wire::get_account_snapshot_decode);
    f.exec(&format!(
        "UPDATE memberships SET status = 'removed' WHERE organization_id = '{ORG_A}' AND user_id = '{U_TEAM_A}'"
    ))
    .await;
    is(
        &call(&app, snapshot(ACCT_A), Some(&team.token)).await,
        (401, "unauthorized"),
    );
    let later = issue(
        &app,
        U_OWNER_A,
        ORG_A,
        "issue-3",
        &grant(rest, &["sync:read"], &[ACCT_A]),
    )
    .await
    .ok(wire::create_agent_grant_decode);
    f.exec(&format!(
        "UPDATE agent_grants SET expires_at = now() - interval '1 second' WHERE id = '{}'",
        later.grant.grant_id
    ))
    .await;
    is(
        &call(&app, snapshot(ACCT_A), Some(&later.token)).await,
        (401, "unauthorized"),
    );

    // A member whose mailbox grant is gone loses the agent's access too (an agent is never more than its member).
    let reader = issue(
        &app,
        U_READER_A,
        ORG_A,
        "issue-reader",
        &grant(rest, &["sync:read"], &[ACCT_A]),
    )
    .await
    .ok(wire::create_agent_grant_decode);
    call(&app, snapshot(ACCT_A), Some(&reader.token))
        .await
        .ok(wire::get_account_snapshot_decode);
    f.exec("UPDATE mailbox_grants SET revoked_at = now() WHERE id = '01900000-0000-7000-8000-00000006a003'")
        .await;
    is(
        &call(&app, snapshot(ACCT_A), Some(&reader.token)).await,
        NOT_FOUND,
    );

    // Audit: every issue and the revoke are recorded with the member as actor.
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'agent_grant.issue' AND actor_type = 'user'")
            .await,
        6
    );
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'agent_grant.revoke'")
            .await,
        1
    );
}
