// SPDX-License-Identifier: AGPL-3.0-only
//! Serving (P9.03; docs/architecture/decision-engine.md "Serving"): a pool of warm workers. Each worker owns one
//! loaded [`DecisionBackend`] (the in-process model runtime), warmed with a built-in synthetic state before the pool
//! reports ready, so no request pays a load. A worker takes up to `max_batch` queued messages (waiting at most
//! `max_wait` for the batch to fill), runs **one** fixed-set forward pass over all of them, then each message's
//! custom box labels in passes of at most [`MAX_CUSTOM_LABELS_PER_PASS`]. Every output is checked against the task
//! registry: a missing task or a score outside [0, 1] fails the request, it is never read as a zero.
//!
//! Failures are explicit so the caller keeps the message `pending` and visible (P9.05): a full queue is
//! [`ServingError::Overloaded`], no ready worker is [`ServingError::Unavailable`], a crashed backend fails its batch
//! and is reloaded (and warmed) before the worker serves again. Scores are raw and uncalibrated (P9.04).
//!
//! Availability and overload (P9.05, E06; ADR-0007 priority lanes): every request names a [`Lane`]. Workers take
//! new mail first, then catch-up, then background (history backfill, custom-box rescoring), FIFO inside a lane.
//! When the queue is full a request sheds the newest queued request of a strictly lower lane (answered
//! [`ServingError::Overloaded`], so that message stays `pending` and is retried by its job), so new mail is never
//! refused while background work holds the queue. A caller that cannot wait longer gets [`ServingError::Delayed`]
//! from [`Ticket::wait_for`] and shows `pending` until the late answer commits. [`ModelPool::backlog`] reports the
//! per-lane depth, the oldest wait and how many requests were shed or refused: delay is measured, never hidden.
//! A caller that gives up on an answer for good (a budget cut that leaves the message for its next pass) calls
//! [`Ticket::cancel`] (P10.20): a still-queued request leaves the queue at once, so no worker runs it for nobody and
//! it does not hold a queue slot; a request a worker already holds finishes and its answer is dropped.
//! States and label texts are transient and never logged (I-06): `Debug` redacts them.
//!
//! Threads, not async: inference is CPU-bound; async callers hand a [`Ticket`] to a blocking task.

use std::collections::VecDeque;
use std::fmt;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::tasks::{CustomLabel, MAX_CUSTOM_LABELS_PER_PASS, TaskRegistry, TaskScores};

/// A model runtime error (load, warm-up or forward pass). Carries no message content.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BackendError(String);

impl BackendError {
    /// New error with a reason (never message content).
    pub fn new(reason: impl Into<String>) -> Self {
        Self(reason.into())
    }

    /// The reason.
    pub fn reason(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for BackendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for BackendError {}

/// The in-process decision-model runtime one worker owns. Implementations hold a loaded, checksum-verified
/// [`crate::ModelArtifact`]; they never call an LLM, a network service or `ai-gateway` (I-05).
pub trait DecisionBackend: Send {
    /// `model_version` of the loaded artifact.
    fn model_version(&self) -> &str;

    /// One batched forward pass of the whole fixed task set over `states` (serialized [`crate::DecisionState`]s):
    /// one [`TaskScores`] per state, in order.
    fn fixed_pass(
        &mut self,
        registry: &TaskRegistry,
        states: &[&str],
    ) -> Result<Vec<TaskScores>, BackendError>;

    /// One bounded pass of custom box labels (at most [`MAX_CUSTOM_LABELS_PER_PASS`]) over one state: one score
    /// in [0, 1] per label, in order.
    fn custom_pass(
        &mut self,
        labels: &[CustomLabel],
        state: &str,
    ) -> Result<Vec<f32>, BackendError>;
}

/// Pool sizing. Engineering defaults; the reference-server values come with M12.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PoolConfig {
    /// Workers, each with its own loaded model.
    pub workers: usize,
    /// Messages per fixed-set pass.
    pub max_batch: usize,
    /// Longest wait for a batch to fill once one message is taken.
    pub max_wait: Duration,
    /// Messages waiting beyond which submissions are refused as overload.
    pub queue_capacity: usize,
}

impl Default for PoolConfig {
    fn default() -> Self {
        Self {
            workers: 2,
            max_batch: 8,
            max_wait: Duration::from_millis(5),
            queue_capacity: 1024,
        }
    }
}

/// Scheduling lane (ADR-0007): higher lanes are served first and may shed lower ones under overload.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Lane {
    /// History backfill and custom-box rescoring.
    Background,
    /// Catch-up after a gap (reconnect, restored account).
    CatchUp,
    /// Newly arrived mail: always first.
    #[default]
    NewMail,
}

