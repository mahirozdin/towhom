// SPDX-License-Identifier: AGPL-3.0-only
//! P14.01 acceptance (REST surface: memberships, invitations, audit trail) over HTTP against PostgreSQL.
//!
//! Expected behaviour comes from owner decision KR40 (2026-12-13), blueprint §13.2, ADR-0010, ADR-0026,
//! docs/api/rest.md and contracts/openapi.yaml — not from the implementation:
//!
//! * an owner or admin invites a person by product user ID (from that person's `GET /v1/me`); the membership
//!   starts `invited` and grants nothing until the invitee accepts it with `POST /v1/memberships/{id}/accept`;
//!   admins change roles and remove members; the owner is never changed or removed here; every step is audited;
//! * a plain member cannot manage members (`403`); a personal organization keeps one member (`400`); an unknown
//!   user is `404`; an active member or the same person with another role is `409`; the same invitation again
//!   answers the open one;
//! * cross-tenant: another tenant's owner, an outsider and another person see nothing (`404`), and agent tokens are
//!   refused on every one of these first-party operations (`403`);
//! * the audit trail: owners and admins read the organization's events, members only their own, newest first with
//!   an opaque page token; metadata only.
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

    fn code(&self) -> (u16, String) {
        let v: serde_json::Value = serde_json::from_slice(&self.body).unwrap_or_default();
        (
            self.status,
            v["error"]["code"].as_str().unwrap_or_default().to_owned(),
        )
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

fn is(r: &Reply, expected: (u16, &str), case: &str) {
    assert_eq!(
        r.code(),
        (expected.0, expected.1.to_owned()),
        "{case}: {}",
        String::from_utf8_lossy(&r.body)
    );
}

const NOT_FOUND: (u16, &str) = (404, "not_found");
const FORBIDDEN: (u16, &str) = (403, "scope_required");
const CONFLICT: (u16, &str) = (409, "conflict");
const BAD: (u16, &str) = (400, "bad_request");

const M_OWNER_A: &str = "01900000-0000-7000-8000-00000003a001";
const M_READER_A: &str = "01900000-0000-7000-8000-00000003a002";
const M_TEAM_A: &str = "01900000-0000-7000-8000-00000003a003";
const M_OWNER_B: &str = "01900000-0000-7000-8000-00000003b001";
const U_UNKNOWN: &str = "01900000-0000-7000-8000-0000000f0f0f";

fn invite(user: &str, role: wire::AssignableRole) -> wire::MemberInvite {
    wire::MemberInvite {
        user_id: user.to_owned(),
        role,
    }
}

fn role(role: wire::AssignableRole) -> wire::MembershipRoleChange {
    wire::MembershipRoleChange { role }
}

async fn members(app: &Router, user: &str, org: &str) -> Vec<wire::Membership> {
    call(
        app,
        wire::list_memberships_request(None, Some(org)),
        &token(user),
    )
    .await
    .ok(wire::list_memberships_decode)
    .memberships
}

async fn audit(app: &Router, user: &str, org: &str) -> Vec<wire::AuditEvent> {
    call(
        app,
        wire::list_audit_events_request(None, Some(200), None, Some(org)),
        &token(user),
    )
    .await
    .ok(wire::list_audit_events_decode)
    .events
}

#[tokio::test(flavor = "multi_thread")]
async fn invite_accept_manage_and_audit_members_over_rest() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let member = wire::AssignableRole::Member;
    let admin = wire::AssignableRole::Admin;
    let owner_a = token(U_OWNER_A);

    // Members: any active member reads the list; product IDs only.
    let list = members(&app, U_READER_A, ORG_A).await;
    let ids: Vec<&str> = list.iter().map(|m| m.membership_id.as_str()).collect();
    assert_eq!(ids.len(), 4, "{ids:?}");
    for m in [M_OWNER_A, M_READER_A, M_TEAM_A] {
        assert!(ids.contains(&m), "{m}");
    }
    let owner_row = list.iter().find(|m| m.membership_id == M_OWNER_A).unwrap();
    assert_eq!(owner_row.user_id, U_OWNER_A);
    assert_eq!(owner_row.role, wire::OrganizationRole::Owner);
    assert_eq!(owner_row.status, wire::MembershipStatus::Active);
    // Another tenant's owner, an outsider and an unknown organization see nothing.
    for (user, org) in [
        (U_OWNER_B, ORG_A),
        (U_OUTSIDER, ORG_A),
        (U_OWNER_A, ORG_UNKNOWN),
    ] {
        is(
            &call(
                &app,
                wire::list_memberships_request(None, Some(org)),
                &token(user),
            )
            .await,
            NOT_FOUND,
            "list across tenants",
        );
    }

    // Invite: a plain member cannot; a personal organization keeps its single member; unknown user and malformed ID.
    is(
        &call(
            &app,
            wire::invite_member_request("i-0", None, Some(ORG_A), &invite(U_OUTSIDER, member)),
            &token(U_READER_A),
        )
        .await,
        FORBIDDEN,
        "member invites",
    );
    is(
        &call(
            &app,
            wire::invite_member_request("i-p", None, Some(ORG_P), &invite(U_OUTSIDER, member)),
            &token(U_PERSONAL),
        )
        .await,
        BAD,
        "personal organization",
    );
    is(
        &call(
            &app,
            wire::invite_member_request("i-u", None, Some(ORG_A), &invite(U_UNKNOWN, member)),
            &owner_a,
        )
        .await,
        NOT_FOUND,
        "unknown user",
    );
    is(
        &call(
            &app,
            wire::invite_member_request("i-m", None, Some(ORG_A), &invite("not-an-id", member)),
            &owner_a,
        )
        .await,
        BAD,
        "malformed user id",
    );
    // An active member is a conflict.
    is(
        &call(
            &app,
            wire::invite_member_request("i-t", None, Some(ORG_A), &invite(U_TEAM_A, member)),
            &owner_a,
        )
        .await,
        CONFLICT,
        "active member",
    );

    // The owner invites the outsider by product user ID; the membership starts invited.
    let invited = call(
        &app,
        wire::invite_member_request("i-1", None, Some(ORG_A), &invite(U_OUTSIDER, member)),
        &owner_a,
    )
    .await
    .ok(wire::invite_member_decode);
    assert_eq!(invited.user_id, U_OUTSIDER);
    assert_eq!(invited.status, wire::MembershipStatus::Invited);
    assert_eq!(invited.role, wire::OrganizationRole::Member);
    assert_eq!(invited.invited_by_membership_id.as_deref(), Some(M_OWNER_A));
    let mid = invited.membership_id.clone();
    // The same invitation again answers the open one; another role is a conflict.
    let again = call(
        &app,
        wire::invite_member_request("i-2", None, Some(ORG_A), &invite(U_OUTSIDER, member)),
        &owner_a,
    )
    .await
    .ok(wire::invite_member_decode);
    assert_eq!(again, invited);
    is(
        &call(
            &app,
            wire::invite_member_request("i-3", None, Some(ORG_A), &invite(U_OUTSIDER, admin)),
            &owner_a,
        )
        .await,
        CONFLICT,
        "other role while invited",
    );

    // An invitation grants nothing: the outsider is not a member of Alpha yet.
    is(
        &call(
            &app,
            wire::get_me_request(None, Some(ORG_A)),
            &token(U_OUTSIDER),
        )
        .await,
        NOT_FOUND,
        "invited is not a member",
    );
    is(
        &call(
            &app,
            wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A)),
            &token(U_OUTSIDER),
        )
        .await,
        NOT_FOUND,
        "invited reads no mail",
    );
    // The invitee sees the invitation; nobody else does.
    let inv = call(
        &app,
        wire::list_my_invitations_request(None, None),
        &token(U_OUTSIDER),
    )
    .await
    .ok(wire::list_my_invitations_decode)
    .invitations;
    assert_eq!(inv.len(), 1);
    assert_eq!(inv[0].membership_id, mid);
    assert_eq!(inv[0].organization_id, ORG_A);
    assert_eq!(inv[0].organization_name, "Alpha");
    assert_eq!(inv[0].role, wire::OrganizationRole::Member);
    for user in [U_OWNER_A, U_OWNER_B, U_READER_A] {
        let theirs = call(
            &app,
            wire::list_my_invitations_request(None, None),
            &token(user),
        )
        .await
        .ok(wire::list_my_invitations_decode)
        .invitations;
        assert!(theirs.is_empty(), "{user}: {theirs:?}");
    }

    // Accept: only the invitee. Another tenant's owner, the inviting owner and another member are not_found.
    for user in [U_OWNER_B, U_OWNER_A, U_READER_A] {
        for org in [Some(ORG_A), Some(ORG_B), None] {
            is(
                &call(
                    &app,
                    wire::accept_membership_request(&mid, "a-x", None, org),
                    &token(user),
                )
                .await,
                NOT_FOUND,
                "accept someone else's invitation",
            );
        }
    }
    // An unknown or malformed membership is not_found for the invitee too, and so is another person's active one.
    for m in [U_UNKNOWN, "nope", M_READER_A] {
        is(
            &call(
                &app,
                wire::accept_membership_request(m, "a-y", None, None),
                &token(U_OUTSIDER),
            )
            .await,
            NOT_FOUND,
            "accept unknown",
        );
    }
    // The invitee naming another or an unknown organization is not_found too (the membership decides).
    for org in [ORG_B, ORG_UNKNOWN] {
        is(
            &call(
                &app,
                wire::accept_membership_request(&mid, "a-z", None, Some(org)),
                &token(U_OUTSIDER),
            )
            .await,
            NOT_FOUND,
            "accept naming another organization",
        );
    }
    let joined = call(
        &app,
        wire::accept_membership_request(&mid, "a-1", None, Some(ORG_A)),
        &token(U_OUTSIDER),
    )
    .await
    .ok(wire::accept_membership_decode);
    assert_eq!(joined.organization_id, ORG_A);
    assert_eq!(joined.name, "Alpha");
    assert_eq!(joined.kind, wire::OrganizationKind::Company);
    assert_eq!(joined.role, wire::OrganizationRole::Member);
    // A repeat answers the membership again.
    let rejoined = call(
        &app,
        wire::accept_membership_request(&mid, "a-2", None, None),
        &token(U_OUTSIDER),
    )
    .await
    .ok(wire::accept_membership_decode);
    assert_eq!(rejoined, joined);
    // Now a member: getMe in Alpha works and the invitation is gone.
    let me = call(
        &app,
        wire::get_me_request(None, Some(ORG_A)),
        &token(U_OUTSIDER),
    )
    .await
    .ok(wire::get_me_decode);
    assert!(me.organizations.iter().any(|o| o.organization_id == ORG_A));
    assert!(
        call(
            &app,
            wire::list_my_invitations_request(None, None),
            &token(U_OUTSIDER)
        )
        .await
        .ok(wire::list_my_invitations_decode)
        .invitations
        .is_empty()
    );
    // Still no mail: membership is not a mailbox grant.
    is(
        &call(
            &app,
            wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A)),
            &token(U_OUTSIDER),
        )
        .await,
        NOT_FOUND,
        "member without grant",
    );

    // Role changes: a member cannot; the owner promotes; the owner's own membership is never changed.
    is(
        &call(
            &app,
            wire::change_membership_role_request(&mid, "r-0", None, Some(ORG_A), &role(admin)),
            &token(U_READER_A),
        )
        .await,
        FORBIDDEN,
        "member changes role",
    );
    let promoted = call(
        &app,
        wire::change_membership_role_request(&mid, "r-1", None, Some(ORG_A), &role(admin)),
        &owner_a,
    )
    .await
    .ok(wire::change_membership_role_decode);
    assert_eq!(promoted.role, wire::OrganizationRole::Admin);
    assert!(promoted.revision > invited.revision);
    // The same role again changes nothing.
    let same = call(
        &app,
        wire::change_membership_role_request(&mid, "r-2", None, Some(ORG_A), &role(admin)),
        &owner_a,
    )
    .await
    .ok(wire::change_membership_role_decode);
    assert_eq!(same, promoted);
    // The new admin manages members but not the owner.
    let new_admin = token(U_OUTSIDER);
    is(
        &call(
            &app,
            wire::change_membership_role_request(
                M_OWNER_A,
                "r-3",
                None,
                Some(ORG_A),
                &role(member),
            ),
            &new_admin,
        )
        .await,
        FORBIDDEN,
        "admin demotes owner",
    );
    is(
        &call(
            &app,
            wire::remove_membership_request(M_OWNER_A, "d-0", None, Some(ORG_A)),
            &new_admin,
        )
        .await,
        FORBIDDEN,
        "admin removes owner",
    );
    let reader_admin = call(
        &app,
        wire::change_membership_role_request(M_READER_A, "r-4", None, Some(ORG_A), &role(admin)),
        &new_admin,
    )
    .await
    .ok(wire::change_membership_role_decode);
    assert_eq!(reader_admin.role, wire::OrganizationRole::Admin);
    // Cross-tenant: Beta's owner cannot touch an Alpha membership, whichever organization they name, nor can Alpha's
    // owner reach Beta's owner membership.
    for org in [ORG_A, ORG_B] {
        is(
            &call(
                &app,
                wire::change_membership_role_request(&mid, "r-x", None, Some(org), &role(member)),
                &token(U_OWNER_B),
            )
            .await,
            NOT_FOUND,
            "foreign role change",
        );
        is(
            &call(
                &app,
                wire::remove_membership_request(&mid, "d-x", None, Some(org)),
                &token(U_OWNER_B),
            )
            .await,
            NOT_FOUND,
            "foreign removal",
        );
    }
    is(
        &call(
            &app,
            wire::remove_membership_request(M_OWNER_B, "d-y", None, Some(ORG_A)),
            &owner_a,
        )
        .await,
        NOT_FOUND,
        "other tenant's membership",
    );

    // Remove: the membership is refused from the next request on; a repeat is not_found.
    let removed = call(
        &app,
        wire::remove_membership_request(&mid, "d-1", None, Some(ORG_A)),
        &owner_a,
    )
    .await
    .ok(wire::remove_membership_decode);
    assert_eq!(removed.status, wire::MembershipStatus::Removed);
    is(
        &call(
            &app,
            wire::get_me_request(None, Some(ORG_A)),
            &token(U_OUTSIDER),
        )
        .await,
        NOT_FOUND,
        "removed member",
    );
    is(
        &call(
            &app,
            wire::remove_membership_request(&mid, "d-2", None, Some(ORG_A)),
            &owner_a,
        )
        .await,
        NOT_FOUND,
        "repeat removal",
    );
    assert!(
        !members(&app, U_OWNER_A, ORG_A)
            .await
            .iter()
            .any(|m| m.membership_id == mid)
    );
    // A removed member can be invited again (same membership, invited).
    let reinvited = call(
        &app,
        wire::invite_member_request("i-4", None, Some(ORG_A), &invite(U_OUTSIDER, member)),
        &owner_a,
    )
    .await
    .ok(wire::invite_member_decode);
    assert_eq!(reinvited.membership_id, mid);
    assert_eq!(reinvited.status, wire::MembershipStatus::Invited);
    // Withdrawing an invitation is a removal too.
    call(
        &app,
        wire::remove_membership_request(&mid, "d-3", None, Some(ORG_A)),
        &owner_a,
    )
    .await
    .ok(wire::remove_membership_decode);
    is(
        &call(
            &app,
            wire::accept_membership_request(&mid, "a-3", None, None),
            &token(U_OUTSIDER),
        )
        .await,
        NOT_FOUND,
        "withdrawn invitation",
    );

    // Audit: every step is recorded with its actor; owners read the organization's trail.
    let trail = audit(&app, U_OWNER_A, ORG_A).await;
    let actions = |actor: &str| -> Vec<String> {
        trail
            .iter()
            .filter(|e| e.actor_id.as_deref() == Some(actor))
            .map(|e| e.action.clone())
            .collect()
    };
    let target = format!("membership:{mid}");
    assert!(trail.iter().all(|e| {
        !e.action.starts_with("membership.") || e.outcome == wire::AuditOutcome::Succeeded
    }));
    let owner_actions = actions(U_OWNER_A);
    for a in [
        "membership.invite",
        "membership.role_change",
        "membership.remove",
    ] {
        assert!(
            owner_actions.iter().any(|x| x == a),
            "{a}: {owner_actions:?}"
        );
    }
    let accepts: Vec<&wire::AuditEvent> = trail
        .iter()
        .filter(|e| e.action == "membership.accept")
        .collect();
    assert_eq!(accepts.len(), 1, "a repeat accept records nothing");
    assert_eq!(accepts[0].actor_id.as_deref(), Some(U_OUTSIDER));
    assert_eq!(accepts[0].actor_type, wire::AuditActorType::User);
    assert_eq!(accepts[0].target.as_deref(), Some(target.as_str()));
    // The replayed invitation (i-2) and the unchanged role (r-2) recorded nothing: two invites, two removals.
    let count = |a: &str| trail.iter().filter(|e| e.action == a).count();
    assert_eq!(count("membership.invite"), 2);
    assert_eq!(count("membership.remove"), 2);
    assert_eq!(count("membership.role_change"), 2);
    // Newest first.
    let times: Vec<&str> = trail.iter().map(|e| e.at.as_str()).collect();
    let mut sorted = times.clone();
    sorted.sort_by(|a, b| b.cmp(a));
    assert_eq!(times, sorted);
    // A member reads only their own events (this member has acted on nothing).
    let own = audit(&app, U_TEAM_A, ORG_A).await;
    assert!(
        own.iter().all(|e| e.actor_id.as_deref() == Some(U_TEAM_A)),
        "{own:?}"
    );
    assert!(own.is_empty());
    // Pages: limit 2 continues with the token, without overlap; the last page has no token.
    let first = call(
        &app,
        wire::list_audit_events_request(None, Some(2), None, Some(ORG_A)),
        &owner_a,
    )
    .await
    .ok(wire::list_audit_events_decode);
    assert_eq!(first.events.len(), 2);
    let next = first.next_page_token.clone().expect("more pages");
    let second = call(
        &app,
        wire::list_audit_events_request(Some(&next), Some(200), None, Some(ORG_A)),
        &owner_a,
    )
    .await
    .ok(wire::list_audit_events_decode);
    assert_eq!(second.events.len(), trail.len() - 2);
    assert!(second.next_page_token.is_none());
    let mut all: Vec<String> = first
        .events
        .iter()
        .chain(&second.events)
        .map(|e| e.event_id.clone())
        .collect();
    assert_eq!(
        all,
        trail.iter().map(|e| e.event_id.clone()).collect::<Vec<_>>()
    );
    all.dedup();
    assert_eq!(all.len(), trail.len());
    for (t, l) in [
        (Some("not!a-token"), None),
        (None, Some(0)),
        (None, Some(201)),
    ] {
        is(
            &call(
                &app,
                wire::list_audit_events_request(t, l, None, Some(ORG_A)),
                &owner_a,
            )
            .await,
            BAD,
            "bad page",
        );
    }
    // Cross-tenant: Beta's trail holds none of Alpha's events; Beta's owner cannot read Alpha's.
    assert!(
        audit(&app, U_OWNER_B, ORG_B)
            .await
            .iter()
            .all(|e| e.target.as_deref() != Some(target.as_str()))
    );
    is(
        &call(
            &app,
            wire::list_audit_events_request(None, None, None, Some(ORG_A)),
            &token(U_OWNER_B),
        )
        .await,
        NOT_FOUND,
        "foreign trail",
    );

    // Agents: every one of these operations is first-party only.
    let agent = call(
        &app,
        wire::create_agent_grant_request(
            "agent-1",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "Helper — Yardımcı".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["sync:read".to_owned(), "profile:read".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        &owner_a,
    )
    .await
    .ok(wire::create_agent_grant_decode)
    .token;
    for req in [
        wire::list_memberships_request(None, None),
        wire::invite_member_request("g-1", None, None, &invite(U_OUTSIDER, member)),
        wire::change_membership_role_request(M_READER_A, "g-2", None, None, &role(member)),
        wire::remove_membership_request(M_TEAM_A, "g-3", None, None),
        wire::accept_membership_request(&mid, "g-4", None, None),
        wire::list_my_invitations_request(None, None),
        wire::list_audit_events_request(None, None, None, None),
    ] {
        let path = req.path.clone();
        is(&call(&app, req, &agent).await, FORBIDDEN, &path);
    }
    // Nothing changed through the agent: Alpha's team member is still active.
    assert!(
        members(&app, U_OWNER_A, ORG_A)
            .await
            .iter()
            .any(|m| m.membership_id == M_TEAM_A && m.status == wire::MembershipStatus::Active)
    );
}
