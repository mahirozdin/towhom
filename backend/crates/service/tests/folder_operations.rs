// SPDX-License-Identifier: AGPL-3.0-only
//! P25.04a acceptance, rows 2–11, 14–19 (docs/development/folders/p25-folders-and-filters.md; ADR-0037): operations on
//! the caller's folders, their history and undo over the shared service layer. Expected values come from the
//! specification and docs/product/folders.md. Row 1 (the scenario file) runs over HTTP in
//! server-api/tests/user_folders.rs.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::num::NonZeroU32;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Instant;

use domain::folder::{Change, Place, Sender};
use domain::id::{
    FolderId, MailboxAccountId, MessageId, OperationId, OrganizationId, UserFolderId, UserId, Uuid,
};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{ImapKey, ProviderKey};
use provider_core::{AccountRef, OpaqueCursor, RemoteMessage, ThreadHeaders};
use provider_sync::pg::{PgSyncStore, SyncLease};
use provider_sync::{Checkpoint, Stage, SyncStore};
use serde_json::{Value, json};
use service::folder_operations::{OperationAnswer, OperationKind};
use service::harness::*;
use service::user_folders::{FolderUpdate, FolderView, NewFolder};
use service::{Caller, Service, ServiceError};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const S: &str = "ayse@firma.example";
const M: &str = "mehmet@firma.example";

fn me() -> Caller {
    caller(U_OWNER_A)
}

fn caller(user: &str) -> Caller {
    Caller {
        user: user.parse::<UserId>().expect("user"),
        organization: Some(ORG_A.parse::<OrganizationId>().expect("organization")),
        authenticated_at_s: None,
    }
}

const A: u32 = 1;
const B: u32 = 2;
const C: u32 = 3;

fn id(n: u32) -> UserFolderId {
    UserFolderId::from_uuid(Uuid::v7(1_798_535_000_000, u128::from(n)))
}

fn message(s: &str) -> MessageId {
    s.parse().expect("message")
}

/// The ID of the made message `n`.
fn mail(n: u32) -> MessageId {
    message(&format!("01900000-0000-7000-8000-0000004c{n:04x}"))
}

/// Live messages 0..n of [`mail`] in the owner's first mailbox.
async fn make_mail(f: &ApiFixture, n: u32) {
    f.exec(&format!(
        "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         SELECT ('01900000-0000-7000-8000-0000004c' || lpad(to_hex(i), 4, '0'))::uuid, '{ORG_A}', '{ACCT_A}',
                'jmap:P' || i, '01900000-0000-7000-8000-00000007a001', '2026-12-09T08:00:00Z', 10
           FROM generate_series(0, {}) i",
        n - 1
    ))
    .await;
}

fn who(s: &str) -> Sender {
    Sender::address(s).expect("address")
}

fn place(messages: &[MessageId], to: Place) -> Change {
    Change::Place {
        messages: messages.to_vec(),
        to,
    }
}

fn to(n: u32) -> Place {
    Place::Folder(id(n))
}

fn add(n: u32, s: &str) -> Change {
    Change::Add {
        folder: id(n),
        sender: who(s),
        after: None,
    }
}

fn close(n: u32, s: &str, release: &[MessageId]) -> Change {
    Change::Close {
        folder: id(n),
        sender: who(s),
        at: None,
        release: release.to_vec(),
    }
}

/// A permanent move of `x` from one folder to another.
fn permanent(x: &[MessageId], from: u32, into: u32, s: &str) -> Vec<Change> {
    vec![place(x, to(into)), add(into, s), close(from, s, &[])]
}

fn filter(senders: &[&str]) -> String {
    let senders: Vec<_> = senders
        .iter()
        .map(|s| json!({"kind": "address", "value": s}))
        .collect();
    json!({"version":1,"senders":senders,"cards":[],"except":{"senders":[],"rows":[]}}).to_string()
}

/// Folders A, B and C; A and B, C start with these senders.
async fn folders(s: &Service, c: &Caller, senders: [&[&str]; 3]) {
    for (n, list) in (1..).zip(senders) {
        let new = NewFolder {
            folder: id(n),
            name: format!("Klasör {n}"),
            icon: None,
            color: None,
            definition: Some(filter(list)),
            pinned: false,
        };
        s.create_user_folder(c, &format!("create{n}"), &new)
            .await
            .expect("create");
    }
}

async fn view(s: &Service, n: u32) -> FolderView {
    let list = s.list_user_folders(&me()).await.expect("list");
    list.into_iter()
        .find(|f| f.folder == id(n))
        .expect("folder")
}

fn senders_of(v: &FolderView) -> Vec<String> {
    let d: Value = serde_json::from_str(&v.definition).expect("definition");
    let list = d["senders"].as_array().expect("senders");
    list.iter()
        .map(|s| s["value"].as_str().expect("value").to_owned())
        .collect()
}

async fn senders(s: &Service, n: u32) -> Vec<String> {
    senders_of(&view(s, n).await)
}

/// Where the user put the message, read as the owner of the database; dead messages included.
async fn placed(f: &ApiFixture, m: MessageId) -> Option<Place> {
    let rows = f
        .texts(&format!(
            "SELECT coalesce(folder_id::text, place) FROM folder_placements
              WHERE message_id = '{m}' AND user_id = '{U_OWNER_A}' AND place <> 'none'"
        ))
        .await;
    rows.first().map(|p| match p.as_str() {
        "primary" => Place::Primary,
        folder => Place::Folder(folder.parse().expect("folder")),
    })
}

async fn run(s: &Service, key: &str, changes: &[Change]) -> OperationAnswer {
    s.apply_folder_operation(&me(), key, changes)
        .await
        .unwrap_or_else(|e| panic!("{key}: {e:?}"))
}

async fn undo(s: &Service, key: &str, operation: OperationId) -> OperationAnswer {
    s.undo_folder_operation(&me(), operation, key)
        .await
        .unwrap_or_else(|e| panic!("{key}: {e:?}"))
}

