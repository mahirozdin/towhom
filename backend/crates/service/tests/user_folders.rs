// SPDX-License-Identifier: AGPL-3.0-only
//! P25.03 acceptance, rows 1, 4–8, 10 and 14–17 (docs/development/folders/p25-folders-and-filters.md; ADR-0037): the
//! caller's folders over the shared service layer. Expected values come from the specification and
//! docs/product/folders.md. The HTTP rows (2, 3, 9) are in server-api/tests/user_folders.rs, privacy (11, 12) in
//! user_folders_privacy.rs.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use domain::folder::{FolderDefinition, FolderState, Operation, changes_from_json, replay};
use domain::id::{OperationId, OrganizationId, UserFolderId, UserId, Uuid};
use serde_json::{Value, json};
use service::harness::*;
use service::user_folders::{FolderUpdate, FolderView, NewFolder};
use service::{Caller, Service, ServiceError};
use sqlx::AssertSqlSafe;
use storage::field::FieldContext;

fn caller(user: &str) -> Caller {
    Caller {
        user: user.parse::<UserId>().expect("user"),
        organization: Some(ORG_A.parse::<OrganizationId>().expect("organization")),
        authenticated_at_s: None,
    }
}

/// The ID of the folder number `n`, as a client makes it.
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

fn filter(senders: &[&str]) -> String {
    let senders: Vec<_> = senders
        .iter()
        .map(|s| json!({"kind": "address", "value": s}))
        .collect();
    json!({"version":1,"senders":senders,"cards":[],"except":{"senders":[],"rows":[]}}).to_string()
}

fn senders(v: &FolderView) -> Vec<String> {
    let d: Value = serde_json::from_str(&v.definition).expect("definition");
    let list = d["senders"].as_array().expect("senders");
    list.iter()
        .map(|s| s["value"].as_str().expect("value").to_owned())
        .collect()
}

/// `(name, pin position)` in the order of the list.
async fn listed(s: &Service, user: &str) -> Vec<(String, Option<i64>)> {
    let list = s.list_user_folders(&caller(user)).await.expect("list");
    let places: Vec<_> = list.iter().map(|f| f.position).collect();
    assert_eq!(places, (1..=list.len() as i64).collect::<Vec<_>>());
    list.into_iter().map(|f| (f.name, f.pin_position)).collect()
}

fn names(list: &[(String, Option<i64>)]) -> Vec<&str> {
    list.iter().map(|(n, _)| n.as_str()).collect()
}

/// The pinned names in their order.
fn pins(list: &[(String, Option<i64>)]) -> Vec<&str> {
    let mut pins: Vec<_> = list
        .iter()
        .filter_map(|(n, p)| p.map(|p| (p, n.as_str())))
        .collect();
    pins.sort_unstable();
    let places: Vec<_> = pins.iter().map(|(p, _)| *p).collect();
    assert_eq!(places, (1..=pins.len() as i64).collect::<Vec<_>>());
    pins.into_iter().map(|(_, n)| n).collect()
}

fn invalid(code: &'static str) -> ServiceError {
    ServiceError::InvalidFolder(code)
}

fn conflict(code: &'static str) -> ServiceError {
    ServiceError::FolderConflict(code)
}

/// Everything that is at a provider or on its way there, and the decisions (I-05, I-07).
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
        "sync_states",
        "priorities",
        "user_overrides",
        "classifications",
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

