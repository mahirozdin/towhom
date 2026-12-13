// SPDX-License-Identifier: AGPL-3.0-only
//! P14.10 acceptance: draft-only automation policies over HTTP (`/v1/automations`), over the shared service layer,
//! against PostgreSQL.
//!
//! Expected behaviour comes from blueprint §12.1–12.3 and docs/architecture/automation.md ("MVP is draft-only …
//! Dry-run preview and test mail are available before a policy is enabled. Every policy has a version, expiry,
//! pause and kill switch." and the §12.3 guardrails: recipient allowlist, no new CC/BCC, human confirmation for
//! payment / account changes / credentials / legal commitments …, uncertain risk classification fails closed, loop
//! protection with automated-to-automated replies off, own sender, already-replied threads, rate budget), I-08, I-09
//! and contracts/openapi.yaml + contracts/policy-schema — not from the implementation:
//!
//! * a valid draft-only policy is saved as a `draft` (revision 1, audited); a repeated key replays, a key reused with
//!   another definition is 409;
//! * every send mode other than `draft_only` is 422 `send_mode_not_allowed`; each guardrail and schema violation is
//!   422 `invalid_policy` with its code; an account outside the caller's grants is 422 like an unknown one, a
//!   read-only grant is 403;
//! * another member, another tenant and a non-member never see a policy (404);
//! * `PATCH` needs the current revision (stale 409), enables and pauses, a new definition goes back to draft, a
//!   repeated change replays; an elapsed expiry reads `expired` and cannot be enabled; the kill switch revokes for
//!   good (unfinished runs cancelled, further changes 409), a repeat answers the revoked policy;
//! * the dry run applies the guardrails to recent mail fail-closed (first guardrail wins, thread and day limits in
//!   arrival order) and writes nothing: no draft, job, approval, flag, change-feed entry or audit event; nothing is
//!   ever sent (`would_send` 0).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use serde_json::json;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;

const OWN: &str = "me@alpha.test";

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or_default()
    }

    fn error(&self) -> (u16, String, String) {
        let v = self.json();
        (
            self.status,
            v["error"]["code"].as_str().unwrap_or_default().to_owned(),
            v["error"]["message"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        )
    }

    fn policy(&self) -> wire::AutomationPolicy {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        serde_json::from_slice(&self.body).expect("policy")
    }

    fn dry_run(&self) -> wire::AutomationDryRun {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        serde_json::from_slice(&self.body).expect("dry run")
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

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64
}

fn in_days(days: i64) -> String {
    service::streams::rfc3339_ms(now_ms() + days * 86_400_000)
}

/// A valid draft-only policy on `ACCT_A` for mail from example.org.
fn policy() -> serde_json::Value {
    json!({
        "name": "Support acknowledgement",
        "account_id": ACCT_A,
        "trigger": {"type": "message.received"},
        "conditions": {"sender_allowlist": ["Example.org"]},
        "allowed_actions": ["draft"],
        "send_mode": "draft_only",
        "max_drafts_per_day": 10,
        "max_drafts_per_thread": 1,
        "expires_at": in_days(30)
    })
}

async fn create(app: &Router, user: &str, org: &str, key: &str, def: &str) -> Reply {
    call(
        app,
        wire::create_automation_request(
            key,
            None,
            Some(org),
            &wire::AutomationPolicyCreate {
                definition: def.to_owned(),
            },
        ),
        user,
    )
    .await
}

async fn patch(
    app: &Router,
    id: &str,
    key: &str,
    revision: i64,
    definition: Option<String>,
    status: Option<wire::AutomationPolicyUpdateStatus>,
) -> Reply {
    call(
        app,
        wire::update_automation_request(
            id,
            key,
            None,
            Some(ORG_A),
            &wire::AutomationPolicyUpdate {
                revision,
                definition,
                status,
            },
        ),
        U_OWNER_A,
    )
    .await
}

async fn dry_run(app: &Router, id: &str, user: &str) -> Reply {
    call(
        app,
        wire::dry_run_automation_request(id, None, Some(ORG_A)),
        user,
    )
    .await
}

/// Everything a dry run must leave alone.
async fn side_effects(f: &ApiFixture) -> Vec<i64> {
    let mut out = Vec::new();
    for sql in [
        "SELECT count(*) FROM provider_drafts",
        "SELECT count(*) FROM jobs",
        "SELECT count(*) FROM approvals",
        "SELECT count(*) FROM operation_dedupe",
        "SELECT count(*) FROM change_log",
        "SELECT count(*) FROM audit_events",
        "SELECT count(*) FROM automation_runs",
        "SELECT coalesce(sum(flags), 0)::bigint FROM messages",
        "SELECT coalesce(sum(revision), 0)::bigint FROM automation_policies",
    ] {
        out.push(f.count(sql).await);
    }
    out
}

/// A message of `ACCT_A` in its own thread, received 2026-12-09 at `hour`, with `flags`.
async fn message(f: &ApiFixture, n: u32, hour: u32, flags: i16) -> String {
    let id = format!("01900000-0000-7000-8000-0000004ae{n:03}");
    let thread = format!("01900000-0000-7000-8000-0000007ae{n:03}");
    f.exec(&format!(
        "INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence)
         VALUES ('{thread}', '{ORG_A}', '{ACCT_A}', '2026-12-09T{hour:02}:00:00Z', 'high');
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, flags,
                               size)
         VALUES ('{id}', '{ORG_A}', '{ACCT_A}', 'jmap:E{n}', '{thread}', '2026-12-09T{hour:02}:00:00Z', {flags}, 10);"
    ))
    .await;
    id
}