fn pin(on: bool) -> FolderUpdate {
    FolderUpdate {
        pinned: Some(on),
        ..FolderUpdate::default()
    }
}

/// Rows 3, 4, 5, 6: an undo takes one operation out, whatever came after it.
#[tokio::test(flavor = "multi_thread")]
async fn undo_takes_one_operation_out_and_keeps_what_came_later() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let [x, y, z] = MSG_A.map(message);

    // Row 3, case 9.
    folders(s, &me(), [&[S, M], &[], &[]]).await;
    let first = run(s, "o1", &permanent(&[x, y], A, B, S)).await;
    assert_eq!(first.placements, [(x, Some(to(B))), (y, Some(to(B)))]);
    assert_eq!(first.folders.len(), 2, "the folders it names");
    assert_eq!(
        (senders(s, A).await, senders(s, B).await),
        (vec![M.to_owned()], vec![S.to_owned()])
    );
    let later = run(s, "o2", &[place(&[y], to(C))]).await;
    let back = undo(s, "u1", first.operation).await;
    assert_eq!(
        (senders(s, A).await, senders(s, B).await),
        (vec![S.to_owned(), M.to_owned()], vec![])
    );
    assert_eq!(
        (placed(&f, x).await, placed(&f, y).await),
        (None, Some(to(C)))
    );
    assert_eq!(back.placements, [(x, None), (y, Some(to(C)))]);
    assert_eq!(back.folders.len(), 3, "the new state");
    assert!(back.undone_at_ms.is_some());

    // Row 6: again, under its key and another one, and from two devices at once.
    assert_eq!(undo(s, "u1", first.operation).await, back);
    let revision = view(s, A).await.revision;
    let (a, b) = tokio::join!(
        undo(s, "u2", first.operation),
        undo(s, "u3", first.operation)
    );
    assert_eq!((&a, &b), (&back, &back));
    assert_eq!(view(s, A).await.revision, revision);
    let (a, b) = tokio::join!(
        undo(s, "u4", later.operation),
        undo(s, "u5", later.operation)
    );
    assert_eq!(a, b);
    assert_eq!((placed(&f, y).await, a.placements), (None, vec![(y, None)]));
    // The key of an undo cannot be used for another one, nor for an operation.
    assert_eq!(
        s.undo_folder_operation(&me(), later.operation, "u1").await,
        Err(ServiceError::Conflict)
    );
    assert_eq!(
        s.apply_folder_operation(&me(), "u1", &[add(C, S)]).await,
        Err(ServiceError::Conflict)
    );
    // The key of the operation answers the state now and applies nothing again.
    let again = run(s, "o1", &permanent(&[x, y], A, B, S)).await;
    assert_eq!(
        (again.operation, again.undone_at_ms),
        (first.operation, back.undone_at_ms)
    );
    assert_eq!(senders(s, B).await, Vec::<String>::new());

    // Row 4, both orders.
    for (round, order) in [[0, 1], [1, 0]].into_iter().enumerate() {
        let ab = run(s, &format!("ab{round}"), &permanent(&[z], A, B, S)).await;
        let ac = run(s, &format!("ac{round}"), &permanent(&[x], A, C, S)).await;
        let both = [ab.operation, ac.operation];
        for i in order {
            undo(s, &format!("back{round}{i}"), both[i]).await;
        }
        let now = [
            senders(s, A).await,
            senders(s, B).await,
            senders(s, C).await,
        ];
        assert_eq!(
            now,
            [vec![S.to_owned(), M.to_owned()], vec![], vec![]],
            "{order:?}"
        );
        for v in s.list_user_folders(&me()).await.expect("list") {
            assert!(
                v.definition.contains(r#""except":{"senders":[],"#),
                "{order:?}"
            );
        }
    }

    // Row 5: the entry the user edited afterwards is the user's own.
    let moved = run(s, "o5", &permanent(&[x], A, B, S)).await;
    let mut edited: Value = serde_json::from_str(&filter(&[S])).expect("filter");
    edited["senders"][0]["after"] = json!("2026-12-01T00:00:00Z");
    let revision = view(s, B).await.revision;
    s.save_user_folder_filter(&me(), id(B), "f5", revision, &edited.to_string())
        .await
        .expect("save");
    undo(s, "u6", moved.operation).await;
    let b: Value = serde_json::from_str(&view(s, B).await.definition).expect("definition");
    assert_eq!(b["senders"], edited["senders"]);
    assert_eq!(senders(s, A).await, [S, M]);
}

/// Row 7 (cases 10a, 10c, 10d): two sessions at the same moment.
#[tokio::test(flavor = "multi_thread")]
async fn two_sessions_at_once_lose_nothing() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let x = message(MSG_A[0]);
    folders(s, &me(), [&[], &[], &[]]).await;
    let (one, two) = ([add(B, S)], [add(B, M)]);
    let (a, b) = tokio::join!(run(s, "a", &one), run(s, "b", &two));
    assert_ne!(a.operation, b.operation);
    let mut now = senders(s, B).await;
    now.sort();
    assert_eq!(now, [S, M]);

    let (one, two) = ([place(&[x], to(A))], [place(&[x], to(B))]);
    let _ = tokio::join!(run(s, "c", &one), run(s, "d", &two));
    let last = f
        .texts("SELECT id::text FROM folder_operations ORDER BY seq DESC LIMIT 1")
        .await;
    let c = run(s, "c", &one).await.operation.to_string();
    let want = if last == [c] { to(A) } else { to(B) };
    assert_eq!(placed(&f, x).await, Some(want), "the one that came last");

    for round in 0..10 {
        let n = 10 + round;
        let mut new = NewFolder {
            folder: id(n),
            name: format!("Geçici {round}"),
            icon: None,
            color: None,
            definition: None,
            pinned: false,
        };
        s.create_user_folder(&me(), &format!("n{round}"), &new)
            .await
            .expect("create");
        new.pinned = true;
        let before = placed(&f, x).await;
        let (me, change) = (me(), permanent(&[x], B, n, S));
        let (del, put) = (format!("del{round}"), format!("put{round}"));
        let (gone, moved) = tokio::join!(
            s.delete_user_folder(&me, id(n), &del),
            s.apply_folder_operation(&me, &put, &change)
        );
        gone.expect("delete");
        match moved {
            // It came first: the folder took what it held along, S is closed in B.
            Ok(done) => {
                assert_eq!(placed(&f, x).await, None);
                undo(s, &format!("undo{round}"), done.operation).await;
            }
            Err(e) => assert_eq!(e, ServiceError::NothingThere("folder_not_found")),
        }
        assert_eq!(placed(&f, x).await, before);
        assert!(senders(s, B).await.contains(&S.to_owned()), "refused whole");
    }
}