impl Lane {
    /// All lanes, highest priority first.
    pub const BY_PRIORITY: [Lane; 3] = [Lane::NewMail, Lane::CatchUp, Lane::Background];

    fn index(self) -> usize {
        match self {
            Self::NewMail => 0,
            Self::CatchUp => 1,
            Self::Background => 2,
        }
    }
}

/// One message to classify.
#[derive(Clone)]
pub struct ClassifyRequest {
    /// Serialized decision state ([`crate::DecisionState::serialize`]); transient.
    pub state: String,
    /// Revision the state was built from; echoed for the commit check (P9.04).
    pub message_revision: u64,
    /// This user's custom box labels to score.
    pub custom_labels: Vec<CustomLabel>,
    /// Scheduling lane.
    pub lane: Lane,
}

impl fmt::Debug for ClassifyRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ClassifyRequest")
            .field("state", &format_args!("<{} bytes>", self.state.len()))
            .field("message_revision", &self.message_revision)
            .field("custom_labels", &self.custom_labels)
            .field("lane", &self.lane)
            .finish()
    }
}

/// Raw model output for one message (uncalibrated).
#[derive(Clone, Debug, PartialEq)]
pub struct Classification {
    /// Model that produced the scores.
    pub model_version: String,
    /// Task set version.
    pub taxonomy_version: u32,
    /// Echo of the request's revision.
    pub message_revision: u64,
    /// Fixed task set scores.
    pub fixed: TaskScores,
    /// One score per requested custom label, in request order.
    pub custom: Vec<f32>,
}

/// Why a message was not classified. Every variant leaves the message `pending`, never hidden.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ServingError {
    /// No ready worker (load/warm-up failed, or every backend died).
    Unavailable(String),
    /// The queue is full (or this request was shed for a higher lane).
    Overloaded,
    /// No answer within the caller's wait budget yet: still queued or running; the ticket can be waited again.
    Delayed,
    /// The backend failed or crashed on this message's batch.
    Backend(String),
    /// The backend returned output that does not match the task registry.
    InvalidOutput(String),
    /// The pool is shutting down.
    ShuttingDown,
}

impl fmt::Display for ServingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unavailable(r) => write!(f, "decision model unavailable: {r}"),
            Self::Overloaded => f.write_str("decision model overloaded"),
            Self::Delayed => f.write_str("decision model answer delayed"),
            Self::Backend(r) => write!(f, "decision model failed: {r}"),
            Self::InvalidOutput(r) => write!(f, "decision model output rejected: {r}"),
            Self::ShuttingDown => f.write_str("decision model pool shutting down"),
        }
    }
}

impl std::error::Error for ServingError {}

type Reply = Result<Classification, ServingError>;

/// A pending answer.
pub struct Ticket {
    reply: Receiver<Reply>,
    /// The queued job this ticket answers, for [`Ticket::cancel`].
    shared: Weak<Shared>,
    lane: Lane,
    id: u64,
}

impl fmt::Debug for Ticket {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Ticket")
            .field("lane", &self.lane)
            .field("id", &self.id)
            .finish_non_exhaustive()
    }
}

impl Ticket {
    /// Blocks until the answer.
    pub fn wait(self) -> Reply {
        self.reply.recv().unwrap_or(Err(ServingError::ShuttingDown))
    }

