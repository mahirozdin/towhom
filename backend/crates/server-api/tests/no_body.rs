// SPDX-License-Identifier: AGPL-3.0-only
//! P5.14 acceptance, canary leak part of the no-body gate (I-06, E08; ADR-0005, ADR-0007,
//! docs/operations/observability.md).
//!
//! Expected behaviour comes from I-06: body text, subjects, senders, AI prompts and attachment bytes are never
//! written to PostgreSQL, the job queue, logs or traces. The test plants canaries in every path that exists today
//! and that a client or a sync worker can push content into:
//!
//! * REST: content-bearing fields added to an action body, a malformed body made of content, content in a
//!   change-feed cursor and a snapshot page token (all through the real router, the service layer, quota and
//!   the transactional outbox);
//! * AI (P13.05): an AI request over a message whose body, subject and sender are canaries, with a canary in the
//!   user's instruction, through the whole lifecycle (context, route, credit reservation and settlement, mock model,
//!   audit record);
//! * metadata writes: a subject field-encrypted into `messages.subject_enc` the way sync stores it;
//! * the worker: every queued job (the outbox job of the action included) claimed and dead-lettered.
//!
//! Then it scans every row of every table plus large objects (`storage::harness::canary_hits`: raw, lower-case,
//! hex, base64, percent-encoded), every captured log line (`domain::log::scan_all`: allowlisted schema and no
//! canary) and every captured trace event and span (a capturing `tracing` subscriber at TRACE, which sees sqlx's
//! statement events). Each scan is shown red once on a deliberately planted leak, so none is vacuous.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::fmt::Write as _;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::body::Body;
use axum::http::Request;
use domain::log::{self, Violation, contains_canary, scan_all};
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::ai_requests::{AiConfig, FixedAccess, MemoryLedger};
use service::harness::*;
use service::streams::StreamLimits;
use tower::ServiceExt;
use tracing::field::{Field, Visit};
use tracing::span::{Attributes, Id, Record};
use tracing::subscriber::Interest;
use tracing::{Event, Metadata, Subscriber};

const BODY: &str = "towhom-canary-body Merhaba, çeyrek planı ekte 7f3a9";
const SUBJECT: &str = "towhom-canary-subject Q4 board deck";
const SENDER: &str = "canary.sender.7f3a9@example.test";
const PROMPT: &str = "towhom-canary-prompt summarize the thread";
const ATTACHMENT: &str = "towhom-canary-attachment-bytes-%PDF-1.7";
/// URL-safe, so it can travel in a query string unencoded.
const TOKEN: &str = "towhom-canary-cursor-0d1e2f3a";
const CANARIES: &[&str] = &[BODY, SUBJECT, SENDER, PROMPT, ATTACHMENT, TOKEN];

/// Records every span and event, with target and all fields, as one text line each.
#[derive(Default)]
struct TraceCapture {
    lines: Mutex<Vec<String>>,
    next: AtomicU64,
}

struct Line(String);

impl Visit for Line {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        let _ = write!(self.0, " {}={value:?}", field.name());
    }
    fn record_str(&mut self, field: &Field, value: &str) {
        let _ = write!(self.0, " {}={value}", field.name());
    }
}

impl TraceCapture {
    fn push(&self, line: Line) {
        self.lines.lock().expect("lock").push(line.0);
    }
    fn lines(&self) -> Vec<String> {
        self.lines.lock().expect("lock").clone()
    }
}

/// The installed subscriber: a handle on the shared capture.
struct Capture(Arc<TraceCapture>);

impl Subscriber for Capture {
    fn register_callsite(&self, _: &'static Metadata<'static>) -> Interest {
        Interest::always()
    }
    fn enabled(&self, _: &Metadata<'_>) -> bool {
        true
    }
    fn max_level_hint(&self) -> Option<tracing::level_filters::LevelFilter> {
        Some(tracing::level_filters::LevelFilter::TRACE)
    }
    fn new_span(&self, span: &Attributes<'_>) -> Id {
        let mut line = Line(format!(
            "{} span {}",
            span.metadata().target(),
            span.metadata().name()
        ));
        span.record(&mut line);
        self.0.push(line);
        Id::from_u64(self.0.next.fetch_add(1, Ordering::Relaxed) + 1)
    }
    fn record(&self, _: &Id, values: &Record<'_>) {
        let mut line = Line("record".to_owned());
        values.record(&mut line);
        self.0.push(line);
    }
    fn record_follows_from(&self, _: &Id, _: &Id) {}
    fn event(&self, event: &Event<'_>) {
        let mut line = Line(format!("{} event", event.metadata().target()));
        event.record(&mut line);
        self.0.push(line);
    }
    fn enter(&self, _: &Id) {}
    fn exit(&self, _: &Id) {}
}