/// Row 8 (case 4d): only what lies in the source goes, and exactly that comes back.
#[tokio::test(flavor = "multi_thread")]
async fn a_close_releases_only_what_lies_in_its_folder() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    make_mail(&f, 305).await;
    folders(s, &me(), [&[S], &[], &[]]).await;
    let all: Vec<_> = (0..305).map(mail).collect();
    run(s, "a", &[place(&all[..300], to(A))]).await;
    run(s, "c", &[place(&all[300..], to(C))]).await;
    let inside = async |n: u32| {
        f.count(&format!(
            "SELECT count(*) FROM folder_placements WHERE folder_id = '{}'",
            id(n)
        ))
        .await
    };
    let done = run(s, "close", &[close(A, S, &all)]).await;
    assert_eq!(done.skipped, all[300..]);
    assert_eq!((inside(A).await, inside(C).await), (0, 5));
    let back = undo(s, "undo", done.operation).await;
    assert_eq!((inside(A).await, inside(C).await), (300, 5));
    assert_eq!(back.placements.len(), 300);
    assert!(back.placements.iter().all(|(_, p)| *p == Some(to(A))));
}

/// Rows 9 and 18, and the limits of an undo.
#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_folder_comes_back_with_what_it_held() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    make_mail(&f, 41).await;
    folders(s, &me(), [&[], &[S], &[]]).await;
    s.update_user_folder(&me(), id(B), "pin", &pin(true))
        .await
        .expect("pin");
    let all: Vec<_> = (0..41).map(mail).collect();
    run(s, "put", &[place(&all, to(B))]).await;
    // Row 18: one of them is deleted.
    let dead = all[40];
    f.exec(&format!(
        "UPDATE messages SET deleted_at = now() WHERE id = '{dead}'"
    ))
    .await;
    let before = view(s, B).await;
    let gone = s
        .delete_user_folder(&me(), id(B), "del")
        .await
        .expect("delete");
    assert_eq!(s.delete_user_folder(&me(), id(B), "del").await, Ok(gone));
    assert_eq!(placed(&f, all[0]).await, None);
    let same_name = NewFolder {
        folder: id(9),
        name: " KLASÖR 2".to_owned(),
        icon: None,
        color: None,
        definition: None,
        pinned: false,
    };
    s.create_user_folder(&me(), "same", &same_name)
        .await
        .expect("same name");
    let back = undo(s, "undo", gone).await;
    let now = view(s, B).await;
    assert_eq!(now.name, "Klasör 2 (2)");
    assert_eq!(
        (
            &now.definition,
            now.position,
            now.pin_position,
            now.icon.as_str()
        ),
        (&before.definition, 2, Some(1), "folder")
    );
    assert!(now.revision > before.revision, "no old If-Match fits");
    let places: Vec<_> = back.folders.iter().map(|v| v.position).collect();
    assert_eq!(places, [1, 2, 3, 4]);
    // 40 live ones; the deleted one is in no number and no export, but in its place.
    assert_eq!(back.placements.len(), 40);
    assert!(
        back.placements
            .iter()
            .all(|(m, p)| *m != dead && *p == Some(to(B)))
    );
    let page = s
        .list_folder_operations(&me(), id(B), None)
        .await
        .expect("history");
    let kinds: Vec<_> = page
        .operations
        .iter()
        .map(|o| (o.kind, o.message_count, o.undone_at_ms.is_some()))
        .collect();
    assert_eq!(
        kinds,
        [
            (OperationKind::Delete, 0, true),
            (OperationKind::Move, 40, false),
            (OperationKind::Create, 0, false)
        ]
    );
    let export = s
        .export_account(&me(), "export", None)
        .await
        .expect("export");
    assert_eq!(export.folders.placements.len(), 40);
    assert_eq!(placed(&f, dead).await, Some(to(B)));
    f.exec(&format!(
        "BEGIN; SET LOCAL session_replication_role = replica;
         UPDATE messages SET deleted_at = NULL WHERE id = '{dead}'; COMMIT;"
    ))
    .await;
    let export = s
        .export_account(&me(), "export2", None)
        .await
        .expect("export");
    assert!(export.folders.placements.contains(&(dead, Some(id(B)))));

    // Undoing the creation of a folder takes it away; what others put there is free again.
    let made = run(s, "into9", &[place(&all[..2], to(9))]).await;
    let created = s
        .list_folder_operations(&me(), id(9), None)
        .await
        .expect("history")
        .operations
        .last()
        .expect("creation")
        .operation;
    let undone = undo(s, "undo9", created).await;
    assert_eq!(
        undone.placements,
        [(all[0], Some(to(B))), (all[1], Some(to(B)))]
    );
    assert_eq!(undone.folders.len(), 3);
    assert_eq!(undo(s, "undo9again", created).await, undone);
    undo(s, "undo-made", made.operation).await;

    // The 201st folder: the undo is refused, nothing changes.
    let gone = s
        .delete_user_folder(&me(), id(C), "delC")
        .await
        .expect("delete");
    f.exec(&format!(
        "INSERT INTO user_folders (id, organization_id, user_id, folder_id, name_enc, definition_enc,
                                   base_definition_enc, position)
         SELECT uuidv7(), organization_id, user_id, uuidv7(), name_enc, definition_enc, definition_enc, 100 + i
           FROM user_folders, generate_series(1, 198) i WHERE folder_id = '{}'",
        id(A)
    ))
    .await;
    // Their ciphertext belongs to another row, so give each its own.
    let ids = f
        .texts("SELECT id::text FROM user_folders WHERE position > 100")
        .await;
    let keys = field_keys(ORG_A);
    for (i, row) in ids.iter().enumerate() {
        let row: Uuid = row.parse().expect("id");
        let seal = |column: &str, text: &str| {
            keys.encrypt(
                &storage::field::FieldContext::new(column, row),
                text.as_bytes(),
            )
            .expect("seal")
        };
        sqlx::query(
            "UPDATE user_folders SET name_enc = $2, definition_enc = $3, base_definition_enc = $4 WHERE id = $1::uuid",
        )
        .bind(row.to_string())
        .bind(seal("user_folders.name_enc", &format!("Dolgu {i}")))
        .bind(seal("user_folders.definition_enc", &filter(&[])))
        .bind(seal("user_folders.base_definition_enc", &filter(&[])))
        .execute(f.admin_pool())
        .await
        .expect("fill");
    }
    assert_eq!(s.list_user_folders(&me()).await.expect("list").len(), 200);
    assert_eq!(
        s.undo_folder_operation(&me(), gone, "undoC").await,
        Err(ServiceError::InvalidFolder("too_many_folders"))
    );
    assert_eq!(s.list_user_folders(&me()).await.expect("list").len(), 200);
}