/// The definition of every live folder of `user` made again from the start and the stored history.
async fn replayed(f: &ApiFixture, user: &str) -> Vec<(UserFolderId, FolderDefinition)> {
    let rows: Vec<(String, Vec<u8>)> = sqlx::query_as(
        "SELECT id::text, payload_enc FROM folder_operations WHERE user_id = $1::uuid ORDER BY seq",
    )
    .bind(user)
    .fetch_all(f.admin_pool())
    .await
    .expect("history");
    let keys = field_keys(ORG_A);
    let history: Vec<_> = rows
        .into_iter()
        .map(|(id, enc)| {
            let id: Uuid = id.parse().expect("id");
            let text = keys
                .decrypt(
                    &FieldContext::new("folder_operations.payload_enc", id),
                    &enc,
                )
                .expect("payload");
            Operation {
                id: OperationId::from_uuid(id),
                changes: changes_from_json(std::str::from_utf8(&text).unwrap()).expect("changes"),
            }
        })
        .collect();
    let state = replay(&FolderState::default(), &history);
    state
        .folders
        .into_iter()
        .map(|(id, f)| (id, f.definition))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn folders_are_kept_ordered_pinned_and_never_touch_mail() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let me = caller(U_OWNER_A);
    let before = untouched(&f).await;

    // Row 1: create, list, rename, recolor, reorder, save, delete; each once per key.
    let mut a = new(1, "  Faturalar ");
    a.icon = Some("receipt".to_owned());
    a.color = Some(3);
    a.definition = Some(filter(&["Ayse@Firma.example"]));
    let made = s.create_user_folder(&me, "c1", &a).await.expect("create");
    assert_eq!(
        (
            made.name.as_str(),
            made.icon.as_str(),
            made.color,
            made.position,
            made.revision
        ),
        ("Faturalar", "receipt", 3, 1, 1)
    );
    assert_eq!((made.pin_position, made.notify), (None, false));
    assert_eq!(senders(&made), ["ayse@firma.example"]);
    assert_eq!(
        s.create_user_folder(&me, "c1", &a).await.expect("again"),
        made
    );
    let other = NewFolder {
        name: "Başka".to_owned(),
        ..a.clone()
    };
    assert_eq!(
        s.create_user_folder(&me, "c1", &other).await,
        Err(ServiceError::Conflict)
    );
    s.create_user_folder(&me, "c2", &new(2, "Aile"))
        .await
        .expect("second");
    s.create_user_folder(&me, "c3", &new(3, "İş"))
        .await
        .expect("third");
    let change = FolderUpdate {
        name: Some("Makbuzlar".to_owned()),
        color: Some(0),
        icon: Some("folder".to_owned()),
        notify: Some(true),
        position: Some(2),
        ..FolderUpdate::default()
    };
    let changed = s
        .update_user_folder(&me, id(1), "u1", &change)
        .await
        .expect("update");
    assert_eq!(
        (
            changed.name.as_str(),
            changed.color,
            changed.icon.as_str(),
            changed.notify,
            changed.position
        ),
        ("Makbuzlar", 0, "folder", true, 2)
    );
    assert_eq!(
        s.update_user_folder(&me, id(1), "u1", &change)
            .await
            .expect("again"),
        changed
    );
    assert_eq!(
        s.update_user_folder(
            &me,
            id(1),
            "u1",
            &FolderUpdate {
                color: Some(1),
                ..change
            }
        )
        .await,
        Err(ServiceError::Conflict)
    );
    assert_eq!(
        names(&listed(s, U_OWNER_A).await),
        ["Aile", "Makbuzlar", "İş"]
    );
    // One key, two kinds of request.
    assert_eq!(
        s.delete_user_folder(&me, id(1), "u1").await,
        Err(ServiceError::Conflict)
    );
    let two = filter(&["ayse@firma.example", "mehmet@firma.example"]);
    let saved = s
        .save_user_folder_filter(&me, id(1), "f1", changed.revision, &two)
        .await
        .expect("save");
    assert_eq!(
        senders(&saved),
        ["ayse@firma.example", "mehmet@firma.example"]
    );
    assert_eq!(saved.revision, changed.revision + 1);
    // The key is looked up before the revision: a repeat after a lost answer is no conflict.
    assert_eq!(
        s.save_user_folder_filter(&me, id(1), "f1", changed.revision, &two)
            .await
            .expect("again"),
        saved
    );
    assert_eq!(
        s.save_user_folder_filter(&me, id(1), "f1", saved.revision, &filter(&[]))
            .await,
        Err(ServiceError::Conflict)
    );
    // The same filter again is no operation and no new revision.
    assert_eq!(
        s.save_user_folder_filter(&me, id(1), "f2", saved.revision, &two)
            .await
            .expect("same"),
        saved
    );
    assert_eq!(f.count("SELECT count(*) FROM folder_operations").await, 4);
    // The history makes the same filters as the rows hold.
    let list = s.list_user_folders(&me).await.expect("list");
    let mut stored: Vec<_> = list
        .iter()
        .map(|v| {
            (
                v.folder,
                FolderDefinition::parse_stored(&v.definition).unwrap(),
            )
        })
        .collect();
    stored.sort_by_key(|(id, _)| *id);
    assert_eq!(replayed(&f, U_OWNER_A).await, stored);

    // Delete: a placement goes with the folder, the message stays; the rest closes the gap.
    s.update_user_folder(&me, id(1), "u2", &pin(true))
        .await
        .expect("pin");
    s.update_user_folder(&me, id(2), "u3", &pin(true))
        .await
        .expect("pin");
    f.exec(&format!(
        "INSERT INTO folder_placements (id, organization_id, user_id, mailbox_account_id, message_id, place, folder_id)
         VALUES (uuidv7(), '{ORG_A}', '{U_OWNER_A}', '{ACCT_A}', '{}', 'folder', '{}')",
        MSG_A[0],
        id(1)
    ))
    .await;
    s.delete_user_folder(&me, id(1), "d1")
        .await
        .expect("delete");
    s.delete_user_folder(&me, id(1), "d1").await.expect("again");
    assert_eq!(
        s.delete_user_folder(&me, id(1), "d2").await,
        Err(ServiceError::NotFound)
    );
    let list = listed(s, U_OWNER_A).await;
    assert_eq!(
        (names(&list), pins(&list)),
        (vec!["Aile", "İş"], vec!["Aile"])
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM folder_placements WHERE place = 'none' AND folder_id IS NULL"
        )
        .await,
        1
    );
    assert_eq!(f.count("SELECT count(*) FROM folder_operations").await, 5);
    assert_eq!(replayed(&f, U_OWNER_A).await.len(), 2);
    let gone = s.save_user_folder_filter(&me, id(1), "f3", 1, &two).await;
    assert_eq!(gone, Err(ServiceError::NotFound));
    assert_eq!(
        s.update_user_folder(&me, id(1), "u4", &pin(true)).await,
        Err(ServiceError::NotFound)
    );

    // Row 14.
    assert_eq!(untouched(&f).await, before);
}

