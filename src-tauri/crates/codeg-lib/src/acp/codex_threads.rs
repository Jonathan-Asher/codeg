//! Keeping Codex's own list of threads in step with codeg's conversations.
//!
//! The ChatGPT app (and every other Codex client) lists the threads codex keeps
//! that are not archived, each under its name, or under its first message when
//! it has none. Two things codeg does left entries there that look like
//! duplicates:
//!
//! * A fork — "Fork from here", "Fork", and editing an earlier message — is a
//!   new thread whose first message is its parent's, so the two read the same.
//! * A conversation deleted in codeg stays in codex, the "(before edit)"
//!   original an edited message leaves behind included.
//!
//! So codeg tells codex what it did, with codex-acp's own requests:
//!
//! * The title a fork, an edit or a rename gives a conversation becomes its
//!   thread's name: `session/set_title` (ACP, codex-acp 2.5.0+), which codex
//!   stores with `thread/name/set`. It works on a thread that is not loaded,
//!   and on one another Codex client has open.
//! * A conversation deleted in codeg is archived in codex, and one codeg
//!   restores is unarchived: `_session/archive` / `_session/unarchive`, which
//!   codex-acp serves only to a client that declares the AIR `sessionIndex`
//!   capability. Codex moves an archived thread's rollout to
//!   `archived_sessions/`, keeps its name, and brings it back on unarchive.
//!   Nothing is deleted: the thread can be restored from the Codex app's
//!   archive, with `codex unarchive`, or from codeg's import picker.
//!
//! Measured on codex-acp 2.8.0 (codex 0.170) with a throwaway `CODEX_HOME`
//! and a scripted model:
//!
//! * `session/set_title` names a thread that another app-server holds (the
//!   name lives in `session_index.jsonl` and codex's state database, not in
//!   the rollout), and answers `-32600` with `data.reason: "archived"` for an
//!   archived thread.
//! * `_session/archive` of a thread another app-server holds answers `-32600`
//!   with `data.reason: "thread_active_writer"`, the error a load gets. The
//!   holder can be codeg itself: the connection that forked a thread keeps the
//!   parent loaded until codex unloads it, `thread_unload_delay_secs` (60)
//!   after codeg closed it. So a busy archive is tried again later
//!   ([`retry_delay`]), never forced.
//! * A fork whose parent is archived still resumes, loads (replaying the
//!   parent's history) and takes prompts. codeg's own history reader follows
//!   the pointer into `archived_sessions/` too (`parsers::codex`).
//!
//! Every change runs in a short-lived codex-acp process of its own, launched
//! the way codeg launches Codex (same binary, environment and `CODEX_HOME`)
//! but opening no session: initialize, the requests, exit. That keeps the
//! `sessionIndex` capability, and whatever it turns on in the adapter, off
//! codeg's conversation connections. Changes are queued per thread and
//! coalesced (the last name wins; archive and unarchive cancel out), and run
//! together shortly after they are asked for, so a fork that names two threads
//! starts one process.
//!
//! Only changes made from now on reach codex: nothing here walks existing
//! conversations or threads.

use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol::schema::v1::{ClientCapabilities, InitializeRequest};
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::{Agent, Client, ConnectionTo, UntypedMessage};
use sea_orm::{DatabaseConnection, EntityTrait};
use tokio::time::Instant;

use crate::db::entities::conversation;
use crate::db::service::conversation_service;
use crate::models::agent::AgentType;

/// The AIR capability codex-acp serves `_session/archive` and
/// `_session/unarchive` to.
const SESSION_INDEX_CAPABILITY: &str = "sessionIndex";

/// How long a change waits for others before its process starts: the two
/// names a fork asks for, or a run of deletes, go together.
const BATCH_DELAY: Duration = Duration::from_millis(1500);

/// How long the adapter gets to answer `initialize`, and then each request.
#[cfg_attr(test, allow(dead_code))]
const INITIALIZE_TIMEOUT: Duration = Duration::from_secs(60);
#[cfg_attr(test, allow(dead_code))]
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// Waits before trying a change again that could not be made yet (the thread
/// is open elsewhere, or the adapter could not be started), about an hour in
/// all. The first ones cover codeg's own hold after a fork (a minute); the
/// rest a Codex app that keeps the thread open.
const RETRY_DELAYS_SECS: [u64; 8] = [15, 30, 60, 120, 300, 600, 900, 1800];