/// Row 10, and the sweep for a user who writes no more.
#[tokio::test(flavor = "multi_thread")]
async fn an_operation_older_than_the_history_becomes_the_start() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let [x, y, z] = MSG_A.map(message);
    folders(s, &me(), [&[S], &[], &[]]).await;
    let undone = run(s, "undone", &[place(&[z], to(C)), add(C, M)]).await;
    undo(s, "undo-it", undone.operation).await;
    let old = run(s, "old", &permanent(&[x, y], A, B, S)).await;
    run(
        s,
        "pause",
        &[Change::Pause {
            folder: id(B),
            at: Timestamp(1_796_803_200_000),
        }],
    )
    .await;
    let gone = s
        .delete_user_folder(&me(), id(C), "del")
        .await
        .expect("delete");
    let age = "UPDATE folder_operations SET created_at = now() - interval '91 days';
               UPDATE folder_requests SET created_at = now() - interval '91 days'";
    f.exec(age).await;
    let before = s.list_user_folders(&me()).await.expect("list");
    assert_eq!(
        s.list_folder_operations(&me(), id(B), None)
            .await
            .expect("history")
            .operations
            .len(),
        0
    );
    // The next write folds them, and that is no change of the folders: an open editor still saves.
    let (a, b) = (view(s, A).await, view(s, B).await);
    let new = run(s, "new", &[place(&[x], to(A))]).await;
    assert_eq!(f.count("SELECT count(*) FROM folder_operations").await, 1);
    assert_eq!(s.list_user_folders(&me()).await.expect("list"), before);
    s.save_user_folder_filter(&me(), id(A), "save", a.revision, &filter(&[M]))
        .await
        .expect("no spurious conflict");
    assert_eq!(placed(&f, x).await, Some(to(A)));
    undo(s, "undo-new", new.operation).await;
    assert_eq!(
        (
            placed(&f, x).await,
            placed(&f, y).await,
            placed(&f, z).await
        ),
        (Some(to(B)), Some(to(B)), None)
    );
    let now = view(s, B).await;
    assert_eq!(
        (senders_of(&now), now.paused_at_ms),
        (vec![S.to_owned()], b.paused_at_ms)
    );
    assert!(b.paused_at_ms.is_some());
    for lost in [old.operation, undone.operation, gone] {
        assert_eq!(
            s.undo_folder_operation(&me(), lost, &format!("late{lost}"))
                .await,
            Err(ServiceError::NotFound)
        );
    }

    // The sweep: another user of the same mailbox who writes no more, and one whose rows cannot be read.
    let reader = caller(U_READER_A);
    folders(s, &reader, [&[S], &[], &[]]).await;
    s.apply_folder_operation(&reader, "r1", &permanent(&[x, y], A, B, S))
        .await
        .expect("move");
    s.delete_user_folder(&reader, id(C), "r2")
        .await
        .expect("delete");
    s.update_user_folder(&reader, id(A), "r3", &pin(true))
        .await
        .expect("pin");
    let want = s.list_user_folders(&reader).await.expect("list");
    f.exec(age).await;
    f.exec(
        "BEGIN; SET LOCAL session_replication_role = replica;
         UPDATE user_folders SET deleted_at = now() - interval '91 days' WHERE deleted_at IS NOT NULL; COMMIT",
    )
    .await;
    f.exec(&format!(
        "UPDATE messages SET deleted_at = now() - interval '91 days' WHERE id = '{y}'"
    ))
    .await;
    let long = s.clone().with_folder_history(400);
    assert_eq!(
        long.sweep_folder_history(None, 10)
            .await
            .expect("nothing")
            .swept,
        0
    );
    // One user a round.
    let first = s.sweep_folder_history(None, 1).await.expect("sweep");
    assert_eq!((first.swept, first.failed), (1, 0));
    let next = first.next.expect("a full round goes on");
    let second = s.sweep_folder_history(Some(next), 1).await.expect("sweep");
    assert_eq!(second.swept, 1);
    let third = s.sweep_folder_history(second.next, 1).await.expect("sweep");
    assert_eq!((third.swept, third.next), (0, None));
    assert_eq!(
        s.sweep_folder_history(None, 10).await.expect("again").swept,
        0
    );
    for table in ["folder_operations", "folder_requests"] {
        assert_eq!(
            f.count(&format!("SELECT count(*) FROM {table}")).await,
            0,
            "{table}"
        );
    }
    assert_eq!(
        f.count("SELECT count(*) FROM user_folders WHERE deleted_at IS NOT NULL")
            .await,
        0
    );
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM folder_placements WHERE message_id = '{y}'"
        ))
        .await,
        0
    );
    assert_eq!(s.list_user_folders(&reader).await.expect("list"), want);
    // The start holds what they did.
    let late = s
        .apply_folder_operation(
            &reader,
            "r4",
            &[place(&[x], Place::Primary), close(B, S, &[])],
        )
        .await
        .expect("move");
    let back = s
        .undo_folder_operation(&reader, late.operation, "r5")
        .await
        .expect("undo");
    assert_eq!(back.placements, [(x, Some(to(B)))]);
    assert_eq!(senders_of(&back.folders[1]), [S]);

    s.apply_folder_operation(&reader, "r6", &[add(A, M)])
        .await
        .expect("add");
    f.exec(&format!(
        "UPDATE folder_operations SET created_at = now() - interval '91 days';
         UPDATE folder_operations SET payload_enc = decode('01' || repeat('00', 80), 'hex') WHERE user_id = '{U_READER_A}'"
    ))
    .await;
    run(s, "mine", &[add(A, S)]).await;
    f.exec("UPDATE folder_operations SET created_at = now() - interval '91 days'")
        .await;
    let sweep = s.sweep_folder_history(None, 10).await.expect("sweep");
    assert_eq!((sweep.swept, sweep.failed, sweep.next), (1, 1, None));
}

