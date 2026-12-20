// SPDX-License-Identifier: AGPL-3.0-only
//! P10.12 acceptance: the worker runs classification and `box.rescore` jobs against PostgreSQL (blueprint §4.4,
//! §10; ADR-0007, ADR-0008, ADR-0019; E06, E07, E09; `.claude/rules/decision-engine.md`).
//!
//! Expected behaviour comes from the P10.12 task text, docs/product/smart-boxes.md ("Editing a box rescores only
//! affected data at low priority; partial coverage is shown") and docs/architecture/decision-engine.md (pipeline
//! order; model unavailable → `pending` and visible) — not from the implementation:
//!
//! * the production box scorer fetches each message transiently, preprocesses it and scores it in the model's
//!   background lane: the score follows the message body (EN and TR mail);
//! * a `box.rescore` job runs in bounded passes and is re-queued at low priority until coverage is complete, then
//!   completes; a pass without progress (a message the provider cannot return) waits and retries, never completes;
//!   the preview then shows complete coverage and the body-driven matches;
//! * classification takes never-classified mail first, commits for every member with a grant, keeps an unreadable
//!   message visibly `pending` and classifies it on a later pass; after a committed new-mail classification the
//!   worker dispatches push (an important new message reaches the member's device), history is never pushed;
//! * the only provider call is the read-only fetch (I-07): no flag, folder or provider command;
//! * P10.18 (review P10-R0-3): a classification pass never outruns the account lease — it renews the lease before
//!   every fetch and commit, fences each commit at the current time (a lease that expired mid-pass stops the pass,
//!   nothing commits), and stops fetching once its time budget is spent, leaving the rest for the next pass.
//!
//! Needs PostgreSQL: `TOWHOM_TEST_DATABASE_URL`, else a throwaway `postgres:18.6` container through Docker.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use decision_engine::{
    BackendError, CALIBRATION_SCHEMA, Calibration, Calibrator, CustomLabel, DecisionBackend,
    ImportanceBand, ModelPool, Platt, PoolConfig, TaskRegistry, TaskScores,
};
use domain::capability::Capabilities;
use domain::id::{FolderId, MailboxAccountId, OperationId, OrganizationId, UserId};
use domain::mail::{MessageFlags, Timestamp};
use domain::provider::{JmapKey, OpaqueId, ProviderKey};
use events::push::{MockGateway, PushGateways, Subscription};
use provider_core::fake::{FakeAccount, FakeProvider};
use provider_core::{
    AccountRef, ChangePage, CommandOutcome, DraftMessage, FetchFields, MessagePayload,
    OpaqueCursor, ProviderAdapter, ProviderCommand, ProviderDraftRef, ProviderQuery, ProviderRef,
    RemoteMessage, SearchPage, SnapshotPage, SubmissionOutcome, ThreadHeaders,
};
use service::Caller;
use service::harness::*;
use service::push::PushConfig;
use service::smart_boxes::SmartBoxConfig;
use storage::field::FieldKeyring;
use storage::jobs::{Backoff, JobQueue};
use worker::WorkerError;
use worker::decide::{
    ClassifyPass, DecisionClient, DecisionConfig, Decisions, PassLease, RescorePass,
    run_box_rescore, run_classification,
};

const MODEL: &str = "decision-test-v1";
const LABEL: &str = "a customer sends an invoice or asks for payment";
const OWNER: &str = "worker-decide";

fn id<T: std::str::FromStr>(s: &str) -> T
where
    T::Err: std::fmt::Debug,
{
    s.parse().expect("fixture id")
}

