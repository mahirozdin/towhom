// SPDX-License-Identifier: AGPL-3.0-only
//! P5.13 acceptance: the REST transport and `WS /v1/live` over the shared service layer, against PostgreSQL.
//!
//! Expected behaviour comes from docs/api/rest.md, contracts/openapi.yaml and docs/architecture/sync.md:
//!
//! * **every** contract operation is served; public ones need no token, every other one answers 401 without a
//!   valid bearer token and 404 to another tenant, a non-member, an ungranted member, an unknown or malformed
//!   organization (cross-tenant negatives per endpoint, blueprint P1 exit gate). An operation added to the
//!   contract without a case here fails;
//! * errors are the typed JSON error with the request ID; the request ID is echoed or generated; 429 carries
//!   `Retry-After`; same `Idempotency-Key` + other payload is 409; an invalid cursor is 410;
//! * `WS /v1/live` authenticates before the upgrade (header or `towhom.bearer.<token>` subprotocol), answers a
//!   subscribe with the snapshot cursor and sends `changed` after a committed change;
//! * P8.04: `POST /v1/accounts` answers 201 without ever echoing the credential; `DELETE /v1/accounts/{id}` answers
//!   `401 step_up_required` (typed, the session stays valid) for a stale authentication, 403 to a read-only
//!   grantee, 200 with the cascade counts to a manager, then 404.
//!
//! * P8.15: the stream grant, body and attachment endpoints are served to a granted member and answer 404 to every
//!   denied principal and account like the other mailbox endpoints (details in `tests/streams.rs`).
//!
//! * P8.21: `POST /v1/search` is served to a granted member and answers 404 to every denied principal and account
//!   like the other mailbox endpoints (details in `tests/search.rs`).
//!
//! * P8.23: the backfill plan, progress and control endpoints are served to the owner and answer 404 to every
//!   denied principal and account like the other mailbox endpoints (details in `tests/backfill.rs`).
//! * P10.04: the smart box endpoints are served to the owner and answer 404 to every denied principal and to a
//!   member without any grant (details in `tests/smart_boxes.rs`).
//! * P25.03: the user folder endpoints are served to the owner, answer 404 to every denied principal and to a member
//!   without any grant, and 403 to every agent (details in `tests/user_folders.rs`).
//! * P14.18: folders, the message list and a thread are served to a granted member and answer 404 to every denied
//!   principal and account like the other mailbox endpoints; the event replay is each member's own (details in
//!   `tests/mail_read.rs`).
//! * P14.20: the attachment descriptors of a message are served to a granted member and answer 404 to every denied
//!   principal and account like the stream endpoints (details in `tests/streams.rs`).
//! * P14.10: the automation endpoints are served to the owner and answer 404 to every denied principal; a policy
//!   naming an account outside the caller's grants is 422 like an unknown one (details in `tests/automations.rs`).
//! * P10.01: the classification override endpoint is served to the owner and answers 404 to every denied principal
//!   (details in `tests/overrides.rs`).
//!
//! * P12.04: the reminder and scheduled-send endpoints are served to the owner and answer 404 to every denied
//!   principal and to a member without any grant; working hours are each member's own (details in
//!   `tests/reminders.rs`).
//!
//! * P12.11: the BYOK key, export and account deletion endpoints are the caller's own (like getMe): served in one's
//!   own organization, 404 to every denied principal naming A (details in `tests/privacy.rs`).
//!
//! * P8.16: the draft, send and cancel endpoints are served to the owner and answer 404 to every denied principal
//!   and account like the other mailbox endpoints (details in `tests/drafts.rs`).
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use server_api::generated::{self as wire, OPERATIONS};
use server_api::http::{InstanceConfig, router};
use service::harness::*;
use service::{Limit, QuotaConfig, ServiceConfig};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{self, Message};
use tower::ServiceExt;

struct Reply {
    status: u16,
    headers: HeaderMap,
    body: Vec<u8>,
}

impl Reply {
    fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).unwrap_or_else(|_| {
            panic!(
                "not JSON ({}): {}",
                self.status,
                String::from_utf8_lossy(&self.body)
            )
        })
    }

    fn error_code(&self) -> String {
        self.json()["error"]["code"]
            .as_str()
            .unwrap_or("")
            .to_owned()
    }

    fn decode_as<T>(
        &self,
        f: fn(&wire::Response<'_>) -> Result<T, wire::ClientError>,
    ) -> Result<T, wire::ClientError> {
        let headers: Vec<(String, String)> = self
            .headers
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_str().unwrap_or("").to_owned()))
            .collect();
        f(&wire::Response {
            status: self.status,
            headers: &headers,
            body: &self.body,
        })
    }
}

async fn send(app: &Router, req: wire::Request, token: Option<&str>) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    if let Some(t) = token {
        b = b.header("authorization", format!("Bearer {t}"));
    }
    let body = match (req.body, req.bytes) {
        (Some(json), _) => {
            b = b.header("content-type", "application/json");
            Body::from(json)
        }
        (None, Some(bytes)) => {
            b = b.header("content-type", "application/octet-stream");
            Body::from(bytes)
        }
        (None, None) => Body::empty(),
    };
    let res = app
        .clone()
        .oneshot(b.body(body).expect("request"))
        .await
        .expect("infallible");
    let status = res.status().as_u16();
    let headers = res.headers().clone();
    let body = res
        .into_body()
        .collect()
        .await
        .expect("body")
        .to_bytes()
        .to_vec();
    Reply {
        status,
        headers,
        body,
    }
}

fn action(account: &str, messages: &[&str], value: bool) -> wire::MailActionRequest {
    wire::MailActionRequest {
        account_id: account.to_owned(),
        action: wire::MailActionKind::SetRead,
        message_ids: messages.iter().map(|m| (*m).to_owned()).collect(),
        value: Some(value),
        target_folder_id: None,
        also_folder_ids: None,
        from_folder_id: None,
    }
}

const APP_SECRET: &str = "app-secret-canary-0123";

fn connect_body(email: &str) -> wire::ConnectAccountRequest {
    wire::ConnectAccountRequest {
        provider_preset: "icloud".to_owned(),
        protocol: wire::MailProtocol::Imap,
        kind: None,
        email: email.to_owned(),
        auth_method: wire::CredentialMethod::AppPassword,
        secret: Some(APP_SECRET.to_owned()),
        servers: None,
    }
}

/// Stream grants of the owner of A for `MSG_A[0]` of `ACCT_A` (P8.15): the body and attachment part 2; and a send
/// of `ACCT_A` for the cancel case (P8.16).
struct Grants {
    body: String,
    /// P21.12: the message source.
    raw: String,
    part: String,
    send_op: String,
    /// P10.04: the owner's box for the get/patch/preview calls, and another one for deleteSmartBox.
    smart_box: String,
    smart_box_del: String,
    /// P12.04: the owner's snooze for cancelReminder.
    reminder: String,
    /// P14.02: the owner's agent grant for revokeAgentGrant.
    agent_grant: String,
    /// P14.03: a pending approval of the owner's agent (its draft, ID and payload hash).
    approval_draft: String,
    approval: String,
    approval_hash: String,
    /// P14.05: the local receiver, the owner's endpoint (rotate, log, replay) with a dead delivery, and another
    /// endpoint for deleteWebhook.
    receiver: String,
    webhook: String,
    webhook_delivery: String,
    webhook_del: String,
    /// P14.10: the owner's automation policy (get, update, kill, dry run).
    automation: String,
    /// P12.21: declared aliases of the owner's IMAP account [`ACCT_A3`]: one to remove, one already verified.
    alias_remove: String,
    alias_verify: String,
    /// P25.04: an operation on the owner's folder [`FOLDER_KEEP`].
    folder_operation: String,
}

/// P25.03: the owner's folders, one to change and one to delete, and the ID of a new one.
const FOLDER_KEEP: &str = "01900000-0000-7000-8000-0000000f2501";
const FOLDER_DEL: &str = "01900000-0000-7000-8000-0000000f2502";
const FOLDER_NEW: &str = "01900000-0000-7000-8000-0000000f2503";

fn folder_create(id: &str, name: &str) -> wire::UserFolderCreate {
    wire::UserFolderCreate {
        folder_id: id.to_owned(),
        name: name.to_owned(),
        icon: None,
        color: None,
        definition: None,
        pinned: None,
    }
}

fn folder_resume(id: &str) -> wire::FolderChange {
    wire::FolderChange {
        place: None,
        add: None,
        close: None,
        pause: None,
        resume: Some(wire::FolderOnlyChange {
            folder: id.to_owned(),
        }),
        pin: None,
    }
}

fn folder_update() -> wire::UserFolderUpdate {
    wire::UserFolderUpdate {
        name: None,
        icon: None,
        color: None,
        position: None,
        notify: None,
        pinned: None,
        pin_position: None,
        replaces: None,
    }
}

/// P12.07: a second live session of the owner of A (no token), the target of revokeSession.
const OWNER_A_SECOND_SESSION: &str = "01900000-0000-7000-8000-0000000c2a01";
/// P14.09: a third account of A (the owner holds `manage`), the only account of the owner's agent in the sweep.
/// P12.21: an IMAP/SMTP account, the target of the declared-alias operations.
/// P14.18: the seeded thread of ACCT_A.
const THREAD_A: &str = "01900000-0000-7000-8000-00000007a001";
const ACCT_A3: &str = "01900000-0000-7000-8000-00000001a003";
/// P14.01: an open invitation of A (to a person outside every organization) that the sweep withdraws.
const SWEEP_INVITATION: &str = "01900000-0000-7000-8000-00000003a0f1";
/// P14.25: an empty team of A for the team-member operations.
const SWEEP_TEAM: &str = "01900000-0000-7000-8000-00000005a0f1";
/// P14.25: a live `send_as` grant of A's owner on ACCT_A3 that the sweep revokes (ACCT_A2 is disconnected earlier).
const SWEEP_GRANT: &str = "01900000-0000-7000-8000-00000006a0f2";
/// P14.01: the person invited by [`SWEEP_INVITATION`].
const SWEEP_INVITEE: &str = "01900000-0000-7000-8000-0000000f0f01";
/// P14.09: operations an agent may run in its own organization on its member's own data (no A resource named).
const AGENT_OWN: &[&str] = &[
    "getMe",
    "getNotificationPreviews",
    "getEntitlements",
    "listModels",
    "getCredits",
    "getAiConsent",
    // P17.15: its member's own product telemetry choice (read only; recording it is the member's own act).
    "getTelemetryConsent",
    "getWorkingHours",
    "listSmartBoxes",
    "createSmartBox",
    "listReminders",
    "listScheduledSends",
    "listApprovals",
    "listWebhooks",
    // P12.11: its member's own BYOK key list (metadata; this fixture configures no BYOK).
    "listByokKeys",
    // P14.18: the events its member may receive (in its own organization: B's, or A's organization-wide ones).
    "listEvents",
];

/// P10.04: a minimal custom box definition (contracts/box-schema).
fn box_definition(name: &str) -> String {
    format!(
        r#"{{"name":"{name}","version":1,"semantic":[{{"label":"a customer asks for payment","min_score":0.8}}],"action":"view_only"}}"#
    )
}

/// P14.10: a minimal draft-only automation policy on `account` (contracts/policy-schema).
fn automation_definition(account: &str) -> String {
    let expires = service::streams::rfc3339_ms(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock")
            .as_millis() as i64
            + 30 * 86_400_000,
    );
    format!(
        r#"{{"name":"Ack","account_id":"{account}","trigger":{{"type":"message.received"}},"conditions":{{"sender_allowlist":["example.org"]}},"allowed_actions":["draft"],"send_mode":"draft_only","max_drafts_per_day":5,"max_drafts_per_thread":1,"expires_at":"{expires}"}}"#
    )
}