/// Rows 16 and 17, the limits, and one time for both filters.
#[tokio::test(flavor = "multi_thread")]
async fn messages_that_are_gone_are_skipped_without_a_reason() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    folders(s, &me(), [&[S], &[], &[]]).await;
    let [x, y, _] = MSG_A.map(message);
    let (dead, foreign, ended) = (message(MSG_A_DELETED), message(MSG_B), mail(1));
    // A message of the owner's second mailbox, whose grant ends.
    f.exec(&format!(
        "INSERT INTO threads (id, organization_id, mailbox_account_id, last_activity_at, confidence)
         VALUES ('{ended}', '{ORG_A}', '{ACCT_A2}', now(), 'high');
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES ('{ended}', '{ORG_A}', '{ACCT_A2}', 'jmap:E', '{ended}', now(), 1);"
    ))
    .await;
    let early = run(s, "early", &[place(&[ended], to(A))]).await;
    assert_eq!((early.placements.len(), early.skipped.len()), (1, 0));
    f.exec(&format!(
        "UPDATE mailbox_grants SET revoked_at = now() WHERE mailbox_account_id = '{ACCT_A2}'"
    ))
    .await;
    let five = [place(&[x, dead, y, foreign, ended], to(B))];
    let done = run(s, "five", &five).await;
    assert_eq!(done.placements, [(x, Some(to(B))), (y, Some(to(B)))]);
    let mut want = vec![dead, foreign, ended];
    want.sort();
    assert_eq!(done.skipped, want);
    assert_eq!(placed(&f, ended).await, Some(to(A)), "left alone");
    assert_eq!(
        run(s, "five", &five).await,
        done,
        "a repeat answers the same"
    );
    let history = s
        .list_folder_operations(&me(), id(A), None)
        .await
        .expect("history");
    assert_eq!(
        history.operations[0].message_count, 0,
        "not readable, not counted"
    );

    // Row 17.
    let gone = run(s, "gone", &permanent(&[dead], A, B, S)).await;
    assert_eq!((gone.skipped, gone.placements), (vec![dead], vec![]));
    assert_eq!(
        (senders(s, A).await, senders(s, B).await),
        (vec![], vec![S.to_owned()])
    );
    let operations = f.count("SELECT count(*) FROM folder_operations").await;
    for (key, m) in [
        ("n1", dead),
        ("n2", foreign),
        ("n3", ended),
        ("n4", mail(9)),
    ] {
        assert_eq!(
            s.apply_folder_operation(&me(), key, &[place(&[m], to(B))])
                .await,
            Err(ServiceError::NothingThere("messages_not_found"))
        );
        assert_eq!(
            s.apply_folder_operation(&me(), key, &[place(&[m], to(8)), add(B, S)])
                .await,
            Err(ServiceError::NothingThere("folder_not_found"))
        );
    }
    assert_eq!(
        f.count("SELECT count(*) FROM folder_operations").await,
        operations
    );

    // T: a moment in the future is the server's, the same for both filters; one in the past stays.
    let far = Timestamp(4_102_444_800_000);
    let split = |t: Timestamp| {
        [
            Change::Add {
                folder: id(C),
                sender: who(M),
                after: Some(t),
            },
            Change::Close {
                folder: id(B),
                sender: who(S),
                at: Some(t),
                release: vec![],
            },
        ]
    };
    let started = service::streams::rfc3339_ms(
        i64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_secs(),
        )
        .expect("time")
            * 1000,
    );
    run(s, "future", &split(far)).await;
    let read = async |n: u32| -> Value {
        let d: Value = serde_json::from_str(&view(s, n).await.definition).expect("definition");
        d["senders"][0].clone()
    };
    let (after, before) = (
        read(C).await["after"].clone(),
        read(B).await["before"].clone(),
    );
    assert_eq!(after, before);
    let now = after.as_str().expect("time");
    assert!(now[..19] >= started[..19] && now < "2099", "{now}");

    // Limits and shapes.
    let many: Vec<_> = (0..1_001).map(mail).collect();
    for (key, changes, want) in [
        (
            "l1",
            vec![place(&many, to(B))],
            ServiceError::InvalidFolder("too_many_messages"),
        ),
        (
            "l2",
            vec![place(&many[..600], to(B)), close(A, S, &many[..401])],
            ServiceError::InvalidFolder("too_many_messages"),
        ),
        (
            "l3",
            vec![add(B, S); 101],
            ServiceError::InvalidFolder("too_many_changes"),
        ),
        ("l4", vec![], ServiceError::BadRequest("changes is empty")),
        (
            "l5",
            vec![place(&[], to(B))],
            ServiceError::BadRequest("place names no message"),
        ),
        (
            "l6",
            vec![Change::Delete {
                folder: id(A),
                pinned: false,
            }],
            ServiceError::BadRequest("this change has its own endpoint"),
        ),
    ] {
        assert_eq!(
            s.apply_folder_operation(&me(), key, &changes).await,
            Err(want),
            "{key}"
        );
    }
    assert_eq!(
        run(s, "twice", &[place(&[x, x], Place::Primary)])
            .await
            .placements,
        [(x, Some(Place::Primary))]
    );
}