/// A current classification of `message` with `sender_type`, top category `category` and `reasons`.
async fn classify(
    f: &ApiFixture,
    message: &str,
    sender_type: &str,
    category: &str,
    reasons: &[&str],
) {
    let reasons = reasons
        .iter()
        .map(|r| format!("'{r}'"))
        .collect::<Vec<_>>()
        .join(",");
    let outputs = json!({"calibrated": true, "tasks": {
        "category": {category: 0.81, "business": 0.11, "personal": 0.04},
        "sender_type": {sender_type: 0.9}
    }});
    f.exec(&format!(
        "INSERT INTO classifications (id, organization_id, mailbox_account_id, message_id, message_revision,
                                      model_version, taxonomy_version, status, task_outputs, sender_type,
                                      reason_codes)
         SELECT uuidv7(), '{ORG_A}', '{ACCT_A}', m.id, m.revision, 'dm-v1', 1, 'classified', '{outputs}'::jsonb,
                '{sender_type}', ARRAY[{reasons}]::text[]
           FROM messages m WHERE m.id = '{message}'"
    ))
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn automation_policies_over_http() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());

    // ---- create: a draft, revision 1, canonical definition, audited.
    let def = policy().to_string();
    let p = create(&app, U_OWNER_A, ORG_A, "k-create", &def)
        .await
        .policy();
    assert_eq!(
        (p.status, p.revision, p.account_id.as_str(), p.name.as_str()),
        (
            wire::AutomationPolicyStatus::Draft,
            1,
            ACCT_A,
            "Support acknowledgement"
        )
    );
    let stored: serde_json::Value = serde_json::from_str(&p.definition).expect("definition");
    assert_eq!(stored["send_mode"], "draft_only");
    assert_eq!(
        stored["conditions"]["sender_allowlist"],
        json!(["example.org"])
    );
    // Defaults are filled fail-safe: bulk and auto-submitted mail excluded, every human category kept.
    assert_eq!(stored["conditions"]["exclude_bulk"], true);
    assert_eq!(stored["conditions"]["exclude_auto_submitted"], true);
    assert_eq!(stored["allow_new_recipients"], false);
    assert_eq!(stored["allow_attachments"], false);
    assert_eq!(
        stored["approval_required_for"].as_array().map(Vec::len),
        Some(8)
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM audit_events WHERE action = 'automation.create'
               AND target_ref = 'automation_policy:{}' AND policy_version = 1 AND actor_type = 'user'",
            p.id
        ))
        .await,
        1
    );
    // The audit trail never holds the definition.
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE target_ref LIKE '%example.org%'")
            .await,
        0
    );
    // Same key + same definition replays; same key + another definition is 409.
    let again = create(&app, U_OWNER_A, ORG_A, "k-create", &def)
        .await
        .policy();
    assert_eq!(again.id, p.id);
    let mut other = policy();
    other["name"] = json!("Other");
    assert_eq!(
        create(&app, U_OWNER_A, ORG_A, "k-create", &other.to_string())
            .await
            .error()
            .0,
        409
    );
    assert_eq!(f.count("SELECT count(*) FROM automation_policies").await, 1);

    // ---- send modes: MVP is draft-only (I-08).
    for mode in ["approval_required", "auto_if_policy_passes"] {
        let mut d = policy();
        d["send_mode"] = json!(mode);
        assert_eq!(
            create(
                &app,
                U_OWNER_A,
                ORG_A,
                &format!("k-mode-{mode}"),
                &d.to_string()
            )
            .await
            .error(),
            (
                422,
                "invalid_policy".to_owned(),
                "send_mode_not_allowed".to_owned()
            ),
            "{mode}"
        );
    }

    // ---- guardrails and schema violations: 422 invalid_policy with the code as message.
    type Change = fn(&mut serde_json::Value);
    let t = |patch: Change, code: &'static str| (patch, code);
    let cases: Vec<(Change, &str)> = vec![
        t(|d| d["send_mode"] = json!("send_now"), "schema_violation"),
        t(
            |d| {
                d.as_object_mut().expect("o").remove("send_mode");
            },
            "schema_violation",
        ),
        t(
            |d| d["allow_new_recipients"] = json!(true),
            "new_recipients_not_allowed",
        ),
        t(
            |d| d["allow_attachments"] = json!(true),
            "attachments_not_allowed",
        ),
        t(
            |d| d["conditions"]["exclude_auto_submitted"] = json!(false),
            "loop_protection_required",
        ),
        t(
            |d| d["approval_required_for"] = json!(["legal_commitment", "credential"]),
            "guardrail_weakened",
        ),
        t(
            |d| d["approval_required_for"] = json!(["payment", "wire_transfers"]),
            "schema_violation",
        ),
        t(
            |d| d["conditions"]["sender_allowlist"] = json!([]),
            "sender_allowlist_required",
        ),
        t(
            |d| d["conditions"]["sender_allowlist"] = json!(["*.example.org"]),
            "invalid_sender",
        ),
        t(
            |d| d["conditions"]["sender_allowlist"] = json!(["a@example.org", "A@Example.org"]),
            "duplicate_sender",
        ),
        t(
            |d| d["expires_at"] = json!("2020-01-01T00:00:00Z"),
            "expiry_in_past",
        ),
        t(|d| d["expires_at"] = json!(in_days(400)), "expiry_too_far"),
        t(|d| d["expires_at"] = json!("next week"), "schema_violation"),
        t(|d| d["max_sends_per_day"] = json!(10), "schema_violation"),
        t(|d| d["max_drafts_per_day"] = json!(0), "limit_out_of_range"),
        t(
            |d| d["max_drafts_per_thread"] = json!(11),
            "limit_out_of_range",
        ),
        t(
            |d| d["allowed_actions"] = json!(["draft", "reply_with_template"]),
            "template_required",
        ),
        t(
            |d| d["template_id"] = json!("01900000-0000-7000-8000-0000000e0001"),
            "template_unexpected",
        ),
        t(
            |d| d["allowed_actions"] = json!(["send"]),
            "schema_violation",
        ),
        t(|d| d["allowed_actions"] = json!([]), "schema_violation"),
        t(
            |d| d["trigger"] = json!({"type": "message.classified"}),
            "invalid_trigger",
        ),
        t(
            |d| d["trigger"] = json!({"type": "message.classified", "category": "invoices"}),
            "unknown_category",
        ),
        t(
            |d| d["trigger"] = json!({"type": "cron"}),
            "schema_violation",
        ),
        t(|d| d["name"] = json!("   "), "invalid_name"),
    ];
    for (i, (change, code)) in cases.into_iter().enumerate() {
        let mut d = policy();
        change(&mut d);
        assert_eq!(
            create(
                &app,
                U_OWNER_A,
                ORG_A,
                &format!("k-bad-{i}"),
                &d.to_string()
            )
            .await
            .error(),
            (422, "invalid_policy".to_owned(), code.to_owned()),
            "case {i}: {d}"
        );
    }
    // A duplicate key is refused (the strict reader sees the text exactly).
    let dup = def.replacen(
        "\"send_mode\":\"draft_only\"",
        "\"send_mode\":\"draft_only\",\"send_mode\":\"auto_if_policy_passes\"",
        1,
    );
    assert_ne!(dup, def);
    assert_eq!(
        create(&app, U_OWNER_A, ORG_A, "k-dup", &dup).await.error(),
        (
            422,
            "invalid_policy".to_owned(),
            "schema_violation".to_owned()
        )
    );
    assert_eq!(
        create(&app, U_OWNER_A, ORG_A, "k-junk", "not json")
            .await
            .error()
            .0,
        422
    );
    // A template reply is still only a draft.
    let mut tpl = policy();
    tpl["allowed_actions"] = json!(["draft", "reply_with_template"]);
    tpl["template_id"] = json!("01900000-0000-7000-8000-0000000e0001");
    tpl["trigger"] = json!({"type": "message.classified", "category": "support"});
    let tpl = create(&app, U_OWNER_A, ORG_A, "k-tpl", &tpl.to_string())
        .await
        .policy();
    assert_eq!(tpl.status, wire::AutomationPolicyStatus::Draft);

    // ---- accounts: outside the caller's grants is 422 like an unknown one; a read-only grant is 403.
    for (account, user, key) in [
        (ACCT_B, U_OWNER_A, "k-acct-foreign"),
        (ACCT_UNKNOWN, U_OWNER_A, "k-acct-unknown"),
        (ACCT_A, U_NOGRANT_A, "k-acct-nogrant"),
    ] {
        let mut d = policy();
        d["account_id"] = json!(account);
        assert_eq!(
            create(&app, user, ORG_A, key, &d.to_string()).await.error(),
            (
                422,
                "invalid_policy".to_owned(),
                "account_not_granted".to_owned()
            ),
            "{account} {user}"
        );
    }
    assert_eq!(
        create(&app, U_READER_A, ORG_A, "k-acct-reader", &def)
            .await
            .error()
            .0,
        403
    );
    // A team grant with manage is draft-capable.
    let team = create(&app, U_TEAM_A, ORG_A, "k-team", &def).await.policy();
    assert_eq!(team.status, wire::AutomationPolicyStatus::Draft);

    // ---- visibility: only the owner sees a policy.
    let get = |user: &'static str, org: &'static str, id: String| {
        let app = app.clone();
        async move {
            call(
                &app,
                wire::get_automation_request(&id, None, Some(org)),
                user,
            )
            .await
            .status
        }
    };
    assert_eq!(get(U_OWNER_A, ORG_A, p.id.clone()).await, 200);
    assert_eq!(get(U_TEAM_A, ORG_A, p.id.clone()).await, 404);
    assert_eq!(get(U_READER_A, ORG_A, p.id.clone()).await, 404);
    assert_eq!(get(U_OWNER_B, ORG_B, p.id.clone()).await, 404);
    assert_eq!(get(U_OWNER_B, ORG_A, p.id.clone()).await, 404);
    assert_eq!(get(U_OUTSIDER, ORG_A, p.id.clone()).await, 404);
    assert_eq!(
        dry_run(&app, &p.id, U_TEAM_A).await.status,
        404,
        "another member cannot dry-run the policy"
    );
    let list: wire::AutomationPolicyList = serde_json::from_slice(
        &call(
            &app,
            wire::list_automations_request(None, Some(ORG_A)),
            U_OWNER_A,
        )
        .await
        .body,
    )
    .expect("list");
    let ids: Vec<&str> = list.policies.iter().map(|x| x.id.as_str()).collect();
    assert_eq!(ids, vec![p.id.as_str(), tpl.id.as_str()]);
    let foreign: wire::AutomationPolicyList = serde_json::from_slice(
        &call(
            &app,
            wire::list_automations_request(None, Some(ORG_B)),
            U_OWNER_B,
        )
        .await
        .body,
    )
    .expect("list B");
    assert!(foreign.policies.is_empty());
    let kill_foreign = call(
        &app,
        wire::kill_automation_request(&p.id, "k-kill-foreign", None, Some(ORG_B)),
        U_OWNER_B,
    )
    .await;
    assert_eq!(kill_foreign.status, 404);

    // ---- lifecycle: revision, enable, pause, replay, new definition back to draft.
    use wire::AutomationPolicyUpdateStatus::{Enabled, Paused};
    assert_eq!(
        patch(&app, &p.id, "k-stale", 7, None, Some(Enabled))
            .await
            .error(),
        (409, "conflict".to_owned(), "stale_revision".to_owned())
    );
    assert_eq!(
        patch(&app, &p.id, "k-nothing", 1, None, None)
            .await
            .error()
            .0,
        400
    );
    let on = patch(&app, &p.id, "k-enable", 1, None, Some(Enabled))
        .await
        .policy();
    assert_eq!(
        (on.status, on.revision),
        (wire::AutomationPolicyStatus::Enabled, 2)
    );
    let replay = patch(&app, &p.id, "k-enable", 1, None, Some(Enabled))
        .await
        .policy();
    assert_eq!(
        (replay.status, replay.revision),
        (wire::AutomationPolicyStatus::Enabled, 2)
    );
    assert_eq!(
        patch(&app, &p.id, "k-enable", 2, None, Some(Paused))
            .await
            .error()
            .0,
        409,
        "the same key with another change"
    );
    let paused = patch(&app, &p.id, "k-pause", 2, None, Some(Paused))
        .await
        .policy();
    assert_eq!(
        (paused.status, paused.revision),
        (wire::AutomationPolicyStatus::Paused, 3)
    );
    let mut edit = policy();
    edit["max_drafts_per_thread"] = json!(10);
    edit["max_drafts_per_day"] = json!(1);
    let edited = patch(&app, &p.id, "k-edit", 3, Some(edit.to_string()), None)
        .await
        .policy();
    assert_eq!(
        edited.status,
        wire::AutomationPolicyStatus::Draft,
        "a changed policy is not live"
    );
    assert!(edited.revision > 3);
    // An invalid new definition (a send mode) changes nothing.
    let mut send = policy();
    send["send_mode"] = json!("auto_if_policy_passes");
    assert_eq!(
        patch(
            &app,
            &p.id,
            "k-edit-send",
            edited.revision,
            Some(send.to_string()),
            Some(Enabled)
        )
        .await
        .error(),
        (
            422,
            "invalid_policy".to_owned(),
            "send_mode_not_allowed".to_owned()
        )
    );
    for action in ["automation.enable", "automation.pause", "automation.update"] {
        assert_eq!(
            f.count(&format!(
                "SELECT count(*) FROM audit_events WHERE action = '{action}'
                   AND target_ref = 'automation_policy:{}'",
                p.id
            ))
            .await,
            1,
            "{action}"
        );
    }

    // ---- expiry: an elapsed expiry reads expired and cannot be enabled until a new definition renews it.
    let exp = create(&app, U_OWNER_A, ORG_A, "k-exp", &def).await.policy();
    f.exec(&format!(
        "UPDATE automation_policies SET status = 'enabled', expires_at = now() - interval '1 minute'
          WHERE id = '{}'",
        exp.id
    ))
    .await;
    let read = call(
        &app,
        wire::get_automation_request(&exp.id, None, Some(ORG_A)),
        U_OWNER_A,
    )
    .await
    .policy();
    assert_eq!(read.status, wire::AutomationPolicyStatus::Expired);
    assert_eq!(
        patch(
            &app,
            &exp.id,
            "k-exp-on",
            read.revision,
            None,
            Some(Enabled)
        )
        .await
        .error(),
        (409, "conflict".to_owned(), "policy_expired".to_owned())
    );
    let renewed = patch(
        &app,
        &exp.id,
        "k-exp-renew",
        read.revision,
        Some(policy().to_string()),
        Some(Enabled),
    )
    .await
    .policy();
    assert_eq!(renewed.status, wire::AutomationPolicyStatus::Enabled);

    // ---- kill switch: revoked for good, unfinished runs cancelled, a repeat answers the revoked policy.
    f.exec(&format!(
        "INSERT INTO automation_runs (id, organization_id, policy_id, policy_revision, trigger_id, state) VALUES
           (uuidv7(), '{ORG_A}', '{id}', 1, uuidv7(), 'queued'),
           (uuidv7(), '{ORG_A}', '{id}', 1, uuidv7(), 'awaiting_approval'),
           (uuidv7(), '{ORG_A}', '{id}', 1, uuidv7(), 'succeeded')",
        id = renewed.id
    ))
    .await;
    let kill = |key: &'static str| {
        let app = app.clone();
        let id = renewed.id.clone();
        async move {
            call(
                &app,
                wire::kill_automation_request(&id, key, None, Some(ORG_A)),
                U_OWNER_A,
            )
            .await
            .policy()
        }
    };
    let killed = kill("k-kill").await;
    assert_eq!(killed.status, wire::AutomationPolicyStatus::Revoked);
    assert_eq!(kill("k-kill-2").await.revision, killed.revision);
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM automation_runs WHERE policy_id = '{}' AND state = 'cancelled'",
            renewed.id
        ))
        .await,
        2
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM automation_runs WHERE policy_id = '{}' AND state = 'succeeded'",
            renewed.id
        ))
        .await,
        1
    );
    assert_eq!(
        patch(
            &app,
            &renewed.id,
            "k-after-kill",
            killed.revision,
            None,
            Some(Enabled)
        )
        .await
        .error(),
        (409, "conflict".to_owned(), "policy_revoked".to_owned())
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM audit_events WHERE action = 'automation.kill'
               AND target_ref = 'automation_policy:{}'",
            renewed.id
        ))
        .await,
        1
    );

    // ---- dry run: the guardrails on recent mail, fail-closed, writing nothing.
    f.store_email(ORG_A, ACCT_A, "Me@Alpha.test").await;
    // MSG_A[0..3] share one thread (08:00, 09:00, 10:00).
    f.store_sender(ORG_A, ACCT_A, MSG_A[0], "a@example.org")
        .await;
    classify(&f, MSG_A[0], "human", "support", &[]).await;
    f.store_sender(ORG_A, ACCT_A, MSG_A[1], "b@example.org")
        .await;
    classify(&f, MSG_A[1], "human", "support", &[]).await;
    f.store_sender(ORG_A, ACCT_A, MSG_A[2], "x@other.test")
        .await;
    classify(&f, MSG_A[2], "human", "support", &[]).await;
    let automated = message(&f, 1, 11, 0).await;
    f.store_sender(ORG_A, ACCT_A, &automated, "noreply@example.org")
        .await;
    classify(&f, &automated, "automated", "support", &[]).await;
    let unclassified = message(&f, 2, 12, 0).await;
    f.store_sender(ORG_A, ACCT_A, &unclassified, "c@example.org")
        .await;
    let own = message(&f, 3, 13, 0).await;
    f.store_sender(ORG_A, ACCT_A, &own, OWN).await;
    classify(&f, &own, "human", "support", &[]).await;
    let finance = message(&f, 4, 14, 0).await;
    f.store_sender(ORG_A, ACCT_A, &finance, "d@example.org")
        .await;
    classify(&f, &finance, "human", "finance", &[]).await;
    let newsletter = message(&f, 5, 15, 0).await;
    f.store_sender(ORG_A, ACCT_A, &newsletter, "e@example.org")
        .await;
    classify(&f, &newsletter, "human", "newsletter", &[]).await;
    let answered = message(&f, 6, 16, 4).await;
    f.store_sender(ORG_A, ACCT_A, &answered, "h@example.org")
        .await;
    classify(&f, &answered, "human", "support", &[]).await;
    let nosender = message(&f, 7, 17, 0).await;
    classify(&f, &nosender, "human", "support", &[]).await;
    let draft = message(&f, 8, 18, 8).await;
    f.store_sender(ORG_A, ACCT_A, &draft, "i@example.org").await;
    let subdomain = message(&f, 9, 19, 0).await;
    f.store_sender(ORG_A, ACCT_A, &subdomain, "f@sub.example.org")
        .await;
    classify(&f, &subdomain, "human", "support", &[]).await;
    let stale = message(&f, 10, 20, 0).await;
    f.store_sender(ORG_A, ACCT_A, &stale, "G@Example.org").await;
    classify(&f, &stale, "human", "support", &[]).await;
    f.exec(&format!(
        "UPDATE messages SET size = size + 1 WHERE id = '{stale}'"
    ))
    .await;
    let phishing = message(&f, 11, 21, 0).await;
    f.store_sender(ORG_A, ACCT_A, &phishing, "j@example.org")
        .await;
    classify(&f, &phishing, "human", "support", &["phishing_suspected"]).await;
    let fine = message(&f, 12, 22, 0).await;
    f.store_sender(ORG_A, ACCT_A, &fine, "K@EXAMPLE.ORG").await;
    classify(&f, &fine, "human", "support", &[]).await;

    // A fresh received-trigger policy, at most one draft per thread.
    let probe = create(&app, U_OWNER_A, ORG_A, "k-probe", &def)
        .await
        .policy();
    let before = side_effects(&f).await;
    let run = dry_run(&app, &probe.id, U_OWNER_A).await.dry_run();
    assert_eq!(side_effects(&f).await, before, "a dry run writes nothing");
    assert_eq!(
        (
            run.policy_id.as_str(),
            run.status,
            run.would_send,
            run.window_complete
        ),
        (
            probe.id.as_str(),
            wire::AutomationPolicyStatus::Draft,
            0,
            true
        )
    );
    use wire::AutomationBlockReason as R;
    let expected: Vec<(String, Option<R>)> = vec![
        (fine.clone(), None),
        (phishing.clone(), Some(R::NeedsHuman)),
        (stale.clone(), Some(R::UncertainSender)),
        (subdomain.clone(), Some(R::SenderNotAllowlisted)),
        (nosender.clone(), Some(R::NoSender)),
        (answered.clone(), Some(R::AlreadyReplied)),
        (newsletter.clone(), Some(R::Bulk)),
        (finance.clone(), Some(R::NeedsHuman)),
        (own.clone(), Some(R::OwnSender)),
        (unclassified.clone(), Some(R::UncertainSender)),
        (automated.clone(), Some(R::AutomatedSender)),
        (MSG_A[2].to_owned(), Some(R::SenderNotAllowlisted)),
        (MSG_A[1].to_owned(), Some(R::ThreadLimit)),
        (MSG_A[0].to_owned(), None),
    ];
    let got: Vec<(String, Option<R>)> = run
        .items
        .iter()
        .map(|i| (i.message_id.clone(), i.reason))
        .collect();
    assert_eq!(
        got, expected,
        "newest first; the draft message is not evaluated"
    );
    for i in &run.items {
        assert_eq!(
            i.outcome == wire::AutomationDryRunOutcome::Draft,
            i.reason.is_none()
        );
    }
    assert_eq!((run.evaluated, run.would_draft, run.blocked), (14, 2, 12));
    assert!(!run.items.iter().any(|i| i.message_id == draft));
    // The answer carries IDs, times and codes only: no address, subject or body.
    for leak in ["example.org", "other.test", "alpha.test"] {
        assert!(
            !String::from_utf8_lossy(&serde_json::to_vec(&run).expect("json")).contains(leak),
            "{leak}"
        );
    }

    // The daily limit counts in arrival order (the edited policy: one draft a day, ten per thread).
    let daily = dry_run(&app, &p.id, U_OWNER_A).await.dry_run();
    let reason = |id: &str| {
        daily
            .items
            .iter()
            .find(|i| i.message_id == id)
            .map(|i| i.reason)
            .expect("evaluated")
    };
    assert_eq!(reason(MSG_A[0]), None);
    assert_eq!(reason(MSG_A[1]), Some(R::DailyLimit));
    assert_eq!(reason(&fine), Some(R::DailyLimit));
    assert_eq!(daily.would_draft, 1);

    // A classified trigger: the category must be the top category; unclassified mail does not start it.
    let support = dry_run(&app, &tpl.id, U_OWNER_A).await.dry_run();
    let reason = |id: &str| {
        support
            .items
            .iter()
            .find(|i| i.message_id == id)
            .map(|i| i.reason)
            .expect("evaluated")
    };
    assert_eq!(reason(&finance), Some(R::TriggerMismatch));
    assert_eq!(reason(&unclassified), Some(R::Unclassified));
    assert_eq!(reason(&stale), Some(R::Unclassified));
    assert_eq!(reason(&fine), None);
    assert_eq!(support.would_send, 0);

    // A revoked policy can still be dry-run (read-only), and nothing changes.
    let before = side_effects(&f).await;
    assert_eq!(
        dry_run(&app, &renewed.id, U_OWNER_A).await.dry_run().status,
        wire::AutomationPolicyStatus::Revoked
    );
    assert_eq!(side_effects(&f).await, before);

    // Without a live grant on the account any more there is no mail to evaluate (404), and enabling is refused.
    f.exec(&format!(
        "UPDATE mailbox_grants SET revoked_at = now()
          WHERE mailbox_account_id = '{ACCT_A}' AND grantee_membership_id = '01900000-0000-7000-8000-00000003a001'"
    ))
    .await;
    assert_eq!(dry_run(&app, &probe.id, U_OWNER_A).await.status, 404);
    assert_eq!(
        patch(
            &app,
            &probe.id,
            "k-probe-on",
            probe.revision,
            None,
            Some(Enabled)
        )
        .await
        .error(),
        (
            422,
            "invalid_policy".to_owned(),
            "account_not_granted".to_owned()
        )
    );
}