/// P8.16 drafts of ACCT_A: created by the allowed createDraft call, edited by updateDraft, sent by sendDraft, and
/// one whose send is cancelled by cancelOperation.
const NEW_DRAFT: &str = "01900000-0000-7000-8000-0000000dd001";
const EDIT_DRAFT: &str = "01900000-0000-7000-8000-0000000dd002";
/// P21.05: deleted by the allowed deleteDraft call.
const DELETE_DRAFT: &str = "01900000-0000-7000-8000-0000000dd0de";
const SEND_DRAFT: &str = "01900000-0000-7000-8000-0000000dd003";
const CANCEL_DRAFT: &str = "01900000-0000-7000-8000-0000000dd004";

fn draft_content() -> wire::DraftContent {
    wire::DraftContent {
        to: vec!["b@example.test".to_owned()],
        cc: Vec::new(),
        bcc: None,
        subject: "s".to_owned(),
        body_text: "b".to_owned(),
        body_html: None,
        inline_parts: None,
        from: None,
    }
}

fn create_draft_body(account: &str, draft: &str) -> wire::CreateDraftRequest {
    wire::CreateDraftRequest {
        attachments: None,
        original_message_id: None,
        draft_id: draft.to_owned(),
        account_id: account.to_owned(),
        content: draft_content(),
    }
}

/// A two-part message (text + PDF attachment) the fake provider serves as `MSG_A[0]`.
fn stream_message() -> Vec<u8> {
    b"Authentication-Results: mx.provider.test; dkim=pass header.d=news.example\r\n\
DKIM-Signature: v=1; d=news.example; h=from:list-unsubscribe:list-unsubscribe-post; b=x\r\n\
List-Unsubscribe: <https://news.example/u>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n\
From: a@example.test\r\nTo: b@example.test\r\nSubject: s\r\nMIME-Version: 1.0\r\n\
Content-Type: multipart/mixed; boundary=\"b\"\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n\
Hello\r\n--b\r\nContent-Type: application/pdf\r\nContent-Disposition: attachment; filename=\"a.pdf\"\r\n\
Content-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n\
--b\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>Hello</p><img src=\"https://cdn.example/a.png\">\r\n--b--\r\n"
        .to_vec()
}

/// P8.20: an outbound port that answers every image with a PNG and accepts every one-click POST.
struct StubRemote;

impl service::remote::RemoteFetch for StubRemote {
    fn fetch_image<'a>(
        &'a self,
        _: &'a str,
        _: &'a service::remote::RemoteLimits,
    ) -> service::remote::FetchFuture<'a, Vec<u8>> {
        Box::pin(async { Ok(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".to_vec()) })
    }

    fn one_click<'a>(
        &'a self,
        _: &'a str,
        _: &'a service::remote::RemoteLimits,
    ) -> service::remote::FetchFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
}