/// Row 19: a pin inside an operation never refuses it, and its undo takes only a pin it set.
#[tokio::test(flavor = "multi_thread")]
async fn a_pin_that_finds_no_place_leaves_the_move_alone() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let x = message(MSG_A[0]);
    folders(s, &me(), [&[S], &[], &[]]).await;
    for n in 11..=18 {
        let new = NewFolder {
            folder: id(n),
            name: format!("K{n}"),
            icon: None,
            color: None,
            definition: None,
            pinned: true,
        };
        s.create_user_folder(&me(), &format!("c{n}"), &new)
            .await
            .expect("create");
    }
    let pins = async || {
        let list = s.list_user_folders(&me()).await.expect("list");
        let mut pins: Vec<_> = list
            .iter()
            .filter_map(|v| v.pin_position.map(|p| (p, v.folder)))
            .collect();
        pins.sort();
        pins.into_iter().map(|(_, f)| f).collect::<Vec<_>>()
    };
    let eight = pins().await;
    let mut change = permanent(&[x], A, B, S);
    change.push(Change::Pin { folder: id(B) });
    let done = run(s, "move", &change).await;
    assert_eq!(
        (&done.not_pinned, senders(s, B).await),
        (&vec![id(B)], vec![S.to_owned()])
    );
    assert_eq!(pins().await, eight);
    undo(s, "undo", done.operation).await;
    assert_eq!(pins().await, eight);

    // With a free place: the undo takes the pin along, unless the button set it since.
    s.update_user_folder(&me(), id(18), "off", &pin(false))
        .await
        .expect("unpin");
    let done = run(s, "move2", &change).await;
    assert_eq!(
        (done.not_pinned.len(), pins().await.last().copied()),
        (0, Some(id(B)))
    );
    undo(s, "undo2", done.operation).await;
    assert_eq!(pins().await, eight[..7]);
    let done = run(s, "move3", &change).await;
    s.update_user_folder(&me(), id(B), "on", &pin(true))
        .await
        .expect("the button");
    undo(s, "undo3", done.operation).await;
    assert_eq!(pins().await.last().copied(), Some(id(B)));
}

/// The history: 50 a page, newest first, only what names the folder, nothing lost between pages.
#[tokio::test(flavor = "multi_thread")]
async fn the_history_of_a_folder_comes_in_pages() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let x = message(MSG_A[0]);
    folders(s, &me(), [&[S], &[], &[]]).await;
    let mut want = Vec::new();
    for n in 0..120 {
        let into = if n % 5 == 4 { C } else { B };
        let done = run(s, &format!("o{n}"), &[place(&[x], to(into))]).await;
        if into == B {
            want.push(done.operation);
        }
    }
    want.reverse();
    let (mut seen, mut cursor, mut sizes) = (Vec::new(), None, Vec::new());
    loop {
        let page = s
            .list_folder_operations(&me(), id(B), cursor.as_deref())
            .await
            .expect("page");
        sizes.push(page.operations.len());
        seen.extend(page.operations.iter().map(|o| o.operation));
        cursor = page.next_cursor;
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(sizes, [50, 47], "96 moves and the creation");
    assert_eq!(seen[..96], want);
    let page = s
        .list_folder_operations(&me(), id(B), None)
        .await
        .expect("page");
    let first = &page.operations[0];
    assert_eq!((first.kind, first.message_count), (OperationKind::Move, 1));
    // The messages are a number, never a list of IDs.
    assert!(!first.changes.contains(&x.to_string()) && first.changes.contains(&id(B).to_string()));
    for bad in ["x", "aDF8LTE"] {
        assert_eq!(
            s.list_folder_operations(&me(), id(B), Some(bad))
                .await
                .err(),
            Some(ServiceError::BadRequest("malformed cursor"))
        );
    }
}

/// Everything at a provider or on its way there, and the decisions (I-05, I-07; E09).
async fn untouched(f: &ApiFixture) -> Vec<String> {
    let mut out = Vec::new();
    for table in [
        "messages",
        "message_locations",
        "folders",
        "jobs",
        "operation_dedupe",
        "scheduled_actions",
        "provider_drafts",
        "connection_leases",
        "sync_states",
        "priorities",
        "user_overrides",
        "classifications",
        "webhook_events",
    ] {
        out.extend(
            f.texts(&format!(
                "SELECT '{table} ' || coalesce(jsonb_agg(to_jsonb(t) ORDER BY to_jsonb(t)::text), '[]')::text FROM {table} t"
            ))
            .await,
        );
    }
    out
}

/// Row 14.
#[tokio::test(flavor = "multi_thread")]
async fn no_operation_reaches_a_provider_or_a_decision() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let [x, y, z] = MSG_A.map(message);
    let before = untouched(&f).await;
    folders(s, &me(), [&[S], &[], &[]]).await;
    let mut all = permanent(&[x, y], A, B, S);
    all.push(Change::Pin { folder: id(B) });
    let mut done = vec![run(s, "all", &all).await.operation];
    for (key, change) in [
        ("primary", place(&[z], Place::Primary)),
        (
            "pause",
            Change::Pause {
                folder: id(B),
                at: Timestamp(1_796_803_200_000),
            },
        ),
        ("resume", Change::Resume { folder: id(B) }),
        ("release", close(B, S, &[x])),
    ] {
        done.push(run(s, key, &[change]).await.operation);
    }
    done.push(
        s.delete_user_folder(&me(), id(B), "del")
            .await
            .expect("delete"),
    );
    for operation in done {
        undo(s, &format!("u{operation}"), operation).await;
    }
    s.list_folder_operations(&me(), id(B), None)
        .await
        .expect("history");
    f.exec("UPDATE folder_operations SET created_at = now() - interval '91 days'")
        .await;
    assert_eq!(
        s.sweep_folder_history(None, 10).await.expect("sweep").swept,
        1
    );
    assert_eq!(untouched(&f).await, before);
}