    /// Blocks at most `timeout`; `None` when no answer yet.
    pub fn wait_timeout(&self, timeout: Duration) -> Option<Reply> {
        self.reply.recv_timeout(timeout).ok()
    }

    /// Gives the answer up for good (P10.20): while the request is still queued it is removed from the queue, so
    /// no worker runs it and it frees its slot; `true` when it was removed. A request a worker already holds (or
    /// that was answered) cannot be stopped: `false`, and its answer is dropped. The message stays uncommitted
    /// for its next pass, never hidden.
    pub fn cancel(self) -> bool {
        let Some(shared) = self.shared.upgrade() else {
            return false;
        };
        let mut q = shared.lock();
        let lane = &mut q.lanes[self.lane.index()];
        let Some(at) = lane.iter().position(|j| j.id == self.id) else {
            return false;
        };
        lane.remove(at);
        q.cancelled += 1;
        true
    }

    /// Blocks at most `budget`: the answer, or [`ServingError::Delayed`] while the message is still waiting (it
    /// stays `pending` and visible; wait again or let the late answer commit).
    pub fn wait_for(&self, budget: Duration) -> Reply {
        match self.reply.recv_timeout(budget) {
            Ok(reply) => reply,
            Err(RecvTimeoutError::Timeout) => Err(ServingError::Delayed),
            Err(RecvTimeoutError::Disconnected) => Err(ServingError::ShuttingDown),
        }
    }
}

/// Queue depth and delay, for monitoring and for showing a visible delay (never a silent drop).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Backlog {
    /// Queued new mail.
    pub new_mail: usize,
    /// Queued catch-up.
    pub catch_up: usize,
    /// Queued background work.
    pub background: usize,
    /// How long the oldest queued request has waited.
    pub oldest_wait: Option<Duration>,
    /// Requests shed from the queue for a higher lane since start (each answered `Overloaded`).
    pub shed: u64,
    /// Requests refused at submission since start (`Overloaded`).
    pub refused: u64,
    /// Queued requests their caller gave up on and removed ([`Ticket::cancel`]) since start.
    pub cancelled: u64,
}

struct Job {
    id: u64,
    request: ClassifyRequest,
    reply: SyncSender<Reply>,
    queued_at: Instant,
}

#[derive(Default)]
struct QueueState {
    /// One FIFO per lane, indexed by [`Lane::index`].
    lanes: [VecDeque<Job>; 3],
    ready: usize,
    shutdown: bool,
    shed: u64,
    refused: u64,
    cancelled: u64,
    next_id: u64,
}

impl QueueState {
    fn len(&self) -> usize {
        self.lanes.iter().map(VecDeque::len).sum()
    }

    fn is_empty(&self) -> bool {
        self.lanes.iter().all(VecDeque::is_empty)
    }

    /// The oldest job of the highest non-empty lane.
    fn pop_next(&mut self) -> Option<Job> {
        self.lanes.iter_mut().find_map(VecDeque::pop_front)
    }

    /// The newest job of the lowest lane strictly below `lane`.
    fn shed_below(&mut self, lane: Lane) -> Option<Job> {
        self.lanes[lane.index() + 1..]
            .iter_mut()
            .rev()
            .find_map(VecDeque::pop_back)
    }

    fn drain_all(&mut self) -> Vec<Job> {
        self.lanes.iter_mut().flat_map(|l| l.drain(..)).collect()
    }
}

struct Shared {
    config: PoolConfig,
    registry: TaskRegistry,
    model_version: String,
    state: Mutex<QueueState>,
    cv: Condvar,
}