fn pin(pinned: bool) -> FolderUpdate {
    FolderUpdate {
        pinned: Some(pinned),
        ..FolderUpdate::default()
    }
}

/// Row 4, and the pins of create, unpin and move.
#[tokio::test(flavor = "multi_thread")]
async fn eight_folders_are_pinned_and_a_ninth_only_by_a_swap() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let me = caller(U_OWNER_A);
    for n in 1..=10 {
        let mut folder = new(n, &format!("K{n}"));
        folder.pinned = n <= 9;
        let made = s
            .create_user_folder(&me, &format!("c{n}"), &folder)
            .await
            .expect("create");
        // With all places taken it is made without a pin.
        assert_eq!(made.pin_position, (n <= 8).then_some(i64::from(n)), "K{n}");
    }
    let by_operation = "SELECT count(*) FROM user_folders WHERE pinned_by IS NOT NULL";
    assert_eq!(f.count(by_operation).await, 8);
    let ninth = s.update_user_folder(&me, id(9), "u1", &pin(true)).await;
    assert_eq!(ninth, Err(invalid("too_many_pins")));
    let swap = FolderUpdate {
        replaces: Some(id(3)),
        ..pin(true)
    };
    let swapped = s
        .update_user_folder(&me, id(9), "u2", &swap)
        .await
        .expect("swap");
    assert_eq!(swapped.pin_position, Some(3));
    let list = listed(s, U_OWNER_A).await;
    assert_eq!(
        pins(&list),
        ["K1", "K2", "K9", "K4", "K5", "K6", "K7", "K8"]
    );
    assert_eq!(
        names(&list)[8..],
        ["K9", "K10"],
        "a pin does not move the list"
    );
    // The place of a folder that lost its pin meanwhile, with all places taken: nobody gives one.
    let late = FolderUpdate {
        replaces: Some(id(3)),
        ..pin(true)
    };
    assert_eq!(
        s.update_user_folder(&me, id(10), "u3", &late).await,
        Err(invalid("too_many_pins"))
    );
    let unknown = FolderUpdate {
        replaces: Some(id(99)),
        ..pin(true)
    };
    assert_eq!(
        s.update_user_folder(&me, id(10), "u4", &unknown).await,
        Err(ServiceError::NotFound)
    );
    // Pinned already: the other keeps its pin.
    s.update_user_folder(
        &me,
        id(9),
        "u5",
        &FolderUpdate {
            replaces: Some(id(1)),
            ..pin(true)
        },
    )
    .await
    .expect("pinned already");
    let first = FolderUpdate {
        pin_position: Some(1),
        ..FolderUpdate::default()
    };
    s.update_user_folder(&me, id(9), "u6", &first)
        .await
        .expect("move the pin");
    s.update_user_folder(&me, id(2), "u7", &pin(false))
        .await
        .expect("unpin");
    let list = listed(s, U_OWNER_A).await;
    assert_eq!(pins(&list), ["K9", "K1", "K4", "K5", "K6", "K7", "K8"]);
    let last = FolderUpdate {
        pin_position: Some(8),
        ..FolderUpdate::default()
    };
    s.update_user_folder(&me, id(9), "u8", &last)
        .await
        .expect("to the end");
    assert_eq!(pins(&listed(s, U_OWNER_A).await).last(), Some(&"K9"));
    assert_eq!(
        s.update_user_folder(&me, id(2), "u9", &first).await,
        Err(invalid("not_pinned"))
    );
    // The pin button takes the pin over from the operation; the pins it did not touch keep theirs.
    s.update_user_folder(&me, id(1), "u10", &pin(true))
        .await
        .expect("the button");
    assert_eq!(f.count(by_operation).await, 5, "K4 to K8");
    for (n, bad) in [
        FolderUpdate {
            position: Some(0),
            ..FolderUpdate::default()
        },
        FolderUpdate {
            color: Some(7),
            ..FolderUpdate::default()
        },
        FolderUpdate {
            icon: Some("<svg>".to_owned()),
            ..FolderUpdate::default()
        },
        FolderUpdate {
            pin_position: Some(1),
            ..pin(false)
        },
        FolderUpdate {
            replaces: Some(id(1)),
            ..FolderUpdate::default()
        },
    ]
    .iter()
    .enumerate()
    {
        let r = s
            .update_user_folder(&me, id(1), &format!("bad{n}"), bad)
            .await;
        assert!(matches!(r, Err(ServiceError::BadRequest(_))), "{n}: {r:?}");
    }
}