/// Passes the database protocol on and breaks the connection after `left` more statements reached the server.
async fn breaking_proxy(host: String, port: u16, left: Arc<AtomicI64>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("proxy");
    let at = listener.local_addr().expect("address").port();
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            let server = TcpStream::connect((host.as_str(), port))
                .await
                .expect("server");
            // Small packets, or every statement waits for a delayed ACK.
            client.set_nodelay(true).expect("no delay");
            server.set_nodelay(true).expect("no delay");
            let left = left.clone();
            tokio::spawn(async move {
                let (mut from, mut back) = client.into_split();
                let (mut answers, mut into) = server.into_split();
                let answers = tokio::spawn(async move {
                    let _ = tokio::io::copy(&mut answers, &mut back).await;
                });
                let mut startup = true;
                loop {
                    let mut head = vec![0u8; if startup { 4 } else { 5 }];
                    if from.read_exact(&mut head).await.is_err() {
                        break;
                    }
                    let n = head.len();
                    let len =
                        u32::from_be_bytes(head[n - 4..].try_into().expect("length")) as usize;
                    let mut body = vec![0u8; len - 4];
                    if from.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    if startup {
                        // A request for TLS comes before the real start.
                        startup = body[..4] == 80_877_103u32.to_be_bytes();
                    }
                    let statement = n == 5 && matches!(head[0], b'S' | b'Q');
                    if statement && left.fetch_sub(1, Ordering::SeqCst) == 1 {
                        answers.abort();
                        head.extend_from_slice(&body);
                        let _ = into.write_all(&head).await;
                        break;
                    }
                    head.extend_from_slice(&body);
                    if into.write_all(&head).await.is_err() {
                        break;
                    }
                }
                answers.abort();
            });
        }
    });
    at
}

/// Row 2: the connection breaks after each statement in turn, the commit included.
#[tokio::test(flavor = "multi_thread")]
async fn a_permanent_move_is_whole_or_absent_when_the_connection_breaks() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let x = message(MSG_A[0]);
    folders(s, &me(), [&[S], &[], &[]]).await;
    run(s, "start", &[place(&[x], to(A))]).await;
    let options = f.app_pool().connect_options();
    let left = Arc::new(AtomicI64::new(i64::MAX));
    let port = breaking_proxy(
        options.get_host().to_owned(),
        options.get_port(),
        left.clone(),
    )
    .await;
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE towhom_app")
                    .execute(conn)
                    .await
                    .map(|_| ())
            })
        })
        .connect_with(options.as_ref().clone().host("127.0.0.1").port(port))
        .await
        .expect("pool");
    let weak = f.service_on(pool).await.expect("service");
    let state = async || {
        (
            placed(&f, x).await,
            senders(s, A).await,
            senders(s, B).await,
            f.count("SELECT count(*) FROM folder_operations WHERE undone_at IS NULL")
                .await,
        )
    };
    let before = state().await;
    let after = (Some(to(B)), vec![], vec![S.to_owned()], before.3 + 1);
    let (mut broken, mut lost_answers) = (0, 0);
    for n in 1..400 {
        let key = format!("move{n}");
        let change = permanent(&[x], A, B, S);
        left.store(n, Ordering::SeqCst);
        let answer = weak.apply_folder_operation(&me(), &key, &change).await;
        let cut = left.swap(i64::MAX, Ordering::SeqCst) <= 0;
        // The server has ended the broken transaction when the user's lock is free again.
        drop(
            f.exec_held(&format!(
                "SELECT pg_advisory_xact_lock(hashtextextended('towhom-folders:{ORG_A}:{U_OWNER_A}', 0))"
            ))
            .await,
        );
        let now = state().await;
        assert!(
            now == before || now == after,
            "after statement {n}: {now:?}"
        );
        if answer.is_err() {
            broken += 1;
            lost_answers += i32::from(now == after);
        } else {
            assert_eq!(now, after, "{n}");
        }
        let done = weak
            .apply_folder_operation(&me(), &key, &change)
            .await
            .unwrap_or_else(|e| panic!("retry {n}: {e:?}"));
        assert_eq!(state().await, after, "the retry after statement {n}");
        undo(s, &format!("undo{n}"), done.operation).await;
        assert_eq!(state().await, before);
        if !cut {
            assert!(
                broken > 15 && lost_answers == 1,
                "{broken} breaks, {lost_answers} after the commit"
            );
            return;
        }
    }
    panic!("the operation never ran to its end");
}

/// Row 15: recorded, no verdict (target 500 ms).
#[tokio::test(flavor = "multi_thread")]
async fn an_undo_over_a_thousand_operations() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    make_mail(&f, 1_000).await;
    folders(s, &me(), [&[S], &[], &[]]).await;
    let mut first = None;
    for n in 0..1_000u32 {
        let who = format!("k{n}@firma.example");
        let changes = if n % 2 == 0 {
            vec![
                place(&[mail(n)], to(B)),
                Change::Add {
                    folder: id(B),
                    sender: Sender::address(&who).expect("address"),
                    after: None,
                },
            ]
        } else {
            vec![close(
                B,
                &format!("k{}@firma.example", n - 1),
                &[mail(n - 1)],
            )]
        };
        let done = run(s, &format!("o{n}"), &changes).await;
        first.get_or_insert(done.operation);
    }
    let started = Instant::now();
    undo(s, "undo", first.expect("operation")).await;
    eprintln!(
        "undo of the first of 1,000 operations: {:?}",
        started.elapsed()
    );
}

