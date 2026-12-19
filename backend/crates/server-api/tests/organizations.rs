// SPDX-License-Identifier: AGPL-3.0-only
//! P14.25 acceptance (REST surface: organizations, teams, mailbox grants, policies) over HTTP against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §13.2, ADR-0010, the data model's tenancy model, docs/todo/open-detail.md
//! (P14.25), docs/api/rest.md and contracts/openapi.yaml — not from the implementation:
//!
//! * a signed-in person creates a company organization and becomes its only member, its owner; the same name again
//!   answers the same organization; members join by invitation;
//! * teams: any member reads them, owners and admins create them and put members in or take them out; a team member
//!   reaches the accounts the team is granted;
//! * mailbox grants (member or team grantee; read/draft/send_as/send_on_behalf/manage) need an owner or admin or a
//!   live `manage` grant on the account; every other account is `404` (existence never revealed); revocation takes
//!   effect at once;
//! * policies: one live document per target and kind, revision = policy version, conditional `expected_revision`,
//!   documents checked against their kind (`422`), members read only those that apply to them;
//! * every change is audited; cross-tenant callers get `404`; agent tokens are refused (`403`) on every operation.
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
const INVALID: (u16, &str) = (422, "invalid_policy");

const M_OWNER_A: &str = "01900000-0000-7000-8000-00000003a001";
const M_READER_A: &str = "01900000-0000-7000-8000-00000003a002";
const M_TEAM_A: &str = "01900000-0000-7000-8000-00000003a003";
const M_NOGRANT_A: &str = "01900000-0000-7000-8000-00000003a004";
const M_OWNER_B: &str = "01900000-0000-7000-8000-00000003b001";
const TEAM_SUPPORT: &str = "01900000-0000-7000-8000-00000005a001";
const GRANT_READER_A: &str = "01900000-0000-7000-8000-00000006a003";
const GRANT_OWNER_B: &str = "01900000-0000-7000-8000-00000006b001";
const UNKNOWN: &str = "01900000-0000-7000-8000-0000000f0f0f";

fn grant(
    account: &str,
    grantee_type: wire::GranteeType,
    grantee: &str,
    scope: wire::MailboxGrantScope,
    expires_at: Option<&str>,
) -> wire::MailboxGrantCreate {
    wire::MailboxGrantCreate {
        account_id: account.to_owned(),
        grantee_type,
        grantee_id: grantee.to_owned(),
        scope,
        expires_at: expires_at.map(str::to_owned),
    }
}

fn org_policy(kind: wire::PolicyKind, document: &str, expected: Option<i64>) -> wire::PolicyPut {
    wire::PolicyPut {
        scope: wire::PolicyScope::Organization,
        team_id: None,
        membership_id: None,
        kind,
        document: document.to_owned(),
        enabled: true,
        expected_revision: expected,
    }
}

async fn folders_status(app: &Router, user: &str, account: &str) -> u16 {
    call(
        app,
        wire::list_folders_request(account, None, Some(ORG_A)),
        &token(user),
    )
    .await
    .status
}

async fn audit_actions(app: &Router, user: &str, org: &str) -> Vec<(String, Option<i64>)> {
    call(
        app,
        wire::list_audit_events_request(None, Some(200), None, Some(org)),
        &token(user),
    )
    .await
    .ok(wire::list_audit_events_decode)
    .events
    .into_iter()
    .map(|e| (e.action, e.policy_version))
    .collect()
}