fn caller(user: &str) -> Caller {
    Caller {
        user: id::<UserId>(user),
        organization: Some(id::<OrganizationId>(ORG_A)),
        authenticated_at_s: None,
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 2026-12-09T09:30:00Z: between the seeded MSG_A[0] (08:00) and MSG_A[1] (09:00).
const NEW_MAIL_SINCE: i64 = 1_796_808_600_000;

// ---------------------------------------------------------------- the model (test double)

/// A decision model whose answers follow the message text it is given: "invoice"/"fatura" mail is important and
/// matches every box label, anything else is not important and matches nothing. It never sees anything but the
/// serialized state, so a body-driven answer proves the worker fetched and preprocessed the message.
struct BodyModel {
    background: Arc<Mutex<u32>>,
}

fn invoice(state: &str) -> bool {
    let s = state.to_lowercase();
    s.contains("invoice") || s.contains("fatura")
}

impl DecisionBackend for BodyModel {
    fn model_version(&self) -> &str {
        MODEL
    }

    fn fixed_pass(
        &mut self,
        registry: &TaskRegistry,
        states: &[&str],
    ) -> Result<Vec<TaskScores>, BackendError> {
        Ok(states
            .iter()
            .map(|s| {
                let mut map = BTreeMap::new();
                for t in registry.tasks() {
                    let labels = t
                        .labels
                        .iter()
                        .map(|l| {
                            let p = match (t.name, l.name, invoice(s)) {
                                ("importance", "important", true) => 0.9,
                                ("importance", "not_important", false) => 0.85,
                                ("importance", "important", false) => 0.1,
                                _ => 0.05,
                            };
                            (l.name.to_string(), p)
                        })
                        .collect();
                    map.insert(t.name.to_string(), labels);
                }
                TaskScores::new(map)
            })
            .collect())
    }

    fn custom_pass(
        &mut self,
        labels: &[CustomLabel],
        state: &str,
    ) -> Result<Vec<f32>, BackendError> {
        *self.background.lock().unwrap() += 1;
        Ok(labels
            .iter()
            .map(|_| if invoice(state) { 0.95 } else { 0.05 })
            .collect())
    }
}

fn calibrator() -> Calibrator {
    let registry = TaskRegistry::taxonomy_v1();
    let mut maps = BTreeMap::new();
    for t in registry.tasks() {
        for l in t.labels {
            maps.insert(format!("{}.{}", t.name, l.name), Platt::IDENTITY);
        }
    }
    maps.insert("custom".to_owned(), Platt::IDENTITY);
    Calibrator::new(
        registry,
        Calibration {
            schema: CALIBRATION_SCHEMA.to_owned(),
            model_version: MODEL.to_owned(),
            taxonomy_version: 1,
            dataset: "synthetic-calibration-fixture@1".to_owned(),
            sample_size: 1000,
            maps,
            importance: ImportanceBand {
                important_at: 0.7,
                not_important_below: 0.3,
                max_user_shift: 0.1,
                truncation_margin: 0.1,
                reason_at: 0.8,
            },
            category_at: None,
        },
    )
    .expect("calibration record")
}

// ---------------------------------------------------------------- the provider

/// The seeded account ACCT_A at a fake provider, recording every call the worker makes.
struct Provider {
    fake: FakeProvider,
    calls: Mutex<Vec<&'static str>>,
    /// A test clock every fetch moves forward by the step (a slow provider), if set.
    tick: Option<(Arc<AtomicI64>, i64)>,
    /// If set, every fetch after the first waits until the model has taken more requests than the count
    /// (P10.22): the first submitted request is then provably out of the pool's queue, not just blocked behind
    /// a closed gate, before the pass goes on.
    after_first: Option<(Taken, usize)>,
    fetches: Mutex<usize>,
}

/// How many requests a [`GatedModel`] has taken from its pool (entered a fixed pass), with a signal on change.
type Taken = Arc<(Mutex<usize>, std::sync::Condvar)>;

/// Blocks until `taken` exceeds `count`; panics after a generous bound so a broken pool fails instead of hanging.
fn wait_taken(taken: &Taken, count: usize) {
    let (n, cv) = &**taken;
    let (n, timeout) = cv
        .wait_timeout_while(n.lock().unwrap(), Duration::from_secs(30), |n| *n <= count)
        .unwrap();
    assert!(
        !timeout.timed_out(),
        "the model thread never took the first request: {} taken",
        *n
    );
}

impl Provider {
    fn new() -> Self {
        let fake = FakeProvider::new(50);
        let folder =
            |n: u32| -> FolderId { id(&format!("01900000-0000-7000-8000-0000000ff0{n:02}")) };
        fake.add_account(FakeAccount::new(
            id(ORG_A),
            id(ACCT_A),
            Capabilities::default(),
            folder(1),
            folder(2),
        ));
        Self {
            fake,
            calls: Mutex::new(Vec::new()),
            tick: None,
            after_first: None,
            fetches: Mutex::new(0),
        }
    }

    /// Every fetch takes `step_ms` on `clock`.
    fn slow(mut self, clock: Arc<AtomicI64>, step_ms: i64) -> Self {
        self.tick = Some((clock, step_ms));
        self
    }

    /// Every fetch after the first waits until `taken` exceeds `count` (the model thread has dequeued a request).
    fn after_first_taken(mut self, taken: Taken, count: usize) -> Self {
        self.after_first = Some((taken, count));
        self
    }

    /// Delivers `raw` as the seeded message `jmap:<email_id>`.
    fn deliver(&self, email_id: &str, raw: &str) {
        let account = AccountRef::new(id(ORG_A), id(ACCT_A));
        self.fake.deliver(
            &account,
            RemoteMessage {
                key: ProviderKey::Jmap(JmapKey {
                    account: id::<MailboxAccountId>(ACCT_A),
                    email_id: OpaqueId::new(email_id).unwrap(),
                }),
                thread: None,
                locations: vec![id(FOLDER_A_INBOX)],
                flags: MessageFlags::default(),
                received_at: Timestamp(0),
                size: raw.len() as u64,
                headers: ThreadHeaders::default(),
            },
            raw.as_bytes().to_vec(),
        );
    }

    fn note(&self, op: &'static str) {
        self.calls.lock().unwrap().push(op);
    }

    fn calls(&self) -> Vec<&'static str> {
        self.calls.lock().unwrap().clone()
    }
}

impl ProviderAdapter for Provider {
    fn capabilities(
        &self,
        a: &AccountRef,
    ) -> impl Future<Output = provider_core::Result<Capabilities>> + Send {
        self.note("capabilities");
        self.fake.capabilities(a)
    }
    fn bootstrap(
        &self,
        a: &AccountRef,
        p: Option<OpaqueCursor>,
    ) -> impl Future<Output = provider_core::Result<SnapshotPage>> + Send {
        self.note("bootstrap");
        self.fake.bootstrap(a, p)
    }
    fn changes(
        &self,
        a: &AccountRef,
        c: OpaqueCursor,
    ) -> impl Future<Output = provider_core::Result<ChangePage>> + Send {
        self.note("changes");
        self.fake.changes(a, c)
    }
    fn fetch_message(
        &self,
        m: &ProviderRef,
        f: FetchFields,
    ) -> impl Future<Output = provider_core::Result<MessagePayload>> + Send {
        self.note(match f {
            FetchFields::Full => "fetch_full",
            FetchFields::Headers => "fetch_headers",
        });
        let nth = {
            let mut n = self.fetches.lock().unwrap();
            *n += 1;
            *n
        };
        if let (Some((taken, count)), true) = (&self.after_first, nth > 1) {
            wait_taken(taken, *count);
        }
        if let Some((clock, step)) = &self.tick {
            clock.fetch_add(*step, Ordering::SeqCst);
        }
        self.fake.fetch_message(m, f)
    }
    fn search(
        &self,
        a: &AccountRef,
        q: ProviderQuery,
    ) -> impl Future<Output = provider_core::Result<SearchPage>> + Send {
        self.note("search");
        self.fake.search(a, q)
    }
    fn apply(
        &self,
        c: &ProviderCommand,
    ) -> impl Future<Output = provider_core::Result<CommandOutcome>> + Send {
        self.note("apply");
        self.fake.apply(c)
    }
    fn save_draft(
        &self,
        a: &AccountRef,
        d: &DraftMessage,
        r: Option<&ProviderKey>,
    ) -> impl Future<Output = provider_core::Result<ProviderKey>> + Send {
        self.note("save_draft");
        self.fake.save_draft(a, d, r)
    }
    fn submit(
        &self,
        d: &ProviderDraftRef,
        k: OperationId,
    ) -> impl Future<Output = provider_core::Result<SubmissionOutcome>> + Send {
        self.note("submit");
        self.fake.submit(d, k)
    }
    fn find_by_message_id(
        &self,
        a: &AccountRef,
        f: FolderId,
        m: &str,
    ) -> impl Future<Output = provider_core::Result<Vec<ProviderKey>>> + Send {
        self.note("find_by_message_id");
        self.fake.find_by_message_id(a, f, m)
    }
}

fn mail(subject: &str, body: &str) -> String {
    format!(
        "From: Ayşe Yılmaz <ayse@customer.example>\r\nTo: team@alpha.example\r\nSubject: {subject}\r\n\
         Date: Wed, 09 Dec 2026 08:00:00 +0000\r\nMessage-ID: <{}@customer.example>\r\n\
         Content-Type: text/plain; charset=utf-8\r\n\r\n{body}\r\n",
        subject.len()
    )
}

/// MSG_A[0] (08:00, history): a Turkish invoice. MSG_A[1] (09:00, new): an English lunch note. MSG_A[2] (10:00,
/// new): an English invoice.
fn deliver_m0_m2(p: &Provider) {
    p.deliver(
        "M0",
        &mail(
            "Fatura",
            "Merhaba, ekte bu ayın faturası var. Ödeme tarihi yarın, iyi çalışmalar.",
        ),
    );
    p.deliver(
        "M2",
        &mail(
            "Invoice 42",
            "Hello, please pay the attached invoice by Friday.",
        ),
    );
}

fn deliver_m1(p: &Provider) {
    p.deliver(
        "M1",
        &mail("Lunch?", "Shall we get lunch tomorrow? İyi günler."),
    );
}

fn web_subscription() -> Subscription {
    use base64::Engine;
    let b64 = |b: &[u8]| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b);
    let mut key = vec![4u8];
    key.extend([9u8; 64]);
    Subscription::WebPush {
        endpoint: "https://push.example.test/send/owner".into(),
        p256dh: b64(&key),
        auth: b64(&[9u8; 16]),
    }
}