/// Stack for the worker thread. The worker drives a whole adapter launch
/// (`connection::build_agent`), whose debug future is larger than a default
/// thread stack is comfortable with.
#[cfg_attr(test, allow(dead_code))]
const WORKER_STACK_SIZE: usize = 4 * 1024 * 1024;

/// One change to a Codex thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThreadChange {
    /// Name the thread (codex `thread/name/set`).
    Name(String),
    /// Archive the thread (codex `thread/archive`).
    Archive,
    /// Bring an archived thread back (codex `thread/unarchive`).
    Unarchive,
}

/// What codeg still wants of one thread.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Wanted {
    pub name: Option<String>,
    pub archived: Option<bool>,
}

impl Wanted {
    pub(crate) fn apply(&mut self, change: ThreadChange) {
        match change {
            ThreadChange::Name(title) => self.name = Some(title),
            ThreadChange::Archive => self.archived = Some(true),
            ThreadChange::Unarchive => self.archived = Some(false),
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.name.is_none() && self.archived.is_none()
    }

    /// The requests that make it so, in order. codex refuses to name an
    /// archived thread, so a thread is unarchived before it is named, and named
    /// before it is archived.
    pub(crate) fn steps(&self) -> Vec<Step> {
        let mut steps = Vec::new();
        if self.archived == Some(false) {
            steps.push(Step::Unarchive);
        }
        if let Some(title) = &self.name {
            steps.push(Step::SetTitle(title.clone()));
        }
        if self.archived == Some(true) {
            steps.push(Step::Archive);
        }
        steps
    }

    /// `step` is settled: made, or given up for good.
    fn settle(&mut self, step: &Step) {
        match step {
            Step::SetTitle(_) => self.name = None,
            Step::Archive | Step::Unarchive => self.archived = None,
        }
    }
}

/// One request to codex-acp.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Step {
    SetTitle(String),
    Archive,
    Unarchive,
}

impl Step {
    pub(crate) fn method(&self) -> &'static str {
        match self {
            Step::SetTitle(_) => "session/set_title",
            Step::Archive => "_session/archive",
            Step::Unarchive => "_session/unarchive",
        }
    }

    pub(crate) fn params(&self, thread_id: &str) -> serde_json::Value {
        match self {
            Step::SetTitle(title) => serde_json::json!({ "sessionId": thread_id, "title": title }),
            Step::Archive | Step::Unarchive => serde_json::json!({ "sessionId": thread_id }),
        }
    }
}

/// How a request went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StepOutcome {
    Done,
    /// Another app-server holds the thread: try again later.
    Busy,
    /// Nothing to do any more: the thread is gone, never persisted, or (for a
    /// name) archived.
    Skipped(&'static str),
    /// This adapter does not serve the request (an older codex-acp).
    Unsupported,
    /// Anything else. Tried again later, like a busy thread.
    Failed(String),
}

impl StepOutcome {
    /// Whether the thread's remaining requests wait for a retry.
    fn retries(&self) -> bool {
        matches!(self, StepOutcome::Busy | StepOutcome::Failed(_))
    }
}

