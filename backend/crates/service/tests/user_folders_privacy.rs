// SPDX-License-Identifier: AGPL-3.0-only
//! P25.03 acceptance, rows 11 and 12 (ADR-0037; I-06, I-09, I-15; docs/security/privacy-compliance.md): what the user
//! writes into a folder is nowhere in plain text, the account export holds it, and it goes with the user.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::id::{UserFolderId, Uuid};
use domain::log;
use serde_json::{Value, json};
use service::harness::*;
use service::user_folders::{FolderUpdate, NewFolder};
use service::{Caller, Service, ServiceError};

const NAME: &str = "Kanarya Faturaları";
const RENAMED: &str = "Kanarya Makbuzları";
const ADDRESS: &str = "kanarya.7f3a9@firma.example";
const DOMAIN: &str = "kanarya-7f3a9.example";
const WORD: &str = "kanaryakelimesi7f3a9";
const CANARIES: &[&str] = &[NAME, RENAMED, ADDRESS, DOMAIN, WORD];
const TABLES: [&str; 4] = [
    "user_folders",
    "folder_placements",
    "folder_operations",
    "folder_requests",
];

fn caller(user: &str, organization: &str) -> Caller {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock");
    Caller {
        user: user.parse().expect("user"),
        organization: Some(organization.parse().expect("organization")),
        authenticated_at_s: Some(now.as_secs() as i64),
    }
}

fn id(n: u32) -> UserFolderId {
    UserFolderId::from_uuid(Uuid::v7(1_798_535_000_000, u128::from(n)))
}

fn filter() -> String {
    json!({"version":1,
        "senders":[{"kind":"address","value":ADDRESS},{"kind":"domain","value":DOMAIN}],
        "cards":[{"id":"0193d3c2-7a10-7000-8000-00000000c001","rows":[{"field":"subject","any":[WORD]}]}],
        "except":{"senders":[],"rows":[]}})
    .to_string()
}

