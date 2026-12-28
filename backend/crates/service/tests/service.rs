// SPDX-License-Identifier: AGPL-3.0-only
//! P5.13 acceptance: the shared service layer against PostgreSQL (blueprint §8.2–8.4, §13.2; ADR-0006, ADR-0010,
//! ADR-0011; I-06, I-09, I-11).
//!
//! Expected behaviour comes from docs/api/rest.md and docs/architecture/sync.md, not from the implementation:
//!
//! * `me` lists exactly the caller's active memberships; the default organization is the personal one;
//! * a snapshot holds live metadata only (no tombstones), newest first, folders on the first page, and every page
//!   carries the cursor read before the first page — a change committed during the snapshot is returned by the
//!   change feed from that cursor;
//! * the change feed answers an altered cursor, another account's cursor or a pruned position with
//!   `cursor_expired`;
//! * actions are idempotent per account (same key + payload → same operation, other payload → 409, concurrent
//!   duplicates → one row and one job); `accepted` is not `provider_confirmed`; a read-only grantee is 403, no
//!   grant is 404; another account's message or folder is 404;
//! * cross-tenant: another organization's account, an ungranted account, a non-member or an unknown organization
//!   is 404 everywhere; a role held in another organization never carries over;
//! * the quota counts only authorized requests (an outsider cannot spend a tenant's budget) and refuses with
//!   `Retry-After`.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{FolderId, MailboxAccountId, MessageId, OperationId, OrganizationId, UserId};
use service::actions::{ActionKind, ActionRequest, OperationStatus};
use service::harness::*;
use service::{Caller, Limit, QuotaConfig, ServiceConfig, ServiceError};
use tenancy::authz::{OrgKind, OrgRole};

fn id<T: std::str::FromStr>(s: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    s.parse().expect("fixture id")
}

fn caller(user: &str, org: Option<&str>) -> Caller {
    Caller {
        user: id::<UserId>(user),
        organization: org.map(id::<OrganizationId>),
        authenticated_at_s: None,
    }
}

fn acct(s: &str) -> MailboxAccountId {
    id(s)
}