/// What codex-acp's error for one request means here.
pub(crate) fn classify_step_error(e: &agent_client_protocol::Error) -> StepOutcome {
    use agent_client_protocol::schema::v1::ErrorCode;
    let reason = e
        .data
        .as_ref()
        .and_then(|data| data.get("reason"))
        .and_then(serde_json::Value::as_str);
    let details = e
        .data
        .as_ref()
        .and_then(|data| data.get("details"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if reason == Some("thread_active_writer")
        || details.contains("already has an active writer")
        || e.message.contains("already has an active writer")
    {
        return StepOutcome::Busy;
    }
    if reason == Some("archived") || details.contains("is archived") {
        return StepOutcome::Skipped("archived");
    }
    match e.code {
        ErrorCode::ResourceNotFound => StepOutcome::Skipped("not found"),
        ErrorCode::MethodNotFound => StepOutcome::Unsupported,
        _ => StepOutcome::Failed(crate::acp::connection::agent_error_text(e)),
    }
}

/// The wait before attempt `attempts + 1` of a change that failed `attempts`
/// times, or `None` once it is given up.
pub(crate) fn retry_delay(attempts: usize) -> Option<Duration> {
    attempts
        .checked_sub(1)
        .and_then(|i| RETRY_DELAYS_SECS.get(i))
        .map(|secs| Duration::from_secs(*secs))
}

/// What one thread's requests came to, in order.
pub(crate) type ThreadResult = (String, Vec<(Step, StepOutcome)>);

#[derive(Debug)]
struct Entry {
    wanted: Wanted,
    due: Instant,
    /// Runs that left part of this undone.
    attempts: usize,
}

/// The changes waiting to be made, per thread (in thread order, so a run
/// makes them in a stable order).
#[derive(Debug, Default)]
pub(crate) struct Queue {
    entries: BTreeMap<String, Entry>,
}

impl Queue {
    /// Ask for `change` to `thread_id`, to be made at `due` (or sooner, when
    /// the thread already waits for an earlier run).
    pub(crate) fn add(&mut self, thread_id: &str, change: ThreadChange, due: Instant) {
        let entry = self
            .entries
            .entry(thread_id.to_string())
            .or_insert_with(|| Entry {
                wanted: Wanted::default(),
                due,
                attempts: 0,
            });
        entry.wanted.apply(change);
        entry.due = entry.due.min(due);
    }

    pub(crate) fn next_due(&self) -> Option<Instant> {
        self.entries.values().map(|entry| entry.due).min()
    }

    /// The threads due by `now`, with what is wanted of each. They stay
    /// queued until [`Self::settle`] says how the run went.
    pub(crate) fn due(&self, now: Instant) -> Vec<(String, Wanted)> {
        self.entries
            .iter()
            .filter(|(_, entry)| entry.due <= now)
            .map(|(thread_id, entry)| (thread_id.clone(), entry.wanted.clone()))
            .collect()
    }

    /// Record how a run of `ran` went: `Ok` with each thread's outcomes, or
    /// `Err` when the run did not get as far as the requests. What is done or
    /// given up leaves the queue; the rest waits [`retry_delay`] — or leaves
    /// with a log line once it has waited long enough.
    pub(crate) fn settle(
        &mut self,
        ran: &[(String, Wanted)],
        outcome: Result<Vec<ThreadResult>, String>,
        now: Instant,
    ) {
        let results: HashMap<String, Vec<(Step, StepOutcome)>> = match outcome {
            Ok(results) => results.into_iter().collect(),
            Err(why) => {
                tracing::warn!("[codex-threads] could not reach codex: {why}");
                HashMap::new()
            }
        };
        for (thread_id, _) in ran {
            let Some(entry) = self.entries.get_mut(thread_id) else {
                continue;
            };
            let mut retry = true;
            if let Some(steps) = results.get(thread_id) {
                retry = false;
                for (step, outcome) in steps {
                    match outcome {
                        StepOutcome::Done => {
                            tracing::info!(
                                "[codex-threads] {} done for thread {thread_id}",
                                step.method()
                            );
                            entry.wanted.settle(step);
                        }
                        StepOutcome::Skipped(why) => {
                            tracing::info!(
                                "[codex-threads] {} skipped for thread {thread_id}: {why}",
                                step.method()
                            );
                            entry.wanted.settle(step);
                        }
                        StepOutcome::Unsupported => {
                            tracing::warn!(
                                "[codex-threads] this codex-acp does not serve {}; \
                                 thread {thread_id} left as it is",
                                step.method()
                            );
                            entry.wanted.settle(step);
                        }
                        StepOutcome::Busy => {
                            tracing::info!(
                                "[codex-threads] thread {thread_id} is open in another Codex \
                                 client; {} waits",
                                step.method()
                            );
                            retry = true;
                        }
                        StepOutcome::Failed(why) => {
                            tracing::warn!(
                                "[codex-threads] {} failed for thread {thread_id}: {why}",
                                step.method()
                            );
                            retry = true;
                        }
                    }
                }
            }
            if entry.wanted.is_empty() {
                self.entries.remove(thread_id);
                continue;
            }
            if !retry {
                // Every step answered without one asking to wait, but the
                // entry still wants something: it was changed while the run
                // was planned. Run again soon.
                entry.due = now + BATCH_DELAY;
                continue;
            }
            entry.attempts += 1;
            match retry_delay(entry.attempts) {
                Some(delay) => entry.due = now + delay,
                None => {
                    tracing::warn!(
                        "[codex-threads] giving up on thread {thread_id} after {} attempts: \
                         {:?} is left undone",
                        entry.attempts,
                        entry.wanted
                    );
                    self.entries.remove(thread_id);
                }
            }
        }
    }
}

/// A change on its way to the worker, with the database to read Codex's
/// launch environment from.
#[cfg_attr(test, allow(dead_code))]
struct Request {
    db: DatabaseConnection,
    thread_id: String,
    change: ThreadChange,
}

/// Ask for `change` to Codex thread `thread_id`. Returns at once; the change
/// is made in the background, and what came of it is logged.
pub(crate) fn request(db: &DatabaseConnection, thread_id: &str, change: ThreadChange) {
    let thread_id = thread_id.trim();
    if thread_id.is_empty() {
        return;
    }
    if let ThreadChange::Name(title) = &change {
        if title.trim().is_empty() {
            return;
        }
    }
    dispatch(Request {
        db: db.clone(),
        thread_id: thread_id.to_string(),
        change,
    });
}

#[cfg(not(test))]
fn dispatch(request: Request) {
    use std::sync::OnceLock;
    static SENDER: OnceLock<Option<tokio::sync::mpsc::UnboundedSender<Request>>> =
        OnceLock::new();
    let sender = SENDER.get_or_init(|| {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            tracing::warn!("[codex-threads] no async runtime; Codex threads are left as they are");
            return None;
        };
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        // Its own thread, driving the shared runtime (`Handle::block_on`),
        // so nothing the worker holds across an await needs to be `Send`.
        let spawned = std::thread::Builder::new()
            .name("codex-threads".to_string())
            .stack_size(WORKER_STACK_SIZE)
            .spawn(move || handle.block_on(worker(rx)));
        match spawned {
            Ok(_) => Some(tx),
            Err(e) => {
                tracing::warn!("[codex-threads] could not start the worker: {e}");
                None
            }
        }
    });
    if let Some(tx) = sender {
        let _ = tx.send(request);
    }
}

/// Tests never start an adapter: they read what was asked for.
#[cfg(test)]
fn dispatch(request: Request) {
    tests::RECORDED.with(|recorded| {
        recorded
            .borrow_mut()
            .push((request.thread_id, request.change));
    });
}

#[cfg_attr(test, allow(dead_code))]
async fn worker(mut rx: tokio::sync::mpsc::UnboundedReceiver<Request>) {
    let mut queue = Queue::default();
    let mut db: Option<DatabaseConnection> = None;
    loop {
        let next_due = queue.next_due();
        tokio::select! {
            received = rx.recv() => {
                let Some(request) = received else { return };
                queue.add(&request.thread_id, request.change, Instant::now() + BATCH_DELAY);
                db = Some(request.db);
                continue;
            }
            () = sleep_until(next_due) => {}
        }
        let Some(conn) = db.clone() else {
            continue;
        };
        let due = queue.due(Instant::now());
        if due.is_empty() {
            continue;
        }
        let outcome = run_batch(&conn, &due).await;
        queue.settle(&due, outcome, Instant::now());
    }
}

#[cfg_attr(test, allow(dead_code))]
async fn sleep_until(due: Option<Instant>) {
    match due {
        Some(due) => tokio::time::sleep_until(due).await,
        None => std::future::pending().await,
    }
}

/// `initialize` of the helper process: the one AIR capability the archive
/// requests need, and nothing a session would use (it opens none).
fn helper_capabilities() -> ClientCapabilities {
    let mut meta = serde_json::Map::new();
    meta.insert(
        "jetbrains".to_string(),
        serde_json::json!({
            "air": {
                "version": 1,
                "capabilities": [SESSION_INDEX_CAPABILITY],
            }
        }),
    );
    ClientCapabilities::new().meta(meta)
}

/// Start codex-acp, make `due`'s changes, and end it.
#[cfg_attr(test, allow(dead_code))]
async fn run_batch(
    conn: &DatabaseConnection,
    due: &[(String, Wanted)],
) -> Result<Vec<ThreadResult>, String> {
    let env = crate::commands::acp::codex_store_env(conn)
        .await
        .map_err(|e| e.to_string())?;
    // An empty directory of codeg's own: the process opens no session, so it
    // needs no project, and must not look like it ran in one.
    let cwd = crate::paths::codeg_text_generation_root();
    std::fs::create_dir_all(&cwd)
        .map_err(|e| format!("could not create {}: {e}", cwd.display()))?;
    let tail = Arc::new(crate::acp::stderr_tail::StderrTail::new());
    let (agent, _) = crate::acp::connection::build_agent(
        AgentType::Codex,
        &env,
        &cwd,
        &tail,
        None,
        false,
        None,
    )
    .await
    .map_err(|e| e.to_string())?;
    let plan: Vec<(String, Vec<Step>)> = due
        .iter()
        .map(|(thread_id, wanted)| (thread_id.clone(), wanted.steps()))
        .collect();
    Client
        .builder()
        .name("codeg")
        .connect_with(agent, async move |cx: ConnectionTo<Agent>| {
            let init = InitializeRequest::new(ProtocolVersion::V1)
                .client_capabilities(helper_capabilities());
            match tokio::time::timeout(
                INITIALIZE_TIMEOUT,
                cx.send_request_to(Agent, init).block_task(),
            )
            .await
            {
                Ok(Ok(_)) => {}
                Ok(Err(e)) => return Err(e),
                Err(_) => {
                    return Err(agent_client_protocol::util::internal_error(
                        "codex-acp did not answer initialize",
                    ))
                }
            }
            let mut results = Vec::with_capacity(plan.len());
            for (thread_id, steps) in plan {
                let mut outcomes = Vec::with_capacity(steps.len());
                for step in steps {
                    let outcome = send_step(&cx, &thread_id, &step).await;
                    let stop = outcome.retries();
                    outcomes.push((step, outcome));
                    if stop {
                        break;
                    }
                }
                results.push((thread_id, outcomes));
            }
            Ok(results)
        })
        .await
        .map_err(|e| crate::acp::connection::agent_error_text(&e))
}

#[cfg_attr(test, allow(dead_code))]
async fn send_step(cx: &ConnectionTo<Agent>, thread_id: &str, step: &Step) -> StepOutcome {
    let request = match UntypedMessage::new(step.method(), step.params(thread_id)) {
        Ok(request) => request,
        Err(e) => return StepOutcome::Failed(format!("could not build the request: {e}")),
    };
    match tokio::time::timeout(REQUEST_TIMEOUT, cx.send_request_to(Agent, request).block_task())
        .await
    {
        Ok(Ok(_)) => StepOutcome::Done,
        Ok(Err(e)) => classify_step_error(&e),
        Err(_) => StepOutcome::Failed("no answer".to_string()),
    }
}

/// The Codex thread of conversation `conversation_id`, deleted or not, and
/// its title: `None` for a conversation of another agent, or one with no
/// thread yet.
async fn codex_thread_of(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Option<(String, Option<String>)> {
    let row = match conversation::Entity::find_by_id(conversation_id).one(conn).await {
        Ok(row) => row?,
        Err(e) => {
            tracing::warn!("[codex-threads] could not read conversation {conversation_id}: {e}");
            return None;
        }
    };
    if conversation_service::parse_agent_type(&row.agent_type) != AgentType::Codex {
        return None;
    }
    let thread_id = row
        .external_id
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty())?;
    let title = row
        .title
        .map(|title| title.trim().to_string())
        .filter(|title| !title.is_empty());
    Some((thread_id, title))
}

/// Name the Codex thread of a conversation after the conversation's title, if
/// it is a Codex conversation with a thread and a title.
pub async fn name_thread_of(conn: &DatabaseConnection, conversation_id: i32) {
    if let Some((thread_id, Some(title))) = codex_thread_of(conn, conversation_id).await {
        request(conn, &thread_id, ThreadChange::Name(title));
    }
}

/// Archive the Codex thread of a conversation codeg deleted.
pub async fn archive_thread_of(conn: &DatabaseConnection, conversation_id: i32) {
    if let Some((thread_id, _)) = codex_thread_of(conn, conversation_id).await {
        request(conn, &thread_id, ThreadChange::Archive);
    }
}

/// After an in-place fork ([`crate::acp::fork::ForkMode`]): the row being
/// forked now holds the fork, and `sibling_id` holds the original. Both
/// threads are named after their rows, so the Codex app tells them apart
/// (`[Fork] X` and `X`, or `X` and `X (before edit)`). A sibling codeg hides
/// (an edit that continues in place) is archived as well: it is off codeg's
/// sidebar, so it goes off Codex's list, kept and restorable in both.
pub async fn after_in_place_fork(
    conn: &DatabaseConnection,
    conversation_id: i32,
    sibling_id: i32,
    sibling_hidden: bool,
) {
    name_thread_of(conn, conversation_id).await;
    name_thread_of(conn, sibling_id).await;
    if sibling_hidden {
        archive_thread_of(conn, sibling_id).await;
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::cell::RefCell;

    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
    use crate::db::AppDatabase;

    thread_local! {
        pub(crate) static RECORDED: RefCell<Vec<(String, ThreadChange)>> =
            const { RefCell::new(Vec::new()) };
    }

    /// Everything asked for on this thread since the last call.
    pub(crate) fn take_recorded() -> Vec<(String, ThreadChange)> {
        RECORDED.with(|recorded| std::mem::take(&mut *recorded.borrow_mut()))
    }

    fn error(body: serde_json::Value) -> agent_client_protocol::Error {
        serde_json::from_value(body).expect("an ACP error body")
    }

    fn name(title: &str) -> ThreadChange {
        ThreadChange::Name(title.to_string())
    }

    #[test]
    fn steps_unarchive_before_naming_and_name_before_archiving() {
        let mut wanted = Wanted::default();
        assert!(wanted.steps().is_empty());

        wanted.apply(name("Topic (before edit)"));
        wanted.apply(ThreadChange::Archive);
        assert_eq!(
            wanted.steps(),
            vec![Step::SetTitle("Topic (before edit)".into()), Step::Archive]
        );

        let mut restored = Wanted::default();
        restored.apply(name("Topic"));
        restored.apply(ThreadChange::Unarchive);
        assert_eq!(
            restored.steps(),
            vec![Step::Unarchive, Step::SetTitle("Topic".into())]
        );
    }

    #[test]
    fn later_changes_replace_earlier_ones() {
        let mut wanted = Wanted::default();
        wanted.apply(name("[Fork] Topic"));
        wanted.apply(name("Investments"));
        wanted.apply(ThreadChange::Archive);
        wanted.apply(ThreadChange::Unarchive);
        assert_eq!(
            wanted,
            Wanted {
                name: Some("Investments".into()),
                archived: Some(false),
            }
        );
    }

    #[test]
    fn requests_are_codex_acps_own() {
        assert_eq!(Step::SetTitle("T".into()).method(), "session/set_title");
        assert_eq!(
            Step::SetTitle("T".into()).params("thread-1"),
            serde_json::json!({"sessionId": "thread-1", "title": "T"})
        );
        assert_eq!(Step::Archive.method(), "_session/archive");
        assert_eq!(Step::Unarchive.method(), "_session/unarchive");
        assert_eq!(
            Step::Archive.params("thread-1"),
            serde_json::json!({"sessionId": "thread-1"})
        );
    }

    #[test]
    fn the_helper_declares_the_session_index_capability_only() {
        let caps = serde_json::to_value(helper_capabilities()).expect("serializes");
        assert_eq!(
            caps["_meta"]["jetbrains"]["air"],
            serde_json::json!({"version": 1, "capabilities": ["sessionIndex"]})
        );
        assert!(caps.get("fs").is_none_or(|fs| fs["readTextFile"] != true));
        assert!(caps.get("terminal").is_none_or(|t| t != true));
    }

    /// The bodies codex-acp 2.8.0 answered with, recorded live.
    #[test]
    fn codex_acp_errors_are_read_by_their_reason() {
        let busy = error(serde_json::json!({
            "code": -32600,
            "message": "Invalid request: This Codex session is in use by another Codex client \
                (the Codex app, the CLI or an IDE extension). Close the session there or quit \
                that client, then try again.",
            "data": {
                "reason": "thread_active_writer",
                "threadId": "01a23bad-b0d4-7f31-964c-958046d060a4",
                "details": "thread 01a23bad-b0d4-7f31-964c-958046d060a4 already has an active writer"
            }
        }));
        assert_eq!(classify_step_error(&busy), StepOutcome::Busy);

        let archived = error(serde_json::json!({
            "code": -32600,
            "message": "Invalid request: Session is archived: 01a23bad-b0d4-7f31-964c-958046d060a4",
            "data": {"reason": "archived", "sessionId": "01a23bad-b0d4-7f31-964c-958046d060a4"}
        }));
        assert_eq!(classify_step_error(&archived), StepOutcome::Skipped("archived"));

        let gone = error(serde_json::json!({
            "code": -32002,
            "message": "Resource not found: thread-9"
        }));
        assert_eq!(classify_step_error(&gone), StepOutcome::Skipped("not found"));

        let older_adapter = error(serde_json::json!({
            "code": -32601,
            "message": "Method not found: _session/archive"
        }));
        assert_eq!(classify_step_error(&older_adapter), StepOutcome::Unsupported);

        let other = error(serde_json::json!({
            "code": -32603,
            "message": "Internal error",
            "data": {"details": "disk full"}
        }));
        assert!(matches!(classify_step_error(&other), StepOutcome::Failed(_)));
    }

    #[test]
    fn retries_spread_over_about_an_hour_then_stop() {
        assert_eq!(retry_delay(0), None);
        assert_eq!(retry_delay(1), Some(Duration::from_secs(15)));
        // The second retry already lands past codex's 60 s unload of the
        // parent codeg's own fork connection held.
        let first_two: u64 = (1..=3).map(|n| retry_delay(n).unwrap().as_secs()).sum();
        assert!(first_two > 60, "{first_two}");
        let total: u64 = (1..=RETRY_DELAYS_SECS.len())
            .map(|n| retry_delay(n).unwrap().as_secs())
            .sum();
        assert!((3000..=4800).contains(&total), "{total}");
        assert_eq!(retry_delay(RETRY_DELAYS_SECS.len() + 1), None);
    }

    #[test]
    fn a_queue_coalesces_and_runs_what_is_due() {
        let start = Instant::now();
        let mut queue = Queue::default();
        assert_eq!(queue.next_due(), None);
        queue.add("t-1", name("[Fork] Topic"), start + BATCH_DELAY);
        queue.add("t-2", name("Topic"), start + BATCH_DELAY);
        queue.add("t-1", name("Investments"), start + BATCH_DELAY * 2);
        assert_eq!(queue.next_due(), Some(start + BATCH_DELAY));
        assert!(queue.due(start).is_empty());
        let due = queue.due(start + BATCH_DELAY);
        assert_eq!(
            due,
            vec![
                (
                    "t-1".to_string(),
                    Wanted {
                        name: Some("Investments".into()),
                        archived: None
                    }
                ),
                (
                    "t-2".to_string(),
                    Wanted {
                        name: Some("Topic".into()),
                        archived: None
                    }
                ),
            ]
        );
        let results = due
            .iter()
            .map(|(thread_id, wanted)| {
                (
                    thread_id.clone(),
                    wanted
                        .steps()
                        .into_iter()
                        .map(|step| (step, StepOutcome::Done))
                        .collect(),
                )
            })
            .collect();
        queue.settle(&due, Ok(results), start + BATCH_DELAY);
        assert_eq!(queue.next_due(), None, "everything done");
    }

    /// The "(before edit)" original right after an edit: named at once, while
    /// codeg's own fork connection still holds it, then archived once codex
    /// let it go.
    #[test]
    fn a_busy_archive_waits_while_the_name_is_kept() {
        let start = Instant::now();
        let mut queue = Queue::default();
        queue.add("t-1", name("Topic (before edit)"), start);
        queue.add("t-1", ThreadChange::Archive, start);
        let due = queue.due(start);
        queue.settle(
            &due,
            Ok(vec![(
                "t-1".to_string(),
                vec![
                    (Step::SetTitle("Topic (before edit)".into()), StepOutcome::Done),
                    (Step::Archive, StepOutcome::Busy),
                ],
            )]),
            start,
        );
        assert_eq!(queue.next_due(), Some(start + Duration::from_secs(15)));
        assert_eq!(
            queue.due(start + Duration::from_secs(15)),
            vec![(
                "t-1".to_string(),
                Wanted {
                    name: None,
                    archived: Some(true)
                }
            )],
            "only the archive is left"
        );

        let later = start + Duration::from_secs(15);
        let due = queue.due(later);
        queue.settle(
            &due,
            Ok(vec![("t-1".to_string(), vec![(Step::Archive, StepOutcome::Done)])]),
            later,
        );
        assert_eq!(queue.next_due(), None);
    }

    #[test]
    fn a_run_that_never_reached_codex_is_tried_again_then_given_up() {
        let start = Instant::now();
        let mut queue = Queue::default();
        queue.add("t-1", ThreadChange::Archive, start);
        let mut now = start;
        for attempt in 1..=RETRY_DELAYS_SECS.len() {
            let due = queue.due(now);
            assert_eq!(due.len(), 1, "attempt {attempt}");
            queue.settle(&due, Err("codex-acp is not installed".into()), now);
            let wait = retry_delay(attempt).expect("still retried");
            assert_eq!(queue.next_due(), Some(now + wait));
            now += wait;
        }
        let due = queue.due(now);
        queue.settle(&due, Err("codex-acp is not installed".into()), now);
        assert_eq!(queue.next_due(), None, "given up");
    }

    #[test]
    fn gone_archived_or_unsupported_is_not_retried() {
        let start = Instant::now();
        let mut queue = Queue::default();
        queue.add("gone", ThreadChange::Archive, start);
        queue.add("archived", name("Topic"), start);
        queue.add("old-adapter", ThreadChange::Unarchive, start);
        let due = queue.due(start);
        queue.settle(
            &due,
            Ok(vec![
                (
                    "gone".to_string(),
                    vec![(Step::Archive, StepOutcome::Skipped("not found"))],
                ),
                (
                    "archived".to_string(),
                    vec![(
                        Step::SetTitle("Topic".into()),
                        StepOutcome::Skipped("archived"),
                    )],
                ),
                (
                    "old-adapter".to_string(),
                    vec![(Step::Unarchive, StepOutcome::Unsupported)],
                ),
            ]),
            start,
        );
        assert_eq!(queue.next_due(), None);
    }

    #[tokio::test]
    async fn blank_threads_and_titles_ask_for_nothing() {
        let db = fresh_in_memory_db().await;
        take_recorded();
        request(&db.conn, "  ", ThreadChange::Archive);
        request(&db.conn, "t-1", name("   "));
        assert!(take_recorded().is_empty());
        request(&db.conn, " t-1 ", name("Topic"));
        assert_eq!(take_recorded(), vec![("t-1".to_string(), name("Topic"))]);
    }

    async fn conversation(
        db: &AppDatabase,
        folder_id: i32,
        agent_type: AgentType,
        title: Option<&str>,
        thread_id: Option<&str>,
    ) -> i32 {
        let row = conversation_service::create(
            &db.conn,
            folder_id,
            agent_type,
            title.map(str::to_string),
            None,
        )
        .await
        .expect("create");
        if let Some(thread_id) = thread_id {
            conversation_service::bind_external_id(&db.conn, row.id, thread_id, &[])
                .await
                .expect("bind");
        }
        row.id
    }

    /// What an edit that continues in place leaves: the row being edited on
    /// the fork, and a hidden sibling holding the original. Both threads get
    /// their rows' names, and the original goes off Codex's list too.
    #[tokio::test]
    async fn an_edit_in_place_names_both_threads_and_archives_the_original() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/work").await;
        let edited = conversation(
            &db,
            folder,
            AgentType::Codex,
            Some("Ibkr report"),
            Some("t-fork"),
        )
        .await;
        let original = conversation(
            &db,
            folder,
            AgentType::Codex,
            Some("Ibkr report (before edit)"),
            Some("t-original"),
        )
        .await;
        conversation_service::soft_delete(&db.conn, original)
            .await
            .expect("hide the original");
        take_recorded();

        after_in_place_fork(&db.conn, edited, original, true).await;

        assert_eq!(
            take_recorded(),
            vec![
                ("t-fork".to_string(), name("Ibkr report")),
                ("t-original".to_string(), name("Ibkr report (before edit)")),
                ("t-original".to_string(), ThreadChange::Archive),
            ]
        );
    }

    /// "Fork from here", or an edit that keeps the original in the sidebar:
    /// both rows stay visible in codeg, so both threads stay in Codex, each
    /// under its row's name.
    #[tokio::test]
    async fn a_visible_fork_names_both_threads_and_archives_nothing() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/work").await;
        let forked = conversation(
            &db,
            folder,
            AgentType::Codex,
            Some("[Fork] Accountant"),
            Some("t-fork"),
        )
        .await;
        let original = conversation(
            &db,
            folder,
            AgentType::Codex,
            Some("Accountant"),
            Some("t-original"),
        )
        .await;
        take_recorded();

        after_in_place_fork(&db.conn, forked, original, false).await;

        assert_eq!(
            take_recorded(),
            vec![
                ("t-fork".to_string(), name("[Fork] Accountant")),
                ("t-original".to_string(), name("Accountant")),
            ]
        );
    }

    #[tokio::test]
    async fn only_codex_conversations_with_a_thread_are_touched() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/work").await;
        let claude = conversation(
            &db,
            folder,
            AgentType::ClaudeCode,
            Some("Topic"),
            Some("claude-session"),
        )
        .await;
        let unstarted = conversation(&db, folder, AgentType::Codex, Some("Topic"), None).await;
        let untitled = conversation(&db, folder, AgentType::Codex, None, Some("t-untitled")).await;
        take_recorded();

        for id in [claude, unstarted, untitled] {
            name_thread_of(&db.conn, id).await;
        }
        assert!(take_recorded().is_empty(), "nothing to name");

        for id in [claude, unstarted, untitled] {
            archive_thread_of(&db.conn, id).await;
        }
        assert_eq!(
            take_recorded(),
            vec![("t-untitled".to_string(), ThreadChange::Archive)],
            "an untitled Codex conversation is still archived"
        );
    }
}