/// A pass at a fixed time that only checks the lease (no renewal).
fn fixed(clock: &(dyn Fn() -> i64 + Send + Sync)) -> PassLease<'_> {
    PassLease {
        clock,
        renewal: None,
    }
}

async fn job(f: &ApiFixture, box_id: &str) -> (String, i64, i32) {
    let row: (String, i64, i32) = sqlx::query_as(
        "SELECT status, (extract(epoch FROM next_run_at) * 1000)::bigint, attempts FROM jobs
          WHERE type = 'box.rescore' AND ref_id = $1::uuid AND mailbox_account_id = $2::uuid",
    )
    .bind(box_id)
    .bind(ACCT_A)
    .fetch_one(f.admin_pool())
    .await
    .expect("job row");
    row
}

async fn decisions_of(f: &ApiFixture, message: &str) -> Vec<(String, String)> {
    sqlx::query_as(
        "SELECT user_id::text, decision FROM priorities WHERE message_id = $1::uuid ORDER BY 1",
    )
    .bind(message)
    .fetch_all(f.admin_pool())
    .await
    .expect("priorities")
}

#[tokio::test(flavor = "multi_thread")]
async fn worker_classifies_new_mail_and_drains_box_rescoring_to_full_coverage() {
    let f = ApiFixture::start().await.expect("fixture");
    let pool = f.app_pool().clone();
    let provider_state_before = (
        f.count("SELECT coalesce(sum(flags), 0)::bigint FROM messages")
            .await,
        f.count("SELECT count(*) FROM message_locations").await,
    );
    let web = MockGateway::new();
    let service = f
        .service
        .clone()
        .with_smart_boxes(SmartBoxConfig {
            active_model: MODEL.to_owned(),
        })
        .with_push(PushConfig {
            gateways: PushGateways {
                web_push: Some(web.clone()),
                ..PushGateways::default()
            },
        });
    f.sign_in_device(U_OWNER_A, "owner-browser").await;
    service
        .register_push(
            &caller(U_OWNER_A),
            "owner-browser",
            "web",
            &web_subscription(),
        )
        .await
        .expect("owner device");

    let background = Arc::new(Mutex::new(0u32));
    let b = background.clone();
    let model = ModelPool::start(
        PoolConfig {
            workers: 1,
            ..PoolConfig::default()
        },
        move |_| {
            Ok(Box::new(BodyModel {
                background: b.clone(),
            }) as Box<dyn DecisionBackend>)
        },
    )
    .expect("model pool");
    let start = now_ms();
    let config = DecisionConfig {
        wait: Duration::from_secs(20),
        rescore_jobs: 1,
        rescore_limit: 1,
        new_mail_window_ms: start - NEW_MAIL_SINCE,
        retry_ms: 5_000,
        ..DecisionConfig::default()
    };
    let decisions = Decisions {
        service: Arc::new(service.clone()),
        client: Arc::new(DecisionClient::new(Arc::new(model), calibrator(), config)),
    };
    let leases = connection_manager::lease::LeaseManager::new(pool.clone(), OWNER).unwrap();
    let lease = leases
        .claim(10, 3_600_000, start)
        .await
        .expect("claim")
        .into_iter()
        .find(|l| l.account == id::<MailboxAccountId>(ACCT_A))
        .expect("ACCT_A lease");
    let keys = FieldKeyring::derive(id(ORG_A), &[(1, FIELD_ROOT)], 1).expect("keyring");
    let queue = JobQueue::new(pool.clone(), OWNER, Backoff::default()).unwrap();
    let provider = Provider::new();
    deliver_m0_m2(&provider);

    // ---- a custom box; its low-priority rescoring job of ACCT_A.
    let def = format!(
        r#"{{"name":"Invoices","version":1,"semantic":[{{"label":"{LABEL}","min_score":0.8}}],"action":"view_only"}}"#
    );
    let created = service
        .create_smart_box(&caller(U_OWNER_A), "k-box", &def)
        .await
        .expect("box");
    let box_id = created.id.to_string();
    let preview = || async {
        service
            .preview_smart_box(&caller(U_OWNER_A), created.id)
            .await
            .expect("preview")
    };
    assert_eq!(preview().await.coverage.scored, 0);
    // The job was enqueued at the service's clock: passes run from then on.
    let start = now_ms() + 1;

    let rescore = |now: i64| {
        let (pool, lease, provider, keys, queue, decisions) =
            (&pool, &lease, &provider, &keys, &queue, &decisions);
        async move {
            run_box_rescore(pool, OWNER, lease, provider, keys, queue, decisions, now)
                .await
                .expect("rescore pass")
        }
    };

    // The pool's warm-up runs one synthetic pass of its own.
    let warm = *background.lock().unwrap();
    // Pass 1 (newest first): MSG_A[2] scored from its body; two messages left → re-queued at once.
    let p = rescore(start).await;
    assert_eq!(
        p,
        RescorePass {
            jobs: 1,
            scored: 1,
            completed: 0,
            requeued: 1
        }
    );
    let (status, due, _) = job(&f, &box_id).await;
    assert_eq!(status, "ready");
    assert!(due <= start + 1_000, "re-queued for the next pass at once");
    assert_eq!(
        *background.lock().unwrap() - warm,
        1,
        "scored in the model's custom (background) pass"
    );

    // Pass 2: MSG_A[1] is not at the provider yet → no progress: a retryable wait, never completed.
    let p = rescore(start).await;
    assert_eq!((p.jobs, p.scored, p.completed, p.requeued), (1, 0, 0, 0));
    let (status, due, attempts) = job(&f, &box_id).await;
    assert_eq!(status, "retry");
    assert!(due >= start + 5_000, "waits the retry delay");
    assert_eq!(attempts, 1);
    assert_eq!(
        rescore(start).await.jobs,
        0,
        "not due before the retry delay"
    );
    let pv = preview().await;
    assert_eq!(
        (pv.coverage.scored, pv.coverage.complete),
        (1, false),
        "partial coverage shown"
    );

    // The message arrives; the job drains to full coverage in bounded passes, then completes.
    deliver_m1(&provider);
    let later = start + 6_000;
    let p = rescore(later).await;
    assert_eq!((p.scored, p.requeued, p.completed), (1, 1, 0));
    let p = rescore(later).await;
    assert_eq!((p.scored, p.requeued, p.completed), (1, 0, 1));
    assert_eq!(job(&f, &box_id).await.0, "done");
    assert_eq!(
        rescore(later).await,
        RescorePass::default(),
        "nothing left to claim"
    );
    let pv = preview().await;
    assert_eq!(
        (
            pv.coverage.candidates,
            pv.coverage.scored,
            pv.coverage.complete
        ),
        (3, 3, true)
    );
    let mut matched: Vec<String> = pv.matches.iter().map(|m| m.message.to_string()).collect();
    matched.sort();
    assert_eq!(
        matched,
        vec![MSG_A[0].to_owned(), MSG_A[2].to_owned()],
        "EN and TR invoices match"
    );
    assert!(pv.clarification.is_none());

    // ---- classification: M1 is not readable at first → visibly pending, then classified on a later pass.
    let provider2 = Provider::new();
    deliver_m0_m2(&provider2);
    let at_later = move || later;
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &provider2,
        &keys,
        &decisions,
        fixed(&at_later),
    )
    .await
    .expect("classification");
    assert_eq!(
        pass,
        ClassifyPass {
            classified: 2,
            pending: 1,
            stale: 0,
            pushed: 1,
            deferred: 0
        }
    );
    // Every member with a grant on ACCT_A (owner, reader, team member) gets their own row.
    let users = {
        let mut u = vec![
            U_OWNER_A.to_owned(),
            U_READER_A.to_owned(),
            U_TEAM_A.to_owned(),
        ];
        u.sort();
        u
    };
    let rows = |d: &str| {
        users
            .iter()
            .map(|u| (u.clone(), d.to_owned()))
            .collect::<Vec<_>>()
    };
    assert_eq!(decisions_of(&f, MSG_A[0]).await, rows("important"));
    assert_eq!(decisions_of(&f, MSG_A[1]).await, rows("pending"));
    assert_eq!(decisions_of(&f, MSG_A[2]).await, rows("important"));
    // Push: the important new message reached the owner's device once; the important history message did not.
    assert_eq!(web.sent().len(), 1, "one push for MSG_A[2] only");
    // P17.15: the pass recorded the decision model's latency (answered tickets), its abstain (the unreadable
    // message committed `pending`) and the provider → classified lag of the new mail — codes and numbers only.
    {
        use domain::metrics::{Label, LabelValue, Metric};
        let r = decisions.service.observability().recorder();
        let classify = [(Label::Operation, LabelValue::code("classify"))];
        assert_eq!(r.value(Metric::DecisionLatency, &classify), Some(2));
        assert_eq!(r.value(Metric::DecisionAbstains, &classify), Some(1));
        assert_eq!(
            r.value(
                Metric::SyncLag,
                &[(Label::Preset, LabelValue::code("other"))]
            ),
            Some(1)
        );
        assert_eq!(r.refused(), 0);
    }

    deliver_m1(&provider2);
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &provider2,
        &keys,
        &decisions,
        fixed(&at_later),
    )
    .await
    .expect("second classification");
    assert_eq!(
        (pass.classified, pass.pending, pass.pushed),
        (1, 0, 0),
        "only the pending message is classified again; not important → no push"
    );
    assert_eq!(decisions_of(&f, MSG_A[1]).await, rows("not_important"));
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &provider2,
        &keys,
        &decisions,
        fixed(&at_later),
    )
    .await
    .expect("third classification");
    assert_eq!(
        pass,
        ClassifyPass::default(),
        "everything current: nothing fetched or classified"
    );
    assert_eq!(web.sent().len(), 1);

    // ---- Review P10-R0-2 (round 1): a member who gains access after classification (here by joining the team
    // that holds a grant) gets their own decisions for the existing mail, and push for the new mail that is
    // important to them; members who already have theirs are not pushed again.
    let Subscription::WebPush { p256dh, auth, .. } = web_subscription() else {
        unreachable!("a web push subscription")
    };
    let joiner = Subscription::WebPush {
        endpoint: "https://push.example.test/send/joiner".into(),
        p256dh,
        auth,
    };
    f.sign_in_device(U_NOGRANT_A, "joiner-browser").await;
    service
        .register_push(&caller(U_NOGRANT_A), "joiner-browser", "web", &joiner)
        .await
        .expect("joiner device");
    f.exec(&format!(
        "INSERT INTO team_members (id, organization_id, team_id, membership_id, role) VALUES
            ('01900000-0000-7000-8000-00000005a104', '{ORG_A}', '01900000-0000-7000-8000-00000005a001',
             '01900000-0000-7000-8000-00000003a004', 'member')"
    ))
    .await;
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &provider2,
        &keys,
        &decisions,
        fixed(&at_later),
    )
    .await
    .expect("classification after a new grant");
    assert_eq!(
        (pass.classified, pass.pending, pass.pushed),
        (3, 0, 1),
        "every message is classified for the new member; only new important mail is pushed"
    );
    let users = {
        let mut u = vec![
            U_OWNER_A.to_owned(),
            U_READER_A.to_owned(),
            U_TEAM_A.to_owned(),
            U_NOGRANT_A.to_owned(),
        ];
        u.sort();
        u
    };
    let rows = |d: &str| {
        users
            .iter()
            .map(|u| (u.clone(), d.to_owned()))
            .collect::<Vec<_>>()
    };
    assert_eq!(decisions_of(&f, MSG_A[0]).await, rows("important"));
    assert_eq!(decisions_of(&f, MSG_A[1]).await, rows("not_important"));
    assert_eq!(decisions_of(&f, MSG_A[2]).await, rows("important"));
    let sent = web.sent();
    assert_eq!(sent.len(), 2, "one more push: to the new member only");
    assert!(sent[1].0 == joiner, "the new member's device");
    assert_eq!(
        run_classification(
            &pool,
            OWNER,
            &lease,
            &provider2,
            &keys,
            &decisions,
            fixed(&at_later)
        )
        .await
        .expect("fourth classification"),
        ClassifyPass::default(),
        "everyone current again: nothing classified"
    );

    // ---- I-07: only read-only full fetches reached the provider; nothing provider-visible changed.
    for p in [&provider, &provider2] {
        assert!(
            p.calls().iter().all(|c| *c == "fetch_full"),
            "{:?}",
            p.calls()
        );
    }
    assert_eq!(
        provider.calls().len(),
        4,
        "one fetch per scored message plus the one try of the absent message"
    );
    assert_eq!(
        (
            f.count("SELECT coalesce(sum(flags), 0)::bigint FROM messages")
                .await,
            f.count("SELECT count(*) FROM message_locations").await,
        ),
        provider_state_before
    );
    assert_eq!(
        f.count("SELECT count(*) FROM jobs WHERE type <> 'box.rescore'")
            .await,
        0,
        "no provider-bound job"
    );
}