async fn grants(app: &Router, user: &str, account: Option<&str>) -> Reply {
    call(
        app,
        wire::list_mailbox_grants_request(account, None, Some(ORG_A)),
        &token(user),
    )
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn organizations_are_created_by_their_owner_and_listed() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let personal = token(U_PERSONAL);

    // The reader of A is a member of Alpha and an admin of Beta (no personal organization in this fixture).
    let list = call(
        &app,
        wire::list_organizations_request(None, Some(ORG_A)),
        &token(U_READER_A),
    )
    .await
    .ok(wire::list_organizations_decode)
    .organizations;
    let names: Vec<(&str, wire::OrganizationRole)> =
        list.iter().map(|o| (o.name.as_str(), o.role)).collect();
    assert_eq!(
        names,
        vec![
            ("Alpha", wire::OrganizationRole::Member),
            ("Beta", wire::OrganizationRole::Admin)
        ]
    );

    // A blank name is refused; trimmed names are stored.
    for name in ["", "   ", &"x".repeat(201)] {
        is(
            &call(
                &app,
                wire::create_organization_request(
                    "o-bad",
                    None,
                    None,
                    &wire::OrganizationCreate {
                        name: name.to_owned(),
                    },
                ),
                &personal,
            )
            .await,
            BAD,
            "bad name",
        );
    }
    let create = |key: &'static str, name: &'static str| {
        wire::create_organization_request(
            key,
            None,
            None,
            &wire::OrganizationCreate {
                name: name.to_owned(),
            },
        )
    };
    let gamma = call(&app, create("o-1", "  Gamma Ltd "), &personal)
        .await
        .ok(wire::create_organization_decode);
    assert_eq!(gamma.name, "Gamma Ltd");
    assert_eq!(gamma.kind, wire::OrganizationKind::Company);
    assert_eq!(gamma.role, wire::OrganizationRole::Owner);
    assert_ne!(gamma.organization_id, ORG_P);
    // The same name again (another key) answers the same organization: nothing new is created.
    let again = call(&app, create("o-2", "Gamma Ltd"), &personal)
        .await
        .ok(wire::create_organization_decode);
    assert_eq!(again.organization_id, gamma.organization_id);
    assert_eq!(
        f.count("SELECT count(*) FROM organizations WHERE name = 'Gamma Ltd'")
            .await,
        1
    );
    // It inherits the data region of the request organization (the personal one) and has exactly one member.
    assert_eq!(
        f.texts(&format!(
            "SELECT data_region FROM organizations WHERE id = '{}'",
            gamma.organization_id
        ))
        .await,
        vec!["eu".to_owned()]
    );
    let members = call(
        &app,
        wire::list_memberships_request(None, Some(&gamma.organization_id)),
        &personal,
    )
    .await
    .ok(wire::list_memberships_decode)
    .memberships;
    assert_eq!(members.len(), 1);
    assert_eq!(members[0].user_id, U_PERSONAL);
    assert_eq!(members[0].role, wire::OrganizationRole::Owner);
    assert_eq!(members[0].status, wire::MembershipStatus::Active);
    // The owner works in it like in any organization: it lists both organizations, personal first.
    let mine = call(
        &app,
        wire::list_organizations_request(None, None),
        &personal,
    )
    .await
    .ok(wire::list_organizations_decode)
    .organizations;
    let ids: Vec<&str> = mine.iter().map(|o| o.organization_id.as_str()).collect();
    assert_eq!(ids, vec![ORG_P, gamma.organization_id.as_str()]);
    assert!(
        audit_actions(&app, U_PERSONAL, &gamma.organization_id)
            .await
            .contains(&("organization.create".to_owned(), None))
    );
    // Another person with the same name gets their own organization (B's owner has no personal organization here,
    // so the request names Beta); nobody else sees Gamma.
    let other = call(
        &app,
        wire::create_organization_request(
            "o-3",
            None,
            Some(ORG_B),
            &wire::OrganizationCreate {
                name: "Gamma Ltd".to_owned(),
            },
        ),
        &token(U_OWNER_B),
    )
    .await
    .ok(wire::create_organization_decode);
    assert_ne!(other.organization_id, gamma.organization_id);
    for user in [U_OWNER_B, U_OUTSIDER, U_OWNER_A] {
        is(
            &call(
                &app,
                wire::list_memberships_request(None, Some(&gamma.organization_id)),
                &token(user),
            )
            .await,
            NOT_FOUND,
            "foreign organization",
        );
    }
    // Naming an organization the caller is not in is 404, like everywhere.
    is(
        &call(
            &app,
            wire::list_organizations_request(None, Some(ORG_A)),
            &personal,
        )
        .await,
        NOT_FOUND,
        "list naming a foreign organization",
    );
    is(
        &call(
            &app,
            wire::create_organization_request(
                "o-4",
                None,
                Some(ORG_A),
                &wire::OrganizationCreate {
                    name: "Sneaky".to_owned(),
                },
            ),
            &token(U_OUTSIDER),
        )
        .await,
        NOT_FOUND,
        "create naming a foreign organization",
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn teams_and_mailbox_grants_reach_accounts_and_are_revoked() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let team_member = token(U_TEAM_A);

    // Teams: any member reads them, with product IDs only.
    let teams = call(
        &app,
        wire::list_teams_request(None, Some(ORG_A)),
        &token(U_READER_A),
    )
    .await
    .ok(wire::list_teams_decode)
    .teams;
    assert_eq!(teams.len(), 1);
    assert_eq!(teams[0].team_id, TEAM_SUPPORT);
    assert_eq!(teams[0].members.len(), 1);
    assert_eq!(teams[0].members[0].membership_id, M_TEAM_A);
    assert_eq!(teams[0].members[0].role, wire::TeamRole::Member);
    let billing = |key: &'static str| {
        wire::create_team_request(
            key,
            None,
            Some(ORG_A),
            &wire::TeamCreate {
                name: " Billing ".to_owned(),
            },
        )
    };
    is(
        &call(&app, billing("t-0"), &token(U_READER_A)).await,
        FORBIDDEN,
        "member creates a team",
    );
    let team = call(&app, billing("t-1"), &owner)
        .await
        .ok(wire::create_team_decode);
    assert_eq!(team.name, "Billing");
    assert!(team.members.is_empty());
    let same = call(&app, billing("t-2"), &owner)
        .await
        .ok(wire::create_team_decode);
    assert_eq!(same.team_id, team.team_id);

    // Put the reader into Billing (lead), again (no change), then as member.
    let put = |team: &str, m: &str, role: wire::TeamRole, key: &str, org: &str| {
        wire::put_team_member_request(team, m, key, None, Some(org), &wire::TeamMemberPut { role })
    };
    is(
        &call(
            &app,
            put(
                &team.team_id,
                M_READER_A,
                wire::TeamRole::Lead,
                "tm-0",
                ORG_A,
            ),
            &token(U_READER_A),
        )
        .await,
        FORBIDDEN,
        "member puts a team member",
    );
    let t = call(
        &app,
        put(
            &team.team_id,
            M_READER_A,
            wire::TeamRole::Lead,
            "tm-1",
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::put_team_member_decode);
    assert_eq!(t.members.len(), 1);
    assert_eq!(t.members[0].membership_id, M_READER_A);
    assert_eq!(t.members[0].role, wire::TeamRole::Lead);
    let t = call(
        &app,
        put(
            &team.team_id,
            M_READER_A,
            wire::TeamRole::Member,
            "tm-2",
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::put_team_member_decode);
    assert_eq!(t.members[0].role, wire::TeamRole::Member);
    // Cross-tenant: B's member into A's team, A's team from B, unknown team and membership.
    for (team_id, m, user, org) in [
        (team.team_id.as_str(), M_OWNER_B, U_OWNER_A, ORG_A),
        (team.team_id.as_str(), M_READER_A, U_OWNER_B, ORG_B),
        (team.team_id.as_str(), M_READER_A, U_OWNER_B, ORG_A),
        (UNKNOWN, M_READER_A, U_OWNER_A, ORG_A),
        (team.team_id.as_str(), UNKNOWN, U_OWNER_A, ORG_A),
        ("not-a-uuid", M_READER_A, U_OWNER_A, ORG_A),
    ] {
        is(
            &call(
                &app,
                put(team_id, m, wire::TeamRole::Member, "tm-x", org),
                &token(user),
            )
            .await,
            NOT_FOUND,
            &format!("put {m} into {team_id} as {user} in {org}"),
        );
    }

    // Grants: the owner manages every account of A, a team `manage` grantee only ACCT_A, a reader nothing.
    let all = grants(&app, U_OWNER_A, None)
        .await
        .ok(wire::list_mailbox_grants_decode)
        .grants;
    assert_eq!(all.len(), 4, "{all:?}");
    assert!(all.iter().any(|g| g.grant_id == GRANT_READER_A
        && g.grantee_type == wire::GranteeType::Member
        && g.grantee_id == M_READER_A
        && g.scope == wire::MailboxGrantScope::Read));
    let managed = grants(&app, U_TEAM_A, None)
        .await
        .ok(wire::list_mailbox_grants_decode)
        .grants;
    assert_eq!(managed.len(), 3, "{managed:?}");
    assert!(managed.iter().all(|g| g.account_id == ACCT_A));
    assert!(
        grants(&app, U_READER_A, None)
            .await
            .ok(wire::list_mailbox_grants_decode)
            .grants
            .is_empty()
    );
    for (user, account) in [
        (U_TEAM_A, ACCT_A2),
        (U_READER_A, ACCT_A),
        (U_OWNER_A, ACCT_B),
        (U_OWNER_A, ACCT_UNKNOWN),
        (U_OWNER_A, "not-a-uuid"),
    ] {
        is(
            &grants(&app, user, Some(account)).await,
            NOT_FOUND,
            &format!("grants of {account} as {user}"),
        );
    }
    is(
        &call(
            &app,
            wire::list_mailbox_grants_request(None, None, Some(ORG_A)),
            &token(U_OWNER_B),
        )
        .await,
        NOT_FOUND,
        "B lists A's grants",
    );

    // A team grant reaches the team's members: Billing gets `read` on ACCT_A2, the reader now lists its folders.
    let create = |key: &str, g: &wire::MailboxGrantCreate, org: &str| {
        wire::create_mailbox_grant_request(key, None, Some(org), g)
    };
    assert_eq!(folders_status(&app, U_READER_A, ACCT_A2).await, 404);
    let team_grant = call(
        &app,
        create(
            "g-1",
            &grant(
                ACCT_A2,
                wire::GranteeType::Team,
                &team.team_id,
                wire::MailboxGrantScope::Read,
                None,
            ),
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::create_mailbox_grant_decode);
    assert_eq!(team_grant.grantee_type, wire::GranteeType::Team);
    assert_eq!(team_grant.granted_by_membership_id, M_OWNER_A);
    assert_eq!(folders_status(&app, U_READER_A, ACCT_A2).await, 200);
    // Taking the reader out of the team ends that access at once; a second removal is 404.
    let t = call(
        &app,
        wire::remove_team_member_request(&team.team_id, M_READER_A, "tr-1", None, Some(ORG_A)),
        &owner,
    )
    .await
    .ok(wire::remove_team_member_decode);
    assert!(t.members.is_empty());
    assert_eq!(folders_status(&app, U_READER_A, ACCT_A2).await, 404);
    is(
        &call(
            &app,
            wire::remove_team_member_request(&team.team_id, M_READER_A, "tr-2", None, Some(ORG_A)),
            &owner,
        )
        .await,
        NOT_FOUND,
        "second removal",
    );

    // A `manage` grantee (through Support) grants `draft` on ACCT_A to a member without grants.
    let draft = grant(
        ACCT_A,
        wire::GranteeType::Member,
        M_NOGRANT_A,
        wire::MailboxGrantScope::Draft,
        Some("2030-01-01T00:00:00Z"),
    );
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 404);
    is(
        &call(&app, create("g-r", &draft, ORG_A), &token(U_READER_A)).await,
        NOT_FOUND,
        "read-only grantee grants",
    );
    let g = call(&app, create("g-2", &draft, ORG_A), &team_member)
        .await
        .ok(wire::create_mailbox_grant_decode);
    assert_eq!(g.scope, wire::MailboxGrantScope::Draft);
    assert_eq!(g.grantee_id, M_NOGRANT_A);
    assert_eq!(g.expires_at.as_deref(), Some("2030-01-01T00:00:00.000Z"));
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 200);
    // The same grant again answers it; another expiry is conflict.
    let same = call(&app, create("g-3", &draft, ORG_A), &team_member)
        .await
        .ok(wire::create_mailbox_grant_decode);
    assert_eq!(same.grant_id, g.grant_id);
    let mut later = draft.clone();
    later.expires_at = Some("2031-01-01T00:00:00Z".to_owned());
    is(
        &call(&app, create("g-4", &later, ORG_A), &team_member).await,
        CONFLICT,
        "another expiry",
    );
    let mut past = draft.clone();
    past.expires_at = Some("2020-01-01T00:00:00Z".to_owned());
    is(
        &call(&app, create("g-5", &past, ORG_A), &owner).await,
        BAD,
        "expiry in the past",
    );
    // Accounts the caller does not manage and foreign grantees: 404, whoever asks.
    for (user, org, g) in [
        (
            U_TEAM_A,
            ORG_A,
            grant(
                ACCT_A2,
                wire::GranteeType::Member,
                M_NOGRANT_A,
                wire::MailboxGrantScope::Read,
                None,
            ),
        ),
        (
            U_OWNER_A,
            ORG_A,
            grant(
                ACCT_B,
                wire::GranteeType::Member,
                M_NOGRANT_A,
                wire::MailboxGrantScope::Read,
                None,
            ),
        ),
        (
            U_OWNER_A,
            ORG_A,
            grant(
                ACCT_A,
                wire::GranteeType::Member,
                M_OWNER_B,
                wire::MailboxGrantScope::Read,
                None,
            ),
        ),
        (
            U_OWNER_A,
            ORG_A,
            grant(
                ACCT_A,
                wire::GranteeType::Team,
                UNKNOWN,
                wire::MailboxGrantScope::Read,
                None,
            ),
        ),
        (
            U_OWNER_B,
            ORG_B,
            grant(
                ACCT_A,
                wire::GranteeType::Member,
                M_OWNER_B,
                wire::MailboxGrantScope::Manage,
                None,
            ),
        ),
        (
            U_OWNER_B,
            ORG_A,
            grant(
                ACCT_A,
                wire::GranteeType::Member,
                M_NOGRANT_A,
                wire::MailboxGrantScope::Read,
                None,
            ),
        ),
    ] {
        is(
            &call(&app, create("g-x", &g, org), &token(user)).await,
            NOT_FOUND,
            &format!("grant {:?} as {user} in {org}", g.account_id),
        );
    }

    // Revoke: a read-only member and another tenant cannot; the manager can; the grantee loses access at once.
    let revoke = |grant: &str, key: &str, org: &str| {
        wire::revoke_mailbox_grant_request(grant, key, None, Some(org))
    };
    for (user, org) in [(U_READER_A, ORG_A), (U_OWNER_B, ORG_B), (U_OWNER_B, ORG_A)] {
        is(
            &call(&app, revoke(&g.grant_id, "r-x", org), &token(user)).await,
            NOT_FOUND,
            &format!("revoke as {user} in {org}"),
        );
    }
    is(
        &call(&app, revoke(GRANT_OWNER_B, "r-b", ORG_A), &owner).await,
        NOT_FOUND,
        "revoke B's grant from A",
    );
    let revoked = call(&app, revoke(&g.grant_id, "r-1", ORG_A), &team_member)
        .await
        .ok(wire::revoke_mailbox_grant_decode);
    assert!(revoked.revoked_at.is_some());
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 404);
    is(
        &call(&app, revoke(&g.grant_id, "r-2", ORG_A), &team_member).await,
        NOT_FOUND,
        "second revocation",
    );
    assert!(
        grants(&app, U_OWNER_A, Some(ACCT_A))
            .await
            .ok(wire::list_mailbox_grants_decode)
            .grants
            .iter()
            .all(|x| x.grant_id != g.grant_id)
    );

    // Audited, metadata only.
    let actions: Vec<String> = audit_actions(&app, U_OWNER_A, ORG_A)
        .await
        .into_iter()
        .map(|a| a.0)
        .collect();
    for a in [
        "team.create",
        "team.member_put",
        "team.member_remove",
        "mailbox_grant.create",
        "mailbox_grant.revoke",
    ] {
        assert!(actions.iter().any(|x| x == a), "{a} in {actions:?}");
    }
    // The repeated create, same role put and same grant were not audited again.
    assert_eq!(actions.iter().filter(|x| *x == "team.create").count(), 1);
    assert_eq!(
        actions
            .iter()
            .filter(|x| *x == "mailbox_grant.create")
            .count(),
        2
    );
}