/// P26.19: an undone deletion brings the pin back at the end, and the setting that the client sends after it gives the
/// place from before; a number over the end is the end. Without a free place the setting is refused.
#[tokio::test(flavor = "multi_thread")]
async fn an_undone_deletion_gets_the_place_of_its_pin_from_the_setting_after_it() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let me = caller(U_OWNER_A);
    for n in 1..=9 {
        let mut folder = new(n, &format!("K{n}"));
        folder.pinned = n <= 4;
        s.create_user_folder(&me, &format!("c{n}"), &folder)
            .await
            .expect("create");
    }
    let place = |at| FolderUpdate {
        pin_position: Some(at),
        ..FolderUpdate::default()
    };
    let deleted = s
        .delete_user_folder(&me, id(2), "d1")
        .await
        .expect("delete");
    s.undo_folder_operation(&me, deleted, "z1")
        .await
        .expect("undo");
    assert_eq!(pins(&listed(s, U_OWNER_A).await), ["K1", "K3", "K4", "K2"]);
    s.update_user_folder(&me, id(2), "p1", &place(2))
        .await
        .expect("its place");
    assert_eq!(pins(&listed(s, U_OWNER_A).await), ["K1", "K2", "K3", "K4"]);

    let deleted = s
        .delete_user_folder(&me, id(4), "d2")
        .await
        .expect("delete");
    for n in [1, 2] {
        s.update_user_folder(&me, id(n), &format!("off{n}"), &pin(false))
            .await
            .expect("unpin");
    }
    s.undo_folder_operation(&me, deleted, "z2")
        .await
        .expect("undo");
    s.update_user_folder(&me, id(4), "p2", &place(4))
        .await
        .expect("at most the end");
    assert_eq!(pins(&listed(s, U_OWNER_A).await), ["K3", "K4"]);

    let deleted = s
        .delete_user_folder(&me, id(3), "d3")
        .await
        .expect("delete");
    for n in [1, 2, 5, 6, 7, 8, 9] {
        s.update_user_folder(&me, id(n), &format!("on{n}"), &pin(true))
            .await
            .expect("pin");
    }
    let back = s
        .undo_folder_operation(&me, deleted, "z3")
        .await
        .expect("undo");
    let own = back.folders.iter().find(|v| v.folder == id(3));
    assert_eq!(own.expect("it is back").pin_position, None);
    assert_eq!(
        s.update_user_folder(&me, id(3), "p3", &place(1)).await,
        Err(invalid("not_pinned"))
    );
}