async fn lease_expiry(f: &ApiFixture) -> i64 {
    sqlx::query_scalar(
        "SELECT (extract(epoch FROM lease_expires_at) * 1000)::bigint FROM connection_leases
          WHERE mailbox_account_id = $1::uuid",
    )
    .bind(ACCT_A)
    .fetch_one(f.admin_pool())
    .await
    .expect("lease row")
}

/// P10.18 (review P10-R0-3): the classification pass renews the account lease while it runs, fences every commit
/// at the current time, and is bounded by its time budget. The provider is slow on a test clock: every fetch takes
/// the given step. Expected values come from the task text: a pass longer than the 90 s lease keeps the account
/// only by renewing; without a renewal it must stop at the expired lease (no commit behind a stale `now`); and
/// it stops fetching at its budget, leaving the rest for the next pass.
#[tokio::test(flavor = "multi_thread")]
async fn classification_pass_keeps_the_lease_and_stops_at_its_time_budget() {
    let f = ApiFixture::start().await.expect("fixture");
    let pool = f.app_pool().clone();
    let model = Arc::new(
        ModelPool::start(
            PoolConfig {
                workers: 1,
                ..PoolConfig::default()
            },
            move |_| {
                Ok(Box::new(BodyModel {
                    background: Arc::new(Mutex::new(0)),
                }) as Box<dyn DecisionBackend>)
            },
        )
        .expect("model pool"),
    );
    let service = Arc::new(f.service.clone());
    let decisions = |budget_s: u64| Decisions {
        service: service.clone(),
        client: Arc::new(DecisionClient::new(
            model.clone(),
            calibrator(),
            DecisionConfig {
                wait: Duration::from_secs(20),
                classify_budget: Duration::from_secs(budget_s),
                ..DecisionConfig::default()
            },
        )),
    };
    let keys = FieldKeyring::derive(id(ORG_A), &[(1, FIELD_ROOT)], 1).expect("keyring");
    let leases = connection_manager::lease::LeaseManager::new(pool.clone(), OWNER).unwrap();
    let t0 = now_ms();
    let time = Arc::new(AtomicI64::new(t0));
    let t = time.clone();
    let clock = move || t.load(Ordering::SeqCst);
    let claim = |now: i64| {
        let leases = &leases;
        async move {
            leases
                .claim(10, 90_000, now)
                .await
                .expect("claim")
                .into_iter()
                .find(|l| l.account == id::<MailboxAccountId>(ACCT_A))
                .expect("ACCT_A lease")
        }
    };
    let committed = || f.count("SELECT count(*) FROM priorities");
    let lease = claim(t0).await;
    assert_eq!(lease_expiry(&f).await, t0 + 90_000);

    // ---- 1. Three fetches of 40 s: the pass runs 120 s, past the 90 s lease, and keeps it by renewing.
    let slow = Provider::new().slow(time.clone(), 40_000);
    deliver_m0_m2(&slow);
    deliver_m1(&slow);
    let renewing = PassLease {
        clock: &clock,
        renewal: Some((&leases, 90_000)),
    };
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &slow,
        &keys,
        &decisions(300),
        renewing,
    )
    .await
    .expect("a renewing pass");
    assert_eq!(
        (pass.classified, pass.pending, pass.stale, pass.deferred),
        (3, 0, 0, 0)
    );
    assert_eq!(time.load(Ordering::SeqCst), t0 + 120_000);
    assert_eq!(
        lease_expiry(&f).await,
        t0 + 120_000 + 90_000,
        "renewed at the last commit"
    );
    assert_eq!(committed().await, 9, "three messages for three members");

    // ---- 2. Without a renewal the same pass outruns the lease (expires at t0 + 210 s; commits at t0 + 240 s):
    // it stops with the lease lost and commits nothing — the fence reads the clock, not the pass's start time.
    f.exec("DELETE FROM priorities; DELETE FROM classifications")
        .await;
    let checking = PassLease {
        clock: &clock,
        renewal: None,
    };
    let err = run_classification(
        &pool,
        OWNER,
        &lease,
        &slow,
        &keys,
        &decisions(300),
        checking,
    )
    .await
    .expect_err("the lease expired mid-pass");
    assert!(matches!(err, WorkerError::LeaseLost), "{err:?}");
    assert_eq!(time.load(Ordering::SeqCst), t0 + 240_000);
    assert_eq!(
        committed().await,
        0,
        "nothing committed behind an expired lease"
    );

    // ---- 3. A 30 s budget with 20 s fetches: the third message is not fetched; it is left for the next pass.
    let lease = claim(time.load(Ordering::SeqCst)).await;
    let fetches = slow.calls().len();
    let renewing = PassLease {
        clock: &clock,
        renewal: Some((&leases, 90_000)),
    };
    let quick = Provider::new().slow(time.clone(), 20_000);
    deliver_m0_m2(&quick);
    deliver_m1(&quick);
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &quick,
        &keys,
        &decisions(30),
        renewing,
    )
    .await
    .expect("a bounded pass");
    assert_eq!(quick.calls().len(), 2, "no fetch after the budget is spent");
    assert_eq!(slow.calls().len(), fetches);
    assert!(
        pass.classified >= 1,
        "the first message is always answered: {pass:?}"
    );
    assert_eq!(
        pass.pending, 0,
        "a budget cut is never committed as pending: {pass:?}"
    );
    assert_eq!(pass.classified + pass.deferred, 3, "{pass:?}");
    let first = pass.classified;
    assert_eq!(committed().await, 3 * first as i64);
    // The next pass takes what was deferred.
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &quick,
        &keys,
        &decisions(300),
        renewing,
    )
    .await
    .expect("the next pass");
    assert_eq!(
        (pass.classified, pass.pending, pass.deferred),
        (3 - first, 0, 0)
    );
    assert_eq!(committed().await, 9);

    // ---- 4. A zero budget still makes progress: the first message gets its full wait.
    f.exec("DELETE FROM priorities; DELETE FROM classifications")
        .await;
    let pass = run_classification(&pool, OWNER, &lease, &quick, &keys, &decisions(0), renewing)
        .await
        .expect("a zero-budget pass");
    assert_eq!((pass.classified, pass.pending, pass.deferred), (1, 0, 2));
    assert!(
        quick.calls().iter().all(|c| *c == "fetch_full"),
        "read-only (I-07)"
    );
}

