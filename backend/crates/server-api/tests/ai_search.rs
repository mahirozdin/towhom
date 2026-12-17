// SPDX-License-Identifier: AGPL-3.0-only
//! P13.07 acceptance: `POST /v1/ai/search` over the shared service layer, against PostgreSQL, a fake mail provider
//! behind the seeded accounts (server search + transient fetch), the deterministic mock model provider (which ranks
//! by term overlap) and an in-memory credit ledger.
//!
//! Expected behaviour comes from blueprint §8.8 / docs/architecture/sync.md ("AI search": local lexical candidates,
//! provider search and transient server-side reranking at request time, no persistent server-side embeddings or
//! vector indexes, full semantic coverage never promised), docs/architecture/ai-gateway.md ("AI features": answer
//! with source references and a completeness indicator; `searched_scope` and `coverage`) and the AI rule file
//! (.claude/rules/ai-agents.md), not from the implementation:
//!
//! * the client's local hits and the provider's search hits are both candidates; the answering model reranks them
//!   at request time and the answer names the best as sources;
//! * `searched_scope` says what was searched; `coverage` is complete only when the whole mailbox was searched
//!   lexically and nothing was cut or unreadable, and names the gaps otherwise;
//! * **no persistent embeddings or vector index**: the schema has no vector extension, type, embedding column or
//!   vector index, and a search writes nothing to the database but its audit record (no content anywhere);
//! * consent, AI policy and tenancy are checked before anything is searched or fetched; one account per search;
//! * a search an agent makes is audited as the agent (its grant), a member's own as the member (P14.11, I-11);
//! * an agent's search reads mail and needs a body scope (`mail:body`) besides `ai:invoke` (P14.14): without it 403
//!   `scope_required` before the provider is searched or anything is fetched or reserved.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::sync::Arc;
use std::time::Duration;

use ai_gateway::mock::MockProvider;
use ai_gateway::{ModelCapabilities, ModelId, ModelRegistry, ModelSource};
use axum::Router;
use axum::body::Body;
use axum::http::Request;
use http_body_util::BodyExt;
use server_api::generated as wire;
use server_api::http::{InstanceConfig, router};
use service::ai_requests::{AiConfig, FixedAccess, MemoryLedger};
use service::harness::*;
use service::search::SearchLimits;
use service::streams::StreamLimits;

const BODY_CANARY: &str = "Canary-AiSearchBody-7e21";
const QUESTION_CANARY: &str = "Canary-AiSearchQuestion-93b4";

struct Reply {
    status: u16,
    body: Vec<u8>,
}

impl Reply {
    fn code(&self) -> String {
        let v: serde_json::Value = serde_json::from_slice(&self.body).unwrap_or_default();
        v["error"]["code"].as_str().unwrap_or_default().to_owned()
    }

    fn result(&self) -> wire::AiSearchResult {
        assert_eq!(self.status, 200, "{}", String::from_utf8_lossy(&self.body));
        wire::ai_search_decode(&wire::Response {
            status: self.status,
            headers: &[],
            body: &self.body,
        })
        .expect("result")
    }
}

async fn call(app: &Router, req: wire::Request, user: &str) -> Reply {
    call_bearer(app, req, &token(user)).await
}