/// Rows 5 and 6: two devices at the same moment.
#[tokio::test(flavor = "multi_thread")]
async fn two_devices_at_once_keep_eight_pins_and_one_name() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let me = caller(U_OWNER_A);
    for n in 1..=9 {
        let mut folder = new(n, &format!("K{n}"));
        folder.pinned = n <= 7;
        s.create_user_folder(&me, &format!("c{n}"), &folder)
            .await
            .expect("create");
    }
    for round in 0..50 {
        let (k8, k9) = (format!("a{round}"), format!("b{round}"));
        let on = pin(true);
        let (a, b) = tokio::join!(
            s.update_user_folder(&me, id(8), &k8, &on),
            s.update_user_folder(&me, id(9), &k9, &on)
        );
        let (won, lost, folder) = if a.is_ok() {
            (a, b, id(8))
        } else {
            (b, a, id(9))
        };
        assert_eq!(
            won.expect("one succeeds").pin_position,
            Some(8),
            "round {round}"
        );
        assert_eq!(lost, Err(invalid("too_many_pins")), "round {round}");
        assert_eq!(pins(&listed(s, U_OWNER_A).await).len(), 8);
        s.update_user_folder(&me, folder, &format!("off{round}"), &pin(false))
            .await
            .expect("off");
    }
    for round in 0..20 {
        let (x, y) = (
            new(100 + round, "Faturalar"),
            new(200 + round, " FATURALAR "),
        );
        let (kx, ky) = (format!("x{round}"), format!("y{round}"));
        let (a, b) = tokio::join!(
            s.create_user_folder(&me, &kx, &x),
            s.create_user_folder(&me, &ky, &y)
        );
        let (won, lost) = if a.is_ok() { (a, b) } else { (b, a) };
        assert_eq!(lost, Err(invalid("name_in_use")), "round {round}");
        let won = won.expect("one succeeds").folder;
        s.delete_user_folder(&me, won, &format!("del{round}"))
            .await
            .expect("delete");
    }
    // The same request twice at once is one folder and one operation.
    let once = new(300, "Tek");
    let (a, b) = tokio::join!(
        s.create_user_folder(&me, "once", &once),
        s.create_user_folder(&me, "once", &once)
    );
    assert_eq!(a.expect("one"), b.expect("other"));
}