/// Rows 11 and 11b: the placement belongs to the message row, so it goes where the row goes.
#[tokio::test(flavor = "multi_thread")]
async fn a_placement_stays_as_long_as_the_row_of_its_message() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    folders(s, &me(), [&[], &[], &[]]).await;
    let (organization, account): (OrganizationId, MailboxAccountId) =
        (ORG_A.parse().expect("id"), ACCT_A2.parse().expect("id"));
    let folder = |n: u32| -> FolderId {
        format!("01900000-0000-7000-8000-00000002f00{n}")
            .parse()
            .expect("folder")
    };
    let (inbox, trash) = (folder(1), folder(2));
    f.exec(&format!(
        "UPDATE mailbox_accounts SET protocol = 'imap' WHERE id = '{ACCT_A2}';
         INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role) VALUES
            ('{inbox}', '{ORG_A}', '{ACCT_A2}', 'INBOX', 'Inbox', 'inbox'),
            ('{trash}', '{ORG_A}', '{ACCT_A2}', 'Trash', 'Trash', 'trash');"
    ))
    .await;
    let leases: Vec<(String, i64)> = sqlx::query_as(
        "SELECT mailbox_account_id::text, lease_epoch FROM towhom_conn_lease_claim('w1', 10, 60, now())",
    )
    .fetch_all(f.app_pool())
    .await
    .expect("leases");
    let epoch = leases.iter().find(|(a, _)| a == ACCT_A2).expect("lease").1;
    let lease = SyncLease {
        organization,
        account,
        owner: "w1".to_owned(),
        epoch,
    };
    let store = PgSyncStore::new(f.app_pool().clone(), field_keys(ORG_A), lease);
    let at = AccountRef::new(organization, account);
    let message = |folder: FolderId, validity: u32, uid: u32, gmail: Option<u64>| RemoteMessage {
        key: ProviderKey::Imap(ImapKey {
            account,
            folder,
            uidvalidity: NonZeroU32::new(validity).expect("validity"),
            uid: NonZeroU32::new(uid).expect("uid"),
            gm_msgid: gmail,
        }),
        thread: None,
        locations: vec![folder],
        flags: MessageFlags::default(),
        received_at: Timestamp(1_796_803_200_000),
        size: 100,
        headers: ThreadHeaders::default(),
    };
    let point = |generation: u64, cursor: &str| Checkpoint {
        generation,
        stage: Stage::Replay {
            cursor: OpaqueCursor::new(cursor).expect("cursor"),
        },
    };
    // 1, 2: plain IMAP; 3: Gmail.
    let mail = [
        message(inbox, 7, 1, None),
        message(inbox, 7, 2, None),
        message(inbox, 7, 3, Some(1_278_455_344_230_334_865)),
    ];
    store
        .commit_snapshot_page(&at, None, &mail, &[], &point(1, "c1"), true)
        .await
        .expect("snapshot");
    let live = async |m: &RemoteMessage| -> MessageId {
        let rows = f
            .texts(&format!(
                "SELECT id::text FROM messages WHERE deleted_at IS NULL AND provider_key = '{}'",
                provider_sync::key::key_text(&m.key)
            ))
            .await;
        rows.first().expect("a live row").parse().expect("id")
    };
    let ids = [
        live(&mail[0]).await,
        live(&mail[1]).await,
        live(&mail[2]).await,
    ];
    assert_eq!(
        run(s, "put", &[place(&ids, to(B))]).await.placements.len(),
        3
    );

    // A move of ToWhom whose new key the server named: the same row.
    let moved = message(trash, 7, 11, None);
    let mut tx = tenancy::scoped(f.app_pool(), organization, None)
        .await
        .expect("scope");
    store
        .rekey_moved(
            &mut tx,
            &[(mail[0].key.clone(), moved.key.clone())],
            None,
            None,
            None,
        )
        .await
        .expect("move");
    tx.commit().await.expect("commit");
    assert_eq!(
        (live(&moved).await, placed(&f, ids[0]).await),
        (ids[0], Some(to(B)))
    );

    // Another program moves both others to Trash and back, as does a move of ToWhom without COPYUID: on plain IMAP a
    // new row without a placement, on Gmail the same row.
    use provider_core::RemoteChange::{Upsert, Vanished};
    let (gone, back) = (message(trash, 7, 12, None), message(inbox, 7, 4, None));
    let gmail = message(trash, 7, 13, Some(1_278_455_344_230_334_865));
    let gmail_back = message(inbox, 7, 5, Some(1_278_455_344_230_334_865));
    let away = [
        Vanished(mail[1].key.clone()),
        Upsert(gone.clone()),
        Vanished(mail[2].key.clone()),
        Upsert(gmail.clone()),
    ];
    store
        .commit_changes(&at, Some(&point(1, "c1")), &away, &[], &point(1, "c2"))
        .await
        .expect("to Trash");
    assert_eq!(
        (live(&gmail).await, placed(&f, ids[2]).await),
        (ids[2], Some(to(B)))
    );
    let home = [
        Vanished(gone.key.clone()),
        Upsert(back.clone()),
        Vanished(gmail.key.clone()),
        Upsert(gmail_back.clone()),
    ];
    store
        .commit_changes(&at, Some(&point(1, "c2")), &home, &[], &point(1, "c3"))
        .await
        .expect("and back");
    let new = live(&back).await;
    assert_ne!(new, ids[1]);
    assert_eq!(placed(&f, new).await, None, "the filters decide");
    assert_eq!(
        (live(&gmail_back).await, placed(&f, ids[2]).await),
        (ids[2], Some(to(B)))
    );

    // A new UIDVALIDITY: every key is new and the snapshot makes new rows, so the placements stay behind with the old
    // ones and the filters decide.
    let again = [
        message(inbox, 8, 1, None),
        message(inbox, 8, 2, Some(1_278_455_344_230_334_865)),
    ];
    store
        .commit_snapshot_page(
            &at,
            Some(&point(1, "c3")),
            &again,
            &[],
            &point(2, "c4"),
            true,
        )
        .await
        .expect("snapshot");
    for m in &again {
        let new = live(m).await;
        assert!(!ids.contains(&new));
        assert_eq!(placed(&f, new).await, None);
    }
}
