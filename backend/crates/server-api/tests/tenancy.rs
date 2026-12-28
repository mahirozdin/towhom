// SPDX-License-Identifier: AGPL-3.0-only
//! P14.09 acceptance — tenancy (E17, I-09) over HTTP against PostgreSQL and a fake mail provider.
//!
//! Expected behaviour comes from blueprint §9.3, docs/quality/acceptance-matrix.md (E17), ADR-0010,
//! `.claude/rules/tenancy.md`, docs/api/rest.md and docs/architecture/sync.md (grant rules) — not from the
//! implementation:
//!
//! * **personal organization = team path:** the same scenario (read, draft, issue an agent grant, the agent asks
//!   for an approval, the human approves, the agent sends, revoke) gives the same answers for the sole owner of a
//!   personal organization and for the owner of a company organization, and writes the same audit trail in each
//!   tenant; no authorization or service code branches on the organization kind (source scan, red once);
//! * **§9.3 mailbox grant scopes** on a shared mailbox, for a member grant and a team grant alike: any live scope
//!   reads; `draft`, `send_as`, `send_on_behalf` and `manage` draft; `send_as`, `send_on_behalf` and `manage`
//!   send; only `manage` modifies (`POST /v1/actions`). A live grant without the scope is `403 scope_required`;
//!   no grant, a revoked or an expired grant is `404` like an unknown account. An agent is never more than its
//!   member: an agent grant listing `mail:draft` drafts only when the member's mailbox grant allows it;
//! * **audit:** issue, approval request, approval decision and revoke are recorded in the acting tenant's trail
//!   with the actor, the target, the outcome and the caller's request ID — never in another tenant's trail.
//!
//! The per-endpoint and per-tool cross-tenant negatives are `tests/http.rs` (users and agent tokens on every
//! contract operation) and `agent-api/tests/tenancy.rs` (every MCP tool).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::path::Path;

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
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or(serde_json::Value::Null)
    }

    fn code(&self) -> String {
        self.json()["error"]["code"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    }

    fn show(&self) -> String {
        format!("{} {}", self.status, String::from_utf8_lossy(&self.body))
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

fn content(to: &[&str]) -> wire::DraftContent {
    wire::DraftContent {
        to: to.iter().map(|a| (*a).to_owned()).collect(),
        cc: Vec::new(),
        bcc: None,
        subject: "Teklif — ğüşiöç".to_owned(),
        body_text: "Merhaba,\nteklif ektedir.".to_owned(),
        body_html: None,
        inline_parts: None,
        from: None,
    }
}

fn new_draft(account: &str, draft: &str) -> wire::CreateDraftRequest {
    wire::CreateDraftRequest {
        attachments: None,
        original_message_id: None,
        draft_id: draft.to_owned(),
        account_id: account.to_owned(),
        content: content(&[]),
    }
}

fn send_body(approval: Option<&str>) -> wire::SendDraftRequest {
    wire::SendDraftRequest {
        draft_revision: 1,
        send_at: None,
        undo_window_seconds: None,
        approval_id: approval.map(str::to_owned),
    }
}

async fn env() -> (ApiFixture, Router) {
    let f = ApiFixture::start().await.expect("fixture");
    f.store_email(ORG_A, ACCT_A, "ortak@örnek.test").await;
    f.store_email(ORG_P, ACCT_P, "kişisel@örnek.test").await;
    let mail = FakeMail::new();
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()));
    let app = router(service, InstanceConfig::default());
    // The FakeMail must outlive the router: the drafts port holds its provider (an Arc), so dropping it is fine.
    (f, app)
}

/// One tenant's run of the scenario: (owner, organization, account, draft ID).
struct Tenant {
    label: &'static str,
    user: &'static str,
    org: &'static str,
    account: &'static str,
    other_account: &'static str,
    draft: &'static str,
}