/// Rows 7, 8 and 16.
#[tokio::test(flavor = "multi_thread")]
async fn a_stale_save_an_ended_grant_and_a_late_repeat_change_nothing() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let me = caller(U_OWNER_A);
    let account = |a: &str| {
        json!({"version":1,"senders":[],"cards":[{"id":"0193d3c2-7a10-7000-8000-00000000c001","rows":[
            {"field":"account","any":[a]},{"field":"has_attachment","is":true}]}],
            "except":{"senders":[],"rows":[]}})
        .to_string()
    };
    let mut folder = new(1, "Faturalar");
    folder.definition = Some(filter(&["ayse@firma.example"]));
    let v1 = s
        .create_user_folder(&me, "c1", &folder)
        .await
        .expect("create")
        .revision;
    let save = |key: &'static str, revision, text: String| async move {
        s.save_user_folder_filter(&caller(U_OWNER_A), id(1), key, revision, &text)
            .await
    };
    let rename = |name: &str| FolderUpdate {
        name: Some(name.to_owned()),
        ..FolderUpdate::default()
    };
    // Another device saved, then only renamed.
    let v2 = save("f1", v1, filter(&["mehmet@firma.example"]))
        .await
        .expect("save");
    assert_eq!(
        save("f2", v1, filter(&[])).await,
        Err(conflict("stale_revision"))
    );
    s.update_user_folder(&me, id(1), "u1", &rename("Makbuzlar"))
        .await
        .expect("rename");
    assert_eq!(
        save("f3", v2.revision, filter(&[])).await,
        Err(conflict("stale_revision"))
    );
    let now = s.list_user_folders(&me).await.expect("list").remove(0);
    assert_eq!(senders(&now), ["mehmet@firma.example"]);
    // A change of another folder is no change of this one.
    s.create_user_folder(&me, "c2", &new(2, "Aile"))
        .await
        .expect("second");
    s.update_user_folder(&me, id(2), "u2", &pin(true))
        .await
        .expect("pin");
    let with_account = save("f4", now.revision, account(ACCT_A2))
        .await
        .expect("save");

    // Row 8: the grant ends. The folder is readable, a new save that names the account is refused like an unknown one.
    f.exec(&format!(
        "UPDATE mailbox_grants SET revoked_at = now() WHERE mailbox_account_id = '{ACCT_A2}'"
    ))
    .await;
    let list = s.list_user_folders(&me).await.expect("still readable");
    assert_eq!(list[0].definition, with_account.definition);
    let refused = Err(invalid("account_not_granted"));
    let mut other: Value = serde_json::from_str(&account(ACCT_A2)).unwrap();
    other["senders"] = json!([{"kind":"address","value":"ayse@firma.example"}]);
    assert_eq!(
        save("f5", with_account.revision, other.to_string()).await,
        refused
    );
    assert_eq!(
        save("f6", with_account.revision, account(ACCT_UNKNOWN)).await,
        refused
    );
    assert_eq!(
        save("f7", with_account.revision, account(ACCT_B)).await,
        refused
    );
    save("f8", with_account.revision, filter(&["ayse@firma.example"]))
        .await
        .expect("without it");

    // Row 16: the answer of "A" is lost, another device writes "B", the first one asks again.
    s.update_user_folder(&me, id(1), "k1", &rename("A"))
        .await
        .expect("A");
    s.update_user_folder(&me, id(1), "k2", &rename("B"))
        .await
        .expect("B");
    let again = s
        .update_user_folder(&me, id(1), "k1", &rename("A"))
        .await
        .expect("again");
    assert_eq!(again.name, "B");
    assert_eq!(names(&listed(s, U_OWNER_A).await), ["B", "Aile"]);
}