/// A [`BodyModel`] whose fixed passes block while the gate is closed and that records every state it runs.
struct GatedModel {
    inner: BodyModel,
    gate: Arc<(Mutex<bool>, std::sync::Condvar)>,
    seen: Arc<Mutex<Vec<String>>>,
    /// Counts every fixed pass on entry, before the gate: the request has left the pool's queue.
    taken: Taken,
}

impl DecisionBackend for GatedModel {
    fn model_version(&self) -> &str {
        MODEL
    }

    fn fixed_pass(
        &mut self,
        registry: &TaskRegistry,
        states: &[&str],
    ) -> Result<Vec<TaskScores>, BackendError> {
        {
            let (n, cv) = &*self.taken;
            *n.lock().unwrap() += 1;
            cv.notify_all();
        }
        let (closed, cv) = &*self.gate;
        let mut c = closed.lock().unwrap();
        while *c {
            c = cv.wait(c).unwrap();
        }
        drop(c);
        self.seen
            .lock()
            .unwrap()
            .extend(states.iter().map(|s| (*s).to_owned()));
        self.inner.fixed_pass(registry, states)
    }

    fn custom_pass(
        &mut self,
        labels: &[CustomLabel],
        state: &str,
    ) -> Result<Vec<f32>, BackendError> {
        self.inner.custom_pass(labels, state)
    }
}

