// SPDX-License-Identifier: AGPL-3.0-only
//! P8.21 acceptance: `POST /v1/search` (provider search completing the client's local search) over the shared
//! service layer, against PostgreSQL and a fake mail provider behind the seeded accounts.
//!
//! Expected behaviour comes from blueprint §8.8 / docs/architecture/sync.md#local-full-text-search ("missing date
//! ranges or mailboxes are completed by server-side provider search; every result set states its coverage"),
//! docs/product/ux.md UX-05 (filters: from/to, subject, date, attachment, account, folder, unread; Turkish casing),
//! the client's `ServerSearchSource` contract (`apps/client/src/features/mail/mailSearch.ts`) and
//! contracts/openapi.yaml — not from the implementation:
//!
//! * hits are the synced messages the provider finds, newest first, with backend IDs, thread, receive time, sender,
//!   subject and seen flag; a provider hit the backend has not synced cannot be named and makes the result
//!   incomplete; a mailbox without server search, or a failed one, makes it incomplete; all mailboxes failing is
//!   503 `provider_unavailable`; a result cut at `limit` is incomplete;
//! * from / to / subject / date (after inclusive, before exclusive) / unread / attachment / folder filters hold, and
//!   Turkish dotted/dotless I match case-insensitively; dates or unread alone are a search, an account alone is not;
//! * one ungranted, foreign or unknown account in the request, or a folder of another account, is 404 for the whole
//!   request (cross-tenant negatives); a read-only grantee may search;
//! * terms, senders and subjects are never stored (canary scan);
//! * a folder filter scopes the provider query itself, so matches in other folders cannot fill the provider pages and
//!   hide the folder's own (P8.30);
//! * `exclude_junk_trash` leaves out a message whose folders are all junk or trash, never one that is also elsewhere,
//!   and never the mail of a folder that was chosen; without it everything is searched (P21.03).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::harness::*;
use service::search::SearchLimits;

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
        String::from_utf8_lossy(&self.body).into_owned()
    }

    fn result(&self) -> wire::SearchResult {
        assert_eq!(self.status, 200, "{}", self.show());
        serde_json::from_slice(&self.body).expect("search result")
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

fn query(accounts: &[&str]) -> wire::SearchRequest {
    wire::SearchRequest {
        account_ids: accounts.iter().map(|a| (*a).to_owned()).collect(),
        folder_id: None,
        text: None,
        from: None,
        to: None,
        subject: None,
        after: None,
        before: None,
        has_attachment: None,
        unread: None,
        exclude_junk_trash: None,
        limit: None,
    }
}

fn text(accounts: &[&str], t: &str) -> wire::SearchRequest {
    wire::SearchRequest {
        text: Some(t.to_owned()),
        ..query(accounts)
    }
}

async fn search(app: &Router, user: &str, org: &str, body: &wire::SearchRequest) -> Reply {
    call(
        app,
        wire::search_mail_request("k-search", None, Some(org), body),
        user,
    )
    .await
}

/// The message IDs of a result, in answer order.
fn ids(r: &wire::SearchResult) -> Vec<&str> {
    r.hits.iter().map(|h| h.message_id.as_str()).collect()
}

const SENDER_CANARY: &str = "Canary-Gonderen-41d7";

/// `MSG_A[0]` (08:00, seen): from Ayşe, subject "Haftalık Rapor", only an inline (cid) image.
fn m0() -> Vec<u8> {
    b"From: =?UTF-8?Q?Ay=C5=9Fe_Y=C4=B1lmaz?= <ayse@example.test>\r\nTo: team@example.test\r\n\
Subject: =?UTF-8?Q?Haftal=C4=B1k_Rapor?=\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/related; boundary=\"r\"\r\n\r\n\
--r\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Rapor ekte</p><img src=\"cid:logo@x\">\r\n\
--r\r\nContent-Type: image/png\r\nContent-Disposition: inline\r\nContent-ID: <logo@x>\r\n\
Content-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n--r--\r\n"
        .to_vec()
}

/// `MSG_A[1]` (09:00, unread): no "rapor" anywhere.
fn m1() -> Vec<u8> {
    format!(
        "From: {SENDER_CANARY} <lunch@example.test>\r\nTo: team@example.test\r\nSubject: Lunch\r\n\r\nPizza?\r\n"
    )
    .into_bytes()
}

/// `MSG_A[2]` (10:00, unread): subject "IŞIK raporu", to ops@, with a PDF attachment.
fn m2() -> Vec<u8> {
    b"From: Mehmet <mehmet@example.test>\r\nTo: ops@example.test\r\n\
Subject: =?UTF-8?Q?I=C5=9EIK_raporu?=\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"b\"\r\n\r\n\
--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nekte\r\n\
--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"r.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n--b--\r\n"
        .to_vec()
}

fn rapor_b() -> Vec<u8> {
    b"From: b@example.test\r\nTo: c@example.test\r\nSubject: rapor B\r\n\r\nB\r\n".to_vec()
}

struct Env {
    f: ApiFixture,
    mail: FakeMail,
    app: Router,
}

async fn env() -> Env {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", m0());
    mail.deliver(ORG_A, ACCT_A, "M1", m1());
    mail.deliver(ORG_A, ACCT_A, "M2", m2());
    mail.deliver(ORG_B, ACCT_B, "B1", rapor_b());
    let app = router(
        f.service
            .clone()
            .with_search(mail.search(SearchLimits::default())),
        InstanceConfig::default(),
    );
    Env { f, mail, app }
}

#[tokio::test(flavor = "multi_thread")]
async fn finds_synced_hits_newest_first_with_coverage() {
    let e = env().await;
    let app = &e.app;

    // Free text: the provider's matches, newest first, with backend IDs and the transient envelope.
    let r = search(app, U_OWNER_A, ORG_A, &text(&[ACCT_A], "rapor"))
        .await
        .result();
    assert_eq!(ids(&r), [MSG_A[2], MSG_A[0]]);
    assert!(r.complete, "every hit is synced and nothing was cut");
    let (h2, h0) = (&r.hits[0], &r.hits[1]);
    assert_eq!(h2.account_id, ACCT_A);
    assert_eq!(h2.thread_id, "01900000-0000-7000-8000-00000007a001");
    assert_eq!(h2.received_at, "2026-12-09T10:00:00.000Z");
    assert_eq!(
        (h2.sender.as_str(), h2.subject.as_str(), h2.seen),
        ("Mehmet", "IŞIK raporu", false)
    );
    assert_eq!(
        (h0.sender.as_str(), h0.subject.as_str(), h0.seen),
        ("Ayşe Yılmaz", "Haftalık Rapor", true)
    );

    // `limit` cuts the newest first and says so.
    let r = search(
        app,
        U_OWNER_A,
        ORG_A,
        &wire::SearchRequest {
            limit: Some(1),
            ..text(&[ACCT_A], "rapor")
        },
    )
    .await
    .result();
    assert_eq!((ids(&r), r.complete), (vec![MSG_A[2]], false));

    // A provider hit the backend has not synced cannot be named: dropped, result incomplete.
    e.mail.deliver(ORG_A, ACCT_A, "M9", rapor_b());
    let r = search(app, U_OWNER_A, ORG_A, &text(&[ACCT_A], "rapor"))
        .await
        .result();
    assert_eq!((ids(&r), r.complete), (vec![MSG_A[2], MSG_A[0]], false));

    // A mailbox without server search (ACCT_A2) leaves the result incomplete; the other one still answers.
    let r = search(app, U_OWNER_A, ORG_A, &text(&[ACCT_A2, ACCT_A], "lunch"))
        .await
        .result();
    assert_eq!((ids(&r), r.complete), (vec![MSG_A[1]], false));

    // No mailbox searchable and one failing at the provider (the other lacks server search): 503, retryable.
    e.mail.fail_next_search(ORG_A, ACCT_A);
    let r = search(app, U_OWNER_A, ORG_A, &text(&[ACCT_A, ACCT_A2], "lunch")).await;
    assert_eq!(
        (r.status, r.code().as_str()),
        (503, "provider_unavailable"),
        "{}",
        r.show()
    );
    assert_eq!(r.json()["error"]["retryable"], true);

    // Nothing found: an empty, complete answer.
    let r = search(app, U_OWNER_A, ORG_A, &text(&[ACCT_A], "yok-boyle-bir-sey"))
        .await
        .result();
    assert_eq!((r.hits.len(), r.complete), (0, true));
}

#[tokio::test(flavor = "multi_thread")]
async fn filters_hold_and_turkish_i_folds() {
    let e = env().await;
    let app = &e.app;
    let rapor = || text(&[ACCT_A], "rapor");
    let run = |body: wire::SearchRequest| async move {
        search(app, U_OWNER_A, ORG_A, &body).await.result()
    };

    // From: name or address, case-insensitive with Turkish letters.
    let r = run(wire::SearchRequest {
        from: Some("AYŞE".into()),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[0]]);
    let r = run(wire::SearchRequest {
        from: Some("mehmet@example".into()),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[2]]);
    // From alone (no free text) is a search too.
    let r = run(wire::SearchRequest {
        from: Some("ayse@".into()),
        ..query(&[ACCT_A])
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[0]]);

    // To: recipients only (ops@ is M2's To; nobody sent from ops@).
    let r = run(wire::SearchRequest {
        to: Some("ops@".into()),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[2]]);

    // Subject with dotless ı against "IŞIK" and dotted İ against "ı".
    let r = run(wire::SearchRequest {
        subject: Some("ışık".into()),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[2]]);
    let r = run(wire::SearchRequest {
        subject: Some("HAFTALIK".into()),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[0]]);

    // Dates: after inclusive, before exclusive.
    let r = run(wire::SearchRequest {
        after: Some("2026-12-09T10:00:00Z".into()),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[2]]);
    let r = run(wire::SearchRequest {
        before: Some("2026-12-09T10:00:00Z".into()),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[0]]);
    let r = run(wire::SearchRequest {
        after: Some("2026-12-09T12:00:00+03:00".into()),
        ..query(&[ACCT_A])
    })
    .await;
    assert_eq!(
        ids(&r),
        [MSG_A[2], MSG_A[1]],
        "09:00Z and later, metadata only"
    );

    // Unread, alone or with text.
    let r = run(wire::SearchRequest {
        unread: Some(true),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[2]]);
    let r = run(wire::SearchRequest {
        unread: Some(true),
        ..query(&[ACCT_A])
    })
    .await;
    assert_eq!((ids(&r), r.complete), (vec![MSG_A[2], MSG_A[1]], true));

    // Attachment: an inline cid image is not one.
    let r = run(wire::SearchRequest {
        has_attachment: Some(true),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[2]]);

    // Folder: every seeded message is in the Inbox, none in the Archive.
    let r = run(wire::SearchRequest {
        folder_id: Some(FOLDER_A_INBOX.into()),
        ..rapor()
    })
    .await;
    assert_eq!(ids(&r), [MSG_A[2], MSG_A[0]]);
    let r = run(wire::SearchRequest {
        folder_id: Some(FOLDER_A_ARCHIVE.into()),
        ..rapor()
    })
    .await;
    assert!(r.hits.is_empty());

    // Nothing was stored: no subject, sender or term appears anywhere in the database.
    let hits =
        e.f.canary_hits(&[
            "Haftalık Rapor",
            "IŞIK raporu",
            "Ayşe Yılmaz",
            SENDER_CANARY,
        ])
        .await;
    assert!(hits.is_empty(), "{hits:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unsynced_provider_hit_leaves_a_filtered_search_incomplete() {
    // P8 review r1: a provider hit the backend cannot name makes the result incomplete whatever the filters; the
    // date, unread and folder filters must not hide that it is missing.
    let e = env().await;
    let app = &e.app;
    e.mail.deliver(ORG_A, ACCT_A, "M9", rapor_b());
    for body in [
        wire::SearchRequest {
            after: Some("2026-12-09T10:00:00Z".into()),
            ..text(&[ACCT_A], "rapor")
        },
        wire::SearchRequest {
            before: Some("2026-12-09T10:00:00Z".into()),
            ..text(&[ACCT_A], "rapor")
        },
        wire::SearchRequest {
            unread: Some(true),
            ..text(&[ACCT_A], "rapor")
        },
        wire::SearchRequest {
            folder_id: Some(FOLDER_A_INBOX.into()),
            ..text(&[ACCT_A], "rapor")
        },
    ] {
        let r = search(app, U_OWNER_A, ORG_A, &body).await.result();
        assert!(!r.complete, "{body:?}");
    }
    // The synced hits still answer under the filter.
    let r = search(
        app,
        U_OWNER_A,
        ORG_A,
        &wire::SearchRequest {
            unread: Some(true),
            ..text(&[ACCT_A], "rapor")
        },
    )
    .await
    .result();
    assert_eq!(ids(&r), [MSG_A[2]]);
    // Filtered out but synced is not missing: without the unsynced hit the filtered result is complete.
    let fresh = env().await;
    let r = search(
        &fresh.app,
        U_OWNER_A,
        ORG_A,
        &wire::SearchRequest {
            unread: Some(true),
            ..text(&[ACCT_A], "rapor")
        },
    )
    .await
    .result();
    assert_eq!((ids(&r), r.complete), (vec![MSG_A[2]], true));
}

/// The synced Archive message of the P8.30 scenario.
const MSG_A_ARCHIVED: &str = "01900000-0000-7000-8000-0000000ca001";

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_search_is_scoped_at_the_provider() {
    // P8.30 (P8 review): a term with 200 synced Inbox matches and one synced Archive match, Archive selected. An
    // adapter fills a 200-hit page from the Inbox and reports no next page; an unscoped provider query then loses
    // the Archive match and the answer was empty with complete=true. The provider query must carry the folder.
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    let needle = |n: &str| {
        format!("From: n{n}@example.test\r\nTo: team@example.test\r\nSubject: igne-p830 {n}\r\n\r\nx\r\n")
            .into_bytes()
    };
    f.exec(&format!(
        "INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         SELECT ('01900000-0000-7000-8000-0000000c' || lpad(to_hex(n), 4, '0'))::uuid, '{ORG_A}', '{ACCT_A}',
                'jmap:I' || n, '01900000-0000-7000-8000-00000007a001',
                '2026-12-01T00:00:00Z'::timestamptz + n * interval '1 minute', 100
           FROM generate_series(1, 200) n;
         INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id)
         SELECT ('01900000-0000-7000-8000-0000000d' || lpad(to_hex(n), 4, '0'))::uuid, '{ORG_A}', '{ACCT_A}',
                ('01900000-0000-7000-8000-0000000c' || lpad(to_hex(n), 4, '0'))::uuid, '{FOLDER_A_INBOX}'
           FROM generate_series(1, 200) n;
         INSERT INTO messages (id, organization_id, mailbox_account_id, provider_key, thread_id, received_at, size)
         VALUES ('{MSG_A_ARCHIVED}', '{ORG_A}', '{ACCT_A}', 'jmap:A1', '01900000-0000-7000-8000-00000007a001',
                 '2026-11-30T00:00:00Z', 100);
         INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id)
         VALUES ('01900000-0000-7000-8000-0000000da001', '{ORG_A}', '{ACCT_A}', '{MSG_A_ARCHIVED}',
                 '{FOLDER_A_ARCHIVE}');"
    ))
    .await;
    for n in 1..=200 {
        mail.deliver(ORG_A, ACCT_A, &format!("I{n}"), needle(&n.to_string()));
    }
    mail.deliver_to(ORG_A, ACCT_A, "A1", needle("arsiv"), FOLDER_A_ARCHIVE);
    let app = router(
        f.service
            .clone()
            .with_search(mail.search_first_page_only(SearchLimits::default())),
        InstanceConfig::default(),
    );

    let r = search(
        &app,
        U_OWNER_A,
        ORG_A,
        &wire::SearchRequest {
            folder_id: Some(FOLDER_A_ARCHIVE.into()),
            ..text(&[ACCT_A], "igne-p830")
        },
    )
    .await
    .result();
    assert_eq!(
        (ids(&r), r.complete),
        (vec![MSG_A_ARCHIVED], true),
        "the Archive match is found and the coverage is real"
    );
    assert_eq!(r.hits[0].subject, "igne-p830 arsiv");

    // The Inbox scope still answers from the Inbox only (newest first, cut at the default limit).
    let r = search(
        &app,
        U_OWNER_A,
        ORG_A,
        &wire::SearchRequest {
            folder_id: Some(FOLDER_A_INBOX.into()),
            ..text(&[ACCT_A], "igne-p830")
        },
    )
    .await
    .result();
    assert_eq!(r.hits.len(), 50);
    assert!(!r.complete, "cut at limit");
    assert!(!ids(&r).contains(&MSG_A_ARCHIVED));
}