/// Rows 10 and 15, and the number of folders.
#[tokio::test(flavor = "multi_thread")]
async fn names_ids_and_the_number_of_folders_have_limits() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let me = caller(U_OWNER_A);
    let long = "ş".repeat(80);
    for (n, (name, kept)) in [
        ("", None),
        (long.as_str(), Some(long.as_str())),
        (&"ş".repeat(81), None),
        ("📁 Aile", Some("📁 Aile")),
        ("\u{200f}شغل", Some("\u{200f}شغل")),
        ("   ", None),
        ("a\u{0}b", None),
    ]
    .into_iter()
    .enumerate()
    {
        let r = s
            .create_user_folder(&me, &format!("n{n}"), &new(n as u32, name))
            .await;
        match kept {
            Some(kept) => assert_eq!(r.expect("accepted").name, kept),
            None => assert_eq!(r, Err(invalid("invalid_name")), "{name:?}"),
        }
    }
    // A rename follows the same rules; one's own name in another case is no clash.
    let rename = |name: &str| FolderUpdate {
        name: Some(name.to_owned()),
        ..FolderUpdate::default()
    };
    assert_eq!(
        s.update_user_folder(&me, id(4), "r1", &rename("📁  AİLE"))
            .await,
        Err(invalid("name_in_use"))
    );
    assert_eq!(
        s.update_user_folder(&me, id(4), "r2", &rename(" ")).await,
        Err(invalid("invalid_name"))
    );
    s.update_user_folder(&me, id(3), "r3", &rename("📁 AİLE"))
        .await
        .expect("own name");

    // Row 15.
    let one = new(10, "Bir");
    s.create_user_folder(&me, "k1", &one).await.expect("create");
    s.create_user_folder(&me, "k1", &one).await.expect("again");
    assert_eq!(
        s.create_user_folder(&me, "k2", &new(10, "İki")).await,
        Err(conflict("id_in_use"))
    );
    s.delete_user_folder(&me, id(10), "d1")
        .await
        .expect("delete");
    assert_eq!(
        s.create_user_folder(&me, "k3", &one).await,
        Err(conflict("id_in_use"))
    );
    assert_eq!(
        s.create_user_folder(&me, "k1", &one).await,
        Err(ServiceError::NotFound)
    );
    let made = s
        .create_user_folder(&caller(U_READER_A), "k1", &new(3, "📁 AİLE"))
        .await;
    assert_eq!(made.expect("another user's ID, name and key").position, 1);
    let mut b = caller(U_OWNER_B);
    b.organization = Some(ORG_B.parse().unwrap());
    s.create_user_folder(&b, "k1", &new(3, "📁 AİLE"))
        .await
        .expect("another tenant's");
    assert_eq!(listed(s, U_READER_A).await.len(), 1);

    // A refused filter is refused with its code.
    let mut bad = new(11, "Üç");
    bad.definition = Some(r#"{"version":1,"senders":[],"cards":[]}"#.to_owned());
    assert_eq!(
        s.create_user_folder(&me, "k4", &bad).await,
        Err(invalid("missing_key"))
    );

    let live = listed(s, U_OWNER_A).await.len() as u32;
    for n in live..200 {
        s.create_user_folder(&me, &format!("m{n}"), &new(1000 + n, &format!("K{n}")))
            .await
            .expect("create");
    }
    assert_eq!(
        s.create_user_folder(&me, "over", &new(2000, "zu viel"))
            .await,
        Err(invalid("too_many_folders"))
    );
}

/// Row 17: the database keeps the pins also without the service.
#[tokio::test(flavor = "multi_thread")]
async fn the_database_refuses_two_folders_on_one_pin_and_a_ninth_place() {
    let f = ApiFixture::start().await.expect("fixture");
    let s = &f.service;
    let me = caller(U_OWNER_A);
    for n in 1..=2 {
        let mut folder = new(n, &format!("K{n}"));
        folder.pinned = true;
        s.create_user_folder(&me, &format!("c{n}"), &folder)
            .await
            .expect("create");
    }
    let set = |n: u32, place: u32| {
        AssertSqlSafe(format!(
            "UPDATE user_folders SET pin_position = {place} WHERE folder_id = '{}'",
            id(n)
        ))
    };
    let mut tx = f.admin_pool().begin().await.expect("begin");
    sqlx::query(set(1, 2))
        .execute(&mut *tx)
        .await
        .expect("checked at commit");
    let refused = tx.commit().await.expect_err("two on one place").to_string();
    assert!(refused.contains("user_folders_user_pin_key"), "{refused}");
    // Within one transaction the two may pass each other.
    let mut tx = f.admin_pool().begin().await.expect("begin");
    sqlx::query(set(1, 2)).execute(&mut *tx).await.expect("one");
    sqlx::query(set(2, 1))
        .execute(&mut *tx)
        .await
        .expect("other");
    tx.commit().await.expect("swapped");
    let ninth = sqlx::query(set(1, 9)).execute(f.admin_pool()).await;
    let refused = ninth.expect_err("a ninth place").to_string();
    assert!(
        refused.contains("user_folders_pin_position_check"),
        "{refused}"
    );
    assert_eq!(pins(&listed(s, U_OWNER_A).await), ["K2", "K1"]);
}

#[test]
fn views_do_not_print_what_the_user_wrote() {
    let view = FolderView {
        folder: id(1),
        name: "Faturalar".to_owned(),
        icon: "folder".to_owned(),
        color: 0,
        definition: filter(&["ayse@firma.example"]),
        paused_at_ms: None,
        position: 1,
        pin_position: None,
        notify: false,
        revision: 1,
    };
    let text = format!("{view:?}");
    assert!(
        !text.contains("Faturalar") && !text.contains("firma"),
        "{text}"
    );
}