/// Opens the gate when dropped, so a failing assertion never leaves the pool's worker blocked (its drop joins it).
struct OpenOnDrop(Arc<(Mutex<bool>, std::sync::Condvar)>);

impl Drop for OpenOnDrop {
    fn drop(&mut self) {
        *self.0.0.lock().unwrap_or_else(|p| p.into_inner()) = false;
        self.0.1.notify_all();
    }
}

/// P10.20 (review P10-R1-1): a pass whose budget runs out while it waits for model answers leaves those messages
/// for the next cycle. Expected from the task text: their requests must not stay queued in the model pool (to run
/// for nobody and be submitted again next cycle); the pool is left empty and the model never runs them.
#[tokio::test(flavor = "multi_thread")]
async fn messages_deferred_at_the_budget_do_not_stay_queued_in_the_model_pool() {
    let f = ApiFixture::start().await.expect("fixture");
    let pool = f.app_pool().clone();
    let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let taken: Taken = Arc::new((Mutex::new(0), std::sync::Condvar::new()));
    let (g, s, k) = (gate.clone(), seen.clone(), taken.clone());
    let model = Arc::new(
        ModelPool::start(
            PoolConfig {
                workers: 1,
                max_batch: 1,
                max_wait: Duration::ZERO,
                ..PoolConfig::default()
            },
            move |_| {
                Ok(Box::new(GatedModel {
                    inner: BodyModel {
                        background: Arc::new(Mutex::new(0)),
                    },
                    gate: g.clone(),
                    seen: s.clone(),
                    taken: k.clone(),
                }) as Box<dyn DecisionBackend>)
            },
        )
        .expect("model pool"),
    );
    let warm = seen.lock().unwrap().len();
    let warm_taken = *taken.0.lock().unwrap();
    // The model is busy: no answer comes during the pass.
    *gate.0.lock().unwrap() = true;
    let decisions = Decisions {
        service: Arc::new(f.service.clone()),
        client: Arc::new(DecisionClient::new(
            model.clone(),
            calibrator(),
            DecisionConfig {
                wait: Duration::from_millis(300),
                classify_budget: Duration::from_secs(30),
                ..DecisionConfig::default()
            },
        )),
    };
    let _open = OpenOnDrop(gate.clone());
    let keys = FieldKeyring::derive(id(ORG_A), &[(1, FIELD_ROOT)], 1).expect("keyring");
    let leases = connection_manager::lease::LeaseManager::new(pool.clone(), OWNER).unwrap();
    let t0 = now_ms();
    let time = Arc::new(AtomicI64::new(t0));
    let t = time.clone();
    let clock = move || t.load(Ordering::SeqCst);
    let lease = leases
        .claim(10, 90_000, t0)
        .await
        .expect("claim")
        .into_iter()
        .find(|l| l.account == id::<MailboxAccountId>(ACCT_A))
        .expect("ACCT_A lease");
    // Three fetches of 10 s within a 30 s budget: all three are submitted, then the budget is spent.
    // The first request is taken by the model thread (then held at the gate) before the next fetch, so it is
    // the busy one however late that thread starts: only the later requests can still be queued (P10.22).
    let provider = Provider::new()
        .slow(time.clone(), 10_000)
        .after_first_taken(taken.clone(), warm_taken);
    deliver_m0_m2(&provider);
    deliver_m1(&provider);
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &provider,
        &keys,
        &decisions,
        PassLease {
            clock: &clock,
            renewal: Some((&leases, 90_000)),
        },
    )
    .await
    .expect("a bounded pass");
    assert_eq!(provider.calls().len(), 3, "every message was fetched");
    assert_eq!(
        (pass.classified, pass.pending, pass.deferred),
        (0, 1, 2),
        "the first message gets its full wait (visible pending), the rest is deferred: {pass:?}"
    );
    assert_eq!(
        model.queued(),
        0,
        "nothing deferred stays queued in the pool"
    );
    assert_eq!(model.backlog().cancelled, 2);
    // The busy request finishes; the deferred ones never reach the model (a sentinel after them proves it: FIFO).
    *gate.0.lock().unwrap() = false;
    gate.1.notify_all();
    model
        .classify(decision_engine::ClassifyRequest {
            state: "[SUBJECT] sentinel".to_owned(),
            message_revision: 1,
            custom_labels: Vec::new(),
            lane: decision_engine::Lane::CatchUp,
        })
        .expect("sentinel answered");
    let ran = seen.lock().unwrap()[warm..].to_vec();
    assert_eq!(ran.len(), 2, "the held message and the sentinel only");
    assert!(ran[1].contains("sentinel"));
}