async fn call_bearer(app: &Router, req: wire::Request, bearer: &str) -> Reply {
    let mut b = Request::builder().method(req.method).uri(&req.path);
    for (k, v) in &req.headers {
        b = b.header(*k, v);
    }
    b = b.header("authorization", format!("Bearer {bearer}"));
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

fn question() -> String {
    format!("When is the renewal contract due? {QUESTION_CANARY}")
}

fn search(local: &[&str], query: Option<&str>, local_complete: bool) -> wire::AiSearchRequest {
    wire::AiSearchRequest {
        account_id: ACCT_A.to_owned(),
        question: question(),
        query: query.map(str::to_owned),
        local_message_ids: Some(local.iter().map(|m| (*m).to_owned()).collect()),
        local_complete: Some(local_complete),
        target_language: None,
        model_id: None,
        allow_provider_switch: None,
        max_output_tokens: Some(300),
    }
}

async fn ask(app: &Router, user: &str, key: &str, body: &wire::AiSearchRequest) -> Reply {
    call(
        app,
        wire::ai_search_request(key, None, Some(ORG_A), body),
        user,
    )
    .await
}

/// `MSG_A[0]`: lunch. `MSG_A[1]`: team meeting. `MSG_A[2]`: the renewal contract (with the body canary).
fn deliver(mail: &FakeMail) {
    mail.deliver(
        ORG_A,
        ACCT_A,
        "M0",
        b"From: Bora <bora@example.test>\r\nTo: a@example.test\r\nSubject: Lunch\r\n\r\nPizza or soup today?\r\n"
            .to_vec(),
    );
    mail.deliver(
        ORG_A,
        ACCT_A,
        "M1",
        b"From: Cem <cem@example.test>\r\nTo: a@example.test\r\nSubject: Team meeting\r\n\r\nAgenda attached.\r\n"
            .to_vec(),
    );
    mail.deliver(
        ORG_A,
        ACCT_A,
        "M2",
        format!(
            "From: Ayse <ayse@example.test>\r\nTo: a@example.test\r\nSubject: Renewal\r\n\r\n\
The renewal contract is due on Friday. {BODY_CANARY}\r\n"
        )
        .into_bytes(),
    );
}

fn caps() -> ModelCapabilities {
    ModelCapabilities {
        complete: true,
        structured_output: false,
        rank: true,
        stream: false,
        max_context_tokens: 32000,
        max_output_tokens: 2000,
        languages: vec![],
    }
}

/// `m/ranker`: managed, ranks and completes.
fn models() -> Arc<ModelRegistry> {
    let doc = r#"{"models": [
      {"id": "m/ranker", "provider": "m", "display_name": "Ranker", "source": "managed",
       "capabilities": {"complete": true, "structured_output": false, "rank": true, "stream": false,
                        "max_context_tokens": 32000, "max_output_tokens": 2000},
       "pricing": {"pricing_version": "p1", "input_credits_per_1k_tokens": 10, "output_credits_per_1k_tokens": 10}}
    ]}"#;
    let r = ModelRegistry::from_json(doc).expect("registry");
    r.register_provider(Arc::new(
        MockProvider::new("m").with_model(ModelId::parse("m/ranker").expect("id"), caps()),
    ));
    Arc::new(r)
}

fn app(f: &ApiFixture, mail: &FakeMail, ledger: &Arc<MemoryLedger>) -> Router {
    router(
        f.service
            .clone()
            .with_streams(mail.streams(StreamLimits::default()))
            .with_search(mail.search(SearchLimits::default()))
            .with_models(models())
            .with_ai(AiConfig {
                ledger: ledger.clone(),
                access: Arc::new(FixedAccess(vec![ModelSource::Managed])),
                timeout: Duration::from_secs(10),
            }),
        InstanceConfig::default(),
    )
}

async fn consent(f: &ApiFixture, id: &str, user: &str) {
    f.exec(&format!(
        "INSERT INTO consent_records (id, organization_id, user_id, purpose, policy_version, status)
         VALUES ('{id}', '{ORG_A}', '{user}', 'ai_processing', 'ai-processing/1', 'granted')"
    ))
    .await;
}

/// A fingerprint of every row count in the schema except the audit log (count, and counts weighted by table).
async fn row_counts(f: &ApiFixture) -> (i64, i64) {
    let sql = |weighted: bool| {
        format!(
            "SELECT coalesce(sum(c * {}), 0)::bigint FROM (
               SELECT t.table_name,
                      (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I',
                                                                  t.table_schema, t.table_name),
                                                           false, true, '')))[1]::text::bigint AS c
                 FROM information_schema.tables t
                WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
                  AND t.table_name <> 'audit_events') s",
            if weighted {
                "length(s.table_name)"
            } else {
                "1"
            }
        )
    };
    (f.count(&sql(false)).await, f.count(&sql(true)).await)
}