fn set_read(account: &str, messages: &[&str], value: bool) -> ActionRequest {
    ActionRequest {
        account: acct(account),
        kind: ActionKind::SetRead,
        messages: messages.iter().map(|m| id::<MessageId>(m)).collect(),
        value: Some(value),
        target_folder: None,
        also_folders: Vec::new(),
        from_folder: None,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn service_layer_against_postgres() {
    let f = ApiFixture::start().await.expect("fixture");
    authentication(&f).await;
    me(&f).await;
    snapshot_pages_and_watermark(&f).await;
    change_feed(&f).await;
    actions_and_operations(&f).await;
    cross_tenant_negatives(&f).await;
}

async fn authentication(f: &ApiFixture) {
    assert_eq!(
        f.service.authenticate(&token(U_OWNER_A)).await,
        Ok(id(U_OWNER_A))
    );
    for bad in ["", "twa_unknown", "Bearer x", &token(U_OWNER_A)[1..]] {
        assert_eq!(
            f.service.authenticate(bad).await,
            Err(ServiceError::Unauthorized),
            "{bad}"
        );
    }
}

async fn me(f: &ApiFixture) {
    // Default organization = the personal one.
    let me = f.service.me(&caller(U_PERSONAL, None)).await.expect("me");
    assert_eq!(me.organization, id(ORG_P));
    assert_eq!(me.organizations.len(), 1);
    assert_eq!(
        (me.organizations[0].kind, me.organizations[0].role),
        (OrgKind::Personal, OrgRole::Owner)
    );
    assert_eq!(me.locale, "tr");
    // A member of A who is admin of B sees both, with the right role in each.
    let me = f
        .service
        .me(&caller(U_READER_A, Some(ORG_A)))
        .await
        .expect("me");
    let mut orgs: Vec<_> = me
        .organizations
        .iter()
        .map(|m| (m.organization, m.name.as_str(), m.role))
        .collect();
    orgs.sort_by_key(|o| o.1);
    assert_eq!(
        orgs,
        vec![
            (id(ORG_A), "Alpha", OrgRole::Member),
            (id(ORG_B), "Beta", OrgRole::Admin)
        ]
    );
    // No personal organization and no header → 404; outsider and unknown organization → 404.
    assert_eq!(
        f.service.me(&caller(U_OWNER_A, None)).await,
        Err(ServiceError::NotFound)
    );
    assert_eq!(
        f.service.me(&caller(U_OUTSIDER, Some(ORG_A))).await,
        Err(ServiceError::NotFound)
    );
    assert_eq!(
        f.service.me(&caller(U_OWNER_A, Some(ORG_UNKNOWN))).await,
        Err(ServiceError::NotFound)
    );
}

async fn snapshot_pages_and_watermark(f: &ApiFixture) {
    let owner = caller(U_OWNER_A, Some(ORG_A));
    let full = f
        .service
        .snapshot(&owner, acct(ACCT_A), None, None)
        .await
        .expect("snapshot");
    assert_eq!(full.account.account, acct(ACCT_A));
    assert_eq!(
        (
            full.account.protocol.as_str(),
            full.account.connection_state.as_str()
        ),
        ("jmap", "connected")
    );
    let folders: Vec<_> = full
        .folders
        .iter()
        .map(|x| (x.name.as_str(), x.role.as_deref()))
        .collect();
    assert_eq!(
        folders,
        vec![("Inbox", Some("inbox")), ("Archive", Some("archive"))]
    );
    // Newest first, tombstone excluded.
    let ids: Vec<MessageId> = full.messages.iter().map(|m| m.message).collect();
    assert_eq!(ids, vec![id(MSG_A[2]), id(MSG_A[1]), id(MSG_A[0])]);
    assert_eq!(full.messages[0].received_at, "2026-12-09T10:00:00.000000Z");
    assert!(full.messages[2].flags.seen && !full.messages[2].flags.flagged);
    assert_eq!(
        full.messages[0].folders,
        vec![id::<FolderId>(FOLDER_A_INBOX)]
    );
    assert_eq!(full.messages[1].size, 2000);
    assert_eq!(full.next_page_token, None);

    // Two pages; a change committed between them is replayed from the snapshot cursor.
    let p1 = f
        .service
        .snapshot(&owner, acct(ACCT_A), None, Some(2))
        .await
        .expect("page 1");
    assert_eq!(p1.messages.len(), 2);
    let token = p1.next_page_token.clone().expect("more");
    let seq = f.append_change(ORG_A, ACCT_A, MSG_A[0]).await;
    let p2 = f
        .service
        .snapshot(&owner, acct(ACCT_A), Some(&token), Some(2))
        .await
        .expect("page 2");
    assert_eq!(
        p2.messages.iter().map(|m| m.message).collect::<Vec<_>>(),
        vec![id(MSG_A[0])]
    );
    assert!(p2.folders.is_empty(), "folders on the first page only");
    assert_eq!(p2.next_page_token, None);
    assert_eq!(p2.cursor, p1.cursor, "every page carries the watermark");
    // P5.17: a page token with the snapshot's own cursor but an impossible `received_at` is 400, not 500.
    let forged = {
        use base64::Engine;
        let cursor = &p1.cursor;
        let msg = MSG_A[0];
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(format!("s1|{cursor}|2026-99-99T00:00:00Z|{msg}"))
    };
    assert!(
        matches!(
            f.service
                .snapshot(&owner, acct(ACCT_A), Some(&forged), Some(2))
                .await,
            Err(ServiceError::BadRequest(_))
        ),
        "malformed page_token timestamp is bad_request"
    );
    // P5.18: a year past 9999 (as `to_char` emits it) up to Postgres' largest instant is a position, not a 400.
    for at in [
        "10000-01-01T00:00:00.000000Z",
        "294276-12-31T23:59:59.999999Z",
    ] {
        let far = {
            use base64::Engine;
            let cursor = &p1.cursor;
            let msg = MSG_A[0];
            base64::engine::general_purpose::URL_SAFE_NO_PAD
                .encode(format!("s1|{cursor}|{at}|{msg}"))
        };
        let page = f
            .service
            .snapshot(&owner, acct(ACCT_A), Some(&far), None)
            .await
            .unwrap_or_else(|e| panic!("{at}: {e:?}"));
        assert_eq!(
            page.messages.iter().map(|m| m.message).collect::<Vec<_>>(),
            vec![id(MSG_A[2]), id(MSG_A[1]), id(MSG_A[0])],
            "{at}: every message is older"
        );
    }
    let page = f
        .service
        .changes(&owner, acct(ACCT_A), &p1.cursor, None)
        .await
        .expect("changes");
    assert_eq!(
        page.changes.iter().map(|c| c.seq).collect::<Vec<_>>(),
        vec![seq]
    );
    // A fresh snapshot starts after it.
    let again = f
        .service
        .snapshot(&owner, acct(ACCT_A), None, None)
        .await
        .expect("snapshot");
    let page = f
        .service
        .changes(&owner, acct(ACCT_A), &again.cursor, None)
        .await
        .expect("changes");
    assert!(page.changes.is_empty());
    // Bad page tokens and limits.
    for bad in ["", "%%%", "czF8eHx5"] {
        assert!(matches!(
            f.service
                .snapshot(&owner, acct(ACCT_A), Some(bad), None)
                .await,
            Err(ServiceError::BadRequest(_))
        ));
    }
    for limit in [0, 1001] {
        assert!(matches!(
            f.service
                .snapshot(&owner, acct(ACCT_A), None, Some(limit))
                .await,
            Err(ServiceError::BadRequest(_))
        ));
    }
}

async fn change_feed(f: &ApiFixture) {
    let owner = caller(U_OWNER_A, Some(ORG_A));
    let start = f
        .service
        .snapshot(&owner, acct(ACCT_A2), None, None)
        .await
        .expect("snapshot")
        .cursor;
    let s1 = f.append_change(ORG_A, ACCT_A2, MSG_A[0]).await;
    let s2 = f.append_change(ORG_A, ACCT_A2, MSG_A[1]).await;
    let p = f
        .service
        .changes(&owner, acct(ACCT_A2), &start, Some(1))
        .await
        .expect("page");
    assert_eq!(
        (p.changes.len(), p.changes[0].seq, p.has_more),
        (1, s1, true)
    );
    assert_eq!(p.changes[0].kind, "message.flags");
    let fields: Vec<_> = p.changes[0]
        .fields
        .iter()
        .map(|x| (x.key.as_str(), x.value.as_str()))
        .collect();
    assert_eq!(fields, vec![("flags", "1"), ("seen", "true")]);
    let p = f
        .service
        .changes(&owner, acct(ACCT_A2), &p.next_cursor, Some(1))
        .await
        .expect("page");
    assert_eq!((p.changes[0].seq, p.has_more), (s2, false));
    // The cursor of ACCT_A2 is refused for ACCT_A, an altered cursor too: both 410.
    assert_eq!(
        f.service.changes(&owner, acct(ACCT_A), &start, None).await,
        Err(ServiceError::CursorExpired)
    );
    let mut altered = start.clone();
    altered.replace_range(10..11, if &start[10..11] == "A" { "B" } else { "A" });
    assert_eq!(
        f.service
            .changes(&owner, acct(ACCT_A2), &altered, None)
            .await,
        Err(ServiceError::CursorExpired)
    );
    // Pruned below the cursor → 410 (take a snapshot).
    f.exec(&format!(
        "SELECT set_config('towhom.organization_id', '{ORG_A}', false);
         UPDATE change_feed_heads SET floor_seq = {s2} WHERE mailbox_account_id = '{ACCT_A2}';"
    ))
    .await;
    assert_eq!(
        f.service.changes(&owner, acct(ACCT_A2), &start, None).await,
        Err(ServiceError::CursorExpired)
    );
}

async fn actions_and_operations(f: &ApiFixture) {
    let owner = caller(U_OWNER_A, Some(ORG_A));
    let req = set_read(ACCT_A, &[MSG_A[0], MSG_A[1]], true);
    let op = f
        .service
        .submit_action(&owner, "key-1", &req)
        .await
        .expect("accepted");
    assert_eq!(
        (op.status, op.provider_confirmed, op.revision),
        (OperationStatus::Accepted, false, 1)
    );
    // Replay (IDs in another order: same desired state) → the same operation, no second row or job.
    let replay = f
        .service
        .submit_action(
            &owner,
            "key-1",
            &set_read(ACCT_A, &[MSG_A[1], MSG_A[0]], true),
        )
        .await
        .expect("replay");
    assert_eq!(replay.id, op.id);
    // Same key, other payload → 409.
    assert_eq!(
        f.service
            .submit_action(
                &owner,
                "key-1",
                &set_read(ACCT_A, &[MSG_A[0], MSG_A[1]], false)
            )
            .await,
        Err(ServiceError::Conflict)
    );
    let (rows, jobs): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM operation_dedupe WHERE dedupe_key = 'key-1'),
                (SELECT count(*) FROM jobs WHERE type = 'mail.action' AND ref_id = $1::uuid)",
    )
    .bind(op.id.to_string())
    .fetch_one(f.admin_pool())
    .await
    .expect("count");
    assert_eq!((rows, jobs), (1, 1));
    let (action, ids, value, by): (String, Vec<String>, Option<bool>, String) = sqlx::query_as(
        "SELECT action, message_ids::text[], desired_value, requested_by_membership_id::text
           FROM operation_dedupe WHERE id = $1::uuid",
    )
    .bind(op.id.to_string())
    .fetch_one(f.admin_pool())
    .await
    .expect("row");
    assert_eq!(action, "set_read");
    assert_eq!(ids, vec![MSG_A[0].to_owned(), MSG_A[1].to_owned()]);
    assert_eq!(value, Some(true));
    assert_eq!(by, "01900000-0000-7000-8000-00000003a001");

    // Concurrent duplicates: one row, one job, one operation ID.
    let move_req = ActionRequest {
        account: acct(ACCT_A),
        kind: ActionKind::Move,
        messages: vec![id(MSG_A[2])],
        value: None,
        target_folder: Some(id(FOLDER_A_ARCHIVE)),
        also_folders: Vec::new(),
        from_folder: None,
    };
    let mut handles = Vec::new();
    for _ in 0..6 {
        let s = f.service.clone();
        let r = move_req.clone();
        handles.push(tokio::spawn(async move {
            s.submit_action(&caller(U_OWNER_A, Some(ORG_A)), "key-race", &r)
                .await
        }));
    }
    let mut seen = Vec::new();
    for h in handles {
        seen.push(h.await.expect("join").expect("accepted").id);
    }
    seen.dedup();
    assert_eq!(seen.len(), 1, "one operation for one key");
    let jobs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM jobs WHERE type = 'mail.action' AND ref_id = $1::uuid",
    )
    .bind(seen[0].to_string())
    .fetch_one(f.admin_pool())
    .await
    .expect("count");
    assert_eq!(jobs, 1);

    // Team grant with manage scope works; a read-only grantee is 403; no grant is 404.
    assert!(
        f.service
            .submit_action(
                &caller(U_TEAM_A, Some(ORG_A)),
                "team-1",
                &set_read(ACCT_A, &[MSG_A[0]], false)
            )
            .await
            .is_ok()
    );
    assert_eq!(
        f.service
            .submit_action(
                &caller(U_READER_A, Some(ORG_A)),
                "r-1",
                &set_read(ACCT_A, &[MSG_A[0]], true)
            )
            .await,
        Err(ServiceError::ScopeRequired)
    );
    assert_eq!(
        f.service
            .submit_action(
                &caller(U_NOGRANT_A, Some(ORG_A)),
                "n-1",
                &set_read(ACCT_A, &[MSG_A[0]], true)
            )
            .await,
        Err(ServiceError::NotFound)
    );
    // Another account's message, a tombstoned message and another account's folder → 404.
    for (key, r) in [
        ("x-1", set_read(ACCT_A, &[MSG_B], true)),
        ("x-2", set_read(ACCT_A, &[MSG_A_DELETED], true)),
        (
            "x-3",
            ActionRequest {
                target_folder: Some(id(FOLDER_B_INBOX)),
                ..move_req.clone()
            },
        ),
        (
            "x-4",
            ActionRequest {
                also_folders: vec![id(FOLDER_A_INBOX), id(FOLDER_B_INBOX)],
                ..move_req.clone()
            },
        ),
        (
            "x-5",
            ActionRequest {
                from_folder: Some(id(FOLDER_B_INBOX)),
                ..move_req.clone()
            },
        ),
    ] {
        assert_eq!(
            f.service.submit_action(&owner, key, &r).await,
            Err(ServiceError::NotFound),
            "{key}"
        );
    }
    // P20.26: a move names every folder the message is in afterwards; one deleted since is left out.
    let gone = "01900000-0000-7000-8000-00000002a0ff";
    f.exec(&format!(
        "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, deleted_at)
         VALUES ('{gone}', '{ORG_A}', '{ACCT_A}', 'mb-gone', 'Gone', now())"
    ))
    .await;
    for (key, also, stored) in [
        (
            "also-1",
            vec![id(gone), id(FOLDER_A_INBOX)],
            Some(vec![FOLDER_A_INBOX.to_owned()]),
        ),
        ("also-2", vec![id(gone)], None),
        ("also-3", vec![], None),
    ] {
        let r = ActionRequest {
            also_folders: also,
            ..move_req.clone()
        };
        let op = f.service.submit_action(&owner, key, &r).await.expect(key);
        let again = f.service.submit_action(&owner, key, &r).await;
        assert_eq!(again.expect("replay").id, op.id);
        let row: Option<Vec<String>> = sqlx::query_scalar(
            "SELECT also_folder_ids::text[] FROM operation_dedupe WHERE id = $1::uuid",
        )
        .bind(op.id.to_string())
        .fetch_one(f.admin_pool())
        .await
        .expect("row");
        assert_eq!(row, stored, "{key}");
    }
    // P22.33: a move names the folder it leaves; one deleted since is left out.
    for (key, from, stored) in [
        ("from-1", FOLDER_A_INBOX, Some(FOLDER_A_INBOX.to_owned())),
        ("from-2", gone, None),
    ] {
        let r = ActionRequest {
            from_folder: Some(id(from)),
            ..move_req.clone()
        };
        let op = f.service.submit_action(&owner, key, &r).await.expect(key);
        let again = f.service.submit_action(&owner, key, &r).await;
        assert_eq!(again.expect("replay").id, op.id);
        assert_eq!(
            f.service.submit_action(&owner, key, &move_req).await,
            Err(ServiceError::Conflict),
            "{key}: another payload"
        );
        let row: Option<String> = sqlx::query_scalar(
            "SELECT from_folder_id::text FROM operation_dedupe WHERE id = $1::uuid",
        )
        .bind(op.id.to_string())
        .fetch_one(f.admin_pool())
        .await
        .expect("row");
        assert_eq!(row, stored, "{key}");
    }
    // Shape and key errors are 400.
    assert!(matches!(
        f.service.submit_action(&owner, "", &req).await,
        Err(ServiceError::BadRequest(_))
    ));
    assert!(matches!(
        f.service
            .submit_action(&owner, &"k".repeat(256), &req)
            .await,
        Err(ServiceError::BadRequest(_))
    ));

    // Operations: visible to readers of the account, 404 to everyone else.
    let got = f.service.operation(&owner, op.id).await.expect("operation");
    assert_eq!(
        (got.id, got.status, got.provider_confirmed),
        (op.id, OperationStatus::Accepted, false)
    );
    assert!(
        f.service
            .operation(&caller(U_READER_A, Some(ORG_A)), op.id)
            .await
            .is_ok()
    );
    for c in [
        caller(U_NOGRANT_A, Some(ORG_A)),
        caller(U_OWNER_B, Some(ORG_B)),
        caller(U_OWNER_B, Some(ORG_A)),
        caller(U_READER_A, Some(ORG_B)),
    ] {
        assert_eq!(
            f.service.operation(&c, op.id).await,
            Err(ServiceError::NotFound),
            "{c:?}"
        );
    }
    let unknown: OperationId = id("01900000-0000-7000-8000-0000000fffff");
    assert_eq!(
        f.service.operation(&owner, unknown).await,
        Err(ServiceError::NotFound)
    );
    // Reconciled by the worker → provider_confirmed.
    f.exec(&format!(
        "UPDATE operation_dedupe SET state = 'applied' WHERE id = '{}'",
        op.id
    ))
    .await;
    let got = f.service.operation(&owner, op.id).await.expect("operation");
    assert_eq!(
        (got.status, got.provider_confirmed),
        (OperationStatus::Reconciled, true)
    );
}