/// P10.21 (review P10-R2-1): when the time the budget has left is exactly the full answer wait, a timeout is a
/// model timeout (the message commits the visible `pending`), not a budget cut. Expected from the task text: every
/// timeout cancels its request too, so nothing that timed out stays queued in the model pool to run for nobody and
/// be submitted again next pass.
#[tokio::test(flavor = "multi_thread")]
async fn a_timeout_exactly_at_the_pass_deadline_still_cancels_its_queued_request() {
    let f = ApiFixture::start().await.expect("fixture");
    let pool = f.app_pool().clone();
    let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let seen = Arc::new(Mutex::new(Vec::new()));
    let taken: Taken = Arc::new((Mutex::new(0), std::sync::Condvar::new()));
    let (g, s, k) = (gate.clone(), seen.clone(), taken.clone());
    let model = Arc::new(
        ModelPool::start(
            PoolConfig {
                workers: 1,
                max_batch: 1,
                max_wait: Duration::ZERO,
                ..PoolConfig::default()
            },
            move |_| {
                Ok(Box::new(GatedModel {
                    inner: BodyModel {
                        background: Arc::new(Mutex::new(0)),
                    },
                    gate: g.clone(),
                    seen: s.clone(),
                    taken: k.clone(),
                }) as Box<dyn DecisionBackend>)
            },
        )
        .expect("model pool"),
    );
    let warm = seen.lock().unwrap().len();
    let warm_taken = *taken.0.lock().unwrap();
    // The model is busy: no answer comes during the pass.
    *gate.0.lock().unwrap() = true;
    let decisions = Decisions {
        service: Arc::new(f.service.clone()),
        client: Arc::new(DecisionClient::new(
            model.clone(),
            calibrator(),
            DecisionConfig {
                wait: Duration::from_millis(300),
                // Three fetches of 10 s leave exactly the full 300 ms wait: the deadline equals every wait.
                classify_budget: Duration::from_millis(30_300),
                ..DecisionConfig::default()
            },
        )),
    };
    let _open = OpenOnDrop(gate.clone());
    let keys = FieldKeyring::derive(id(ORG_A), &[(1, FIELD_ROOT)], 1).expect("keyring");
    let leases = connection_manager::lease::LeaseManager::new(pool.clone(), OWNER).unwrap();
    let t0 = now_ms();
    let time = Arc::new(AtomicI64::new(t0));
    let t = time.clone();
    let clock = move || t.load(Ordering::SeqCst);
    let lease = leases
        .claim(10, 90_000, t0)
        .await
        .expect("claim")
        .into_iter()
        .find(|l| l.account == id::<MailboxAccountId>(ACCT_A))
        .expect("ACCT_A lease");
    // The first request is taken by the model thread (then held at the gate) before the next fetch, so it is
    // the busy one however late that thread starts: only the later requests can still be queued (P10.22).
    let provider = Provider::new()
        .slow(time.clone(), 10_000)
        .after_first_taken(taken.clone(), warm_taken);
    deliver_m0_m2(&provider);
    deliver_m1(&provider);
    let pass = run_classification(
        &pool,
        OWNER,
        &lease,
        &provider,
        &keys,
        &decisions,
        PassLease {
            clock: &clock,
            renewal: Some((&leases, 90_000)),
        },
    )
    .await
    .expect("a bounded pass");
    assert_eq!(provider.calls().len(), 3, "every message was fetched");
    assert_eq!(
        (pass.classified, pass.pending, pass.deferred),
        (0, 3, 0),
        "every message got its full wait and timed out: visible pending, nothing deferred: {pass:?}"
    );
    assert_eq!(
        model.queued(),
        0,
        "no request that timed out stays queued in the pool"
    );
    assert_eq!(model.backlog().cancelled, 2);
    // The busy request finishes; the cancelled ones never reach the model (a sentinel after them proves it: FIFO).
    *gate.0.lock().unwrap() = false;
    gate.1.notify_all();
    model
        .classify(decision_engine::ClassifyRequest {
            state: "[SUBJECT] sentinel".to_owned(),
            message_revision: 1,
            custom_labels: Vec::new(),
            lane: decision_engine::Lane::CatchUp,
        })
        .expect("sentinel answered");
    let ran = seen.lock().unwrap()[warm..].to_vec();
    assert_eq!(ran.len(), 2, "the held message and the sentinel only");
    assert!(ran[1].contains("sentinel"));
}