#[tokio::test(flavor = "multi_thread")]
async fn local_and_provider_candidates_are_reranked_transiently_and_nothing_is_kept() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    deliver(&mail);
    let ledger = Arc::new(MemoryLedger::new());
    ledger.grant(ORG_A, 10_000);
    let app = app(&f, &mail, &ledger);
    consent(&f, "01900000-0000-7000-8000-0000000c0a01", U_OWNER_A).await;

    // The schema holds no vector extension, vector type, embedding column or vector index.
    assert_eq!(
        f.count(
            "SELECT count(*) FROM pg_extension WHERE extname IN ('vector', 'vectors', 'pgvector')"
        )
        .await,
        0
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
               AND (udt_name IN ('vector', 'halfvec', 'sparsevec') OR column_name ILIKE '%embedding%'
                    OR column_name ILIKE '%vector%')"
        )
        .await,
        0
    );
    assert_eq!(
        f.count(
            "SELECT count(*) FROM pg_class c JOIN pg_am a ON a.oid = c.relam
              WHERE c.relkind = 'i' AND a.amname IN ('ivfflat', 'hnsw')"
        )
        .await,
        0
    );
    let before = row_counts(&f).await;

    // The device found the lunch message locally (its index is partial); the provider finds the renewal.
    let out = ask(
        &app,
        U_OWNER_A,
        "k-1",
        &search(&[MSG_A[0]], Some("renewal"), false),
    )
    .await
    .result();
    let order: Vec<(&str, wire::AiSearchOrigin)> = out
        .results
        .iter()
        .map(|r| (r.message_id.as_str(), r.origin))
        .collect();
    assert_eq!(
        order,
        vec![
            (MSG_A[2], wire::AiSearchOrigin::Provider),
            (MSG_A[0], wire::AiSearchOrigin::Local),
        ]
    );
    assert!(out.results[0].score.expect("scored") > out.results[1].score.unwrap_or(0.0));
    // The provider hit carries what the provider search showed; the local one is labelled by the device.
    assert_eq!(out.results[0].subject.as_deref(), Some("Renewal"));
    assert!(out.results[1].subject.is_none());
    let s = &out.searched_scope;
    assert_eq!(s.account_id, ACCT_A);
    assert_eq!(
        (
            s.local_candidates,
            s.local_complete,
            s.provider_searched,
            s.provider_complete
        ),
        (1, false, true, true)
    );
    assert_eq!((s.candidates, s.answered_from, s.reranked), (2, 2, true));
    // The provider searched the whole mailbox: complete (lexically, never a semantic claim).
    assert!(out.coverage.complete && out.coverage.gaps.is_empty());
    let answer = out.answer.expect("answer");
    assert_eq!(
        answer.sources,
        vec![MSG_A[2].to_owned(), MSG_A[0].to_owned()]
    );
    assert!(answer.text.expect("text").starts_with("mock completion"));
    let c = answer.credits.expect("managed");
    assert_eq!(
        u64::try_from(c.charged).expect("charged"),
        ledger.captured(ORG_A)
    );

    // Nothing of the search is kept: no row anywhere but the audit record, no content.
    assert_eq!(row_counts(&f).await, before);
    assert_eq!(
        f.count(
            "SELECT count(*) FROM audit_events WHERE action = 'ai.search' AND outcome = 'succeeded'"
        )
        .await,
        1
    );
    assert_eq!(
        f.canary_hits(&[BODY_CANARY, QUESTION_CANARY, "renewal contract"])
            .await,
        Vec::<String>::new()
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn coverage_names_what_was_not_searched() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    deliver(&mail);
    let ledger = Arc::new(MemoryLedger::new());
    ledger.grant(ORG_A, 10_000);
    let app = app(&f, &mail, &ledger);
    consent(&f, "01900000-0000-7000-8000-0000000c0a01", U_OWNER_A).await;
    let gaps = |r: &wire::AiSearchResult| r.coverage.gaps.clone();

    // A partial device index and no search text: the provider was not searched.
    let out = ask(
        &app,
        U_OWNER_A,
        "k-1",
        &search(&[MSG_A[0], MSG_A[1]], None, false),
    )
    .await
    .result();
    assert!(!out.coverage.complete);
    assert_eq!(
        gaps(&out),
        vec![
            wire::AiSearchGap::LocalPartial,
            wire::AiSearchGap::ProviderNotSearched
        ]
    );
    assert!(!out.searched_scope.provider_searched);
    assert_eq!(out.searched_scope.candidates, 2);

    // The device index answered the whole mailbox: complete, the provider is not asked.
    mail.fail_next_search(ORG_A, ACCT_A);
    let out = ask(
        &app,
        U_OWNER_A,
        "k-2",
        &search(&[MSG_A[2]], Some("renewal"), true),
    )
    .await
    .result();
    assert!(out.coverage.complete);
    assert!(!out.searched_scope.provider_searched);

    // The scripted failure is still pending: now the provider search fails and is reported, not hidden.
    let out = ask(
        &app,
        U_OWNER_A,
        "k-3",
        &search(&[MSG_A[0]], Some("renewal"), false),
    )
    .await
    .result();
    assert_eq!(
        gaps(&out),
        vec![
            wire::AiSearchGap::LocalPartial,
            wire::AiSearchGap::ProviderNotSearched
        ]
    );
    assert_eq!(out.results.len(), 1);

    // A candidate that cannot be read is left out and reported.
    mail.fail_next_fetch(ORG_A, ACCT_A);
    let out = ask(
        &app,
        U_OWNER_A,
        "k-4",
        &search(&[MSG_A[0], MSG_A[1]], None, true),
    )
    .await
    .result();
    assert_eq!(gaps(&out), vec![wire::AiSearchGap::UnreadableCandidates]);
    assert_eq!(out.searched_scope.candidates, 1);

    // Nothing found: no model is called, nothing is reserved, and the scope still says what was searched.
    let reserved = ledger.entries().len();
    let out = ask(&app, U_OWNER_A, "k-5", &search(&[], None, true))
        .await
        .result();
    assert!(out.answer.is_none() && out.results.is_empty());
    assert!(out.coverage.complete);
    assert_eq!(ledger.entries().len(), reserved);
}