/// A request for operation `op_id` in organization `org` on account `account`, or `None` for an operation this
/// test does not know (which fails the test: every contract operation needs a case).
fn request_for(
    op_id: &str,
    org: Option<&str>,
    account: &str,
    cursor: &str,
    op: &str,
    key: &str,
    grants: &Grants,
) -> Option<wire::Request> {
    Some(match op_id {
        "getHealth" => wire::get_health_request(None),
        "getCapabilities" => wire::get_capabilities_request(None),
        "getMe" => wire::get_me_request(None, org),
        // P15.01: the request organization's plan.
        "getEntitlements" => wire::get_entitlements_request(None, org),
        // P8 review r1: the organization's readable mailbox accounts.
        "listAccounts" => wire::list_accounts_request(None, org),
        "listModels" => wire::list_models_request(None, org),
        // P13.06: the caller's own AI consent in the organization.
        "getAiConsent" => wire::get_ai_consent_request(None, org),
        // P15.02: the organization's managed AI credits.
        "getCredits" => wire::get_credits_request(None, org),
        "setAiConsent" => {
            wire::set_ai_consent_request(key, None, org, &wire::AiConsentChange { granted: false })
        }
        // P17.15: the caller's own product telemetry choice and events; the operator endpoints.
        "getTelemetryConsent" => wire::get_telemetry_consent_request(None, org),
        "setTelemetryConsent" => wire::set_telemetry_consent_request(
            key,
            None,
            org,
            &wire::TelemetryConsentChange { opted_in: false },
        ),
        "recordTelemetryEvent" => wire::record_telemetry_event_request(
            key,
            None,
            org,
            &wire::TelemetryEvent {
                event: "important.missed_reported".to_owned(),
                surface: Some(wire::TelemetryEventSurface::Web),
                app_version: None,
                days_since_install: None,
                duration_ms: None,
                count: None,
                plan: None,
            },
        ),
        "getOperatorMetrics" => wire::get_operator_metrics_request(None),
        "listAiKillSwitches" => wire::list_ai_kill_switches_request(None),
        "changeAiKillSwitch" => wire::change_ai_kill_switch_request(
            key,
            None,
            &wire::AiKillSwitchChange {
                action: wire::AiKillSwitchChangeAction::Kill,
                scope: wire::AiKillSwitchChangeScope::Deployment,
                organization_id: None,
            },
        ),
        "getAccountSnapshot" => wire::get_account_snapshot_request(account, None, None, None, org),
        "getAccountChanges" => wire::get_account_changes_request(account, cursor, None, None, org),
        "createAction" => {
            wire::create_action_request(key, None, org, &action(account, &[MSG_A[0]], true))
        }
        "getBackfill" => wire::get_backfill_request(account, None, org),
        "setBackfillPlan" => wire::set_backfill_plan_request(
            account,
            key,
            None,
            org,
            &wire::BackfillPlanRequest {
                recent_since: "2026-12-01T00:00:00Z".to_owned(),
                history_since: None,
                full_archive: false,
            },
        ),
        // Runs after setBackfillPlan (contract order), so the owner's call finds a live backfill to pause.
        "controlBackfill" => wire::control_backfill_request(
            account,
            key,
            None,
            org,
            &wire::BackfillControlRequest {
                status: wire::BackfillControlRequestStatus::Paused,
            },
        ),
        "getOperation" => wire::get_operation_request(op, None, org),
        "cancelOperation" => wire::cancel_operation_request(&grants.send_op, key, None, org),
        "createDraft" => {
            wire::create_draft_request(key, None, org, &create_draft_body(account, NEW_DRAFT))
        }
        "getDraft" => wire::get_draft_request(EDIT_DRAFT, None, None, org),
        "updateDraft" => wire::update_draft_request(
            EDIT_DRAFT,
            key,
            None,
            org,
            &wire::UpdateDraftRequest {
                attachments: None,
                original_message_id: None,
                base_revision: 1,
                content: draft_content(),
            },
        ),
        "deleteDraft" => wire::delete_draft_request(DELETE_DRAFT, key, None, org),
        // P12.19: after updateDraft (revision 2) in contract order.
        "addDraftAttachment" => wire::add_draft_attachment_request(
            EDIT_DRAFT,
            2,
            key,
            "rapor.pdf",
            None,
            org,
            Some("application/pdf"),
            b"%PDF-1.7",
        ),
        "sendDraft" => wire::send_draft_request(
            SEND_DRAFT,
            key,
            None,
            org,
            &wire::SendDraftRequest {
                draft_revision: 1,
                send_at: None,
                undo_window_seconds: None,
                approval_id: None,
            },
        ),
        "searchMail" => wire::search_mail_request(
            key,
            None,
            org,
            &wire::SearchRequest {
                account_ids: vec![account.to_owned()],
                folder_id: None,
                text: Some("hello".to_owned()),
                from: None,
                to: None,
                subject: None,
                after: None,
                before: None,
                has_attachment: None,
                unread: None,
                exclude_junk_trash: None,
                limit: None,
            },
        ),
        // P13.01: one message of one account.
        // P13.05: one AI request over one message of one account.
        "createAiRequest" => wire::create_ai_request_request(
            key,
            None,
            org,
            &wire::AiRequest {
                task: wire::AiTask::Summary,
                account_id: account.to_owned(),
                message_ids: Some(vec![MSG_A[0].to_owned()]),
                draft_text: None,
                instruction: None,
                target_language: None,
                model_id: None,
                allow_provider_switch: None,
                max_output_tokens: None,
                output_schema: None,
            },
        ),
        // P13.07: one AI search over one account with one local candidate.
        "aiSearch" => wire::ai_search_request(
            key,
            None,
            org,
            &wire::AiSearchRequest {
                account_id: account.to_owned(),
                question: "When is it due?".to_owned(),
                query: None,
                local_message_ids: Some(vec![MSG_A[0].to_owned()]),
                local_complete: Some(true),
                target_language: None,
                model_id: None,
                allow_provider_switch: None,
                max_output_tokens: None,
            },
        ),
        "getMessageContext" => wire::get_message_context_request(
            key,
            None,
            org,
            &wire::ContextRequest {
                account_id: account.to_owned(),
                message_id: MSG_A[0].to_owned(),
                representation: wire::ContextRepresentation::RelevantText,
                max_tokens: None,
                max_raw_bytes: None,
            },
        ),
        "getStreamGrant" => {
            wire::get_stream_grant_request(account, MSG_A[0], "body", None, None, org)
        }
        "getMessageBody" => {
            wire::get_message_body_request(account, MSG_A[0], &grants.body, None, org)
        }
        "getMessageSource" => {
            wire::get_message_source_request(account, MSG_A[0], &grants.raw, None, org)
        }
        "getAttachment" => {
            wire::get_attachment_request(account, MSG_A[0], "2", &grants.part, None, org)
        }
        // P14.20: the attachment descriptors of a message.
        "listAttachments" => wire::list_attachments_request(account, MSG_A[0], None, org),
        // P16.22: the envelopes of messages of the account.
        "getMessageEnvelopes" => wire::get_message_envelopes_request(
            account,
            key,
            None,
            org,
            &wire::EnvelopeRequest {
                message_ids: vec![MSG_A[0].to_owned()],
                parts: None,
            },
        ),
        "getRemoteImage" => wire::get_remote_image_request(account, MSG_A[0], "0", None, org),
        "unsubscribeMessage" => {
            wire::unsubscribe_message_request(account, MSG_A[0], key, None, org)
        }
        // P10.01: the message names its account; a message correction needs no sender.
        "changeClassificationOverride" => wire::change_classification_override_request(
            MSG_A[2],
            key,
            None,
            org,
            &wire::OverrideRequest {
                kind: wire::OverrideKind::MessageCorrection,
                clear: None,
                importance: Some(wire::OverrideRequestImportance::Important),
                categories: None,
                tasks: None,
            },
        ),
        "connectAccount" => wire::connect_account_request(
            key,
            None,
            org,
            &connect_body(&format!("{key}@icloud.com")),
        ),
        // P12.12: this fixture has no discovery (tests/account_discovery.rs has one): the owner gets 503.
        "discoverAccountSettings" => wire::discover_account_settings_request(
            key,
            None,
            org,
            &wire::DiscoverAccountRequest {
                email: "me@posta.example.org".to_owned(),
            },
        ),
        // P12.21: the From picker reads ACCT_A (JMAP: its own address); the alias changes go to the IMAP ACCT_A3.
        "listSenderAddresses" => wire::list_sender_addresses_request(account, None, org),
        "addSenderAlias" => wire::add_sender_alias_request(
            if account == ACCT_A { ACCT_A3 } else { account },
            key,
            None,
            org,
            &wire::AddSenderAliasRequest {
                address: format!("{key}@alpha.test"),
            },
        ),
        "setSenderName" => wire::set_sender_name_request(
            account,
            key,
            None,
            org,
            &wire::SetSenderNameRequest {
                name: "Sweep Name".to_owned(),
            },
        ),
        "removeSenderAlias" => wire::remove_sender_alias_request(
            if account == ACCT_A { ACCT_A3 } else { account },
            &grants.alias_remove,
            key,
            None,
            org,
        ),
        "verifySenderAlias" => wire::verify_sender_alias_request(
            if account == ACCT_A { ACCT_A3 } else { account },
            &grants.alias_verify,
            key,
            None,
            org,
        ),
        // ACCT_A stays for the other operations: disconnect the owner's second account.
        "disconnectAccount" => wire::disconnect_account_request(
            if account == ACCT_A { ACCT_A2 } else { account },
            key,
            None,
            org,
        ),
        // P20.13: the account is connected, so its owner gets 409 (tests/account_credential.rs renews one).
        "renewAccountCredential" => wire::renew_account_credential_request(
            account,
            key,
            None,
            org,
            &wire::RenewAccountCredentialRequest {
                auth_method: wire::CredentialMethod::AppPassword,
                secret: APP_SECRET.to_owned(),
            },
        ),
        // P8.13: this fixture has no mail OAuth provider (tests/mailbox_oauth.rs has one): the owner gets 503.
        "authorizeAccountOAuth" => wire::authorize_account_o_auth_request(
            account,
            key,
            None,
            org,
            &wire::AccountOAuthAuthorizeRequest {
                redirect_uri: "https://app.towhom.test/accounts/oauth".to_owned(),
                state: "client-state".to_owned(),
            },
        ),
        "accountOAuthCallback" => wire::account_o_auth_callback_request(
            "provider-state",
            Some("c"),
            None,
            None,
            None,
            None,
        ),
        // P6.11: sign-in is public; this fixture has no identity provider (tests/sign_in.rs has one).
        "authorizeSignIn" => wire::authorize_sign_in_request(
            "code",
            "https://app.towhom.test/auth/callback",
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            "S256",
            "client-state",
            "device-1",
            "web",
            None,
            None,
            None,
        ),
        "signInCallback" => {
            wire::sign_in_callback_request("idp-state", Some("c"), None, None, None)
        }
        "requestToken" => wire::request_token_request(
            key,
            None,
            &wire::TokenRequest {
                grant_type: wire::TokenGrantType::RefreshToken,
                code: None,
                code_verifier: None,
                redirect_uri: None,
                refresh_token: Some("twr_unknown".to_owned()),
            },
        ),
        // P10.04: the owner's boxes (a box is view state: no account in the path; foreign callers see nothing).
        "listSmartBoxes" => wire::list_smart_boxes_request(None, org),
        "createSmartBox" => wire::create_smart_box_request(
            key,
            None,
            org,
            &wire::SmartBoxCreate {
                definition: box_definition("new"),
            },
        ),
        "getSmartBox" => wire::get_smart_box_request(&grants.smart_box, None, org),
        "updateSmartBox" => wire::update_smart_box_request(
            &grants.smart_box,
            key,
            None,
            org,
            &wire::SmartBoxUpdate {
                definition: None,
                confirm: Some(true),
            },
        ),
        "deleteSmartBox" => wire::delete_smart_box_request(&grants.smart_box_del, key, None, org),
        "previewSmartBox" => wire::preview_smart_box_request(&grants.smart_box, None, org),
        // P25.03: the owner's own folders (no account in the path; foreign callers see nothing).
        "listUserFolders" => wire::list_user_folders_request(None, org),
        "createUserFolder" => {
            wire::create_user_folder_request(key, None, org, &folder_create(FOLDER_NEW, "New"))
        }
        "updateUserFolder" => wire::update_user_folder_request(
            FOLDER_KEEP,
            key,
            None,
            org,
            // No change, so the folder keeps revision 1 for saveUserFolderFilter.
            &wire::UserFolderUpdate {
                notify: Some(false),
                ..folder_update()
            },
        ),
        "deleteUserFolder" => wire::delete_user_folder_request(FOLDER_DEL, key, None, org),
        "saveUserFolderFilter" => wire::save_user_folder_filter_request(
            FOLDER_KEEP,
            key,
            None,
            org,
            Some("\"1\""),
            &wire::UserFolderFilter {
                definition: r#"{"version":1,"senders":[{"kind":"domain","value":"firma.example"}],"cards":[],"except":{"senders":[],"rows":[]}}"#.to_owned(),
            },
        ),
        // P25.04: a change that needs no message, its history and the undo of what the sweep deleted before.
        "listFolderOperations" => {
            wire::list_folder_operations_request(FOLDER_KEEP, None, None, org)
        }
        "applyFolderOperation" => wire::apply_folder_operation_request(
            key,
            None,
            org,
            &wire::FolderOperationRequest {
                changes: vec![folder_resume(FOLDER_KEEP)],
            },
        ),
        "undoFolderOperation" => {
            wire::undo_folder_operation_request(&grants.folder_operation, key, None, org)
        }
        // P14.10: the owner's automation policies (a policy names its account in the definition; foreign callers see
        // nothing). The owner enables, then kills (contract order), then dry-runs the revoked policy.
        "listAutomations" => wire::list_automations_request(None, org),
        "createAutomation" => wire::create_automation_request(
            key,
            None,
            org,
            &wire::AutomationPolicyCreate {
                definition: automation_definition(account),
            },
        ),
        "getAutomation" => wire::get_automation_request(&grants.automation, None, org),
        "updateAutomation" => wire::update_automation_request(
            &grants.automation,
            key,
            None,
            org,
            &wire::AutomationPolicyUpdate {
                revision: 1,
                definition: None,
                status: Some(wire::AutomationPolicyUpdateStatus::Enabled),
            },
        ),
        "killAutomation" => wire::kill_automation_request(&grants.automation, key, None, org),
        "dryRunAutomation" => wire::dry_run_automation_request(&grants.automation, None, org),
        // P12.04: reminders are the caller's view state (any grant on the account); working hours are the caller's
        // own profile setting; the scheduled-send list covers the accounts the caller reads.
        "listReminders" => wire::list_reminders_request(None, org),
        "createReminder" => wire::create_reminder_request(
            key,
            None,
            org,
            &wire::ReminderCreate {
                kind: wire::ReminderKind::Snooze,
                account_id: account.to_owned(),
                message_id: Some(MSG_A[1].to_owned()),
                thread_id: None,
                due_at: "2030-01-07T09:00:00Z".to_owned(),
            },
        ),
        "cancelReminder" => wire::cancel_reminder_request(&grants.reminder, key, None, org),
        "getWorkingHours" => wire::get_working_hours_request(None, org),
        "setWorkingHours" => wire::set_working_hours_request(
            key,
            None,
            org,
            &wire::WorkingHoursChange {
                enabled: true,
                time_zone: Some("Europe/Istanbul".to_owned()),
                days: Some(vec![1, 2, 3, 4, 5]),
                start_minute: Some(540),
                end_minute: Some(1080),
            },
        ),
        "listScheduledSends" => wire::list_scheduled_sends_request(None, org),
        // P12.11: the caller's own BYOK keys (this fixture configures no BYOK: 503 after authorization), the export
        // and the step-up deletion request (tests/privacy.rs covers them end to end).
        "listByokKeys" => wire::list_byok_keys_request(None, org),
        "putByokKey" => wire::put_byok_key_request(
            "own",
            key,
            None,
            org,
            &wire::ByokKeyPut {
                key: "canary-BYOK-sweep-123".to_owned(),
                base_url: None,
                consent: wire::ByokConsentInput {
                    accepted: true,
                    version: "byok-consent-2026-12".to_owned(),
                },
            },
        ),
        "revokeByokKey" => wire::revoke_byok_key_request("own", key, None, org),
        "exportAccountData" => wire::export_account_data_request(key, None, org),
        "requestAccountDeletion" => wire::request_account_deletion_request(key, None, org),
        // P12.07: the caller's own sessions; the revoke targets a second session of the owner of A (never the
        // requesting one, so the owner's token keeps working for the operations after it).
        "listSessions" => wire::list_sessions_request(None, org),
        "revokeSession" => wire::revoke_session_request(OWNER_A_SECOND_SESSION, key, None, org),
        // P10.13: the owner's own device; the delete removes what the register stored (operation order).
        "registerPush" => wire::register_push_request(
            "push-device",
            key,
            None,
            org,
            &wire::PushRegistration {
                platform: "web".to_owned(),
                subscription: wire::PushSubscription {
                    channel: wire::PushChannel::WebPush,
                    endpoint: Some("https://push.example.test/send/e".to_owned()),
                    p256dh: Some(format!("BA{}", "A".repeat(85))),
                    auth: Some("A".repeat(22)),
                    token: None,
                },
            },
        ),
        "unregisterPush" => wire::unregister_push_request("push-device", key, None, org),
        "getNotificationPreviews" => wire::get_notification_previews_request(None, org),
        "setNotificationPreviews" => wire::set_notification_previews_request(
            key,
            None,
            org,
            &wire::NotificationPreviewsChange { granted: true },
        ),
        // P14.01 (KR40): members, invitations and the audit trail. The invite targets the outsider; the role change
        // is a desired state on A's team member (no change); the removal withdraws a seeded open invitation; the
        // accept repeats the owner's own active membership (answered again); the own invitation list ignores the
        // organization.
        "listMemberships" => wire::list_memberships_request(None, org),
        "inviteMember" => wire::invite_member_request(
            key,
            None,
            org,
            &wire::MemberInvite {
                user_id: U_OUTSIDER.to_owned(),
                role: wire::AssignableRole::Member,
            },
        ),
        "changeMembershipRole" => wire::change_membership_role_request(
            "01900000-0000-7000-8000-00000003a003",
            key,
            None,
            org,
            &wire::MembershipRoleChange {
                role: wire::AssignableRole::Member,
            },
        ),
        "removeMembership" => wire::remove_membership_request(SWEEP_INVITATION, key, None, org),
        "acceptMembership" => {
            wire::accept_membership_request("01900000-0000-7000-8000-00000003a001", key, None, org)
        }
        "listMyInvitations" => wire::list_my_invitations_request(None, org),
        "listAuditEvents" => wire::list_audit_events_request(None, None, None, org),
        // P14.18: the mail read surface and the event replay.
        "listFolders" => wire::list_folders_request(account, None, org),
        "listMessages" => wire::list_messages_request(account, None, None, None, None, org),
        "getThread" => wire::get_thread_request(THREAD_A, None, None, None, org),
        "listEvents" => wire::list_events_request(None, None, None, org),
        "listAgentGrants" => wire::list_agent_grants_request(None, org),
        "createAgentGrant" => wire::create_agent_grant_request(
            key,
            None,
            org,
            &wire::AgentGrantCreate {
                principal_id: "agent".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["sync:read".to_owned()],
                account_ids: vec![account.to_owned()],
                expires_at: None,
            },
        ),
        "revokeAgentGrant" => wire::revoke_agent_grant_request(&grants.agent_grant, key, None, org),
        // P14.12: a pending MCP authorization lives in the API process; this fixture serves no MCP OAuth.
        "getMcpAuthorization" => wire::get_mcp_authorization_request("e17-request", None, org),
        "decideMcpAuthorization" => wire::decide_mcp_authorization_request(
            "e17-request",
            key,
            None,
            org,
            &wire::McpAuthorizationDecision {
                decision: wire::McpAuthorizationDecisionDecision::Deny,
                scopes: None,
                account_ids: None,
                expires_at: None,
            },
        ),
        "listApprovals" => wire::list_approvals_request(None, org),
        "requestApproval" => wire::request_approval_request(
            key,
            None,
            org,
            &wire::ApprovalCreate {
                draft_id: grants.approval_draft.clone(),
                draft_revision: 2,
                content: wire::DraftContent {
                    to: vec!["to@example.test".to_owned()],
                    cc: Vec::new(),
                    bcc: None,
                    subject: "s".to_owned(),
                    body_text: "b".to_owned(),
                    body_html: None,
                    inline_parts: None,
                    from: None,
                },
                expires_in_s: None,
            },
        ),
        "getApproval" => wire::get_approval_request(&grants.approval, None, org),
        "listWebhooks" => wire::list_webhooks_request(None, org),
        "createWebhook" => wire::create_webhook_request(
            key,
            None,
            org,
            &wire::WebhookCreate {
                url: format!("{}/hook", grants.receiver),
                event_types: vec!["approval.decided".to_owned()],
                account_ids: Some(vec![account.to_owned()]),
            },
        ),
        "deleteWebhook" => wire::delete_webhook_request(&grants.webhook_del, key, None, org),
        "rotateWebhookSecret" => {
            wire::rotate_webhook_secret_request(&grants.webhook, key, None, org)
        }
        "listWebhookDeliveries" => {
            wire::list_webhook_deliveries_request(&grants.webhook, None, org)
        }
        "replayWebhookDelivery" => wire::replay_webhook_delivery_request(
            &grants.webhook,
            &grants.webhook_delivery,
            key,
            None,
            org,
        ),
        "decideApproval" => wire::decide_approval_request(
            &grants.approval,
            key,
            None,
            org,
            &wire::ApprovalDecision {
                decision: wire::ApprovalVerdict::Deny,
                payload_hash: grants.approval_hash.clone(),
            },
        ),
        // P14.25: organizations, teams, mailbox grants and policies. The team-member operations use a seeded empty team
        // (put, then delete in contract order); the grant goes to the owner on the named account; the revocation
        // targets a seeded grant; the policy is an organization notification-previews policy.
        "listOrganizations" => wire::list_organizations_request(None, org),
        "createOrganization" => wire::create_organization_request(
            key,
            None,
            org,
            &wire::OrganizationCreate {
                name: "Sweep Co".to_owned(),
            },
        ),
        "listTeams" => wire::list_teams_request(None, org),
        "createTeam" => wire::create_team_request(
            key,
            None,
            org,
            &wire::TeamCreate {
                name: "Sweep".to_owned(),
            },
        ),
        "putTeamMember" => wire::put_team_member_request(
            SWEEP_TEAM,
            "01900000-0000-7000-8000-00000003a002",
            key,
            None,
            org,
            &wire::TeamMemberPut {
                role: wire::TeamRole::Member,
            },
        ),
        "removeTeamMember" => wire::remove_team_member_request(
            SWEEP_TEAM,
            "01900000-0000-7000-8000-00000003a002",
            key,
            None,
            org,
        ),
        "listMailboxGrants" => wire::list_mailbox_grants_request(Some(account), None, org),
        "createMailboxGrant" => wire::create_mailbox_grant_request(
            key,
            None,
            org,
            &wire::MailboxGrantCreate {
                account_id: account.to_owned(),
                grantee_type: wire::GranteeType::Member,
                grantee_id: "01900000-0000-7000-8000-00000003a001".to_owned(),
                scope: wire::MailboxGrantScope::Draft,
                expires_at: None,
            },
        ),
        "revokeMailboxGrant" => wire::revoke_mailbox_grant_request(SWEEP_GRANT, key, None, org),
        "listPolicies" => wire::list_policies_request(None, org),
        "putPolicy" => wire::put_policy_request(
            key,
            None,
            org,
            &wire::PolicyPut {
                scope: wire::PolicyScope::Organization,
                team_id: None,
                membership_id: None,
                kind: wire::PolicyKind::NotificationPreviews,
                document: r#"{"allowed": true}"#.to_owned(),
                enabled: true,
                expected_revision: None,
            },
        ),
        _ => return None,
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn every_operation_is_served_and_cross_tenant_safe() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    mail.deliver(ORG_A, ACCT_A, "M0", stream_message());
    f.store_email(ORG_A, ACCT_A, "a@example.test").await;
    let service = f
        .service
        .clone()
        .with_streams(mail.streams(Default::default()))
        .with_drafts(mail.drafts(f.app_pool().clone()))
        .with_remote(service::remote::RemoteConfig::new(
            Box::new(StubRemote),
            service::remote::RemoteLimits::default(),
            vec!["mx.provider.test".to_owned()],
        ))
        .with_search(mail.search(Default::default()))
        .with_webhooks(loopback_webhooks());
    let app = router(service, InstanceConfig::default());
    let owner = token(U_OWNER_A);
    // P12.07: a second session of the owner of A for revokeSession.
    f.exec(&format!(
        "INSERT INTO auth_sessions (id, user_id, device_id, platform, authenticated_at, expires_at)
         VALUES ('{OWNER_A_SECOND_SESSION}', '{U_OWNER_A}', 'second-device', 'linux', now(), now() + interval '1 day')"
    ))
    .await;

    // The owner's stream grants for the stream endpoints.
    let mut grants = Grants {
        body: String::new(),
        raw: String::new(),
        part: String::new(),
        send_op: String::new(),
        smart_box: String::new(),
        smart_box_del: String::new(),
        reminder: String::new(),
        agent_grant: String::new(),
        approval_draft: "01900000-0000-7000-8000-0000000ea0a1".to_owned(),
        approval: String::new(),
        approval_hash: String::new(),
        receiver: webhook_echo_receiver().await,
        webhook: String::new(),
        webhook_delivery: "01900000-0000-7000-8000-0000000ed001".to_owned(),
        webhook_del: String::new(),
        automation: String::new(),
        alias_remove: String::new(),
        alias_verify: String::new(),
        folder_operation: String::new(),
    };
    // P14.05: two endpoints of the owner; a dead delivery of the first to replay.
    for (key, slot) in [("seed-webhook", 0), ("seed-webhook-del", 1)] {
        let r = send(
            &app,
            wire::create_webhook_request(
                key,
                None,
                Some(ORG_A),
                &wire::WebhookCreate {
                    url: format!("{}/hook", grants.receiver),
                    event_types: vec!["approval.decided".to_owned()],
                    account_ids: None,
                },
            ),
            Some(&owner),
        )
        .await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let id = r
            .decode_as(wire::create_webhook_decode)
            .expect("webhook")
            .webhook
            .webhook_id;
        if slot == 0 {
            grants.webhook = id;
        } else {
            grants.webhook_del = id;
        }
    }
    f.exec(&format!(
        "INSERT INTO webhook_events (id, organization_id, mailbox_account_id, event_type, schema_version, occurred_at)
         VALUES ('01900000-0000-7000-8000-0000000ee001', '{ORG_A}', '{ACCT_A}', 'approval.decided', 1, now());
         INSERT INTO webhook_deliveries (id, organization_id, endpoint_id, event_id, status, attempt)
         VALUES ('{}', '{ORG_A}', '{}', '01900000-0000-7000-8000-0000000ee001', 'dead', 8);",
        grants.webhook_delivery, grants.webhook
    ))
    .await;
    // P14.03: a pending approval: the owner's draft, a REST agent with mail:send asks for it.
    let r = send(
        &app,
        wire::create_draft_request(
            "seed-approval-draft",
            None,
            Some(ORG_A),
            &wire::CreateDraftRequest {
                attachments: None,
                original_message_id: None,
                draft_id: grants.approval_draft.clone(),
                account_id: ACCT_A.to_owned(),
                content: wire::DraftContent {
                    to: Vec::new(),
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
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
    let r = send(
        &app,
        wire::create_agent_grant_request(
            "seed-approval-agent",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "approval agent".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["mail:send".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let approval_agent = r
        .decode_as(wire::create_agent_grant_decode)
        .expect("agent grant")
        .token;
    let r = send(
        &app,
        wire::request_approval_request(
            "seed-approval",
            None,
            None,
            &wire::ApprovalCreate {
                draft_id: grants.approval_draft.clone(),
                draft_revision: 1,
                content: wire::DraftContent {
                    to: vec!["to@example.test".to_owned()],
                    cc: Vec::new(),
                    bcc: None,
                    subject: "s".to_owned(),
                    body_text: "b".to_owned(),
                    body_html: None,
                    inline_parts: None,
                    from: None,
                },
                expires_in_s: None,
            },
        ),
        Some(&approval_agent),
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let approval = r
        .decode_as(wire::request_approval_decode)
        .expect("approval");
    grants.approval = approval.approval_id;
    grants.approval_hash = approval.payload_hash;
    // P12.04: the owner's snooze for cancelReminder.
    let r = send(
        &app,
        wire::create_reminder_request(
            "seed-reminder",
            None,
            Some(ORG_A),
            &wire::ReminderCreate {
                kind: wire::ReminderKind::Snooze,
                account_id: ACCT_A.to_owned(),
                message_id: Some(MSG_A[0].to_owned()),
                thread_id: None,
                due_at: "2030-01-07T09:00:00Z".to_owned(),
            },
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    grants.reminder = r
        .decode_as(wire::create_reminder_decode)
        .expect("reminder")
        .reminder_id;
    // P14.02: the owner's agent grant for revokeAgentGrant.
    let r = send(
        &app,
        wire::create_agent_grant_request(
            "seed-agent-grant",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "seed agent".to_owned(),
                audience: wire::AgentAudience::Mcp,
                scopes: vec!["mail:metadata".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    grants.agent_grant = r
        .decode_as(wire::create_agent_grant_decode)
        .expect("agent grant")
        .grant
        .grant_id;
    // P10.04: the owner's boxes for the box endpoints.
    for (n, slot) in [("keep", 0), ("delete", 1)] {
        let r = send(
            &app,
            wire::create_smart_box_request(
                &format!("seed-box-{n}"),
                None,
                Some(ORG_A),
                &wire::SmartBoxCreate {
                    definition: box_definition(n),
                },
            ),
            Some(&owner),
        )
        .await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let id = r.decode_as(wire::create_smart_box_decode).expect("box").id;
        if slot == 0 {
            grants.smart_box = id;
        } else {
            grants.smart_box_del = id;
        }
    }
    // P25.03: the owner's folders for the folder endpoints.
    for (id, name) in [(FOLDER_KEEP, "Keep"), (FOLDER_DEL, "Delete")] {
        let r = send(
            &app,
            wire::create_user_folder_request(
                &format!("seed-folder-{name}"),
                None,
                Some(ORG_A),
                &folder_create(id, name),
            ),
            Some(&owner),
        )
        .await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    }
    let r = send(
        &app,
        wire::apply_folder_operation_request(
            "seed-folder-operation",
            None,
            Some(ORG_A),
            &wire::FolderOperationRequest {
                changes: vec![folder_resume(FOLDER_KEEP)],
            },
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    grants.folder_operation = r
        .decode_as(wire::apply_folder_operation_decode)
        .expect("operation")
        .operation_id;
    // P14.10: the owner's policy for the automation endpoints; the dry run needs the account's own address.
    f.store_email(ORG_A, ACCT_A, "owner@alpha.test").await;
    let r = send(
        &app,
        wire::create_automation_request(
            "seed-automation",
            None,
            Some(ORG_A),
            &wire::AutomationPolicyCreate {
                definition: automation_definition(ACCT_A),
            },
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    grants.automation = r
        .decode_as(wire::create_automation_decode)
        .expect("automation")
        .id;
    // Drafts for the draft endpoints and a send to cancel (P8.16).
    for d in [EDIT_DRAFT, SEND_DRAFT, CANCEL_DRAFT, DELETE_DRAFT] {
        let r = send(
            &app,
            wire::create_draft_request("seed", None, Some(ORG_A), &create_draft_body(ACCT_A, d)),
            Some(&owner),
        )
        .await;
        assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
    }
    let r = send(
        &app,
        wire::send_draft_request(
            CANCEL_DRAFT,
            "seed-send",
            None,
            Some(ORG_A),
            &wire::SendDraftRequest {
                draft_revision: 1,
                send_at: None,
                undo_window_seconds: None,
                approval_id: None,
            },
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 202, "{}", String::from_utf8_lossy(&r.body));
    grants.send_op = r
        .decode_as(wire::send_draft_decode)
        .expect("send")
        .operation_id;
    for (target, part) in [("body", None), ("raw", None), ("attachment", Some("2"))] {
        let r = send(
            &app,
            wire::get_stream_grant_request(ACCT_A, MSG_A[0], target, part, None, Some(ORG_A)),
            Some(&owner),
        )
        .await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let g = r.decode_as(wire::get_stream_grant_decode).expect("grant");
        if part.is_some() {
            grants.part = g.grant;
        } else if target == "raw" {
            grants.raw = g.grant;
        } else {
            grants.body = g.grant;
        }
    }

    // Inputs the allowed calls need: a snapshot cursor and an operation of ACCT_A.
    let snap = send(
        &app,
        wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!(snap.status, 200, "{}", String::from_utf8_lossy(&snap.body));
    let snapshot = snap
        .decode_as(wire::get_account_snapshot_decode)
        .expect("snapshot");
    let created = send(
        &app,
        wire::create_action_request(
            "seed-op",
            None,
            Some(ORG_A),
            &action(ACCT_A, &[MSG_A[1]], true),
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(
        created.status,
        202,
        "{}",
        String::from_utf8_lossy(&created.body)
    );
    let op = created
        .decode_as(wire::create_action_decode)
        .expect("operation")
        .operation_id;

    // Denied principals: (user, organization header) — each must be 404 on every member endpoint.
    let denied: &[(&str, Option<&str>)] = &[
        (U_OWNER_B, Some(ORG_B)),        // another tenant, own organization
        (U_OWNER_B, Some(ORG_A)),        // another tenant naming A
        (U_OUTSIDER, Some(ORG_A)),       // no membership
        (U_OWNER_A, Some(ORG_UNKNOWN)),  // unknown organization
        (U_OWNER_A, Some("not-a-uuid")), // malformed organization
        (U_PERSONAL, None),              // personal organization, A's resources
    ];
    // P14.09 (E17): agent tokens get the same negatives. Every grantable scope plus `mail:send` (the approval-gated
    // operations then run up to the resource lookup): B's agent on B's account, and an agent of A's owner whose
    // grant lists only a third account of A, so every A resource here is unlisted to it.
    f.exec(&format!(
        "INSERT INTO mailbox_accounts (id, organization_id, kind, provider_preset, protocol, external_identity_hash,
                                       identity_key_version, email_enc, connection_state)
         VALUES ('{ACCT_A3}', '{ORG_A}', 'shared', 'fastmail', 'imap', decode(repeat('a3', 32), 'hex'), 1,
                 decode('01' || repeat('ab', 48), 'hex'), 'connected');
         INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     scope, granted_by_membership_id)
         VALUES ('01900000-0000-7000-8000-00000006a0a3', '{ORG_A}', '{ACCT_A3}', 'member',
                 '01900000-0000-7000-8000-00000003a001', 'manage', '01900000-0000-7000-8000-00000003a001');
         INSERT INTO users (id, identity_issuer, identity_subject)
         VALUES ('{SWEEP_INVITEE}', 'https://id.example.test', 'sweep-invitee');
         INSERT INTO memberships (id, organization_id, user_id, role, status, invited_by_membership_id)
         VALUES ('{SWEEP_INVITATION}', '{ORG_A}', '{SWEEP_INVITEE}', 'member', 'invited',
                 '01900000-0000-7000-8000-00000003a001');
         INSERT INTO teams (id, organization_id, name) VALUES ('{SWEEP_TEAM}', '{ORG_A}', 'Sweep team');
         INSERT INTO mailbox_grants (id, organization_id, mailbox_account_id, grantee_type, grantee_membership_id,
                                     scope, granted_by_membership_id)
         VALUES ('{SWEEP_GRANT}', '{ORG_A}', '{ACCT_A3}', 'member',
                 '01900000-0000-7000-8000-00000003a001', 'send_as', '01900000-0000-7000-8000-00000003a001');"
    ))
    .await;
    // P12.21: two declared aliases of ACCT_A3 (IMAP): one for removeSenderAlias, one already verified (as if its test
    // submission had been accepted) so verifySenderAlias answers without the provider.
    f.store_email(ORG_A, ACCT_A3, "third@alpha.test").await;
    for (n, address) in ["remove-me@alpha.test", "verified@alpha.test"]
        .iter()
        .enumerate()
    {
        let r = send(
            &app,
            wire::add_sender_alias_request(
                ACCT_A3,
                &format!("seed-alias-{n}"),
                None,
                Some(ORG_A),
                &wire::AddSenderAliasRequest {
                    address: (*address).to_owned(),
                },
            ),
            Some(&owner),
        )
        .await;
        assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
        let id = r
            .decode_as(wire::add_sender_alias_decode)
            .expect("alias")
            .alias_id
            .expect("alias id");
        if n == 0 {
            grants.alias_remove = id;
        } else {
            f.exec(&format!(
                "UPDATE sender_aliases SET status = 'verified', verified_at = now() WHERE id = '{id}'"
            ))
            .await;
            grants.alias_verify = id;
        }
    }
    let agent_scopes: Vec<String> = tenancy::scopes::AGENT_SCOPES
        .iter()
        .chain(&["mail:send"])
        .map(|s| (*s).to_owned())
        .collect();
    let mut agents: Vec<(&str, String, Option<&str>)> = Vec::new();
    for (label, user, org, account) in [
        ("B's agent", U_OWNER_B, ORG_B, ACCT_B),
        ("A's agent unlisted", U_OWNER_A, ORG_A, ACCT_A3),
    ] {
        let r = send(
            &app,
            wire::create_agent_grant_request(
                &format!("e17-{label}"),
                None,
                Some(org),
                &wire::AgentGrantCreate {
                    principal_id: label.to_owned(),
                    audience: wire::AgentAudience::Rest,
                    scopes: agent_scopes.clone(),
                    account_ids: vec![account.to_owned()],
                    expires_at: None,
                },
            ),
            Some(&token(user)),
        )
        .await;
        assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
        let t = r
            .decode_as(wire::create_agent_grant_decode)
            .expect("agent grant")
            .token;
        if user == U_OWNER_B {
            agents.push((label, t.clone(), Some(ORG_A))); // naming A
        }
        agents.push((label, t, None));
    }
    for spec in OPERATIONS {
        let allowed = request_for(
            spec.id,
            Some(ORG_A),
            ACCT_A,
            &snapshot.cursor,
            &op,
            &format!("ok-{}", spec.id),
            &grants,
        )
        .unwrap_or_else(|| panic!("operation {} has no case in this test: add one", spec.id));
        assert_eq!(
            (allowed.method, allowed.path.split('?').next().unwrap_or("")).0,
            spec.method
        );
        if spec.public {
            let r = send(&app, allowed, None).await;
            if spec.path.starts_with("/v1/auth/") || spec.id == "accountOAuthCallback" {
                // Served without a token; without a configured identity or mail OAuth provider the typed 503.
                assert_eq!(
                    (r.status, r.error_code().as_str()),
                    (503, "provider_unavailable"),
                    "{} is public",
                    spec.id
                );
            } else {
                assert_eq!(r.status, 200, "{} is public", spec.id);
            }
            continue;
        }
        if spec.scope == "operator" {
            // P17.15: operator endpoints answer the operator token only; this fixture configures none, so they do
            // not exist for anybody — no token, a member's or an agent's (tests/observability.rs covers them).
            let mut tokens: Vec<Option<String>> = vec![None, Some(owner.clone())];
            tokens.extend(agents.iter().map(|(_, a, _)| Some(a.clone())));
            for t in tokens {
                let r = send(
                    &app,
                    request_for(
                        spec.id,
                        None,
                        ACCT_A,
                        &snapshot.cursor,
                        &op,
                        "k-op",
                        &grants,
                    )
                    .unwrap(),
                    t.as_deref(),
                )
                .await;
                assert!(
                    matches!(
                        (r.status, r.error_code().as_str()),
                        (404, "not_found") | (403, "scope_required")
                    ),
                    "{}: {} {}",
                    spec.id,
                    r.status,
                    String::from_utf8_lossy(&r.body)
                );
                assert_ne!(r.status, 200);
            }
            continue;
        }
        // No token, a malformed token, an unknown token: 401 with the typed error.
        for t in [None, Some("garbage"), Some("twa_unknown")] {
            let r = send(
                &app,
                request_for(
                    spec.id,
                    Some(ORG_A),
                    ACCT_A,
                    &snapshot.cursor,
                    &op,
                    "k-401",
                    &grants,
                )
                .unwrap(),
                t,
            )
            .await;
            assert_eq!(
                (r.status, r.error_code().as_str()),
                (401, "unauthorized"),
                "{} token {t:?}",
                spec.id
            );
        }
        // The owner of A is allowed.
        if spec.id == "requestAccountDeletion" {
            // P12.11: with a stale authentication the request is refused (typed step-up) and changes nothing, so the
            // owner's sessions survive for the operations after it; the accepted path is in tests/privacy.rs.
            f.set_authenticated_ago(U_OWNER_A, 3600).await;
        }
        let r = send(&app, allowed, Some(&owner)).await;
        if spec.id == "requestAccountDeletion" {
            f.set_authenticated_ago(U_OWNER_A, 0).await;
            assert_eq!(
                (r.status, r.error_code().as_str()),
                (401, "step_up_required")
            );
        } else if matches!(
            spec.id,
            "listByokKeys"
                | "putByokKey"
                | "revokeByokKey"
                | "getMcpAuthorization"
                | "decideMcpAuthorization"
        ) {
            // Authorized, then refused: this fixture configures no BYOK and no MCP OAuth (P14.12).
            assert_eq!(
                (r.status, r.error_code().as_str()),
                (503, "provider_unavailable"),
                "{}",
                spec.id
            );
        } else if spec.id == "authorizeAccountOAuth" || spec.id == "discoverAccountSettings" {
            // Authorized, then refused: no mail OAuth provider (P12.12: no discovery) in this fixture.
            assert_eq!(
                (r.status, r.error_code().as_str()),
                (503, "provider_unavailable")
            );
        } else if spec.id == "renewAccountCredential" {
            // Authorized, then refused: the account's credential was not refused.
            assert_eq!((r.status, r.error_code().as_str()), (409, "conflict"));
        } else if spec.id == "requestApproval" {
            // Authorized and granted, then refused: approvals are requested by agents (a human sends directly).
            assert_eq!((r.status, r.error_code().as_str()), (403, "scope_required"));
        } else if spec.id == "recordTelemetryEvent" {
            // Authorized, then not served: this fixture's deployment collects no telemetry (P17.15).
            assert_eq!((r.status, r.error_code().as_str()), (404, "not_found"));
        } else if matches!(spec.id, "createAiRequest" | "aiSearch") {
            // Authorized and granted, then refused: the owner has not consented to AI processing here.
            assert_eq!(
                (r.status, r.error_code().as_str()),
                (403, "consent_required")
            );
        } else {
            assert!(
                (200..300).contains(&r.status),
                "{}: {} {}",
                spec.id,
                r.status,
                String::from_utf8_lossy(&r.body)
            );
        }
        // Everyone denied gets the same 404, whatever the reason.
        for (user, org) in denied {
            if matches!(
                spec.id,
                "getMe"
                    | "getEntitlements"
                    | "listModels"
                    | "getAiConsent"
                    | "setAiConsent"
                    | "getTelemetryConsent"
                    | "setTelemetryConsent"
                    | "recordTelemetryEvent"
                    | "getCredits"
                    | "getWorkingHours"
                    | "setWorkingHours"
                    | "listSessions"
                    | "registerPush"
                    | "unregisterPush"
                    | "getNotificationPreviews"
                    | "setNotificationPreviews"
                    | "listAgentGrants"
                    | "getMcpAuthorization"
                    | "decideMcpAuthorization"
                    | "listApprovals"
                    | "listWebhooks"
                    | "listByokKeys"
                    | "putByokKey"
                    | "revokeByokKey"
                    | "exportAccountData"
                    | "requestAccountDeletion"
                    | "listMemberships"
                    | "inviteMember"
                    | "listAuditEvents"
                    | "listEvents"
                    | "listOrganizations"
                    | "createOrganization"
                    | "listTeams"
                    | "createTeam"
                    | "listPolicies"
                    | "putPolicy"
            ) && *user == U_PERSONAL
            {
                continue; // the personal owner's own profile (and the model registry, own consent) is theirs
            }
            if matches!(
                spec.id,
                "getMe"
                    | "getEntitlements"
                    | "listModels"
                    | "getAiConsent"
                    | "setAiConsent"
                    | "getTelemetryConsent"
                    | "setTelemetryConsent"
                    | "recordTelemetryEvent"
                    | "getCredits"
                    | "getWorkingHours"
                    | "setWorkingHours"
                    | "listSessions"
                    | "registerPush"
                    | "unregisterPush"
                    | "getNotificationPreviews"
                    | "setNotificationPreviews"
                    | "listAgentGrants"
                    | "getMcpAuthorization"
                    | "decideMcpAuthorization"
                    | "listApprovals"
                    | "listWebhooks"
                    | "listByokKeys"
                    | "putByokKey"
                    | "revokeByokKey"
                    | "exportAccountData"
                    | "requestAccountDeletion"
                    | "listMemberships"
                    | "inviteMember"
                    | "listAuditEvents"
                    | "listEvents"
                    | "listOrganizations"
                    | "createOrganization"
                    | "listTeams"
                    | "createTeam"
                    | "listPolicies"
                    | "putPolicy"
            ) && *user == U_OWNER_B
                && *org == Some(ORG_B)
            {
                continue; // own organization, own profile
            }
            if spec.id == "listAccounts"
                && ((*user == U_PERSONAL && org.is_none())
                    || (*user == U_OWNER_B && *org == Some(ORG_B)))
            {
                // P8 review r1: one's own organization lists only one's own accounts, never A's.
                let r = send(
                    &app,
                    wire::list_accounts_request(None, *org),
                    Some(&token(user)),
                )
                .await;
                assert_eq!(r.status, 200, "listAccounts as {user} in {org:?}");
                let listed = r.decode_as(wire::list_accounts_decode).expect("accounts");
                assert!(
                    listed.accounts.iter().all(|a| a.account_id != ACCT_A),
                    "listAccounts as {user} in {org:?} revealed A's account"
                );
                continue;
            }
            if matches!(spec.id, "connectAccount" | "discoverAccountSettings")
                && ((*user == U_PERSONAL && org.is_none())
                    || (*user == U_OWNER_B && *org == Some(ORG_B)))
            {
                continue; // connecting (and discovering for it) in one's own organization is allowed
            }
            if matches!(
                spec.id,
                "listSmartBoxes"
                    | "createSmartBox"
                    | "listUserFolders"
                    | "createUserFolder"
                    | "listReminders"
                    | "listScheduledSends"
                    | "listAutomations"
            ) && ((*user == U_PERSONAL && org.is_none())
                || (*user == U_OWNER_B && *org == Some(ORG_B)))
            {
                continue; // one's own boxes and folders in one's own organization (P10.04, P25.03; never A's)
            }
            if spec.id == "listMyInvitations" {
                // P14.01: one's own invitations, whatever organization is named (a malformed header stays 404);
                // never an invitation of A for someone else.
                let r = send(
                    &app,
                    wire::list_my_invitations_request(None, *org),
                    Some(&token(user)),
                )
                .await;
                if *org == Some("not-a-uuid") {
                    assert_eq!((r.status, r.error_code().as_str()), (404, "not_found"));
                } else {
                    assert_eq!(r.status, 200, "listMyInvitations as {user} in {org:?}");
                    let listed = r
                        .decode_as(wire::list_my_invitations_decode)
                        .expect("invitations");
                    assert!(
                        listed
                            .invitations
                            .iter()
                            .all(|i| i.membership_id != SWEEP_INVITATION),
                        "listMyInvitations as {user} revealed another person's invitation"
                    );
                }
                continue;
            }
            let own_org = (*user == U_PERSONAL && org.is_none())
                || (*user == U_OWNER_B && *org == Some(ORG_B));
            if spec.id == "createAutomation" && own_org {
                // P14.10: in one's own organization A's account is outside one's grants: 422 exactly like an
                // unknown account (its existence is not revealed).
                let r = send(
                    &app,
                    request_for(
                        spec.id,
                        *org,
                        ACCT_A,
                        &snapshot.cursor,
                        &op,
                        "k-404",
                        &grants,
                    )
                    .unwrap(),
                    Some(&token(user)),
                )
                .await;
                assert_eq!(
                    (
                        r.status,
                        r.json()["error"]["message"].as_str().unwrap_or("")
                    ),
                    (422, "account_not_granted"),
                    "createAutomation as {user} in {org:?}"
                );
                continue;
            }
            let r = send(
                &app,
                request_for(
                    spec.id,
                    *org,
                    ACCT_A,
                    &snapshot.cursor,
                    &op,
                    "k-404",
                    &grants,
                )
                .unwrap(),
                Some(&token(user)),
            )
            .await;
            assert_eq!(
                (r.status, r.error_code().as_str()),
                (404, "not_found"),
                "{} as {user} in {org:?}: {}",
                spec.id,
                String::from_utf8_lossy(&r.body)
            );
        }
        // P14.09 (E17): an agent never reaches A's resources: a scope its grant cannot run is 403 whatever the
        // resource; everything else is the same 404 (another tenant, another organization named, or an account of
        // its own member that the grant does not list). Own-profile reads in its own organization are its member's.
        for (label, agent, org) in &agents {
            let want =
                match tenancy::scopes::check_agent_operation(&agent_scopes, spec.id, spec.scope) {
                    Err(_) => (403, "scope_required"),
                    // Device sessions are listed with a session token only (P12.07): an agent token is no session.
                    Ok(()) if spec.path.starts_with("/v1/sessions") => (401, "unauthorized"),
                    Ok(()) if org.is_none() && AGENT_OWN.contains(&spec.id) => continue,
                    // P8 review r1: in its own organization an agent lists only the accounts its grant names.
                    Ok(()) if org.is_none() && spec.id == "listAccounts" => {
                        let r =
                            send(&app, wire::list_accounts_request(None, None), Some(agent)).await;
                        assert_eq!(r.status, 200, "listAccounts as {label}");
                        let ids: Vec<String> = r
                            .decode_as(wire::list_accounts_decode)
                            .expect("accounts")
                            .accounts
                            .into_iter()
                            .map(|a| a.account_id)
                            .collect();
                        let own = if label.contains("unlisted") {
                            ACCT_A3
                        } else {
                            ACCT_B
                        };
                        assert_eq!(ids, vec![own.to_owned()], "listAccounts as {label}");
                        continue;
                    }
                    // AI consent is the member's own decision (P14.02): refused to any agent, whatever it names.
                    Ok(()) if org.is_none() && spec.id == "setAiConsent" => (403, "scope_required"),
                    Ok(())
                        if org.is_none()
                            && matches!(
                                spec.id,
                                "setTelemetryConsent" | "recordTelemetryEvent"
                            ) =>
                    {
                        (403, "scope_required")
                    }
                    // P14.01: one's own invitations are the member's, refused to any agent (profile:read granted).
                    Ok(()) if org.is_none() && spec.id == "listMyInvitations" => {
                        (403, "scope_required")
                    }
                    // A smart box is its member's view state, not account data (P10.04): the member's own agent
                    // sees its member's boxes; their previews still cover only the accounts the grant lists.
                    Ok(())
                        if label.contains("unlisted")
                            && spec.path.starts_with("/v1/smart-boxes") =>
                    {
                        continue;
                    }
                    // In its own organization an agent send without an approval is refused before any lookup (I-08).
                    Ok(()) if org.is_none() && spec.id == "sendDraft" => (403, "scope_required"),
                    // P21.05: deleting a draft is a human action (I-08), refused to any agent before any lookup.
                    Ok(()) if org.is_none() && spec.id == "deleteDraft" => (403, "scope_required"),
                    Ok(()) => (404, "not_found"),
                };
            let r = send(
                &app,
                request_for(
                    spec.id,
                    *org,
                    ACCT_A,
                    &snapshot.cursor,
                    &op,
                    "k-agent",
                    &grants,
                )
                .unwrap(),
                Some(agent),
            )
            .await;
            assert_eq!(
                (r.status, r.error_code().as_str()),
                want,
                "{} as {label} naming {org:?}: {}",
                spec.id,
                String::from_utf8_lossy(&r.body)
            );
        }
        if spec.id == "sendDraft" {
            // With A's (pending) approval named, the agent reaches the lookup: A's draft and approval are 404.
            for (label, agent, org) in &agents {
                let r = send(
                    &app,
                    wire::send_draft_request(
                        SEND_DRAFT,
                        "k-agent-approved",
                        None,
                        *org,
                        &wire::SendDraftRequest {
                            draft_revision: 1,
                            send_at: None,
                            undo_window_seconds: None,
                            approval_id: Some(grants.approval.clone()),
                        },
                    ),
                    Some(agent),
                )
                .await;
                assert_eq!(
                    (r.status, r.error_code().as_str()),
                    (404, "not_found"),
                    "sendDraft with A's approval as {label} naming {org:?}: {}",
                    String::from_utf8_lossy(&r.body)
                );
            }
        }
        // An ungranted member of A, and an ungranted account for the owner, are 404 on account endpoints.
        // (A member may connect a mailbox of their own into the organization: covered by `accounts_over_http`; an
        // ungranted member lists an empty account list: `list_accounts_lists_only_granted_accounts`.)
        if !matches!(
            spec.id,
            "getMe"
                | "getEntitlements"
                | "listAccounts"
                | "connectAccount"
                | "discoverAccountSettings"
                | "listModels"
                | "getAiConsent"
                | "setAiConsent"
                | "getTelemetryConsent"
                | "setTelemetryConsent"
                | "recordTelemetryEvent"
                | "getCredits"
                | "getWorkingHours"
                | "setWorkingHours"
                | "listSessions"
                | "registerPush"
                | "unregisterPush"
                | "getNotificationPreviews"
                | "setNotificationPreviews"
                | "listAgentGrants"
                | "getMcpAuthorization"
                | "decideMcpAuthorization"
                | "listApprovals"
                | "listWebhooks"
                | "listAutomations"
                | "createAutomation"
                | "listByokKeys"
                | "putByokKey"
                | "revokeByokKey"
                | "exportAccountData"
                | "requestAccountDeletion"
                | "listMemberships"
                | "inviteMember"
                | "changeMembershipRole"
                | "removeMembership"
                | "listMyInvitations"
                | "listAuditEvents"
                | "listEvents"
                | "listOrganizations"
                | "createOrganization"
                | "listTeams"
                | "createTeam"
                | "putTeamMember"
                | "removeTeamMember"
                | "listPolicies"
                | "putPolicy"
        ) {
            let r = send(
                &app,
                request_for(
                    spec.id,
                    Some(ORG_A),
                    ACCT_A,
                    &snapshot.cursor,
                    &op,
                    "k-ng",
                    &grants,
                )
                .unwrap(),
                Some(&token(U_NOGRANT_A)),
            )
            .await;
            assert_eq!(
                (r.status, r.error_code().as_str()),
                (404, "not_found"),
                "{} as ungranted member",
                spec.id
            );
        }
        if matches!(
            spec.id,
            "getAccountSnapshot"
                | "getAccountChanges"
                | "createAction"
                | "getStreamGrant"
                | "getMessageBody"
                | "getMessageSource"
                | "getAttachment"
                | "listAttachments"
                | "getMessageEnvelopes"
                | "getRemoteImage"
                | "unsubscribeMessage"
                | "createDraft"
                | "searchMail"
                | "getMessageContext"
                | "createAiRequest"
                | "aiSearch"
                | "getBackfill"
                | "setBackfillPlan"
                | "controlBackfill"
                | "listFolders"
                | "listMessages"
                | "listMailboxGrants"
                | "createMailboxGrant"
        ) {
            for account in [ACCT_B, ACCT_P, ACCT_UNKNOWN, "not-a-uuid"] {
                let r = send(
                    &app,
                    request_for(
                        spec.id,
                        Some(ORG_A),
                        account,
                        &snapshot.cursor,
                        &op,
                        "k-acct",
                        &grants,
                    )
                    .unwrap(),
                    Some(&owner),
                )
                .await;
                let want = if account == "not-a-uuid"
                    && matches!(
                        spec.id,
                        "createAction"
                            | "createDraft"
                            | "searchMail"
                            | "getMessageContext"
                            | "createAiRequest"
                            | "aiSearch"
                            | "listMessages"
                            | "createMailboxGrant"
                    ) {
                    (400, "bad_request")
                } else {
                    (404, "not_found")
                };
                assert_eq!(
                    (r.status, r.error_code().as_str()),
                    want,
                    "{} on {account}",
                    spec.id
                );
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn transport_conventions() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);

    // Request ID: echoed when valid, generated otherwise; named in error bodies.
    let r = send(
        &app,
        wire::get_me_request(Some("req_abc.1"), Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!(r.headers["x-request-id"], "req_abc.1");
    let me = r.decode_as(wire::get_me_decode).expect("me");
    assert_eq!(
        (me.user_id.as_str(), me.organization_id.as_str()),
        (U_OWNER_A, ORG_A)
    );
    let r = send(
        &app,
        wire::get_me_request(Some("bad id!"), Some(ORG_UNKNOWN)),
        Some(&owner),
    )
    .await;
    let rid = r.headers["x-request-id"].to_str().unwrap().to_owned();
    assert!(rid.starts_with("req_") && rid != "bad id!");
    assert_eq!(r.json()["error"]["request_id"], rid.as_str());
    assert_eq!(r.json()["error"]["retryable"], false);

    // Health and capabilities (public, no tenant data).
    let h = send(&app, wire::get_health_request(None), None)
        .await
        .decode_as(wire::get_health_decode)
        .expect("health");
    assert_eq!(h.provider, "fake");
    let caps = send(&app, wire::get_capabilities_request(None), None)
        .await
        .decode_as(wire::get_capabilities_decode)
        .expect("caps");
    assert!(
        !caps.instance.official,
        "a self-hosted default is never official (I-12)"
    );
    assert_eq!(
        (caps.api.current.as_str(), caps.api.supported.clone()),
        (wire::API_VERSION, vec!["1.0".to_owned()])
    );

    // Idempotency over HTTP: replay → same operation (202), other payload → 409, no key → 400.
    let body = action(ACCT_A, &[MSG_A[0]], true);
    let first = send(
        &app,
        wire::create_action_request("http-1", None, Some(ORG_A), &body),
        Some(&owner),
    )
    .await;
    assert_eq!(first.status, 202);
    let op1 = first.decode_as(wire::create_action_decode).expect("op");
    assert_eq!(
        (op1.status, op1.provider_confirmed),
        (wire::OperationStatus::Accepted, false)
    );
    let again = send(
        &app,
        wire::create_action_request("http-1", Some("req_replay"), Some(ORG_A), &body),
        Some(&owner),
    )
    .await;
    let op2 = again.decode_as(wire::create_action_decode).expect("op");
    assert_eq!(
        (op2.operation_id.as_str(), op2.request_id.as_str()),
        (op1.operation_id.as_str(), "req_replay")
    );
    let other = send(
        &app,
        wire::create_action_request(
            "http-1",
            None,
            Some(ORG_A),
            &action(ACCT_A, &[MSG_A[0]], false),
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(
        (other.status, other.error_code().as_str()),
        (409, "conflict")
    );
    let mut no_key = wire::create_action_request("x", None, Some(ORG_A), &body);
    no_key
        .headers
        .retain(|(k, _)| *k != wire::headers::IDEMPOTENCY_KEY);
    let r = send(&app, no_key, Some(&owner)).await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    let mut broken = wire::create_action_request("http-2", None, Some(ORG_A), &body);
    broken.body = Some("{\"account_id\":".to_owned());
    let r = send(&app, broken, Some(&owner)).await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    // A read-only grantee is 403 scope_required (the account is visible to them).
    let r = send(
        &app,
        wire::create_action_request("http-3", None, Some(ORG_A), &body),
        Some(&token(U_READER_A)),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (403, "scope_required"));
    // The operation is readable.
    let got = send(
        &app,
        wire::get_operation_request(&op1.operation_id, None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!(
        got.decode_as(wire::get_operation_decode)
            .expect("op")
            .operation_id,
        op1.operation_id
    );

    // Change feed: an altered cursor is 410, a missing cursor and a bad limit are 400.
    let r = send(
        &app,
        wire::get_account_changes_request(ACCT_A, "AAAA", None, None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (410, "cursor_expired"));
    let mut req = wire::get_account_changes_request(ACCT_A, "x", None, None, Some(ORG_A));
    req.path = format!("/v1/accounts/{ACCT_A}/changes");
    assert_eq!(send(&app, req, Some(&owner)).await.status, 400);
    let mut req = wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A));
    req.path.push_str("?limit=abc");
    assert_eq!(send(&app, req, Some(&owner)).await.status, 400);

    // Snapshot pages over HTTP; metadata only.
    let p1 = send(
        &app,
        wire::get_account_snapshot_request(ACCT_A, None, Some(2), None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    let page1 = p1
        .decode_as(wire::get_account_snapshot_decode)
        .expect("page");
    let text = String::from_utf8_lossy(&p1.body).to_string();
    for forbidden in ["subject", "email", "address", "body", "snippet"] {
        assert!(
            !text.contains(&format!("\"{forbidden}")),
            "snapshot carries {forbidden}"
        );
    }
    let p2 = send(
        &app,
        wire::get_account_snapshot_request(
            ACCT_A,
            page1.next_page_token.as_deref(),
            Some(2),
            None,
            Some(ORG_A),
        ),
        Some(&owner),
    )
    .await
    .decode_as(wire::get_account_snapshot_decode)
    .expect("page 2");
    assert_eq!(
        (
            page1.messages.len(),
            p2.messages.len(),
            p2.cursor == page1.cursor
        ),
        (2, 1, true)
    );

    // Unknown path: typed 404.
    let mut req = wire::get_health_request(None);
    req.path = "/v1/nothing-here".to_owned();
    let r = send(&app, req, Some(&owner)).await;
    assert_eq!((r.status, r.error_code().as_str()), (404, "not_found"));
}

#[tokio::test(flavor = "multi_thread")]
async fn rate_limited_carries_retry_after() {
    let f = ApiFixture::start_with(ServiceConfig {
        quota: QuotaConfig {
            user: Some(Limit {
                requests: 1,
                window_ms: 60_000,
            }),
            ..QuotaConfig::default()
        },
    })
    .await
    .expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let t = token(U_OWNER_A);
    assert_eq!(
        send(&app, wire::get_me_request(None, Some(ORG_A)), Some(&t))
            .await
            .status,
        200
    );
    let r = send(&app, wire::get_me_request(None, Some(ORG_A)), Some(&t)).await;
    assert_eq!((r.status, r.error_code().as_str()), (429, "rate_limited"));
    assert_eq!(r.json()["error"]["retryable"], true);
    match r.decode_as(wire::get_me_decode) {
        Err(wire::ClientError::Api {
            retry_after: Some(s),
            ..
        }) => assert!((1..=60).contains(&s)),
        other => panic!("expected Retry-After, got {other:?}"),
    }
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

#[tokio::test(flavor = "multi_thread")]
async fn live_channel_over_websocket() {
    let f = ApiFixture::start().await.expect("fixture");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr = listener.local_addr().expect("addr");
    let app = router(f.service.clone(), InstanceConfig::default());
    tokio::spawn(server_api::http::serve(listener, app.clone()));
    let svc = f.service.clone();
    tokio::spawn(async move {
        let _ = svc.run_live_listener().await;
    });
    tokio::time::sleep(Duration::from_millis(300)).await; // LISTEN is registered

    let owner = token(U_OWNER_A);
    let snap = send(
        &app,
        wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A)),
        Some(&owner),
    )
    .await
    .decode_as(wire::get_account_snapshot_decode)
    .expect("snapshot");

    // Native client: Authorization header + X-Organization-Id.
    let mut req = format!("ws://{addr}/v1/live")
        .into_client_request()
        .expect("request");
    req.headers_mut()
        .insert("authorization", format!("Bearer {owner}").parse().unwrap());
    req.headers_mut()
        .insert("x-organization-id", ORG_A.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req)
        .await
        .expect("upgrade");
    ws.send(Message::Text(
        serde_json::json!({"type": "subscribe", "account_id": ACCT_A, "cursor": snap.cursor})
            .to_string()
            .into(),
    ))
    .await
    .expect("send");
    assert_eq!(recv(&mut ws).await["type"], "subscribed");
    f.append_change(ORG_A, ACCT_A, MSG_A[0]).await;
    let frame = recv(&mut ws).await;
    assert_eq!(
        (frame["type"].as_str(), frame["account_id"].as_str()),
        (Some("changed"), Some(ACCT_A))
    );
    // Another tenant's account in the same session: refused without revealing it.
    ws.send(Message::Text(
        serde_json::json!({"type": "subscribe", "account_id": ACCT_B, "cursor": snap.cursor})
            .to_string()
            .into(),
    ))
    .await
    .expect("send");
    assert_eq!(recv(&mut ws).await["type"], "error");

    // Browser client: bearer token as subprotocol, organization as query parameter; server picks towhom.v1.
    let mut req = format!("ws://{addr}/v1/live?organization_id={ORG_A}")
        .into_client_request()
        .expect("request");
    req.headers_mut().insert(
        "sec-websocket-protocol",
        format!("towhom.v1, towhom.bearer.{owner}").parse().unwrap(),
    );
    let (mut ws2, res) = tokio_tungstenite::connect_async(req)
        .await
        .expect("upgrade");
    assert_eq!(res.headers()["sec-websocket-protocol"], "towhom.v1");
    ws2.send(Message::Text(r#"{"type":"ping"}"#.into()))
        .await
        .expect("send");
    assert_eq!(recv(&mut ws2).await["type"], "pong");

    // Refused before the upgrade: no token 401, a non-member 404.
    for (auth, want) in [(None, 401u16), (Some(token(U_OUTSIDER)), 404)] {
        let mut req = format!("ws://{addr}/v1/live")
            .into_client_request()
            .expect("request");
        req.headers_mut()
            .insert("x-organization-id", ORG_A.parse().unwrap());
        if let Some(t) = auth {
            req.headers_mut()
                .insert("authorization", format!("Bearer {t}").parse().unwrap());
        }
        match tokio_tungstenite::connect_async(req).await {
            Err(tungstenite::Error::Http(res)) => assert_eq!(res.status().as_u16(), want),
            other => panic!("expected HTTP {want}, got {:?}", other.map(|_| ())),
        }
    }
}

async fn recv(ws: &mut Ws) -> serde_json::Value {
    loop {
        let msg = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("frame within 10 s");
        match msg {
            Some(Ok(Message::Text(t))) => {
                return serde_json::from_str(t.as_str()).expect("JSON frame");
            }
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            other => panic!("unexpected {other:?}"),
        }
    }
}

/// P8 review r1: `GET /v1/accounts` lists exactly the request organization's accounts the caller holds a live grant
/// on (directly or through a team), ordered by ID, as summaries; an ungranted, revoked or other-tenant account is
/// never listed. The client seeds its local store from this list on a fresh profile.
#[tokio::test(flavor = "multi_thread")]
async fn list_accounts_lists_only_granted_accounts() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let list = |user: &'static str, org: Option<&'static str>| {
        let app = app.clone();
        async move {
            let r = send(
                &app,
                wire::list_accounts_request(None, org),
                Some(&token(user)),
            )
            .await;
            assert_eq!(
                r.status,
                200,
                "{user} {org:?}: {}",
                String::from_utf8_lossy(&r.body)
            );
            let raw = String::from_utf8_lossy(&r.body).into_owned();
            assert!(!raw.contains("email") && !raw.contains("servers"), "{raw}");
            r.decode_as(wire::list_accounts_decode)
                .expect("accounts")
                .accounts
        }
    };
    let ids =
        |v: &[wire::AccountSummary]| v.iter().map(|a| a.account_id.clone()).collect::<Vec<_>>();

    let owner = list(U_OWNER_A, Some(ORG_A)).await;
    assert_eq!(ids(&owner), vec![ACCT_A.to_owned(), ACCT_A2.to_owned()]);
    assert_eq!(owner[0].kind, wire::AccountKind::Shared);
    assert_eq!(owner[0].protocol, wire::MailProtocol::Jmap);
    assert_eq!(owner[0].provider_preset, "fastmail");
    assert_eq!(owner[0].connection_state, wire::ConnectionState::Connected);
    assert!(owner[0].revision >= 1);
    // P21.06: the message limit is the provider's documented one or what its server announced, whichever is smaller.
    assert_eq!(owner[0].message_limit_bytes, None, "nothing is known");
    for (preset, protocol, announced, limit) in [
        ("fastmail", "jmap", Some(50_000_000), Some(50_000_000)),
        ("gmail", "imap", None, Some(25_000_000)),
        ("gmail", "imap", Some(35_882_577), Some(25_000_000)),
        ("gmail", "imap", Some(10_000_000), Some(10_000_000)),
    ] {
        let capabilities = announced.map_or_else(
            || "{}".to_owned(),
            |n: i64| format!("{{\"message_bytes\": {n}}}"),
        );
        f.exec(&format!(
            "UPDATE mailbox_accounts SET provider_preset = '{preset}', protocol = '{protocol}',
                    capabilities = '{capabilities}' WHERE id = '{ACCT_A2}'"
        ))
        .await;
        let listed = list(U_OWNER_A, Some(ORG_A)).await;
        assert_eq!(
            listed[1].message_limit_bytes, limit,
            "{preset} {announced:?}"
        );
        let r = send(
            &app,
            wire::get_account_snapshot_request(ACCT_A2, None, None, None, Some(ORG_A)),
            Some(&token(U_OWNER_A)),
        )
        .await;
        let page = r
            .decode_as(wire::get_account_snapshot_decode)
            .expect("snapshot");
        assert_eq!(
            page.account.message_limit_bytes, limit,
            "snapshot of {preset}"
        );
    }
    // A read grant, a team grant: only that account; no grant: nothing (A2's existence is not revealed).
    assert_eq!(
        ids(&list(U_READER_A, Some(ORG_A)).await),
        vec![ACCT_A.to_owned()]
    );
    assert_eq!(
        ids(&list(U_TEAM_A, Some(ORG_A)).await),
        vec![ACCT_A.to_owned()]
    );
    assert!(list(U_NOGRANT_A, Some(ORG_A)).await.is_empty());
    // An admin of B without a grant there lists nothing of B, and never A's accounts.
    assert!(list(U_READER_A, Some(ORG_B)).await.is_empty());
    assert_eq!(
        ids(&list(U_OWNER_B, Some(ORG_B)).await),
        vec![ACCT_B.to_owned()]
    );
    assert_eq!(ids(&list(U_PERSONAL, None).await), vec![ACCT_P.to_owned()]);
    // A revoked or expired grant no longer lists the account.
    f.exec(
        "UPDATE mailbox_grants SET revoked_at = now() WHERE id = '01900000-0000-7000-8000-00000006a003';
         UPDATE mailbox_grants SET expires_at = now() - interval '1 minute'
          WHERE id = '01900000-0000-7000-8000-00000006a004';",
    )
    .await;
    assert!(list(U_READER_A, Some(ORG_A)).await.is_empty());
    assert!(list(U_TEAM_A, Some(ORG_A)).await.is_empty());
    // Not a member: the same 404 as every member endpoint.
    let r = send(
        &app,
        wire::list_accounts_request(None, Some(ORG_A)),
        Some(&token(U_OUTSIDER)),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (404, "not_found"));
}

#[tokio::test(flavor = "multi_thread")]
async fn accounts_over_http() {
    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    let owner = token(U_OWNER_A);

    // Connect: 201, the credential is never echoed (not in the body, not in a header).
    let r = send(
        &app,
        wire::connect_account_request(
            "c-1",
            Some("req-c1"),
            Some(ORG_A),
            &connect_body("new.box@icloud.com"),
        ),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
    let raw = String::from_utf8_lossy(&r.body).into_owned();
    assert!(
        !raw.contains(APP_SECRET) && !raw.contains("new.box"),
        "{raw}"
    );
    for (_, v) in r.headers.iter() {
        assert!(!v.to_str().unwrap_or("").contains(APP_SECRET));
    }
    let connected = r.decode_as(wire::connect_account_decode).expect("decode");
    assert_eq!(connected.next, wire::ConnectNextStep::None);
    assert_eq!(
        connected.account.connection_state,
        wire::ConnectionState::Pending
    );
    assert_eq!(connected.account.provider_preset, "icloud");
    // OAuth start.
    let mut oauth = connect_body("x@outlook.com");
    oauth.provider_preset = "outlook_com".to_owned();
    oauth.auth_method = wire::CredentialMethod::Oauth2;
    oauth.secret = None;
    let r = send(
        &app,
        wire::connect_account_request("c-2", None, Some(ORG_A), &oauth),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 201);
    let o = r.decode_as(wire::connect_account_decode).expect("decode");
    assert_eq!(o.next, wire::ConnectNextStep::OauthAuthorization);
    assert_eq!(
        o.account.connection_state,
        wire::ConnectionState::AuthRequired
    );
    // A refused credential method, a duplicate address, a missing key, no token.
    let mut wrong = connect_body("y@outlook.com");
    wrong.provider_preset = "outlook_com".to_owned();
    let r = send(
        &app,
        wire::connect_account_request("c-3", None, Some(ORG_A), &wrong),
        Some(&owner),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    assert!(!String::from_utf8_lossy(&r.body).contains(APP_SECRET));
    let r = send(
        &app,
        wire::connect_account_request(
            "c-4",
            None,
            Some(ORG_A),
            &connect_body("NEW.BOX@icloud.com"),
        ),
        Some(&owner),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (409, "conflict"));
    let mut nokey =
        wire::connect_account_request("c-5", None, Some(ORG_A), &connect_body("z@icloud.com"));
    nokey
        .headers
        .retain(|(k, _)| *k != wire::headers::IDEMPOTENCY_KEY);
    let r = send(&app, nokey, Some(&owner)).await;
    assert_eq!((r.status, r.error_code().as_str()), (400, "bad_request"));
    let r = send(
        &app,
        wire::connect_account_request("c-6", None, Some(ORG_A), &connect_body("w@icloud.com")),
        None,
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (401, "unauthorized"));

    // P8.25: Other with the servers the user names → 201, the hosts are not echoed; a JMAP setting with both a
    // session URL and a host, port 0, or servers for a fixed preset → 400.
    let mut other = connect_body("me@posta.example.org");
    other.provider_preset = "other".to_owned();
    other.auth_method = wire::CredentialMethod::Password;
    let mail = |host: &str, port: i64, security| wire::MailServer {
        host: host.to_owned(),
        port,
        security,
    };
    other.servers = Some(wire::AccountServers {
        imap: Some(mail(
            "imap.posta.example.org",
            993,
            wire::TlsMode::ImplicitTls,
        )),
        smtp: Some(mail("smtp.posta.example.org", 587, wire::TlsMode::Starttls)),
        jmap: None,
    });
    let r = send(
        &app,
        wire::connect_account_request("c-7", None, Some(ORG_A), &other),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 201, "{}", String::from_utf8_lossy(&r.body));
    assert!(!String::from_utf8_lossy(&r.body).contains("posta.example.org"));
    let mut both = other.clone();
    both.email = "you@posta.example.org".to_owned();
    both.protocol = wire::MailProtocol::Jmap;
    both.servers = Some(wire::AccountServers {
        imap: None,
        smtp: None,
        jmap: Some(wire::JmapServerSetting {
            session_url: Some("https://jmap.posta.example.org/session".to_owned()),
            host: Some("jmap.posta.example.org".to_owned()),
            port: None,
        }),
    });
    let mut zero = other.clone();
    zero.email = "zero@posta.example.org".to_owned();
    zero.servers.as_mut().unwrap().imap.as_mut().unwrap().port = 0;
    let mut fixed = connect_body("fixed@icloud.com");
    fixed.servers = other.servers.clone();
    for (n, body) in [both, zero, fixed].iter().enumerate() {
        let r = send(
            &app,
            wire::connect_account_request(&format!("c-8-{n}"), None, Some(ORG_A), body),
            Some(&owner),
        )
        .await;
        assert_eq!(
            (r.status, r.error_code().as_str()),
            (400, "bad_request"),
            "case {n}"
        );
    }

    // Disconnect: read-only grantee 403; stale authentication 401 step_up_required (typed); then 200 and 404.
    let r = send(
        &app,
        wire::disconnect_account_request(ACCT_A, "d-1", None, Some(ORG_A)),
        Some(&token(U_READER_A)),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (403, "scope_required"));
    f.set_authenticated_ago(U_OWNER_A, 3600).await;
    let r = send(
        &app,
        wire::disconnect_account_request(ACCT_A, "d-1", Some("req-stale"), Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!(
        (r.status, r.error_code().as_str()),
        (401, "step_up_required"),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    assert_eq!(r.json()["error"]["request_id"], "req-stale");
    // The session is still valid for everything else.
    let r = send(&app, wire::get_me_request(None, Some(ORG_A)), Some(&owner)).await;
    assert_eq!(r.status, 200);
    f.set_authenticated_ago(U_OWNER_A, 0).await;
    let r = send(
        &app,
        wire::disconnect_account_request(ACCT_A, "d-2", None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 200, "{}", String::from_utf8_lossy(&r.body));
    let d = r
        .decode_as(wire::disconnect_account_decode)
        .expect("decode");
    assert_eq!(d.account_id, ACCT_A);
    let r = send(
        &app,
        wire::disconnect_account_request(ACCT_A, "d-3", None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (404, "not_found"));
    let r = send(
        &app,
        wire::get_account_snapshot_request(ACCT_A, None, None, None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!((r.status, r.error_code().as_str()), (404, "not_found"));
    // The connected account can be disconnected by its connector.
    let r = send(
        &app,
        wire::disconnect_account_request(&connected.account.account_id, "d-4", None, Some(ORG_A)),
        Some(&owner),
    )
    .await;
    assert_eq!(r.status, 200);
    assert!(
        r.decode_as(wire::disconnect_account_decode)
            .expect("decode")
            .credential_deleted
    );
    // Neither the credential nor the address reached the database in plaintext.
    let hits = f.canary_hits(&[APP_SECRET, "new.box@icloud.com"]).await;
    assert!(hits.is_empty(), "{hits:?}");
}

/// P12.29: the REST page's transport summary gives the request body caps the router applies, in the units the
/// Drafts and send section uses (drafts about 39.9 MiB, attachment uploads 25 MiB, AI requests 512 KiB, every
/// other body 64 KiB), not a stale draft cap.
#[test]
fn the_transport_summary_gives_the_applied_body_caps() {
    use server_api::http::{MAX_AI_REQUEST_BODY, MAX_BODY, MAX_DRAFT_BODY, MAX_UPLOAD_BODY};
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../docs/api/rest.md");
    let rest = std::fs::read_to_string(path).expect("docs/api/rest.md");
    let transport = rest
        .lines()
        .find(|l| l.starts_with("- **Transport:**"))
        .expect("transport summary in docs/api/rest.md");
    const KIB: usize = 1024;
    const MIB: usize = 1024 * 1024;
    let draft = format!("drafts about {:.1} MiB", MAX_DRAFT_BODY as f64 / MIB as f64);
    assert_eq!(draft, "drafts about 39.9 MiB");
    for expected in [
        format!("limited to {} KiB", MAX_BODY / KIB),
        draft,
        format!("draft attachment uploads {} MiB", MAX_UPLOAD_BODY / MIB),
        format!("`POST /v1/ai/requests` {} KiB", MAX_AI_REQUEST_BODY / KIB),
    ] {
        assert!(
            transport.contains(&expected),
            "missing {expected:?} in: {transport}"
        );
    }
    assert!(
        !transport.contains("drafts 4 MiB"),
        "stale draft cap: {transport}"
    );
}