/// P10.19 (review P10-R0-4): when the worker's model pool is not the model the service counts scores of, every
/// commit of a `box.rescore` pass would be discarded as stale. Expected from the task text: such a pass is no
/// progress and must never hand the job straight back to the queue (an endless loop); the job ends (dead
/// letter) at once, before any provider fetch or model run, and the box's coverage stays visibly partial.
#[tokio::test(flavor = "multi_thread")]
async fn box_rescore_with_a_mismatched_model_ends_the_job_instead_of_requeuing_it() {
    let f = ApiFixture::start().await.expect("fixture");
    let pool = f.app_pool().clone();
    // The service counts scores of another model than the one the pool serves.
    let service = f.service.clone().with_smart_boxes(SmartBoxConfig {
        active_model: "decision-test-v0".to_owned(),
    });
    let background = Arc::new(Mutex::new(0u32));
    let b = background.clone();
    let model = ModelPool::start(
        PoolConfig {
            workers: 1,
            ..PoolConfig::default()
        },
        move |_| {
            Ok(Box::new(BodyModel {
                background: b.clone(),
            }) as Box<dyn DecisionBackend>)
        },
    )
    .expect("model pool");
    let config = DecisionConfig {
        wait: Duration::from_secs(20),
        rescore_jobs: 1,
        rescore_limit: 1,
        retry_ms: 5_000,
        ..DecisionConfig::default()
    };
    let decisions = Decisions {
        service: Arc::new(service.clone()),
        client: Arc::new(DecisionClient::new(Arc::new(model), calibrator(), config)),
    };
    let leases = connection_manager::lease::LeaseManager::new(pool.clone(), OWNER).unwrap();
    let lease = leases
        .claim(10, 3_600_000, now_ms())
        .await
        .expect("claim")
        .into_iter()
        .find(|l| l.account == id::<MailboxAccountId>(ACCT_A))
        .expect("ACCT_A lease");
    let keys = FieldKeyring::derive(id(ORG_A), &[(1, FIELD_ROOT)], 1).expect("keyring");
    let queue = JobQueue::new(pool.clone(), OWNER, Backoff::default()).unwrap();
    let provider = Provider::new();
    deliver_m0_m2(&provider);
    deliver_m1(&provider);

    let def = format!(
        r#"{{"name":"Invoices","version":1,"semantic":[{{"label":"{LABEL}","min_score":0.8}}],"action":"view_only"}}"#
    );
    let created = service
        .create_smart_box(&caller(U_OWNER_A), "k-box-mismatch", &def)
        .await
        .expect("box");
    let box_id = created.id.to_string();
    let start = now_ms() + 1;
    let warm = *background.lock().unwrap();

    let p = run_box_rescore(
        &pool, OWNER, &lease, &provider, &keys, &queue, &decisions, start,
    )
    .await
    .expect("rescore pass");
    assert_eq!(
        p,
        RescorePass {
            jobs: 1,
            scored: 0,
            completed: 0,
            requeued: 0
        },
        "a pass whose results are all stale is never progress"
    );
    let (status, _, _) = job(&f, &box_id).await;
    assert_eq!(status, "dead", "the job ends instead of looping");
    assert_eq!(
        f.count(&format!(
            "SELECT count(*) FROM job_dead_letters d JOIN jobs j ON j.id = d.job_id
              WHERE j.ref_id = '{box_id}' AND d.error_code = 'model_mismatch'"
        ))
        .await,
        1,
        "dead letter names the cause"
    );
    assert!(
        !provider.calls().iter().any(|c| c.starts_with("fetch")),
        "no provider fetch for results that would be discarded"
    );
    assert_eq!(*background.lock().unwrap(), warm, "no model run");
    assert_eq!(
        run_box_rescore(
            &pool,
            OWNER,
            &lease,
            &provider,
            &keys,
            &queue,
            &decisions,
            start + 600_000
        )
        .await
        .expect("rescore pass")
        .jobs,
        0,
        "nothing left to claim"
    );
    assert_eq!(
        f.count("SELECT count(*) FROM semantic_box_matches").await,
        0,
        "coverage stays partial, never guessed"
    );
}