#[tokio::test(flavor = "multi_thread")]
async fn consent_policy_tenancy_and_malformed_searches_are_refused_first() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    deliver(&mail);
    let ledger = Arc::new(MemoryLedger::new());
    ledger.grant(ORG_A, 10_000);
    let app = app(&f, &mail, &ledger);

    // No consent: refused before the provider is searched (the scripted failure stays pending).
    mail.fail_next_search(ORG_A, ACCT_A);
    let r = ask(
        &app,
        U_OWNER_A,
        "k-1",
        &search(&[MSG_A[0]], Some("renewal"), false),
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (403, "consent_required"));
    consent(&f, "01900000-0000-7000-8000-0000000c0a01", U_OWNER_A).await;

    // AI off by organization policy: refused before anything is searched or fetched.
    f.exec(&format!(
        "INSERT INTO policies (id, organization_id, scope, kind, document, revision)
         VALUES ('01900000-0000-7000-8000-0000000f0a01', '{ORG_A}', 'organization', 'ai_models',
                 '{{\"ai_enabled\": false}}', 2)"
    ))
    .await;
    let r = ask(
        &app,
        U_OWNER_A,
        "k-2",
        &search(&[MSG_A[0]], Some("renewal"), false),
    )
    .await;
    assert_eq!((r.status, r.code().as_str()), (403, "ai_unavailable"));
    f.exec("UPDATE policies SET enabled = false WHERE kind = 'ai_models'")
        .await;
    let out = ask(
        &app,
        U_OWNER_A,
        "k-3",
        &search(&[MSG_A[0]], Some("renewal"), false),
    )
    .await
    .result();
    assert!(
        !out.searched_scope.provider_searched,
        "the scripted failure was still pending"
    );
    assert_eq!(
        ledger
            .entries()
            .iter()
            .filter(|e| e.kind == "reserve")
            .count(),
        2
    );

    // Another account's or tenant's message as a local candidate, another tenant's account, an ungranted member.
    let r = ask(&app, U_OWNER_A, "k-4", &search(&[MSG_B], None, true)).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    let mut other = search(&[], None, true);
    other.account_id = ACCT_B.to_owned();
    let r = ask(&app, U_OWNER_A, "k-5", &other).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));
    let r = ask(&app, U_NOGRANT_A, "k-6", &search(&[MSG_A[0]], None, true)).await;
    assert_eq!((r.status, r.code().as_str()), (404, "not_found"));

    // Malformed: blank question, repeated or too many local candidates, a control character in the query.
    let mut blank = search(&[MSG_A[0]], None, true);
    blank.question = "   ".to_owned();
    let repeated = search(&[MSG_A[0], MSG_A[0]], None, true);
    let mut many = search(&[], None, true);
    many.local_message_ids = Some(
        (0..21)
            .map(|i| format!("01900000-0000-7000-8000-0000000e{i:04}"))
            .collect(),
    );
    let control = search(&[], Some("re\u{7}newal"), false);
    for (i, body) in [blank, repeated, many, control].iter().enumerate() {
        let r = ask(&app, U_OWNER_A, &format!("k-bad-{i}"), body).await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (400, "bad_request"),
            "case {i}"
        );
    }
    assert_eq!(
        ledger
            .entries()
            .iter()
            .filter(|e| e.kind == "reserve")
            .count(),
        2
    );
}

