// SPDX-License-Identifier: AGPL-3.0-only
//! P25.04b acceptance, row 12 (docs/development/folders/p25-folders-and-filters.md; docs/architecture/sync.md; I-06,
//! I-09): what a user does with their folders reaches their other sessions through the account feeds and the snapshot,
//! and nobody else: no other member of the mailbox and no agent, also not one of this user. Expected values come from
//! the specification. Row 13, a client of the previous release, is in apps/client/tests/sync-engine.test.ts.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::folder::{Change, Place};
use domain::id::{MailboxAccountId, MessageId, UserFolderId, Uuid};
use service::agents::{self, NewAgentGrant};
use service::harness::*;
use service::sync::{Change as FeedChange, Snapshot};
use service::user_folders::{FolderUpdate, NewFolder};
use service::{Caller, Service};
use std::sync::Arc;
use tenancy::scopes::Audience;

const NAME: &str = "Gizli Faturalar";
const PLACED: &str = "placements.updated";
const FOLDERS: &str = "user_folders.updated";

fn caller(user: &str) -> Caller {
    Caller {
        user: user.parse().expect("user"),
        organization: Some(ORG_A.parse().expect("organization")),
        authenticated_at_s: None,
    }
}

fn account(a: &str) -> MailboxAccountId {
    a.parse().expect("account")
}

fn id(n: u32) -> UserFolderId {
    UserFolderId::from_uuid(Uuid::v7(1_798_535_000_000, u128::from(n)))
}

fn new(n: u32, name: &str) -> NewFolder {
    NewFolder {
        folder: id(n),
        name: name.to_owned(),
        icon: None,
        color: None,
        definition: None,
        pinned: false,
    }
}

async fn snapshot(s: &Service, user: &str, a: &str) -> Snapshot {
    s.snapshot(&caller(user), account(a), None, None)
        .await
        .expect("snapshot")
}

async fn changes(s: &Service, user: &str, a: &str, cursor: &str) -> Vec<FeedChange> {
    s.changes(&caller(user), account(a), cursor, None)
        .await
        .expect("changes")
        .changes
}