/// Runs the scenario and returns each step's (label, status, error code).
async fn scenario(app: &Router, t: &Tenant) -> Vec<(&'static str, u16, String)> {
    let owner = token(t.user);
    let org = Some(t.org);
    let rid = |n: &str| format!("e17-{}-{n}", t.label);
    let mut out = Vec::new();
    let mut step = |name: &'static str, r: &Reply| out.push((name, r.status, r.code()));

    let r = call(app, wire::get_me_request(Some(&rid("me")), org), &owner).await;
    step("getMe", &r);
    let r = call(
        app,
        wire::get_account_snapshot_request(t.account, None, None, Some(&rid("snap")), org),
        &owner,
    )
    .await;
    step("getAccountSnapshot", &r);
    let r = call(
        app,
        wire::get_account_snapshot_request(t.other_account, None, None, None, org),
        &owner,
    )
    .await;
    step("getAccountSnapshot(other tenant)", &r);
    let r = call(
        app,
        wire::create_draft_request(
            "e17-draft",
            Some(&rid("draft")),
            org,
            &new_draft(t.account, t.draft),
        ),
        &owner,
    )
    .await;
    step("createDraft", &r);
    let r = call(
        app,
        wire::get_draft_request(t.draft, None, None, org),
        &owner,
    )
    .await;
    step("getDraft", &r);
    let r = call(
        app,
        wire::create_agent_grant_request(
            "e17-grant",
            Some(&rid("issue")),
            org,
            &wire::AgentGrantCreate {
                principal_id: "Asistan — Assistant".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: ["sync:read", "mail:draft", "mail:send"]
                    .iter()
                    .map(|s| (*s).to_owned())
                    .collect(),
                account_ids: vec![t.account.to_owned()],
                expires_at: None,
            },
        ),
        &owner,
    )
    .await;
    step("createAgentGrant", &r);
    let issued = r.json();
    let agent = issued["token"].as_str().unwrap_or_default().to_owned();
    let grant = issued["grant"]["grant_id"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let r = call(
        app,
        wire::get_account_snapshot_request(t.account, None, None, None, None),
        &agent,
    )
    .await;
    step("agent getAccountSnapshot", &r);
    let r = call(
        app,
        wire::get_account_snapshot_request(t.other_account, None, None, None, None),
        &agent,
    )
    .await;
    step("agent getAccountSnapshot(other tenant)", &r);
    let r = call(
        app,
        wire::request_approval_request(
            "e17-ask",
            Some(&rid("ask")),
            None,
            &wire::ApprovalCreate {
                draft_id: t.draft.to_owned(),
                draft_revision: 1,
                content: content(&["alıcı@example.test"]),
                expires_in_s: None,
            },
        ),
        &agent,
    )
    .await;
    step("agent requestApproval", &r);
    let asked = r.json();
    let approval = asked["approval_id"].as_str().unwrap_or_default().to_owned();
    let hash = asked["payload_hash"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let revision = asked["draft_revision"].as_i64().unwrap_or(0);
    let r = call(
        app,
        wire::decide_approval_request(
            &approval,
            "e17-decide",
            Some(&rid("decide")),
            org,
            &wire::ApprovalDecision {
                decision: wire::ApprovalVerdict::Approve,
                payload_hash: hash,
            },
        ),
        &owner,
    )
    .await;
    step("decideApproval", &r);
    let r = call(
        app,
        wire::send_draft_request(
            t.draft,
            "e17-send",
            Some(&rid("send")),
            None,
            &wire::SendDraftRequest {
                draft_revision: revision,
                send_at: None,
                undo_window_seconds: None,
                approval_id: Some(approval.clone()),
            },
        ),
        &agent,
    )
    .await;
    step("agent sendDraft", &r);
    let r = call(app, wire::list_approvals_request(None, org), &owner).await;
    step("listApprovals", &r);
    let r = call(
        app,
        wire::revoke_agent_grant_request(&grant, "e17-revoke", Some(&rid("revoke")), org),
        &owner,
    )
    .await;
    step("revokeAgentGrant", &r);
    let r = call(
        app,
        wire::get_account_snapshot_request(t.account, None, None, None, None),
        &agent,
    )
    .await;
    step("agent after revoke", &r);
    out
}

const TEAM: Tenant = Tenant {
    label: "team",
    user: U_OWNER_A,
    org: ORG_A,
    account: ACCT_A,
    other_account: ACCT_P,
    draft: "01900000-0000-7000-8000-0000000e1a01",
};
const PERSONAL: Tenant = Tenant {
    label: "personal",
    user: U_PERSONAL,
    org: ORG_P,
    account: ACCT_P,
    other_account: ACCT_A,
    draft: "01900000-0000-7000-8000-0000000e1c01",
};

/// A stored audit row: actor type, actor ID, action, target, outcome, request ID, approval named.
type AuditRow = (
    String,
    Option<String>,
    String,
    Option<String>,
    String,
    Option<String>,
    bool,
);
/// A normalized audit row (see [`trail`]).
type TrailRow = (String, bool, String, String, String, String, bool);

/// One tenant's audit trail, normalized: (actor type, actor is the owner, action, target kind, outcome,
/// request ID with the tenant label removed, approval named).
async fn trail(f: &ApiFixture, t: &Tenant) -> Vec<TrailRow> {
    let rows: Vec<AuditRow> = f
        .texts(&format!(
            "SELECT concat_ws('|', actor_type, coalesce(actor_id::text, ''), action, coalesce(target_ref, ''),
                              outcome, coalesce(request_id, ''), (approval_ref IS NOT NULL)::text)
               FROM audit_events WHERE organization_id = '{}' ORDER BY at, id",
            t.org
        ))
        .await
        .into_iter()
        .map(|row| {
            let c: Vec<&str> = row.split('|').collect();
            assert_eq!(c.len(), 7, "{row}");
            let opt = |s: &str| (!s.is_empty()).then(|| s.to_owned());
            (
                c[0].to_owned(),
                opt(c[1]),
                c[2].to_owned(),
                opt(c[3]),
                c[4].to_owned(),
                opt(c[5]),
                c[6] == "true",
            )
        })
        .collect();
    rows.into_iter()
        .map(|(ty, actor, action, target, outcome, rid, approval)| {
            (
                ty,
                actor.as_deref() == Some(t.user),
                action,
                target
                    .unwrap_or_default()
                    .split(':')
                    .next()
                    .unwrap_or_default()
                    .to_owned(),
                outcome,
                rid.unwrap_or_default()
                    .replace(&format!("-{}-", t.label), "-<tenant>-"),
                approval,
            )
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn personal_organization_runs_the_team_path_and_both_are_audited() {
    let (f, app) = env().await;
    let team = scenario(&app, &TEAM).await;
    let personal = scenario(&app, &PERSONAL).await;
    let expected: Vec<(&str, u16, &str)> = vec![
        ("getMe", 200, ""),
        ("getAccountSnapshot", 200, ""),
        ("getAccountSnapshot(other tenant)", 404, "not_found"),
        ("createDraft", 201, ""),
        ("getDraft", 200, ""),
        ("createAgentGrant", 200, ""),
        ("agent getAccountSnapshot", 200, ""),
        ("agent getAccountSnapshot(other tenant)", 404, "not_found"),
        ("agent requestApproval", 200, ""),
        ("decideApproval", 200, ""),
        ("agent sendDraft", 202, ""),
        ("listApprovals", 200, ""),
        ("revokeAgentGrant", 200, ""),
        ("agent after revoke", 401, "unauthorized"),
    ];
    let norm = |v: &[(&str, u16, String)]| -> Vec<(String, u16, String)> {
        v.iter()
            .map(|(n, s, c)| ((*n).to_owned(), *s, c.clone()))
            .collect()
    };
    let want: Vec<(String, u16, String)> = expected
        .iter()
        .map(|(n, s, c)| ((*n).to_owned(), *s, (*c).to_owned()))
        .collect();
    assert_eq!(norm(&team), want, "team path");
    assert_eq!(norm(&personal), want, "personal path = team path");

    // The same audit trail in each tenant, with the caller's request IDs and targets, and nothing else.
    let team_trail = trail(&f, &TEAM).await;
    let personal_trail = trail(&f, &PERSONAL).await;
    assert_eq!(personal_trail, team_trail, "personal trail = team trail");
    let actions: Vec<(&str, &str, &str, &str)> = team_trail
        .iter()
        .map(|(_, _, a, k, o, r, _)| (a.as_str(), k.as_str(), o.as_str(), r.as_str()))
        .collect();
    assert_eq!(
        actions,
        vec![
            (
                "agent_grant.issue",
                "agent_grant",
                "succeeded",
                "e17-<tenant>-issue"
            ),
            (
                "approval.request",
                "approval",
                "succeeded",
                "e17-<tenant>-ask"
            ),
            (
                "approval.approve",
                "approval",
                "succeeded",
                "e17-<tenant>-decide"
            ),
            (
                "agent_grant.revoke",
                "agent_grant",
                "succeeded",
                "e17-<tenant>-revoke"
            ),
        ]
    );
    // The human decision names the owner as actor and the approval it decided.
    let decide = &team_trail[2];
    assert_eq!(
        (decide.0.as_str(), decide.1, decide.6),
        ("user", true, true)
    );
    for (ty, _, _, _, _, _, _) in &team_trail {
        assert!(matches!(ty.as_str(), "user" | "agent"), "{ty}");
    }
    // No tenant's request reached another tenant's trail.
    for org in [ORG_B] {
        let n = f
            .count(&format!(
                "SELECT count(*) FROM audit_events WHERE organization_id = '{org}'"
            ))
            .await;
        assert_eq!(n, 0, "audit rows in {org}");
    }
    let crossed = f
        .count(&format!(
            "SELECT count(*) FROM audit_events WHERE (organization_id = '{ORG_A}' AND request_id LIKE 'e17-personal-%')
                 OR (organization_id = '{ORG_P}' AND request_id LIKE 'e17-team-%')"
        ))
        .await;
    assert_eq!(crossed, 0);
}

/// A grant state of the probed grantee on the shared mailbox [`ACCT_A`].
#[derive(Clone, Copy, Debug)]
enum State {
    None,
    Live(&'static str),
    Revoked,
    Expired,
}

/// What each probe should answer in `state` (docs/api/rest.md, docs/architecture/sync.md).
fn expected(state: State) -> [(u16, &'static str); 4] {
    const NF: (u16, &str) = (404, "not_found");
    const NO: (u16, &str) = (403, "scope_required");
    match state {
        State::None | State::Revoked | State::Expired => [NF, NF, NF, NF],
        State::Live("read") => [(200, ""), NO, NO, NO],
        State::Live("draft") => [(200, ""), (201, ""), NO, NO],
        State::Live("send_as" | "send_on_behalf") => [(200, ""), (201, ""), (202, ""), NO],
        State::Live("manage") => [(200, ""), (201, ""), (202, ""), (202, "")],
        State::Live(other) => panic!("unknown scope {other}"),
    }
}

/// Replaces the probed grant `id` with one in `state` for `grantee` (`member` or `team`).
async fn set_grant(f: &ApiFixture, id: &str, grantee: (&str, &str), state: State) {
    f.exec(&format!("DELETE FROM mailbox_grants WHERE id = '{id}'"))
        .await;
    let (scope, tail) = match state {
        State::None => return,
        State::Live(s) => (s, "NULL, NULL"),
        State::Revoked => ("manage", "NULL, now()"),
        State::Expired => ("manage", "now() - interval '1 minute', NULL"),
    };
    let (member, team) = match grantee {
        ("member", m) => (format!("'{m}'"), "NULL".to_owned()),
        (_, t) => ("NULL".to_owned(), format!("'{t}'")),
    };
    f.exec(&format!(
        "INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     grantee_team_id, scope, granted_by_membership_id, expires_at, revoked_at)
         VALUES ('{id}', '{ORG_A}', '{ACCT_A}', '{}', {member}, {team}, '{scope}',
                 '01900000-0000-7000-8000-00000003a001', {tail})",
        grantee.0
    ))
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn mailbox_grant_scopes_are_enforced_for_members_and_teams() {
    let (f, app) = env().await;
    let owner = token(U_OWNER_A);
    // The team grantee holds its grant only through the Support team; the member grantee directly.
    let subjects = [
        (
            "member",
            U_NOGRANT_A,
            "01900000-0000-7000-8000-00000006a0e1",
            ("member", "01900000-0000-7000-8000-00000003a004"),
        ),
        (
            "team",
            U_TEAM_A,
            "01900000-0000-7000-8000-00000006a004",
            ("team", "01900000-0000-7000-8000-00000005a001"),
        ),
    ];
    let states = [
        State::None,
        State::Live("read"),
        State::Live("draft"),
        State::Live("send_as"),
        State::Live("send_on_behalf"),
        State::Live("manage"),
        State::Revoked,
        State::Expired,
    ];
    let mut n = 0u32;
    let mut failures = Vec::new();
    for (label, user, grant_id, grantee) in subjects {
        let bearer = token(user);
        for state in states {
            set_grant(&f, grant_id, grantee, state).await;
            n += 1;
            // The owner's draft to send (drafts belong to the account, not to their author).
            let to_send = format!("01900000-0000-7000-8000-0000000e2{n:03x}");
            let r = call(
                &app,
                wire::create_draft_request(
                    &format!("own-{n}"),
                    None,
                    Some(ORG_A),
                    &new_draft(ACCT_A, &to_send),
                ),
                &owner,
            )
            .await;
            assert_eq!(r.status, 201, "{}", r.show());
            let got = [
                call(
                    &app,
                    wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A)),
                    &bearer,
                )
                .await,
                call(
                    &app,
                    wire::create_draft_request(
                        &format!("d-{n}"),
                        None,
                        Some(ORG_A),
                        &new_draft(ACCT_A, &format!("01900000-0000-7000-8000-0000000e3{n:03x}")),
                    ),
                    &bearer,
                )
                .await,
                call(
                    &app,
                    wire::send_draft_request(
                        &to_send,
                        &format!("s-{n}"),
                        None,
                        Some(ORG_A),
                        &send_body(None),
                    ),
                    &bearer,
                )
                .await,
                call(
                    &app,
                    wire::create_action_request(
                        &format!("a-{n}"),
                        None,
                        Some(ORG_A),
                        &wire::MailActionRequest {
                            account_id: ACCT_A.to_owned(),
                            action: wire::MailActionKind::SetRead,
                            message_ids: vec![MSG_A[1].to_owned()],
                            value: Some(n.is_multiple_of(2)),
                            target_folder_id: None,
                            also_folder_ids: None,
                            from_folder_id: None,
                        },
                    ),
                    &bearer,
                )
                .await,
            ];
            let want = expected(state);
            for (i, (r, w)) in got.iter().zip(want).enumerate() {
                let probe = ["read", "draft", "send", "modify"][i];
                if (r.status, r.code().as_str()) != w {
                    failures.push(format!(
                        "{label} {state:?} {probe}: want {w:?}, got {}",
                        r.show()
                    ));
                }
            }
        }
        set_grant(&f, grant_id, grantee, State::None).await;
    }
    assert_eq!(failures, Vec::<String>::new());

    // An agent is never more than its member: a read-only member's agent with `mail:draft` cannot draft.
    set_grant(
        &f,
        "01900000-0000-7000-8000-00000006a0e1",
        ("member", "01900000-0000-7000-8000-00000003a004"),
        State::Live("read"),
    )
    .await;
    let r = call(
        &app,
        wire::create_agent_grant_request(
            "e17-ro-agent",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "read-only member's agent".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["sync:read".to_owned(), "mail:draft".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        &token(U_NOGRANT_A),
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    let agent = r.json()["token"].as_str().expect("token").to_owned();
    let r = call(
        &app,
        wire::get_account_snapshot_request(ACCT_A, None, None, None, None),
        &agent,
    )
    .await;
    assert_eq!(r.status, 200, "{}", r.show());
    let r = call(
        &app,
        wire::create_draft_request(
            "e17-ro-draft",
            None,
            None,
            &new_draft(ACCT_A, "01900000-0000-7000-8000-0000000e4001"),
        ),
        &agent,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (403, "scope_required"),
        "{}",
        r.show()
    );
    // Revoking the member's mailbox grant hides the account from its agent at once (404, like unknown).
    set_grant(
        &f,
        "01900000-0000-7000-8000-00000006a0e1",
        ("member", "01900000-0000-7000-8000-00000003a004"),
        State::Revoked,
    )
    .await;
    let r = call(
        &app,
        wire::get_account_snapshot_request(ACCT_A, None, None, None, None),
        &agent,
    )
    .await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (404, "not_found"),
        "{}",
        r.show()
    );
}

/// Places in the authorization and service paths that name the personal organization kind, with why (I-09: one
/// code path). Anything else that branches on it fails here.
const PERSONAL_KIND_ALLOWED: &[(&str, usize)] = &[
    // The default organization when a request names none: the caller's personal one (no authorization decision).
    ("service/src/lib.rs", 1),
    // Account kind `personal` (a mailbox kind, §9.3), not the organization kind.
    ("service/src/accounts.rs", 1),
    // Creating the personal organization at first sign-in (its kind and row), and the kind's stored name.
    ("tenancy/src/authz.rs", 3),
];

fn personal_kind_uses(src: &str) -> usize {
    src.lines()
        .filter(|l| {
            let code = l.trim_start();
            !code.starts_with("//")
                && (code.contains("'personal'")
                    || code.contains("\"personal\"")
                    || code.contains("OrganizationKind::Personal")
                    || code.contains("OrgKind::Personal"))
        })
        .count()
}

fn scan_personal_branches(crates: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for krate in ["service", "server-api", "agent-api", "tenancy", "events"] {
        let mut stack = vec![crates.join(krate).join("src")];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).expect("src dir").flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                    continue;
                }
                let name = p.file_name().and_then(|n| n.to_str()).unwrap_or_default();
                // Generated wire types and test fixtures are not authorization code.
                if !name.ends_with(".rs") || name == "generated.rs" || name == "harness.rs" {
                    continue;
                }
                let rel = p
                    .strip_prefix(crates)
                    .expect("relative")
                    .to_string_lossy()
                    .replace('\\', "/");
                let n = personal_kind_uses(&std::fs::read_to_string(&p).expect("source"));
                let allowed = PERSONAL_KIND_ALLOWED
                    .iter()
                    .find(|(f, _)| *f == rel)
                    .map(|(_, n)| *n)
                    .unwrap_or(0);
                if n > allowed {
                    out.push(format!(
                        "{rel}: {n} use(s) of the personal kind, {allowed} allowed"
                    ));
                }
            }
        }
    }
    out
}

#[test]
fn no_authorization_path_branches_on_the_personal_organization_kind() {
    let crates = Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    assert_eq!(scan_personal_branches(&crates), Vec::<String>::new());
    // The scan sees a branch (shown red once on a planted one).
    assert_eq!(
        personal_kind_uses(
            "if org.kind == \"personal\" { return Ok(()); }\n// \"personal\" in a comment"
        ),
        1
    );
}