async fn send(
    app: &Router,
    method: &str,
    uri: &str,
    headers: &[(&str, String)],
    body: Option<String>,
) -> u16 {
    let mut b = Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {}", token(U_OWNER_A)))
        .header(wire::headers::ORGANIZATION_ID, ORG_A);
    for (k, v) in headers {
        b = b.header(*k, v);
    }
    let body = match body {
        Some(json) => {
            b = b.header("content-type", "application/json");
            Body::from(json)
        }
        None => Body::empty(),
    };
    app.clone()
        .oneshot(b.body(body).expect("request"))
        .await
        .expect("infallible")
        .status()
        .as_u16()
}

fn trace_hits(lines: &[String]) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    for (i, l) in lines.iter().enumerate() {
        for (c, canary) in CANARIES.iter().enumerate() {
            if contains_canary(l, canary) {
                out.push((i, c));
            }
        }
    }
    out
}

// Current-thread runtime: the router, the service and the worker all run on this thread, so the log capture
// (thread-local) sees every line; the trace capture is global.
#[tokio::test]
async fn canaries_never_reach_the_database_jobs_logs_or_traces() {
    let traces = Arc::new(TraceCapture::default());
    tracing::subscriber::set_global_default(Capture(traces.clone())).expect("subscriber");

    let f = ApiFixture::start().await.expect("fixture");
    let app = router(f.service.clone(), InstanceConfig::default());
    log::start_capture();

    // REST: an action whose body also carries content fields the contract does not have (ignored, accepted).
    let req = wire::create_action_request(
        "nobody-key-1",
        None,
        Some(ORG_A),
        &wire::MailActionRequest {
            account_id: ACCT_A.to_owned(),
            action: wire::MailActionKind::SetRead,
            message_ids: vec![MSG_A[0].to_owned()],
            value: Some(true),
            target_folder_id: None,
            also_folder_ids: None,
            from_folder_id: None,
        },
    );
    let mut json: serde_json::Value =
        serde_json::from_str(req.body.as_deref().expect("body")).expect("json");
    let obj = json.as_object_mut().expect("object");
    for (k, v) in [
        ("body", BODY),
        ("subject", SUBJECT),
        ("from", SENDER),
        ("prompt", PROMPT),
        ("attachment", ATTACHMENT),
    ] {
        obj.insert(k.to_owned(), serde_json::Value::String(v.to_owned()));
    }
    let headers: Vec<(&str, String)> = req.headers.iter().map(|(k, v)| (*k, v.clone())).collect();
    let accepted = send(&app, "POST", &req.path, &headers, Some(json.to_string())).await;
    assert!(matches!(accepted, 200..=202), "action answered {accepted}");

    // P25.03: a folder whose name and filter are content; an accepted and a refused one.
    for (key, senders, expected) in [
        (
            "nobody-folder-1",
            serde_json::json!([{"kind":"address","value":SENDER}]),
            200,
        ),
        (
            "nobody-folder-2",
            serde_json::json!([{"kind":"address","value":SENDER,"note":BODY}]),
            422,
        ),
    ] {
        let definition = serde_json::json!({"version":1,"senders":senders,
            "cards":[{"id":"0193d3c2-7a10-7000-8000-00000000c001","rows":[{"field":"subject","any":[SUBJECT]}]}],
            "except":{"senders":[],"rows":[]}});
        let body = serde_json::json!({"folder_id":format!("01900000-0000-7000-8000-0000000f2{expected}"),"name":BODY,
            "definition":definition.to_string()});
        let headers = [
            (wire::headers::IDEMPOTENCY_KEY, key.to_owned()),
            (wire::headers::ORGANIZATION_ID, ORG_A.to_owned()),
        ];
        let status = send(
            &app,
            "POST",
            "/v1/user-folders",
            &headers,
            Some(body.to_string()),
        )
        .await;
        assert_eq!(status, expected, "{key}");
    }

    // REST: a malformed body made of content, and a second key whose payload is content only.
    let broken =
        format!("{{\"account_id\": \"{ACCT_A}\", \"body\": \"{BODY}\", \"subject\": \"{SUBJECT}\"");
    let status = send(
        &app,
        "POST",
        "/v1/actions",
        &[(wire::headers::IDEMPOTENCY_KEY, "nobody-key-2".to_owned())],
        Some(broken),
    )
    .await;
    assert_eq!(status, 400, "malformed body");

    // REST: content in the change-feed cursor and the snapshot page token.
    let status = send(
        &app,
        "GET",
        &format!("/v1/accounts/{ACCT_A}/changes?cursor={TOKEN}"),
        &[],
        None,
    )
    .await;
    assert!(
        matches!(status, 400 | 410),
        "foreign cursor answered {status}"
    );
    let status = send(
        &app,
        "GET",
        &format!("/v1/accounts/{ACCT_A}/snapshot?page_token={TOKEN}"),
        &[],
        None,
    )
    .await;
    assert!(
        matches!(status, 400 | 410),
        "foreign page token answered {status}"
    );

    // AI: a summary of a message made of canaries, with a canary instruction, on a managed (credit-charged) model.
    let mail = FakeMail::new();
    mail.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        format!(
            "From: Canary <{SENDER}>\r\nTo: bora@example.test\r\nSubject: {SUBJECT}\r\n\r\n{BODY}\r\n"
        )
        .into_bytes(),
    );
    let registry = ai_gateway::ModelRegistry::from_json(
        r#"{"models": [{"id": "m/managed", "provider": "m", "display_name": "Managed", "source": "managed",
            "capabilities": {"complete": true, "structured_output": false, "rank": false, "stream": false,
                             "max_context_tokens": 32000, "max_output_tokens": 2000},
            "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 1, "output_credits_per_1k_tokens": 1}}]}"#,
    )
    .expect("registry");
    registry.register_provider(Arc::new(
        ai_gateway::mock::MockProvider::new("m").with_model(
            ai_gateway::ModelId::parse("m/managed").expect("id"),
            ai_gateway::ModelCapabilities {
                complete: true,
                structured_output: false,
                rank: false,
                stream: false,
                max_context_tokens: 32000,
                max_output_tokens: 2000,
                languages: vec![],
            },
        ),
    ));
    let ledger = Arc::new(MemoryLedger::new());
    ledger.grant(ORG_A, 100);
    let ai_app = router(
        f.service
            .clone()
            .with_streams(mail.streams(StreamLimits::default()))
            .with_models(Arc::new(registry))
            .with_ai(AiConfig {
                ledger: ledger.clone(),
                access: Arc::new(FixedAccess(vec![ai_gateway::ModelSource::Managed])),
                timeout: std::time::Duration::from_secs(10),
            }),
        InstanceConfig::default(),
    );
    f.exec(&format!(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES ('01900000-0000-7000-8000-0000000c0a01', '{ORG_A}', '{U_OWNER_A}', 'ai_processing',
                 'ai-processing/1', 'granted')"
    ))
    .await;
    let req = wire::create_ai_request_request(
        "nobody-ai-1",
        None,
        Some(ORG_A),
        &wire::AiRequest {
            task: wire::AiTask::Summary,
            account_id: ACCT_A.to_owned(),
            message_ids: Some(vec![MSG_A[0].to_owned()]),
            draft_text: None,
            instruction: Some(PROMPT.to_owned()),
            target_language: None,
            model_id: None,
            allow_provider_switch: None,
            max_output_tokens: None,
            output_schema: None,
        },
    );
    let headers: Vec<(&str, String)> = req.headers.iter().map(|(k, v)| (*k, v.clone())).collect();
    let status = send(&ai_app, "POST", &req.path, &headers, req.body).await;
    assert_eq!(status, 200, "AI request");
    assert!(ledger.captured(ORG_A) > 0, "the AI request charged nothing");

    // Metadata write: the subject and sender as sync stores them (field-encrypted).
    f.store_subject(ORG_A, MSG_A[1], &format!("{SUBJECT} <{SENDER}>"))
        .await;

    // Worker: every queued job (the action's outbox job among them) dies with a code.
    let dead = f.dead_letter_all("provider_rejected").await;
    let lines = log::finish_capture();

    // The paths really ran, so the scans below are not vacuous.
    assert!(dead >= 1, "the accepted action enqueued no job");
    assert!(
        f.subject_enc(MSG_A[1]).await.is_some(),
        "subject_enc was not written"
    );
    let traced = traces.lines();
    assert!(
        traced.iter().any(|l| l.starts_with("sqlx")),
        "the trace capture saw no sqlx event: {traced:#?}"
    );

    // Database (every table, jobs and dead letters included, and large objects), logs, traces: no canary.
    assert_eq!(f.canary_hits(CANARIES).await, Vec::<String>::new());
    assert_eq!(scan_all(&lines, CANARIES), vec![], "{lines:#?}");
    let hits = trace_hits(&traced);
    assert!(
        hits.is_empty(),
        "trace leaks: {:#?}",
        hits.iter()
            .map(|(i, c)| (&traced[*i], *c))
            .collect::<Vec<_>>()
    );

    // Red proofs: a planted leak in each sink is found.
    f.exec(&format!(
        "UPDATE organizations SET name = '{PROMPT}' WHERE id = '{ORG_B}';
         UPDATE messages SET subject_enc = '\\x01'::bytea || convert_to(repeat('x', 48) || '{SUBJECT}', 'UTF8')
          WHERE id = '{MSG_B}';
         SELECT lo_from_bytea(0, convert_to('{ATTACHMENT}', 'UTF8'));"
    ))
    .await;
    let found = f.canary_hits(CANARIES).await;
    for want in [
        "public.organizations: canary #3",
        "public.messages: canary #1",
        "pg_largeobject: canary #4",
    ] {
        assert!(found.iter().any(|h| h == want), "{want} missing: {found:?}");
    }

    let mut red = lines.clone();
    log::start_capture();
    log::write_raw(&format!("sync: fetched message body {BODY}"));
    red.extend(log::finish_capture());
    let found = scan_all(&red, CANARIES);
    assert!(
        found.contains(&(lines.len(), Violation::Canary(0))),
        "{found:?}"
    );

    tracing::debug!(target: "towhom::sync", body = BODY, "fetched");
    let hits = trace_hits(&traces.lines());
    assert!(
        hits.iter().any(|(_, c)| *c == 0),
        "planted trace leak not found"
    );
}
