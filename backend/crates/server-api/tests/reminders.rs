// SPDX-License-Identifier: AGPL-3.0-only
//! P12.04 acceptance (UX-09) over HTTP: `/v1/reminders`, `/v1/me/working-hours` and `GET /v1/sends/scheduled`,
//! against PostgreSQL.
//!
//! Expected behaviour comes from docs/product/ux.md (UX-09 "Scheduled / Snoozed: capability-aware; state and cancel
//! visible"), blueprint §8.5 and contracts/openapi.yaml — not from the implementation:
//!
//! * a snooze and a follow-up are created, listed with their state and reply, and cancelled over HTTP; malformed
//!   input (no target, two targets, a bad time, a past time) is 400; another tenant's reminder is 404;
//! * working hours are read and written as the caller's own; an unknown time zone is 400;
//! * the scheduled-send list shows a scheduled send with its time and state; a send grantee can cancel it, a
//!   read-only grantee sees it without `can_cancel`; after the cancel it stays listed as `cancelled` (state visible);
//!   an immediate send (no chosen time) is not listed; another tenant sees none of it.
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

fn reminder(
    kind: wire::ReminderKind,
    message: Option<&str>,
    thread: Option<&str>,
    due_at: &str,
) -> wire::ReminderCreate {
    wire::ReminderCreate {
        kind,
        account_id: ACCT_A.to_owned(),
        message_id: message.map(str::to_owned),
        thread_id: thread.map(str::to_owned),
        due_at: due_at.to_owned(),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn reminders_and_working_hours_over_http() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let org = Some(ORG_A);

    let snooze = call(
        &app,
        wire::create_reminder_request(
            "s1",
            None,
            org,
            &reminder(
                wire::ReminderKind::Snooze,
                Some(MSG_A[0]),
                None,
                "2030-01-07T12:00:00+03:00",
            ),
        ),
        U_OWNER_A,
    )
    .await
    .ok(wire::create_reminder_decode);
    assert_eq!(
        (
            snooze.state,
            snooze.due_at.as_str(),
            snooze.reply,
            snooze.notified
        ),
        (
            wire::ReminderState::Pending,
            "2030-01-07T09:00:00.000Z",
            None,
            false
        )
    );
    let follow = call(
        &app,
        wire::create_reminder_request(
            "f1",
            None,
            org,
            &reminder(
                wire::ReminderKind::Followup,
                Some(MSG_A[0]),
                None,
                "2030-01-08T09:00:00Z",
            ),
        ),
        U_OWNER_A,
    )
    .await
    .ok(wire::create_reminder_decode);
    // Later messages share the thread but none names it: shown as uncertain, never silently closed.
    assert_eq!(follow.reply, Some(wire::FollowupReply::Uncertain));

    let list = call(&app, wire::list_reminders_request(None, org), U_OWNER_A)
        .await
        .ok(wire::list_reminders_decode);
    assert_eq!(
        list.reminders
            .iter()
            .map(|r| (r.kind, r.reminder_id.as_str()))
            .collect::<Vec<_>>(),
        vec![
            (wire::ReminderKind::Snooze, snooze.reminder_id.as_str()),
            (wire::ReminderKind::Followup, follow.reminder_id.as_str())
        ]
    );

    for (n, body) in [
        reminder(
            wire::ReminderKind::Snooze,
            None,
            None,
            "2030-01-07T09:00:00Z",
        ),
        reminder(
            wire::ReminderKind::Snooze,
            Some(MSG_A[0]),
            Some("01900000-0000-7000-8000-00000007a001"),
            "2030-01-07T09:00:00Z",
        ),
        reminder(
            wire::ReminderKind::Snooze,
            Some(MSG_A[0]),
            None,
            "next monday",
        ),
        reminder(
            wire::ReminderKind::Snooze,
            Some(MSG_A[0]),
            None,
            "2020-01-07T09:00:00Z",
        ),
        reminder(
            wire::ReminderKind::Snooze,
            Some("not-an-id"),
            None,
            "2030-01-07T09:00:00Z",
        ),
    ]
    .into_iter()
    .enumerate()
    {
        let r = call(
            &app,
            wire::create_reminder_request(&format!("bad-{n}"), None, org, &body),
            U_OWNER_A,
        )
        .await;
        assert_eq!(r.code(), (400, "bad_request".to_owned()), "case {n}");
    }

    // Another tenant cannot cancel it; the owner can, and the state is visible.
    let r = call(
        &app,
        wire::cancel_reminder_request(&snooze.reminder_id, "c", None, Some(ORG_B)),
        U_OWNER_B,
    )
    .await;
    assert_eq!(r.code(), (404, "not_found".to_owned()));
    let cancelled = call(
        &app,
        wire::cancel_reminder_request(&snooze.reminder_id, "c", None, org),
        U_OWNER_A,
    )
    .await
    .ok(wire::cancel_reminder_decode);
    assert_eq!(cancelled.state, wire::ReminderState::Cancelled);

    // Working hours: the caller's own.
    let off = call(&app, wire::get_working_hours_request(None, org), U_OWNER_A)
        .await
        .ok(wire::get_working_hours_decode);
    assert_eq!(
        (off.enabled, off.inside_now, off.days.len()),
        (false, true, 0)
    );
    let change = |zone: &str| wire::WorkingHoursChange {
        enabled: true,
        time_zone: Some(zone.to_owned()),
        days: Some(vec![1, 2, 3, 4, 5]),
        start_minute: Some(540),
        end_minute: Some(1080),
    };
    let r = call(
        &app,
        wire::set_working_hours_request("h0", None, org, &change("Nowhere/Town")),
        U_OWNER_A,
    )
    .await;
    assert_eq!(r.code(), (400, "bad_request".to_owned()));
    let on = call(
        &app,
        wire::set_working_hours_request("h1", None, org, &change("Europe/Istanbul")),
        U_OWNER_A,
    )
    .await
    .ok(wire::set_working_hours_decode);
    assert_eq!(
        (
            on.enabled,
            on.time_zone.as_deref(),
            on.days.clone(),
            on.start_minute,
            on.end_minute
        ),
        (
            true,
            Some("Europe/Istanbul"),
            vec![1, 2, 3, 4, 5],
            Some(540),
            Some(1080)
        )
    );
    let reader = call(&app, wire::get_working_hours_request(None, org), U_READER_A)
        .await
        .ok(wire::get_working_hours_decode);
    assert!(!reader.enabled, "another member's hours are their own");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_scheduled_view_shows_state_and_who_can_cancel() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    f.store_email(ORG_A, ACCT_A, "a@example.test").await;
    let service = f
        .service
        .clone()
        .with_drafts(mail.drafts(f.app_pool().clone()));
    let app = router(service, InstanceConfig::default());
    let org = Some(ORG_A);
    let drafts = [
        "01900000-0000-7000-8000-0000000dd001",
        "01900000-0000-7000-8000-0000000dd002",
    ];
    for d in drafts {
        let r = call(
            &app,
            wire::create_draft_request(
                &format!("c-{d}"),
                None,
                org,
                &wire::CreateDraftRequest {
                    attachments: None,
                    original_message_id: None,
                    draft_id: d.to_owned(),
                    account_id: ACCT_A.to_owned(),
                    content: wire::DraftContent {
                        to: vec!["b@example.test".to_owned()],
                        cc: Vec::new(),
                        bcc: None,
                        subject: "s".to_owned(),
                        body_text: "b".to_owned(),
                        body_html: None,
                        inline_parts: None,
                        from: None,
                    },
                },
            ),
            U_OWNER_A,
        )
        .await;
        assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
    }
    let scheduled = call(
        &app,
        wire::send_draft_request(
            drafts[0],
            "send-later",
            None,
            org,
            &wire::SendDraftRequest {
                draft_revision: 1,
                send_at: Some("2030-01-07T09:00:00Z".to_owned()),
                undo_window_seconds: None,
                approval_id: None,
            },
        ),
        U_OWNER_A,
    )
    .await
    .ok(wire::send_draft_decode);
    // An immediate send (undo window) has no chosen time: not in the scheduled view.
    call(
        &app,
        wire::send_draft_request(
            drafts[1],
            "send-now",
            None,
            org,
            &wire::SendDraftRequest {
                draft_revision: 1,
                send_at: None,
                undo_window_seconds: None,
                approval_id: None,
            },
        ),
        U_OWNER_A,
    )
    .await
    .ok(wire::send_draft_decode);

    let owner = call(
        &app,
        wire::list_scheduled_sends_request(None, org),
        U_OWNER_A,
    )
    .await
    .ok(wire::list_scheduled_sends_decode);
    assert_eq!(owner.sends.len(), 1);
    let s = &owner.sends[0];
    assert_eq!(
        (
            s.operation_id.as_str(),
            s.draft_id.as_str(),
            s.send_at.as_str(),
            s.send_state,
            s.can_cancel
        ),
        (
            scheduled.operation_id.as_str(),
            drafts[0],
            "2030-01-07T09:00:00.000Z",
            wire::SendState::Scheduled,
            true
        )
    );
    // A read-only grantee sees it but cannot cancel it.
    let reader = call(
        &app,
        wire::list_scheduled_sends_request(None, org),
        U_READER_A,
    )
    .await
    .ok(wire::list_scheduled_sends_decode);
    assert_eq!(
        reader
            .sends
            .iter()
            .map(|s| (s.operation_id.clone(), s.can_cancel))
            .collect::<Vec<_>>(),
        vec![(scheduled.operation_id.clone(), false)]
    );
    // Another tenant sees none of it; a member without any grant is not served.
    let other = call(
        &app,
        wire::list_scheduled_sends_request(None, Some(ORG_B)),
        U_OWNER_B,
    )
    .await
    .ok(wire::list_scheduled_sends_decode);
    assert!(other.sends.is_empty());
    let r = call(
        &app,
        wire::list_scheduled_sends_request(None, org),
        U_NOGRANT_A,
    )
    .await;
    assert_eq!(r.code(), (404, "not_found".to_owned()));

    // Cancel: still listed, as cancelled, without a cancel action.
    call(
        &app,
        wire::cancel_operation_request(&scheduled.operation_id, "cancel", None, org),
        U_OWNER_A,
    )
    .await
    .ok(wire::cancel_operation_decode);
    let after = call(
        &app,
        wire::list_scheduled_sends_request(None, org),
        U_OWNER_A,
    )
    .await
    .ok(wire::list_scheduled_sends_decode);
    assert_eq!(
        after
            .sends
            .iter()
            .map(|s| (s.send_state, s.can_cancel))
            .collect::<Vec<_>>(),
        vec![(wire::SendState::Cancelled, false)]
    );
}