/// P14.11: the audit record names who searched — the agent grant for an agent's search, the member for their own.
#[tokio::test(flavor = "multi_thread")]
async fn an_agents_search_is_audited_as_the_agent() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    deliver(&mail);
    let ledger = Arc::new(MemoryLedger::new());
    ledger.grant(ORG_A, 10_000);
    let app = app(&f, &mail, &ledger);
    consent(&f, "01900000-0000-7000-8000-0000000c0a01", U_OWNER_A).await;
    let r = call(
        &app,
        wire::create_agent_grant_request(
            "g-1",
            None,
            Some(ORG_A),
            &wire::AgentGrantCreate {
                principal_id: "Search agent — Arama".to_owned(),
                audience: wire::AgentAudience::Rest,
                scopes: vec!["ai:invoke".to_owned(), "mail:body".to_owned()],
                account_ids: vec![ACCT_A.to_owned()],
                expires_at: None,
            },
        ),
        U_OWNER_A,
    )
    .await;
    assert!(
        (200..300).contains(&r.status),
        "{}",
        String::from_utf8_lossy(&r.body)
    );
    let issued = wire::create_agent_grant_decode(&wire::Response {
        status: r.status,
        headers: &[],
        body: &r.body,
    })
    .expect("grant");

    call_bearer(
        &app,
        wire::ai_search_request(
            "k-agent",
            None,
            Some(ORG_A),
            &search(&[MSG_A[0]], Some("renewal"), false),
        ),
        &issued.token,
    )
    .await
    .result();
    ask(
        &app,
        U_OWNER_A,
        "k-member",
        &search(&[MSG_A[0]], Some("renewal"), false),
    )
    .await
    .result();

    let audited = |actor_type: &str, actor_id: &str| {
        format!(
            "SELECT count(*) FROM audit_events WHERE action = 'ai.search' AND outcome = 'succeeded'
                AND actor_type = '{actor_type}' AND actor_id = '{actor_id}'"
        )
    };
    assert_eq!(f.count(&audited("agent", &issued.grant.grant_id)).await, 1);
    assert_eq!(f.count(&audited("user", U_OWNER_A)).await, 1);
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'ai.search'")
            .await,
        2
    );
}

/// P14.14: an agent's AI search needs `mail:body` besides `ai:invoke`; without it nothing is searched, fetched or
/// reserved.
#[tokio::test(flavor = "multi_thread")]
async fn an_agent_needs_a_body_scope_for_ai_search() {
    let f = ApiFixture::start().await.expect("fixture");
    let mail = FakeMail::new();
    deliver(&mail);
    let ledger = Arc::new(MemoryLedger::new());
    ledger.grant(ORG_A, 10_000);
    let app = app(&f, &mail, &ledger);
    consent(&f, "01900000-0000-7000-8000-0000000c0a01", U_OWNER_A).await;
    let issue = |key: &'static str, scopes: &'static [&'static str]| {
        let app = app.clone();
        async move {
            let r = call(
                &app,
                wire::create_agent_grant_request(
                    key,
                    None,
                    Some(ORG_A),
                    &wire::AgentGrantCreate {
                        principal_id: format!("Search agent — Arama {key}"),
                        audience: wire::AgentAudience::Rest,
                        scopes: scopes.iter().map(|s| (*s).to_owned()).collect(),
                        account_ids: vec![ACCT_A.to_owned()],
                        expires_at: None,
                    },
                ),
                U_OWNER_A,
            )
            .await;
            assert!(
                (200..300).contains(&r.status),
                "{}",
                String::from_utf8_lossy(&r.body)
            );
            wire::create_agent_grant_decode(&wire::Response {
                status: r.status,
                headers: &[],
                body: &r.body,
            })
            .expect("grant")
            .token
        }
    };
    let searching = |token: String, key: &'static str| {
        let app = app.clone();
        async move {
            call_bearer(
                &app,
                wire::ai_search_request(
                    key,
                    None,
                    Some(ORG_A),
                    &search(&[MSG_A[2]], Some("renewal"), false),
                ),
                &token,
            )
            .await
        }
    };

    // Without mail:body (even with every other read scope): refused; the scripted provider failures stay pending.
    mail.fail_next_search(ORG_A, ACCT_A);
    mail.fail_next_fetch(ORG_A, ACCT_A);
    for (key, scopes) in [
        ("g-1", &["ai:invoke"][..]),
        (
            "g-2",
            &[
                "ai:invoke",
                "mail:search",
                "mail:metadata",
                "mail:raw",
                "mail:context",
            ][..],
        ),
    ] {
        let token = issue(key, scopes).await;
        let r = searching(token, "k-refused").await;
        assert_eq!(
            (r.status, r.code().as_str()),
            (403, "scope_required"),
            "{scopes:?}"
        );
    }
    assert!(
        ledger.entries().iter().all(|e| e.kind == "grant"),
        "{:?}",
        ledger.entries()
    );
    assert_eq!(
        f.count("SELECT count(*) FROM audit_events WHERE action = 'ai.search'")
            .await,
        0
    );

    // With mail:body the search runs (and meets the pending failures first).
    let token = issue("g-3", &["ai:invoke", "mail:body"]).await;
    let first = searching(token.clone(), "k-1").await;
    assert_ne!(
        first.status,
        403,
        "{}",
        String::from_utf8_lossy(&first.body)
    );
    let again = searching(token, "k-2").await;
    assert_eq!(
        again.status,
        200,
        "{}",
        String::from_utf8_lossy(&again.body)
    );
}