impl Shared {
    fn lock(&self) -> MutexGuard<'_, QueueState> {
        // Nothing panics while holding the lock; recover the guard if it ever happened.
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Up to `max_batch` jobs; `None` on shutdown with an empty queue.
    fn take_batch(&self) -> Option<Vec<Job>> {
        let mut q = self.lock();
        while q.is_empty() {
            if q.shutdown {
                return None;
            }
            q = self.cv.wait(q).unwrap_or_else(|p| p.into_inner());
        }
        let mut batch = Vec::with_capacity(self.config.max_batch);
        batch.extend(q.pop_next());
        let deadline = Instant::now() + self.config.max_wait;
        while batch.len() < self.config.max_batch {
            if let Some(job) = q.pop_next() {
                batch.push(job);
                continue;
            }
            let now = Instant::now();
            if now >= deadline || q.shutdown {
                break;
            }
            q = self
                .cv
                .wait_timeout(q, deadline - now)
                .unwrap_or_else(|p| p.into_inner())
                .0;
        }
        Some(batch)
    }
}

/// Built-in synthetic warm-up input: no user data.
const WARMUP_STATE: &str =
    "[HEADERS] list_unsubscribe: no\n[SUBJECT] Warm-up\n[BODY] Warm-up message.";

fn warm_up(backend: &mut dyn DecisionBackend, registry: &TaskRegistry) -> Result<(), String> {
    let fixed = backend
        .fixed_pass(registry, &[WARMUP_STATE])
        .map_err(|e| e.to_string())?;
    check_fixed(registry, &fixed, 1)?;
    let label = CustomLabel::new("warm-up", 0, "a warm-up label").map_err(|e| e.to_string())?;
    let custom = backend
        .custom_pass(std::slice::from_ref(&label), WARMUP_STATE)
        .map_err(|e| e.to_string())?;
    check_custom(&custom, 1)
}

fn check_fixed(registry: &TaskRegistry, out: &[TaskScores], n: usize) -> Result<(), String> {
    if out.len() != n {
        return Err(format!("{} results for {n} messages", out.len()));
    }
    out.iter().try_for_each(|s| registry.check(s))
}

fn check_custom(out: &[f32], n: usize) -> Result<(), String> {
    if out.len() != n {
        return Err(format!("{} scores for {n} custom labels", out.len()));
    }
    if out
        .iter()
        .any(|s| !s.is_finite() || !(0.0..=1.0).contains(s))
    {
        return Err("custom label score out of [0, 1]".into());
    }
    Ok(())
}

type Factory = dyn Fn(usize) -> Result<Box<dyn DecisionBackend>, BackendError> + Send + Sync;

/// Loads and warms one backend.
fn load(
    factory: &Factory,
    worker: usize,
    registry: &TaskRegistry,
) -> Result<Box<dyn DecisionBackend>, String> {
    let mut backend = catch_unwind(AssertUnwindSafe(|| factory(worker)))
        .map_err(|_| "backend load panicked".to_string())?
        .map_err(|e| format!("load: {e}"))?;
    catch_unwind(AssertUnwindSafe(|| warm_up(backend.as_mut(), registry)))
        .map_err(|_| "backend warm-up panicked".to_string())?
        .map_err(|e| format!("warm-up: {e}"))?;
    Ok(backend)
}

enum Outcome {
    Served,
    /// The backend panicked: it must be replaced.
    Crashed,
}