#[tokio::test(flavor = "multi_thread")]
async fn junk_and_trash_are_left_out_only_when_asked() {
    let e = env().await;
    let app = &e.app;
    // M0 is only in junk, M1 only in trash and junk, M2 in the inbox and in junk.
    const JUNK: &str = "01900000-0000-7000-8000-0000000fa001";
    const TRASH: &str = "01900000-0000-7000-8000-0000000fa002";
    let [m0, m1, m2] = MSG_A;
    let at = |n: u8, m: &str, folder: &str| {
        format!(
            "INSERT INTO message_locations (id, organization_id, mailbox_account_id, message_id, folder_id)
             VALUES ('01900000-0000-7000-8000-0000000fb00{n}', '{ORG_A}', '{ACCT_A}', '{m}', '{folder}');"
        )
    };
    e.f.exec(&format!(
        "INSERT INTO folders (id, organization_id, mailbox_account_id, provider_id, name, role) VALUES
           ('{JUNK}', '{ORG_A}', '{ACCT_A}', 'mb-junk', 'Spam', 'junk'),
           ('{TRASH}', '{ORG_A}', '{ACCT_A}', 'mb-trash', 'Trash', 'trash');
         DELETE FROM message_locations WHERE message_id IN ('{m0}', '{m1}');
         {}{}{}{}",
        at(1, m0, JUNK),
        at(2, m1, TRASH),
        at(3, m1, JUNK),
        at(4, m2, JUNK),
    ))
    .await;
    let run = |body: wire::SearchRequest| async move {
        search(app, U_OWNER_A, ORG_A, &body).await.result()
    };
    let exclude = |on: Option<bool>, body: wire::SearchRequest| wire::SearchRequest {
        exclude_junk_trash: on,
        ..body
    };

    // Absent or false: as before.
    for on in [None, Some(false)] {
        let r = run(exclude(on, text(&[ACCT_A], "rapor"))).await;
        assert_eq!((ids(&r), r.complete), (vec![m2, m0], true), "{on:?}");
    }
    // Asked: the junk-only hit is out, which is no gap in the coverage.
    let r = run(exclude(Some(true), text(&[ACCT_A], "rapor"))).await;
    assert_eq!((ids(&r), r.complete), (vec![m2], true));
    // Also without a term (the synced rows are the candidates).
    let all = wire::SearchRequest {
        after: Some("2026-12-01T00:00:00Z".into()),
        ..query(&[ACCT_A])
    };
    assert_eq!(ids(&run(all.clone()).await), [m2, m1, m0]);
    assert_eq!(ids(&run(exclude(Some(true), all.clone())).await), [m2]);
    // A message without a known folder stays.
    e.f.exec(&format!(
        "DELETE FROM message_locations WHERE message_id = '{m1}';"
    ))
    .await;
    assert_eq!(ids(&run(exclude(Some(true), all)).await), [m2, m1]);
    // The chosen folder is searched, whatever its role.
    let r = run(exclude(
        Some(true),
        wire::SearchRequest {
            folder_id: Some(JUNK.into()),
            after: Some("2026-12-01T00:00:00Z".into()),
            ..query(&[ACCT_A])
        },
    ))
    .await;
    assert_eq!(ids(&r), [m2, m0]);
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_bad_requests_and_other_tenants() {
    let e = env().await;
    let app = &e.app;
    let status = |r: Reply| (r.status, r.code());
    let bad = (400, "bad_request".to_owned());
    let nf = (404, "not_found".to_owned());

    // Malformed requests.
    for body in [
        text(&[], "rapor"),
        text(&["not-a-uuid"], "rapor"),
        text(&[ACCT_A, ACCT_A], "rapor"),
        query(&[ACCT_A]),
        text(&[ACCT_A], "   "),
        wire::SearchRequest {
            folder_id: Some(FOLDER_A_INBOX.into()),
            ..text(&[ACCT_A, ACCT_A2], "rapor")
        },
        wire::SearchRequest {
            after: Some("dün".into()),
            ..text(&[ACCT_A], "rapor")
        },
        wire::SearchRequest {
            limit: Some(501),
            ..text(&[ACCT_A], "rapor")
        },
        wire::SearchRequest {
            limit: Some(0),
            ..text(&[ACCT_A], "rapor")
        },
        text(&[ACCT_A], &"x".repeat(257)),
    ] {
        assert_eq!(
            status(search(app, U_OWNER_A, ORG_A, &body).await),
            bad,
            "{body:?}"
        );
    }
    // Missing Idempotency-Key (contract rule for POST).
    let mut req = wire::search_mail_request("k", None, Some(ORG_A), &text(&[ACCT_A], "rapor"));
    req.headers
        .retain(|(k, _)| *k != wire::headers::IDEMPOTENCY_KEY);
    assert_eq!(status(call(app, req, U_OWNER_A).await), bad);

    // One account the caller may not read makes the whole request 404, like an unknown one.
    for (user, org, accounts) in [
        (U_OWNER_B, ORG_B, vec![ACCT_A]),
        (U_OWNER_B, ORG_A, vec![ACCT_A]),
        (U_OWNER_A, ORG_A, vec![ACCT_A, ACCT_B]),
        (U_OWNER_A, ORG_A, vec![ACCT_UNKNOWN]),
        (U_READER_A, ORG_A, vec![ACCT_A, ACCT_A2]),
        (U_NOGRANT_A, ORG_A, vec![ACCT_A]),
        (U_PERSONAL, ORG_P, vec![ACCT_A]),
        (U_OUTSIDER, ORG_A, vec![ACCT_A]),
    ] {
        assert_eq!(
            status(search(app, user, org, &text(&accounts, "rapor")).await),
            nf,
            "{user} in {org} on {accounts:?}"
        );
    }
    // A folder of another tenant's account is 404 too.
    let r = search(
        app,
        U_OWNER_A,
        ORG_A,
        &wire::SearchRequest {
            folder_id: Some(FOLDER_B_INBOX.into()),
            ..text(&[ACCT_A], "rapor")
        },
    )
    .await;
    assert_eq!(status(r), nf);

    // A read-only grantee searches; B sees only B's mail.
    let r = search(app, U_READER_A, ORG_A, &text(&[ACCT_A], "rapor"))
        .await
        .result();
    assert_eq!(ids(&r), [MSG_A[2], MSG_A[0]]);
    let r = search(app, U_OWNER_B, ORG_B, &text(&[ACCT_B], "rapor"))
        .await
        .result();
    assert_eq!(ids(&r), [MSG_B]);

    // Without a configured search the endpoint is unavailable (the client then shows local results only).
    let bare = router(e.f.service.clone(), InstanceConfig::default());
    let r = search(&bare, U_OWNER_A, ORG_A, &text(&[ACCT_A], "rapor")).await;
    assert_eq!(status(r), (503, "provider_unavailable".to_owned()));
}