/// Two folders of `caller`, one of them deleted again, with every kind of write and one refused one.
async fn use_folders(s: &Service, c: &Caller) {
    let new = |n, name: &str, definition| NewFolder {
        folder: id(n),
        name: name.to_owned(),
        icon: None,
        color: None,
        definition,
        pinned: true,
    };
    let made = s
        .create_user_folder(c, "c1", &new(1, NAME, Some(filter())))
        .await
        .expect("create");
    s.create_user_folder(c, "c2", &new(2, "Eski", Some(filter())))
        .await
        .expect("second");
    let renamed = FolderUpdate {
        name: Some(RENAMED.to_owned()),
        ..FolderUpdate::default()
    };
    let now = s
        .update_user_folder(c, id(1), "u1", &renamed)
        .await
        .expect("rename");
    let mut other: Value = serde_json::from_str(&made.definition).expect("definition");
    other["senders"].as_array_mut().expect("senders").pop();
    s.save_user_folder_filter(c, id(1), "f1", now.revision, &other.to_string())
        .await
        .expect("save");
    s.delete_user_folder(c, id(2), "d1").await.expect("delete");
    let twice = format!(r#"{{"version":1,"{ADDRESS}":1}}"#);
    assert_eq!(
        s.create_user_folder(c, "c3", &new(3, WORD, Some(twice)))
            .await,
        Err(ServiceError::InvalidFolder("unknown_key"))
    );
}

async fn rows(f: &ApiFixture, filter: &str) -> Vec<i64> {
    let mut out = Vec::new();
    for t in TABLES {
        out.push(
            f.count(&format!("SELECT count(*) FROM {t} WHERE {filter}"))
                .await,
        );
    }
    out
}

// Current-thread runtime: the log capture is thread-local.
#[tokio::test]
async fn what_the_user_wrote_is_encrypted_exported_and_erased() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let (owner, reader) = (caller(U_OWNER_A, ORG_A), caller(U_READER_A, ORG_A));
    let (b, personal) = (caller(U_OWNER_B, ORG_B), caller(U_PERSONAL, ORG_P));
    log::start_capture();
    for c in [&owner, &reader, &b, &personal] {
        use_folders(s, c).await;
    }
    let place = |org: &str, user: &str, account: &str, message: &str, to: &str| {
        format!(
            "INSERT INTO folder_placements (id, organization_id, user_id, mailbox_account_id, message_id, place, folder_id)
             VALUES (uuidv7(), '{org}', '{user}', '{account}', '{message}', {to});"
        )
    };
    let folder = format!("'folder', '{}'", id(1));
    f.exec(&format!(
        "{}{}{}{}{}",
        place(ORG_A, U_OWNER_A, ACCT_A, MSG_A[0], &folder),
        place(ORG_A, U_OWNER_A, ACCT_A, MSG_A[1], "'primary', NULL"),
        place(ORG_A, U_OWNER_A, ACCT_A, MSG_A_DELETED, &folder),
        place(ORG_A, U_READER_A, ACCT_A, MSG_A[0], &folder),
        place(ORG_B, U_OWNER_B, ACCT_B, MSG_B, &folder),
    ))
    .await;

    // Row 12, the export: names, filters and history in plain text, placements of live messages as IDs.
    let export = s
        .export_account(&owner, "e1", None)
        .await
        .expect("export")
        .folders;
    let lines = log::finish_capture();
    let [live, deleted] = export.folders.as_slice() else {
        panic!("{export:?}");
    };
    assert_eq!(
        (live.view.folder, live.view.name.as_str()),
        (id(1), RENAMED)
    );
    assert!(live.view.definition.contains(ADDRESS) && live.view.definition.contains(WORD));
    assert_eq!(
        (deleted.view.folder, deleted.view.name.as_str()),
        (id(2), "Eski")
    );
    assert!(live.deleted_at_ms.is_none() && deleted.deleted_at_ms.is_some());
    assert_eq!(
        export.placements,
        [
            (MSG_A[0].parse().unwrap(), Some(id(1))),
            (MSG_A[1].parse().unwrap(), None)
        ]
    );
    let history: Vec<Value> = export
        .operations
        .iter()
        .map(|o| serde_json::from_str(&o.changes).expect("changes"))
        .collect();
    let kinds: Vec<Vec<&String>> = history
        .iter()
        .map(|o| {
            let changes = o["changes"].as_array().expect("changes").iter();
            changes
                .flat_map(|c| c.as_object().expect("change").keys())
                .collect()
        })
        .collect();
    assert_eq!(
        kinds,
        [
            vec!["create", "pin"],
            vec!["create", "pin"],
            vec!["edit"],
            vec!["delete"]
        ]
    );
    assert_eq!(
        history[2]["changes"][0]["edit"]["removed"][0]["sender"]["value"],
        DOMAIN
    );

    // Row 11: neither in the database nor in a log line; and the scan finds a planted one.
    assert_eq!(f.canary_hits(CANARIES).await, Vec::<String>::new());
    assert_eq!(log::scan_all(&lines, CANARIES), vec![], "{lines:#?}");
    f.exec(&format!(
        "UPDATE organizations SET name = '{NAME}' WHERE id = '{ORG_B}'"
    ))
    .await;
    assert_eq!(f.canary_hits(CANARIES).await.len(), 1);

    // Row 12: a member goes, only the member's rows go with them.
    assert_eq!(rows(&f, "true").await, [8, 5, 16, 4]);
    s.request_account_deletion(&reader, "del-1", None)
        .await
        .expect("request");
    let run = s.run_account_deletions(10).await.expect("erase");
    assert_eq!((run.completed, run.memberships_removed), (1, 2), "{run:?}");
    assert_eq!(rows(&f, &format!("user_id = '{U_READER_A}'")).await, [0; 4]);
    assert_eq!(rows(&f, "true").await, [6, 4, 12, 3]);
    // Whole organizations go: a team without another member and a personal one.
    for (n, c) in [&b, &personal].into_iter().enumerate() {
        s.request_account_deletion(c, &format!("del-o{n}"), None)
            .await
            .expect("request");
    }
    let run = s.run_account_deletions(10).await.expect("erase");
    assert_eq!(run.organizations_erased, 2, "{run:?}");
    assert_eq!(
        rows(&f, &format!("organization_id <> '{ORG_A}'")).await,
        [0; 4]
    );
    assert_eq!(
        rows(&f, "true").await,
        [2, 3, 4, 1],
        "the owner of A keeps theirs"
    );
}