fn serve(backend: &mut dyn DecisionBackend, shared: &Shared, batch: Vec<Job>) -> Outcome {
    let registry = &shared.registry;
    let states: Vec<&str> = batch.iter().map(|j| j.request.state.as_str()).collect();
    let fixed = match catch_unwind(AssertUnwindSafe(|| backend.fixed_pass(registry, &states))) {
        Err(_) => {
            reply_all(batch, &ServingError::Backend("runtime crashed".into()));
            return Outcome::Crashed;
        }
        Ok(Err(e)) => {
            reply_all(batch, &ServingError::Backend(e.to_string()));
            return Outcome::Served;
        }
        Ok(Ok(out)) => out,
    };
    if let Err(e) = check_fixed(registry, &fixed, batch.len()) {
        reply_all(batch, &ServingError::InvalidOutput(e));
        return Outcome::Served;
    }
    let mut outcome = Outcome::Served;
    for (job, scores) in batch.into_iter().zip(fixed) {
        if matches!(outcome, Outcome::Crashed) {
            let _ = job
                .reply
                .send(Err(ServingError::Backend("runtime crashed".into())));
            continue;
        }
        let mut custom = Vec::with_capacity(job.request.custom_labels.len());
        let mut failure = None;
        for chunk in job.request.custom_labels.chunks(MAX_CUSTOM_LABELS_PER_PASS) {
            match catch_unwind(AssertUnwindSafe(|| {
                backend.custom_pass(chunk, &job.request.state)
            })) {
                Err(_) => {
                    failure = Some(ServingError::Backend("runtime crashed".into()));
                    outcome = Outcome::Crashed;
                    break;
                }
                Ok(Err(e)) => {
                    failure = Some(ServingError::Backend(e.to_string()));
                    break;
                }
                Ok(Ok(out)) => match check_custom(&out, chunk.len()) {
                    Ok(()) => custom.extend(out),
                    Err(e) => {
                        failure = Some(ServingError::InvalidOutput(e));
                        break;
                    }
                },
            }
        }
        let reply = match failure {
            Some(e) => Err(e),
            None => Ok(Classification {
                model_version: shared.model_version.clone(),
                taxonomy_version: registry.version(),
                message_revision: job.request.message_revision,
                fixed: scores,
                custom,
            }),
        };
        // The caller may have stopped waiting; that is not an error here.
        let _ = job.reply.send(reply);
    }
    outcome
}

fn reply_all(batch: Vec<Job>, error: &ServingError) {
    for job in batch {
        let _ = job.reply.send(Err(error.clone()));
    }
}

fn run_worker(
    worker: usize,
    mut backend: Box<dyn DecisionBackend>,
    shared: &Shared,
    factory: &Factory,
) {
    while let Some(batch) = shared.take_batch() {
        if let Outcome::Crashed = serve(backend.as_mut(), shared, batch) {
            match load(factory, worker, &shared.registry) {
                Ok(b) if b.model_version() == shared.model_version => backend = b,
                _ => {
                    let mut q = shared.lock();
                    q.ready -= 1;
                    if q.ready == 0 {
                        let reason =
                            ServingError::Unavailable("no ready decision-model worker".into());
                        reply_all(q.drain_all(), &reason);
                    }
                    return;
                }
            }
        }
    }
}

/// The warm worker pool.
pub struct ModelPool {
    shared: Arc<Shared>,
    workers: Vec<JoinHandle<()>>,
}

impl fmt::Debug for ModelPool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ModelPool")
            .field("model_version", &self.shared.model_version)
            .field("config", &self.shared.config)
            .finish_non_exhaustive()
    }
}