async fn cross_tenant_negatives(f: &ApiFixture) {
    // (caller, organization header, account): every combination is 404 on every account endpoint.
    let denied = [
        (U_OWNER_B, Some(ORG_B), ACCT_A), // another tenant's account under own organization
        (U_OWNER_B, Some(ORG_A), ACCT_A), // not a member of A
        (U_READER_A, Some(ORG_B), ACCT_B), // admin of B without a grant on B's account
        (U_READER_A, Some(ORG_B), ACCT_A), // A's account under B
        (U_READER_A, Some(ORG_A), ACCT_A2), // member of A without a grant on A2
        (U_NOGRANT_A, Some(ORG_A), ACCT_A), // member without any grant
        (U_OUTSIDER, Some(ORG_A), ACCT_A), // no membership
        (U_OWNER_A, Some(ORG_UNKNOWN), ACCT_A), // unknown organization
        (U_OWNER_A, Some(ORG_A), ACCT_UNKNOWN), // unknown account
        (U_PERSONAL, None, ACCT_A),       // personal organization, foreign account
        (U_OWNER_A, Some(ORG_A), ACCT_P), // a personal organization's account
    ];
    let cursor_a = f
        .service
        .snapshot(&caller(U_OWNER_A, Some(ORG_A)), acct(ACCT_A), None, None)
        .await
        .expect("snapshot")
        .cursor;
    for (user, org, account) in denied {
        let c = caller(user, org);
        let what = format!("{user} in {org:?} on {account}");
        assert_eq!(
            f.service.snapshot(&c, acct(account), None, None).await,
            Err(ServiceError::NotFound),
            "snapshot: {what}"
        );
        assert_eq!(
            f.service.changes(&c, acct(account), &cursor_a, None).await,
            Err(ServiceError::NotFound),
            "changes: {what}"
        );
        assert_eq!(
            f.service
                .submit_action(&c, "ct-1", &set_read(account, &[MSG_A[0]], true))
                .await,
            Err(ServiceError::NotFound),
            "action: {what}"
        );
    }
    // The live channel refuses non-members at the upgrade.
    assert!(matches!(
        f.service
            .live_session(&caller(U_OUTSIDER, Some(ORG_A)))
            .await,
        Err(ServiceError::NotFound)
    ));
    assert!(
        f.service
            .live_session(&caller(U_OWNER_A, Some(ORG_A)))
            .await
            .is_ok()
    );
    // The personal owner reaches its own account through the default organization.
    assert!(
        f.service
            .snapshot(&caller(U_PERSONAL, None), acct(ACCT_P), None, None)
            .await
            .is_ok()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn quota_counts_only_authorized_requests() {
    let f = ApiFixture::start_with(ServiceConfig {
        quota: QuotaConfig {
            organization: Some(Limit {
                requests: 3,
                window_ms: 60_000,
            }),
            ..QuotaConfig::default()
        },
    })
    .await
    .expect("fixture");
    // An outsider hammering organization A spends nothing of A's budget.
    for _ in 0..10 {
        assert_eq!(
            f.service.me(&caller(U_OUTSIDER, Some(ORG_A))).await,
            Err(ServiceError::NotFound)
        );
        assert_eq!(
            f.service
                .snapshot(&caller(U_NOGRANT_A, Some(ORG_A)), acct(ACCT_A), None, None)
                .await,
            Err(ServiceError::NotFound)
        );
    }
    let owner = caller(U_OWNER_A, Some(ORG_A));
    for _ in 0..3 {
        assert!(f.service.me(&owner).await.is_ok());
    }
    match f.service.snapshot(&owner, acct(ACCT_A), None, None).await {
        Err(ServiceError::RateLimited { retry_after_s }) => {
            assert!((1..=60).contains(&retry_after_s))
        }
        other => panic!("expected rate_limited, got {other:?}"),
    }
    // Organization B has its own budget.
    assert!(f.service.me(&caller(U_OWNER_B, Some(ORG_B))).await.is_ok());
}

/// P5.20: a snapshot page that ends on a BC `received_at` continues below it. The page token used to carry the
/// instant without its era, so Postgres read `0002-…` (2 BC) as 2 AD, every BC row sorted below it again and the
/// same row and token came back forever. Paging one row at a time must return every live row exactly once, newest
/// first across the era boundary (2 AD, 1 AD, 2 BC, 3 BC), and then stop.
#[tokio::test(flavor = "multi_thread")]
async fn snapshot_pages_through_bc_timestamps() {
    let f = ApiFixture::start().await.expect("fixture");
    let thread = "01900000-0000-7000-8000-00000007a201";
    let msgs = [
        (
            "01900000-0000-7000-8000-0000000a2001",
            "0002-06-01 00:00:00+00",
        ),
        (
            "01900000-0000-7000-8000-0000000a2002",
            "0001-01-01 00:00:00+00",
        ),
        (
            "01900000-0000-7000-8000-0000000a2003",
            "0002-06-01 00:00:00+00 BC",
        ),
        (
            "01900000-0000-7000-8000-0000000a2004",
            "0003-06-01 00:00:00+00 BC",
        ),
    ];
    let mut sql = format!(
        "INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence)
         VALUES ('{thread}', '{ORG_A}', '{ACCT_A2}', '2026-12-09T10:00:00Z', 'high');"
    );
    for (i, (m, at)) in msgs.iter().enumerate() {
        sql += &format!(
            "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
             VALUES ('{m}', '{ORG_A}', '{ACCT_A2}', 'jmap:E{i}', '{thread}', '{at}', 100);"
        );
    }
    f.exec(&sql).await;
    let owner = caller(U_OWNER_A, Some(ORG_A));
    let mut seen = Vec::new();
    let mut token: Option<String> = None;
    for _ in 0..=msgs.len() {
        let page = f
            .service
            .snapshot(&owner, acct(ACCT_A2), token.as_deref(), Some(1))
            .await
            .expect("page");
        seen.extend(page.messages.iter().map(|m| m.message));
        token = page.next_page_token;
        if token.is_none() {
            break;
        }
    }
    assert_eq!(token, None, "paging stops");
    assert_eq!(
        seen,
        msgs.iter()
            .map(|(m, _)| id::<MessageId>(m))
            .collect::<Vec<_>>(),
        "every row once, newest first across the era"
    );
    // Every BC position the token accepts is one Postgres takes: never a 500.
    let cursor = f
        .service
        .snapshot(&owner, acct(ACCT_A2), None, Some(1))
        .await
        .expect("snapshot")
        .cursor;
    let after = |at: &str| {
        use base64::Engine;
        let last = msgs[0].0;
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!("s1|{cursor}|{at}|{last}"))
    };
    for (at, want) in [
        ("0001-02-29T00:00:00Z BC", &msgs[2..]),
        ("0003-06-01T00:00:00.000001Z BC", &msgs[3..]),
        ("0005-02-29T00:00:00Z BC", &msgs[4..]),
        ("4714-11-24T00:00:00.000000Z BC", &msgs[4..]),
        ("4714-12-31T23:59:59.999999Z BC", &msgs[4..]),
    ] {
        let page = f
            .service
            .snapshot(&owner, acct(ACCT_A2), Some(&after(at)), None)
            .await
            .unwrap_or_else(|e| panic!("{at}: {e:?}"));
        assert_eq!(
            page.messages.iter().map(|m| m.message).collect::<Vec<_>>(),
            want.iter()
                .map(|(m, _)| id::<MessageId>(m))
                .collect::<Vec<_>>(),
            "{at}"
        );
    }
}