/// A deployment without field keys stores no folder and still exports.
#[tokio::test]
async fn an_export_without_folders_is_empty() {
    let f = ApiFixture::start().await.expect("fixture");
    let bare = Service::new(f.app_pool().clone(), keyring(), Default::default());
    assert!(!bare.offers_folders() && f.service.offers_folders());
    let me = caller(U_OWNER_A, ORG_A);
    let export = bare.export_account(&me, "e1", None).await.expect("export");
    assert_eq!(export.folders, Default::default());
    assert_eq!(
        bare.list_user_folders(&me).await,
        Err(ServiceError::Unavailable)
    );
    // Somebody without any mailbox grant exports too.
    let nobody = caller(U_NOGRANT_A, ORG_A);
    let export = f
        .service
        .export_account(&nobody, "e2", None)
        .await
        .expect("export");
    assert_eq!(export.folders, Default::default());
}

const M_READER_A: &str = "01900000-0000-7000-8000-00000003a002";

/// Row 12, a member leaves a team because an admin removes them: their folders in that team go with the removal, so
/// an invitation on the same row brings nothing back. Other members and their folders in another team stay.
#[tokio::test]
async fn a_removed_member_takes_their_folders_along() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let (owner, reader) = (caller(U_OWNER_A, ORG_A), caller(U_READER_A, ORG_A));
    let elsewhere = caller(U_READER_A, ORG_B);
    for c in [&owner, &reader] {
        use_folders(s, c).await;
    }
    f.exec(&format!(
        "INSERT INTO folder_placements (id, organization_id, user_id, mailbox_account_id, message_id, place, folder_id)
         VALUES (uuidv7(), '{ORG_A}', '{U_READER_A}', '{ACCT_A}', '{}', 'folder', '{}');
         INSERT INTO folder_requests (id, organization_id, user_id, key_hash, request_digest)
         VALUES (uuidv7(), '{ORG_B}', '{U_READER_A}', sha256('k'), sha256('r'));",
        MSG_A[0],
        id(1)
    ))
    .await;
    let in_a = format!("organization_id = '{ORG_A}' AND user_id = '{U_READER_A}'");
    assert_eq!(rows(&f, &in_a).await, [2, 1, 4, 1]);

    let membership: Uuid = M_READER_A.parse().expect("membership");
    s.remove_membership(&owner, "rm-1", None, membership)
        .await
        .expect("remove");
    assert_eq!(rows(&f, &in_a).await, [0; 4]);
    assert_eq!(
        rows(&f, &format!("user_id = '{U_OWNER_A}'")).await,
        [2, 0, 4, 1]
    );
    assert_eq!(
        rows(&f, &format!("organization_id = '{ORG_B}'")).await,
        [0, 0, 0, 1]
    );

    f.exec(&format!(
        "UPDATE memberships SET status = 'active' WHERE id = '{M_READER_A}'"
    ))
    .await;
    for c in [&reader, &elsewhere] {
        let export = s.export_account(c, "e1", None).await.expect("export");
        assert_eq!(export.folders, Default::default());
    }
}

/// A write that was let in just before the removal and waits for it leaves no folder behind.
#[tokio::test(flavor = "multi_thread")]
async fn a_write_during_the_removal_leaves_no_folder() {
    let f = ApiFixture::start().await.expect("fixture");
    let removal = f
        .exec_held(&format!(
            "SELECT 1 FROM memberships WHERE id = '{M_READER_A}' FOR UPDATE;
             UPDATE memberships SET status = 'removed' WHERE id = '{M_READER_A}';"
        ))
        .await;
    let s = f.service.clone();
    let write = tokio::spawn(async move {
        let folder = NewFolder {
            folder: id(1),
            name: NAME.to_owned(),
            icon: None,
            color: None,
            definition: None,
            pinned: false,
        };
        s.create_user_folder(&caller(U_READER_A, ORG_A), "late", &folder)
            .await
    });
    // The write is past its authorization once it waits for the held row.
    let mut waits = 0;
    for _ in 0..200 {
        waits = f
            .count(
                "SELECT count(*) FROM pg_stat_activity
                  WHERE datname = current_database() AND wait_event_type = 'Lock'",
            )
            .await;
        if waits > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(waits, 1, "the write waits for the removal");
    removal.commit().await.expect("commit");
    let answer = write.await.expect("join");
    assert_eq!(rows(&f, "true").await, [0; 4]);
    assert_eq!(answer, Err(ServiceError::NotFound));
}