impl ModelPool {
    /// Loads `config.workers` backends with `factory(worker_index)` in parallel, warms each with a synthetic
    /// state and returns only when all are ready and report the same `model_version`; otherwise
    /// [`ServingError::Unavailable`] and nothing keeps running.
    pub fn start<F>(config: PoolConfig, factory: F) -> Result<Self, ServingError>
    where
        F: Fn(usize) -> Result<Box<dyn DecisionBackend>, BackendError> + Send + Sync + 'static,
    {
        let config = PoolConfig {
            workers: config.workers.max(1),
            max_batch: config.max_batch.max(1),
            ..config
        };
        let registry = TaskRegistry::taxonomy_v1();
        let factory: Arc<Factory> = Arc::new(factory);
        let loaded: Vec<Result<Box<dyn DecisionBackend>, String>> = thread::scope(|s| {
            let handles: Vec<_> = (0..config.workers)
                .map(|w| {
                    let factory = Arc::clone(&factory);
                    s.spawn(move || load(factory.as_ref(), w, &registry))
                })
                .collect();
            handles
                .into_iter()
                .map(|h| h.join().unwrap_or_else(|_| Err("worker panicked".into())))
                .collect()
        });
        let mut backends = Vec::with_capacity(loaded.len());
        for (w, r) in loaded.into_iter().enumerate() {
            backends.push(r.map_err(|e| ServingError::Unavailable(format!("worker {w}: {e}")))?);
        }
        let model_version = backends[0].model_version().to_string();
        if backends.iter().any(|b| b.model_version() != model_version) {
            return Err(ServingError::Unavailable(
                "workers loaded different model versions".into(),
            ));
        }
        let shared = Arc::new(Shared {
            config,
            registry,
            model_version,
            state: Mutex::new(QueueState {
                ready: backends.len(),
                ..QueueState::default()
            }),
            cv: Condvar::new(),
        });
        let workers = backends
            .into_iter()
            .enumerate()
            .map(|(w, backend)| {
                let shared = Arc::clone(&shared);
                let factory = Arc::clone(&factory);
                thread::Builder::new()
                    .name(format!("decision-model-{w}"))
                    .spawn(move || run_worker(w, backend, &shared, factory.as_ref()))
                    .map_err(|e| ServingError::Unavailable(format!("spawn worker: {e}")))
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Self { shared, workers })
    }

    /// Queues one message in its lane. When the queue is full the newest queued request of a strictly lower lane
    /// is shed (answered [`ServingError::Overloaded`]) to make room; with nothing lower to shed the request is
    /// refused with [`ServingError::Overloaded`]. [`ServingError::Unavailable`] when no worker is ready.
    pub fn submit(&self, request: ClassifyRequest) -> Result<Ticket, ServingError> {
        let (tx, rx) = sync_channel(1);
        let mut q = self.shared.lock();
        if q.shutdown {
            return Err(ServingError::ShuttingDown);
        }
        if q.ready == 0 {
            return Err(ServingError::Unavailable(
                "no ready decision-model worker".into(),
            ));
        }
        let lane = request.lane;
        if q.len() >= self.shared.config.queue_capacity.max(1) {
            match q.shed_below(lane) {
                Some(shed) => {
                    q.shed += 1;
                    let _ = shed.reply.send(Err(ServingError::Overloaded));
                }
                None => {
                    q.refused += 1;
                    return Err(ServingError::Overloaded);
                }
            }
        }
        let id = q.next_id;
        q.next_id += 1;
        q.lanes[lane.index()].push_back(Job {
            id,
            request,
            reply: tx,
            queued_at: Instant::now(),
        });
        drop(q);
        self.shared.cv.notify_one();
        Ok(Ticket {
            reply: rx,
            shared: Arc::downgrade(&self.shared),
            lane,
            id,
        })
    }

    /// Queues one message and waits for it.
    pub fn classify(&self, request: ClassifyRequest) -> Result<Classification, ServingError> {
        self.submit(request)?.wait()
    }

    /// `model_version` every worker serves.
    pub fn model_version(&self) -> &str {
        &self.shared.model_version
    }

    /// Workers with a loaded, warm backend.
    pub fn ready_workers(&self) -> usize {
        self.shared.lock().ready
    }

    /// Messages waiting for a worker.
    pub fn queued(&self) -> usize {
        self.shared.lock().len()
    }

    /// Per-lane depth, oldest wait and shed/refused counts.
    pub fn backlog(&self) -> Backlog {
        let q = self.shared.lock();
        let now = Instant::now();
        Backlog {
            new_mail: q.lanes[Lane::NewMail.index()].len(),
            catch_up: q.lanes[Lane::CatchUp.index()].len(),
            background: q.lanes[Lane::Background.index()].len(),
            oldest_wait: q
                .lanes
                .iter()
                .filter_map(VecDeque::front)
                .map(|j| now.saturating_duration_since(j.queued_at))
                .max(),
            shed: q.shed,
            refused: q.refused,
            cancelled: q.cancelled,
        }
    }

    /// The task set this pool serves.
    pub fn registry(&self) -> TaskRegistry {
        self.shared.registry
    }
}

impl Drop for ModelPool {
    /// Finishes the queued messages, then stops the workers.
    fn drop(&mut self) {
        self.shared.lock().shutdown = true;
        self.shared.cv.notify_all();
        for w in self.workers.drain(..) {
            let _ = w.join();
        }
    }
}