/// P14.30: a delayed retry of a grant creation (same `Idempotency-Key`, same body) after another manager revoked
/// the grant replays the original grant, revoked, and never restores the access; the key with another body is a
/// conflict; a new key grants again. A key whose request was answered by an already live grant is held to that grant
/// too.
#[tokio::test(flavor = "multi_thread")]
async fn a_delayed_grant_retry_never_restores_revoked_access() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let manager = token(U_TEAM_A);
    let create = |key: &str, g: &wire::MailboxGrantCreate| {
        wire::create_mailbox_grant_request(key, None, Some(ORG_A), g)
    };
    let revoke =
        |grant: &str, key: &str| wire::revoke_mailbox_grant_request(grant, key, None, Some(ORG_A));
    let read = grant(
        ACCT_A,
        wire::GranteeType::Member,
        M_NOGRANT_A,
        wire::MailboxGrantScope::Read,
        None,
    );
    let live_of_grantee = |app: Router| async move {
        grants(&app, U_OWNER_A, Some(ACCT_A))
            .await
            .ok(wire::list_mailbox_grants_decode)
            .grants
            .into_iter()
            .filter(|g| g.grantee_id == M_NOGRANT_A)
            .count()
    };

    // The owner grants; the `manage` grantee revokes; the owner's delayed retry replays the revoked grant.
    let first = call(&app, create("k-1", &read), &owner)
        .await
        .ok(wire::create_mailbox_grant_decode);
    assert!(first.revoked_at.is_none());
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 200);
    call(&app, revoke(&first.grant_id, "rv-1"), &manager)
        .await
        .ok(wire::revoke_mailbox_grant_decode);
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 404);
    let retry = call(&app, create("k-1", &read), &owner)
        .await
        .ok(wire::create_mailbox_grant_decode);
    assert_eq!(
        retry.grant_id, first.grant_id,
        "the original grant replayed"
    );
    assert!(retry.revoked_at.is_some(), "replayed as revoked");
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 404);
    assert_eq!(live_of_grantee(app.clone()).await, 0);
    // The same key with another body is a conflict.
    let mut draft = read.clone();
    draft.scope = wire::MailboxGrantScope::Draft;
    is(
        &call(&app, create("k-1", &draft), &owner).await,
        CONFLICT,
        "same key, other grant",
    );
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 404);

    // A key answered by an already live grant (made by another manager) is held to that grant.
    let second = call(&app, create("k-2", &read), &manager)
        .await
        .ok(wire::create_mailbox_grant_decode);
    assert_ne!(second.grant_id, first.grant_id, "a new key grants again");
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 200);
    let matched = call(&app, create("k-3", &read), &owner)
        .await
        .ok(wire::create_mailbox_grant_decode);
    assert_eq!(matched.grant_id, second.grant_id);
    call(&app, revoke(&second.grant_id, "rv-2"), &manager)
        .await
        .ok(wire::revoke_mailbox_grant_decode);
    let late = call(&app, create("k-3", &read), &owner)
        .await
        .ok(wire::create_mailbox_grant_decode);
    assert_eq!(late.grant_id, second.grant_id);
    assert!(late.revoked_at.is_some());
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 404);
    assert_eq!(live_of_grantee(app.clone()).await, 0);
    // The manager's own key "k-1" is not the owner's.
    let mine = call(&app, create("k-1", &read), &manager)
        .await
        .ok(wire::create_mailbox_grant_decode);
    assert!(mine.revoked_at.is_none());
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 200);

    // Replays are not audited again: three grants were created, two revoked.
    let actions: Vec<String> = audit_actions(&app, U_OWNER_A, ORG_A)
        .await
        .into_iter()
        .map(|a| a.0)
        .collect();
    let n = |a: &str| actions.iter().filter(|x| *x == a).count();
    assert_eq!(n("mailbox_grant.create"), 3, "{actions:?}");
    assert_eq!(n("mailbox_grant.revoke"), 2, "{actions:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn policies_are_versioned_checked_and_scoped() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);
    let put = |key: &str, p: &wire::PolicyPut, org: &str| {
        wire::put_policy_request(key, None, Some(org), p)
    };
    let previews = wire::PolicyKind::NotificationPreviews;

    is(
        &call(
            &app,
            put(
                "p-0",
                &org_policy(previews, r#"{"allowed": false}"#, None),
                ORG_A,
            ),
            &token(U_READER_A),
        )
        .await,
        FORBIDDEN,
        "member writes a policy",
    );
    let p1 = call(
        &app,
        put(
            "p-1",
            &org_policy(previews, r#"{"allowed": false}"#, None),
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::put_policy_decode);
    assert_eq!(p1.revision, 1);
    assert_eq!(p1.scope, wire::PolicyScope::Organization);
    assert!(p1.enabled);
    // The same document again changes nothing (no new version).
    let p1b = call(
        &app,
        put(
            "p-2",
            &org_policy(previews, r#"{"allowed":false}"#, None),
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::put_policy_decode);
    assert_eq!(
        (p1b.policy_id.as_str(), p1b.revision),
        (p1.policy_id.as_str(), 1)
    );
    let p2 = call(
        &app,
        put(
            "p-3",
            &org_policy(previews, r#"{"allowed": true}"#, Some(1)),
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::put_policy_decode);
    assert_eq!(
        (p2.policy_id.as_str(), p2.revision),
        (p1.policy_id.as_str(), 2)
    );
    let doc: serde_json::Value = serde_json::from_str(&p2.document).expect("json");
    assert_eq!(doc, serde_json::json!({"allowed": true}));
    is(
        &call(
            &app,
            put(
                "p-4",
                &org_policy(previews, r#"{"allowed": false}"#, Some(1)),
                ORG_A,
            ),
            &owner,
        )
        .await,
        CONFLICT,
        "stale revision",
    );
    is(
        &call(
            &app,
            put(
                "p-5",
                &org_policy(wire::PolicyKind::Retention, "{}", Some(3)),
                ORG_A,
            ),
            &owner,
        )
        .await,
        CONFLICT,
        "expected revision of a policy that does not exist",
    );
    // Documents are checked against their kind.
    for (kind, document) in [
        (previews, r#"{"allowed": "yes"}"#),
        (wire::PolicyKind::AiModels, r#"{"ai_enabled": "off"}"#),
        (wire::PolicyKind::AiModels, r#"{"run": "rm -rf /"}"#),
        (wire::PolicyKind::Byok, "[true]"),
        (wire::PolicyKind::Retention, "not json"),
        (
            wire::PolicyKind::Retention,
            r#"{"a": {"b": {"c": {"d": {}}}}}"#,
        ),
    ] {
        is(
            &call(
                &app,
                put("p-i", &org_policy(kind, document, None), ORG_A),
                &owner,
            )
            .await,
            INVALID,
            document,
        );
    }
    let ai = call(
        &app,
        put(
            "p-ai",
            &org_policy(wire::PolicyKind::AiModels, r#"{"ai_enabled": false}"#, None),
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::put_policy_decode);
    assert_eq!(ai.revision, 1);
    // Targets: in the wrong place is 400; a foreign or unknown team or membership is 404.
    let target = |scope: wire::PolicyScope, team: Option<&str>, m: Option<&str>| wire::PolicyPut {
        scope,
        team_id: team.map(str::to_owned),
        membership_id: m.map(str::to_owned),
        kind: wire::PolicyKind::Retention,
        document: r#"{"days": 30}"#.to_owned(),
        enabled: true,
        expected_revision: None,
    };
    for p in [
        target(wire::PolicyScope::Team, None, None),
        target(wire::PolicyScope::User, Some(TEAM_SUPPORT), None),
        target(wire::PolicyScope::Organization, None, Some(M_READER_A)),
    ] {
        is(
            &call(&app, put("p-t", &p, ORG_A), &owner).await,
            BAD,
            "target shape",
        );
    }
    for (p, user, org) in [
        (
            target(wire::PolicyScope::User, None, Some(M_OWNER_B)),
            U_OWNER_A,
            ORG_A,
        ),
        (
            target(wire::PolicyScope::Team, Some(UNKNOWN), None),
            U_OWNER_A,
            ORG_A,
        ),
        (
            target(wire::PolicyScope::Team, Some(TEAM_SUPPORT), None),
            U_OWNER_B,
            ORG_B,
        ),
        (
            target(wire::PolicyScope::Organization, None, None),
            U_OWNER_B,
            ORG_A,
        ),
        (
            target(wire::PolicyScope::Organization, None, None),
            U_OUTSIDER,
            ORG_A,
        ),
    ] {
        is(
            &call(&app, put("p-f", &p, org), &token(user)).await,
            NOT_FOUND,
            "foreign target",
        );
    }
    let team_policy = call(
        &app,
        put(
            "p-team",
            &target(wire::PolicyScope::Team, Some(TEAM_SUPPORT), None),
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::put_policy_decode);
    assert_eq!(team_policy.team_id.as_deref(), Some(TEAM_SUPPORT));
    let user_policy = call(
        &app,
        put(
            "p-user",
            &target(wire::PolicyScope::User, None, Some(M_NOGRANT_A)),
            ORG_A,
        ),
        &owner,
    )
    .await
    .ok(wire::put_policy_decode);
    assert_eq!(user_policy.membership_id.as_deref(), Some(M_NOGRANT_A));

    // Reading: owners see all; members only what applies to them (organization, their teams, themselves).
    let listed = |user: &'static str| {
        let app = app.clone();
        async move {
            let mut ids: Vec<String> = call(
                &app,
                wire::list_policies_request(None, Some(ORG_A)),
                &token(user),
            )
            .await
            .ok(wire::list_policies_decode)
            .policies
            .into_iter()
            .map(|p| p.policy_id)
            .collect();
            ids.sort();
            ids
        }
    };
    let sorted = |mut v: Vec<&str>| {
        v.sort();
        v.into_iter().map(str::to_owned).collect::<Vec<_>>()
    };
    let (org1, org2) = (p1.policy_id.as_str(), ai.policy_id.as_str());
    assert_eq!(
        listed(U_OWNER_A).await,
        sorted(vec![
            org1,
            org2,
            &team_policy.policy_id,
            &user_policy.policy_id
        ])
    );
    assert_eq!(listed(U_READER_A).await, sorted(vec![org1, org2]));
    assert_eq!(
        listed(U_TEAM_A).await,
        sorted(vec![org1, org2, &team_policy.policy_id])
    );
    assert_eq!(
        listed(U_NOGRANT_A).await,
        sorted(vec![org1, org2, &user_policy.policy_id])
    );
    // Beta sees none of Alpha's policies; a foreign caller naming Alpha sees nothing.
    assert!(
        call(
            &app,
            wire::list_policies_request(None, Some(ORG_B)),
            &token(U_OWNER_B)
        )
        .await
        .ok(wire::list_policies_decode)
        .policies
        .is_empty()
    );
    is(
        &call(
            &app,
            wire::list_policies_request(None, Some(ORG_A)),
            &token(U_OWNER_B),
        )
        .await,
        NOT_FOUND,
        "B reads A's policies",
    );

    // Audited with the new revision as policy version.
    let events = audit_actions(&app, U_OWNER_A, ORG_A).await;
    assert!(
        events.contains(&("policy.put".to_owned(), Some(2))),
        "{events:?}"
    );
    assert_eq!(
        events.iter().filter(|e| e.0 == "policy.put").count(),
        5,
        "{events:?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn agent_tokens_are_refused_on_every_operation() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let agent = call(
        &app,
        wire::create_agent_grant_request(
            "agent-1",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "Helper — Yardımcı".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: tenancy::scopes::AGENT_SCOPES
                    .iter()
                    .map(|s| (*s).to_owned())
                    .collect(),
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        &token(U_OWNER_A),
    )
    .await
    .ok(wire::create_agent_grant_decode)
    .token;
    let g = grant(
        ACCT_A,
        wire::GranteeType::Member,
        M_NOGRANT_A,
        wire::MailboxGrantScope::Manage,
        None,
    );
    for req in [
        wire::list_organizations_request(None, None),
        wire::create_organization_request(
            "a-1",
            None,
            None,
            &wire::OrganizationCreate {
                name: "Agent Corp".to_owned(),
            },
        ),
        wire::list_teams_request(None, None),
        wire::create_team_request(
            "a-2",
            None,
            None,
            &wire::TeamCreate {
                name: "Agents".to_owned(),
            },
        ),
        wire::put_team_member_request(
            TEAM_SUPPORT,
            M_NOGRANT_A,
            "a-3",
            None,
            None,
            &wire::TeamMemberPut {
                role: wire::TeamRole::Lead,
            },
        ),
        wire::remove_team_member_request(TEAM_SUPPORT, M_TEAM_A, "a-4", None, None),
        wire::list_mailbox_grants_request(None, None, None),
        wire::create_mailbox_grant_request("a-5", None, None, &g),
        wire::revoke_mailbox_grant_request(GRANT_READER_A, "a-6", None, None),
        wire::list_policies_request(None, None),
        wire::put_policy_request(
            "a-7",
            None,
            None,
            &org_policy(wire::PolicyKind::AiModels, r#"{"ai_enabled": true}"#, None),
        ),
    ] {
        let path = format!("{} {}", req.method, req.path);
        is(&call(&app, req, &agent).await, FORBIDDEN, &path);
    }
    // Nothing changed through the agent.
    assert_eq!(folders_status(&app, U_NOGRANT_A, ACCT_A).await, 404);
    assert_eq!(folders_status(&app, U_READER_A, ACCT_A).await, 200);
    assert_eq!(
        f.count("SELECT count(*) FROM organizations WHERE name = 'Agent Corp'")
            .await,
        0
    );
}