fn kinds(changes: &[FeedChange]) -> Vec<&str> {
    changes.iter().map(|c| c.kind.as_str()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn placements_and_folders_reach_only_the_users_own_sessions() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let [x, y, z]: [MessageId; 3] = MSG_A.map(|m| m.parse().expect("message"));
    let me = caller(U_OWNER_A);
    let start = snapshot(s, U_OWNER_A, ACCT_A).await.cursor;
    let start2 = snapshot(s, U_OWNER_A, ACCT_A2).await.cursor;
    let reader = snapshot(s, U_READER_A, ACCT_A).await.cursor;

    s.create_user_folder(&me, "c1", &new(1, NAME))
        .await
        .expect("create");
    let put = Change::Place {
        messages: vec![x, y],
        to: Place::Folder(id(1)),
    };
    let first = s
        .apply_folder_operation(&me, "o1", &[put])
        .await
        .expect("place");
    let put = Change::Place {
        messages: vec![z],
        to: Place::Primary,
    };
    s.apply_folder_operation(&me, "o2", &[put])
        .await
        .expect("place");

    // Session 2 of the same user: each change once, with the places of now and nothing else.
    let seen = changes(s, U_OWNER_A, ACCT_A, &start).await;
    assert_eq!(kinds(&seen), [FOLDERS, PLACED, PLACED]);
    assert_eq!(
        seen[1].placements,
        [
            (x, Some(Place::Folder(id(1)))),
            (y, Some(Place::Folder(id(1))))
        ]
    );
    assert_eq!(seen[2].placements, [(z, Some(Place::Primary))]);
    assert!(seen.iter().all(|c| c.fields.is_empty()));
    // The folder belongs to every mailbox of the user, a placement to one.
    assert_eq!(
        kinds(&changes(s, U_OWNER_A, ACCT_A2, &start2).await),
        [FOLDERS]
    );
    // Nothing for another member of the mailbox; their cursor still moves.
    let page = s
        .changes(&caller(U_READER_A), account(ACCT_A), &reader, None)
        .await
        .expect("page");
    assert_eq!((page.changes.len(), page.has_more), (0, false));
    assert_ne!(page.next_cursor, reader);
    // The feed itself holds IDs only.
    let stored = f
        .texts("SELECT kind || safe_payload::text || entity_id::text FROM change_log WHERE kind LIKE '%s.updated'")
        .await;
    assert_eq!(stored.len(), 4);
    for row in &stored {
        assert!(
            row.contains(U_OWNER_A) && !row.contains(&id(1).to_string()),
            "{row}"
        );
        assert!(!row.contains("Gizli"));
    }

    // The snapshot: the placement for the user, nothing for the other member.
    let places = |s: Snapshot| -> Vec<(MessageId, Option<Place>)> {
        let mut out: Vec<_> = s
            .messages
            .iter()
            .map(|m| (m.message, m.placement))
            .collect();
        out.sort_by_key(|(m, _)| *m);
        out
    };
    let mine = vec![
        (x, Some(Place::Folder(id(1)))),
        (y, Some(Place::Folder(id(1)))),
        (z, Some(Place::Primary)),
    ];
    assert_eq!(places(snapshot(s, U_OWNER_A, ACCT_A).await), mine);
    let nowhere = vec![(x, None), (y, None), (z, None)];
    assert_eq!(places(snapshot(s, U_READER_A, ACCT_A).await), nowhere);

    // An agent of the same user with every scope it can hold.
    let grant = NewAgentGrant {
        principal_id: "assistant".to_owned(),
        audience: Audience::Rest,
        scopes: tenancy::scopes::AGENT_SCOPES
            .iter()
            .map(|s| (*s).to_owned())
            .collect(),
        accounts: vec![account(ACCT_A)],
        expires_at_ms: None,
    };
    let issued = s
        .create_agent_grant(&me, "g1", None, &grant)
        .await
        .expect("grant");
    let agent = s
        .authenticate_agent(issued.token.expose(), Audience::Rest)
        .await
        .expect("agent");
    agents::run_as_agent(Arc::new(agent), async {
        assert_eq!(
            kinds(&changes(s, U_OWNER_A, ACCT_A, &start).await),
            Vec::<&str>::new()
        );
        assert_eq!(places(snapshot(s, U_OWNER_A, ACCT_A).await), nowhere);
    })
    .await;
    assert_eq!(
        f.count("SELECT count(*) FROM webhook_events").await,
        0,
        "no webhook names a folder"
    );

    // The page says where the messages are now, not where they were; a message that is gone is left out.
    let cursor = snapshot(s, U_OWNER_A, ACCT_A).await.cursor;
    s.undo_folder_operation(&me, first.operation, "u1")
        .await
        .expect("undo");
    f.exec(&format!(
        "UPDATE messages SET deleted_at = now() WHERE id = '{y}'"
    ))
    .await;
    let seen = changes(s, U_OWNER_A, ACCT_A, &cursor).await;
    assert_eq!(kinds(&seen), [PLACED]);
    assert_eq!(seen[0].placements, [(x, None)]);
}

/// Every write of a folder is announced once in each mailbox; a write that changes nothing is not.
#[tokio::test(flavor = "multi_thread")]
async fn each_change_is_announced_once_and_large_ones_in_parts() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let me = caller(U_OWNER_A);
    f.exec(&format!(
        "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         SELECT ('01900000-0000-7000-8000-0000004c' || lpad(to_hex(i), 4, '0'))::uuid, '{ORG_A}', '{ACCT_A}',
                'jmap:P' || i, '01900000-0000-7000-8000-00000007a001', '2026-12-09T08:00:00Z', 10
           FROM generate_series(0, 599) i"
    ))
    .await;
    let many: Vec<MessageId> = (0..600)
        .map(|i| {
            format!("01900000-0000-7000-8000-0000004c{i:04x}")
                .parse()
                .expect("message")
        })
        .collect();
    let mut cursor = snapshot(s, U_OWNER_A, ACCT_A).await.cursor;
    let mut next = async || {
        let page = s
            .changes(&me, account(ACCT_A), &cursor, None)
            .await
            .expect("page");
        cursor = page.next_cursor;
        page.changes
    };
    let v = s
        .create_user_folder(&me, "c1", &new(1, NAME))
        .await
        .expect("create");
    assert_eq!(kinds(&next().await), [FOLDERS]);
    s.create_user_folder(&me, "c1", &new(1, NAME))
        .await
        .expect("again");
    s.save_user_folder_filter(&me, id(1), "f0", v.revision, &v.definition)
        .await
        .expect("same");
    let color = |color| FolderUpdate {
        color: Some(color),
        ..FolderUpdate::default()
    };
    s.update_user_folder(&me, id(1), "u0", &color(0))
        .await
        .expect("same");
    assert_eq!(kinds(&next().await), Vec::<&str>::new());
    s.update_user_folder(&me, id(1), "u1", &color(3))
        .await
        .expect("color");
    assert_eq!(kinds(&next().await), [FOLDERS]);

    let put = [Change::Place {
        messages: many.clone(),
        to: Place::Folder(id(1)),
    }];
    s.apply_folder_operation(&me, "o1", &put)
        .await
        .expect("place");
    let seen = next().await;
    assert_eq!(kinds(&seen), [PLACED; 3]);
    let sizes: Vec<_> = seen.iter().map(|c| c.placements.len()).collect();
    assert_eq!(sizes, [256, 256, 88]);
    let mut told: Vec<_> = seen
        .iter()
        .flat_map(|c| c.placements.iter().map(|(m, _)| *m))
        .collect();
    told.sort();
    assert_eq!(told, many);
    s.apply_folder_operation(&me, "o2", &put)
        .await
        .expect("the same place");
    assert_eq!(kinds(&next().await), Vec::<&str>::new());
    s.delete_user_folder(&me, id(1), "d1")
        .await
        .expect("delete");
    let seen = next().await;
    assert_eq!(kinds(&seen), [PLACED, PLACED, PLACED, FOLDERS]);
    assert!(
        seen.iter()
            .flat_map(|c| &c.placements)
            .all(|(_, p)| p.is_none())
    );
}
