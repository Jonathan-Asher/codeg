use std::collections::BTreeMap;
use std::collections::HashMap;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

use sea_orm::{
    ActiveModelTrait, ActiveValue::NotSet, ActiveValue::Set, DatabaseConnection, EntityTrait,
    TransactionTrait,
};

use crate::acp::connection::{
    spawn_agent_connection, AgentConnection, ConnectionCommand, GoalControlAction, PromptTalk,
    SetterOutcome, SteerOutcome,
};
use crate::acp::agent_mentions::strip_route_separator_from_prompt;
use crate::acp::error::AcpError;
use crate::acp::feedback::{
    bounded_feedback_batch, FeedbackItem, FeedbackStatus, PendingFeedback,
    SessionFeedbackAccess, MAX_FEEDBACK_CHARS, MAX_FEEDBACK_RESPONSE_BYTES,
};
use crate::acp::fork::ForkMode;
use crate::acp::outside_writer::{
    launch_config_dir, OutsideWriter, OutsideWriterLookup, OutsideWriterStatus,
};
use crate::acp::plan_approval::{
    PlanApprovalAnswer, RegisteredPlanApproval, SessionPlanApprovalAccess,
};
use crate::acp::question::{
    build_outcome, QuestionAnswer, QuestionOutcome, QuestionSpec, RegisteredQuestion,
    SessionQuestionAccess,
};
use crate::acp::terminal_runtime::TerminalShellRuntimeConfig;
use crate::acp::types::{
    AcpEvent, AgentOptionsSnapshot, AttachPhase, ConfigStaleKind, ConnectionInfo, ConnectionStatus,
    ForkResultInfo, ForkToNewConversationInfo, PermissionAnswerOrigin, PromptCapabilitiesInfo,
    PromptInputBlock,
};
use crate::db::entities::conversation::{
    self, ConversationKind, ConversationStatus, ConversationTurnState,
};
use crate::db::service::conversation_service;
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::web::event_bridge::{emit_with_state, emit_with_state_gated, EventEmitter};

/// Cap on the number of prompt-text chars kept in the `user_prompt_sent`
/// preview. Past this, `truncate_str` keeps this many chars and appends a short
/// `...` marker (so the rendered string can be a few chars longer). Bounds the
/// event payload so a large paste can't bloat the ring buffer, the per-channel
/// IM message, or the webhook body.
const USER_PROMPT_PREVIEW_MAX_CHARS: usize = 500;

/// Grace window `disconnect_all` waits after firing every `Disconnect` before
/// hard-killing surviving agent process trees. Long enough for a driver thread
/// to unwind and run its own post-loop cleanup (delegation/question/plan-approval
/// reclaim), short enough not to stall a quit noticeably. It is NOT there to
/// make the agent's death gentler — the graceful path ends in the same
/// `kill_tree`.
const DISCONNECT_ALL_GRACE: Duration = Duration::from_millis(500);

/// How long the polite signal gets before [`kill_tree_and_wait`] escalates to
/// `SIGKILL`. Counted from the first signal, which itself only lands after
/// [`DISCONNECT_ALL_GRACE`] of graceful shutdown, so anything still here has
/// already had a second to leave of its own accord.
const ESCALATE_TO_SIGKILL_AFTER: Duration = Duration::from_millis(500);

/// How often that sweep re-checks while it waits.
const CONFIRM_GONE_POLL: Duration = Duration::from_millis(50);

/// How long that sweep waits after `SIGKILL` for the reap to land. `kill(2)`
/// returns once the signal is queued, not once the target has been descheduled,
/// so on another core it can still be executing — briefly. Bounded tightly
/// because the wait can also end in no answer at all: a child that has already
/// exited but that nobody has reaped yet never zeroes its cell.
const SIGKILL_SETTLE: Duration = Duration::from_millis(200);

/// How long a connection closed as a duplicate (`close_other_holders`) gets
/// for its agent process to exit after the disconnect, before it is ended.
const HOLDER_EXIT_GRACE: Duration = Duration::from_secs(3);

/// How long a side question waits for a connection that is still opening its
/// session before it says so. A resume normally takes seconds; one that takes
/// longer is better reported than waited on, since the question can be asked
/// again in a moment.
const SIDE_QUESTION_ATTACH_WAIT: Duration = Duration::from_secs(90);

/// What one pass of [`kill_tree_pass`] established about the target itself.
#[derive(Debug, PartialEq, Eq)]
enum KillPass {
    /// The OS says there is no such process — the only report that positively
    /// means "not running".
    AlreadyGone,
    /// The signal was delivered to the target.
    Signalled,
    /// Neither could be established.
    Failed,
}

/// One signal pass over the process tree rooted at `pid`, reporting what
/// happened to the target itself (its descendants are killed either way).
///
/// `signal` is a `kill_tree` signal name; Windows ignores it and terminates
/// unconditionally. Blocking — call from `spawn_blocking`.
fn kill_tree_pass(pid: u32, signal: &str) -> KillPass {
    let config = kill_tree::Config {
        signal: signal.to_string(),
        ..Default::default()
    };
    match crate::process_tree::blocking::kill_tree_with_config(pid, &config) {
        Ok(outputs) => outputs
            .iter()
            .find_map(|o| match o {
                kill_tree::Output::MaybeAlreadyTerminated { process_id, .. }
                    if *process_id == pid =>
                {
                    Some(KillPass::AlreadyGone)
                }
                kill_tree::Output::Killed { process_id, .. } if *process_id == pid => {
                    Some(KillPass::Signalled)
                }
                _ => None,
            })
            .unwrap_or(KillPass::Failed),
        Err(e) => {
            tracing::debug!("[ACP] kill_tree pid={pid} signal={signal}: {e}");
            KillPass::Failed
        }
    }
}

/// Wait for `on_exit` to zero a connection's pid cell. `true` if it did within
/// roughly `budget` — the check follows the sleep, so the transition it sees
/// can be up to one poll late. Costs nothing per poll: no signal, no
/// process-table walk.
fn wait_for_reap(cell: &std::sync::atomic::AtomicU32, budget: Duration) -> bool {
    let started = std::time::Instant::now();
    while started.elapsed() < budget {
        std::thread::sleep(CONFIRM_GONE_POLL);
        if cell.load(std::sync::atomic::Ordering::SeqCst) == 0 {
            return true;
        }
    }
    false
}

/// Kill the process tree behind a connection's live pid cell and wait for the
/// target to stop running. Two signals at most: `SIGTERM`, then `SIGKILL` if
/// that was not enough.
///
/// `kill_tree` returns as soon as the signal is delivered, and its default
/// `SIGTERM` is both catchable and ignorable, so "the call returned" is not
/// "the agent is finished". That does not matter at quit — the OS cleans up
/// whatever is left — but it does for a caller that is about to touch state the
/// agent also writes (see [`ConnectionManager::disconnect_by_agent_type`]). So:
/// signal, give it the grace it deserves, then escalate.
///
/// Between the signals it waits on the pid CELL rather than re-signalling.
/// A second `SIGTERM` buys nothing — the first was delivered — while each extra
/// pass re-walks the whole process table and re-aims at a pid NUMBER that, once
/// the target exits, the OS is free to hand to something else.
///
/// The pid is loaded from the cell HERE, at the last possible moment, for the
/// reasons [`ConnectionManager::disconnect_all`] spells out. A cell reading
/// zero needs nothing: `on_exit` only zeroes it on a real reap, and a child
/// that never spawned has nothing to kill.
///
/// What `true` means, exactly, weakest case first:
/// - `SIGKILL` was delivered and [`SIGKILL_SETTLE`] passed without the reap
///   landing. `SIGKILL` cannot be caught, ignored or blocked, so the process
///   cannot run userspace code again; it is either unreaped, or stuck in an
///   uninterruptible syscall and will die on the way out of it. An in-flight
///   write already issued to the kernel may still complete.
/// - Or the reap landed, or the OS reported no such process. Then it is gone
///   outright.
///
/// `false` means the ESCALATION did not land: the `SIGKILL` pass came back with
/// neither a delivery nor a no-such-process. An earlier `SIGTERM` may well have
/// been delivered — see the call site for what is done about it.
///
/// One hazard survives all of this, and cannot be closed from here: between the
/// target exiting and its cell being zeroed, the pid NUMBER may be recycled, and
/// the escalation would then signal whatever now holds it. It is the same
/// exposure `disconnect_all` accepts — narrowed here to a single signal, where
/// re-probing in the wait loop would have spent one per poll — and closing it
/// properly needs a handle rather than a number: a pidfd, a process group, a job
/// object, all of them decided at spawn time.
///
/// Note the asymmetry: "the pid is out of the process table" is deliberately
/// NOT the bar, because it is not waitable. A child that has already exited but
/// has not been reaped yet answers signals exactly like a live one, so a
/// wait-for-the-pid-to-vanish loop would burn its whole window on a process
/// that died instantly.
///
/// Scope: this tracks the ROOT. Each pass re-walks and signals the whole tree,
/// but a descendant that ignores `SIGTERM` and outlives its parent is
/// reparented out of that tree and left to the OS — the same limit
/// `disconnect_all` has always had. Fine for the sign-out this exists for: the
/// credential lives in the agent process itself, not in the MCP servers it
/// starts. Closing it properly would mean giving every agent a process group or
/// a job object at spawn time.
///
/// Blocking — call from `spawn_blocking`.
fn kill_tree_and_wait(cell: &std::sync::atomic::AtomicU32) -> bool {
    let pid = cell.load(std::sync::atomic::Ordering::SeqCst);
    if pid == 0 {
        return true;
    }
    if kill_tree_pass(pid, "SIGTERM") == KillPass::AlreadyGone {
        return true;
    }
    if wait_for_reap(cell, ESCALATE_TO_SIGKILL_AFTER) {
        return true;
    }

    if kill_tree_pass(pid, "SIGKILL") == KillPass::Failed {
        // Neither gone nor reachable: someone else owns that pid now (recycled
        // onto another user's process, say), so it is not ours to wait for.
        // Reported, not acted on — retrying would not change the answer.
        tracing::warn!("[ACP] pid={pid} could not be signalled or confirmed gone");
        return false;
    }
    wait_for_reap(cell, SIGKILL_SETTLE);
    true
}

/// The agent a fork on this connection is settled for, with what its adapter
/// said at `initialize` it can do (`acp::fork::fork_capabilities`) on top of
/// what codeg knows of the agent anyway, which holds before `initialize`
/// answers too.
pub(crate) fn fork_adapter_of(
    state: &crate::acp::session_state::SessionState,
) -> crate::acp::fork::ForkAdapter {
    let built_in = crate::acp::fork::ForkCapabilities::built_in(state.agent_type);
    crate::acp::fork::ForkAdapter {
        agent_type: state.agent_type,
        caps: crate::acp::fork::ForkCapabilities {
            strict_point: built_in.strict_point || state.fork_strict_point,
            while_running: built_in.while_running || state.fork_while_running,
        },
    }
}

/// True for ids in the parsers' turn-id namespace (`turn-<digits>`), which every
/// parser assigns via `format!("turn-{}", n)`. A broadcast `message_id` must
/// never land here: it would collide with a persisted transcript turn id and let
/// id-keyed cross-client dedup suppress or hide a prompt. Used to reject an
/// untrusted client-supplied `message_id` of that shape.
fn is_reserved_turn_id(id: &str) -> bool {
    matches!(id.strip_prefix("turn-"), Some(rest)
        if !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

/// Build the bounded preview string for a `user_prompt_sent` notification from
/// the `Text` blocks of a user prompt. Joins the (trimmed, non-empty) text
/// blocks with a space and caps the kept text at `USER_PROMPT_PREVIEW_MAX_CHARS`
/// chars (a `...` marker is appended past the cap). Returns `None` when the
/// prompt carries no text (e.g. image-only) — the notification fires for text
/// messages only.
fn user_prompt_text_preview(blocks: &[PromptInputBlock]) -> Option<String> {
    let joined = blocks
        .iter()
        .filter_map(|b| match b {
            PromptInputBlock::Text { text } => {
                let t = text.trim();
                (!t.is_empty()).then_some(t)
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = joined.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(crate::parsers::truncate_str(
            trimmed,
            USER_PROMPT_PREVIEW_MAX_CHARS,
        ))
    }
}

/// Seed title for a freshly-created delegation child row, derived from the
/// delegating prompt's text blocks (the sub-agent's task). Uses the parser's own
/// `title_from_user_text` (folds reference links, caps at 100 chars) so the value
/// matches what `refresh_auto_title` would later compute from that same first
/// turn — the conditional UPDATE then sees no change and doesn't churn. Kept
/// unlocked by the caller so an AI-generated title can still replace it later.
///
/// A prompt with no prose at all — one dropped-in file and nothing else — is
/// named after what it carries instead. That row would otherwise read
/// "Untitled" forever: for an agent with no store parser, ACP has no title
/// channel and the history parse honestly reports no title. This value only
/// ever reaches `seed_auto_title_if_empty` / a fresh row's `title`, never
/// `refresh_auto_title`, so it cannot displace a name the agent published.
fn delegation_child_title_seed(blocks: &[PromptInputBlock]) -> Option<String> {
    let joined = blocks
        .iter()
        .filter_map(|b| match b {
            PromptInputBlock::Text { text } => {
                let t = text.trim();
                (!t.is_empty()).then_some(t)
            }
            _ => None,
        })
        .collect::<Vec<_>>()
        .join(" ");
    let trimmed = joined.trim();
    if !trimmed.is_empty() {
        return Some(crate::parsers::title_from_user_text(trimmed));
    }
    crate::acp::types::attachment_names_from_prompt(blocks)
        .map(|names| crate::parsers::title_from_user_text(&names))
}

/// Composite key identifying a logical agent session for spawn-time dedup.
/// Two `acp_connect` calls with the same triple race for the same `Mutex`,
/// so the second one observes the first's freshly-spawned connection in
/// `find_connection_for_reuse` instead of starting a duplicate process.
#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct SpawnDedupKey {
    agent_type: AgentType,
    working_dir: Option<PathBuf>,
    session_id: String,
}

/// Default upper bound on how long [`ConnectionManager::spawn_agent`] waits
/// for a resumed session to become usable before handing the connection id
/// back anyway. Only in-process callers (automations, the task engine,
/// delegation) wait at all; the UI's connect returns as soon as the process
/// is spawned and follows the attach through `AttachProgress` events. The
/// wait never holds a lock, so a slow agent delays only its own caller, and
/// the connection keeps attaching after the wait gives up. Matches the
/// attach ceiling in the connection driver, so a waiter normally sees the
/// attach end one way or the other.
pub(crate) const SPAWN_HANDSHAKE_TIMEOUT_SECS: u64 = 180;

/// Whether `spawn_agent` returns before a resumed session is usable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AttachWait {
    /// Return once the session accepts prompts (or failed, or the handshake
    /// timeout passed). For in-process callers that act on the session next.
    UntilReady,
    /// Return as soon as the connection exists. For UI clients, which show
    /// the attach phase live and must never sit on a request long enough for
    /// an HTTP timeout to turn a slow attach into a failure.
    No,
}

/// Whether the turn a steer was admitted against is no longer the turn now in
/// flight — the guard `submit_feedback_native` applies across attachment
/// hydration, the one await between admission and the enqueue.
///
/// Both halves are needed. `turn_in_flight` alone cannot see "turn N ended and
/// N+1 started while we hydrated" — it reads true both times.
/// `SessionState.turns_completed` closes exactly that: it moves only on
/// `TurnComplete`, so it is stable for a turn's whole life and differs across
/// turns, whatever the new turn did to the flag. It is also independent of
/// whether the turn ever published a user message, which
/// `pending_user_message_started_at` is not (`user_message` is `None` for
/// delegation children and unbound conversations, so those turns would have
/// carried no identity at all).
fn steered_turn_changed(
    admitted_turns_completed: u64,
    now_in_flight: bool,
    now_turns_completed: u64,
) -> bool {
    !now_in_flight || now_turns_completed != admitted_turns_completed
}

/// Read the spawn-handshake timeout from `CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS`,
/// falling back to `SPAWN_HANDSHAKE_TIMEOUT_SECS`. Returns the configured
/// `Duration`. Tests can construct the manager with a custom value via
/// `with_spawn_handshake_timeout` instead of mutating env.
fn spawn_handshake_timeout_from_env() -> Duration {
    let secs = std::env::var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(SPAWN_HANDSHAKE_TIMEOUT_SECS);
    Duration::from_secs(secs)
}

/// Outcome of the `spawn_agent` attach wait. Logged so production can audit
/// how often the timeout fires vs. the session opening.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HandshakeWaitOutcome {
    /// The session accepts prompts.
    Ready,
    /// The connection ended before the session became usable (the agent
    /// died, refused the session, or was disconnected mid-attach).
    Aborted,
    /// Timeout elapsed first. The connection keeps attaching; the caller just
    /// stops waiting for it.
    TimedOut,
}

impl HandshakeWaitOutcome {
    fn as_str(self) -> &'static str {
        match self {
            HandshakeWaitOutcome::Ready => "ready",
            HandshakeWaitOutcome::Aborted => "aborted",
            HandshakeWaitOutcome::TimedOut => "timeout",
        }
    }
}

/// Wait until an attach watch reports `Ready` or `Failed`, bounded by
/// `timeout`. A dropped sender (the connection's state is gone) counts as
/// aborted. Extracted so the outcome mapping can be unit-tested without a
/// real agent process.
async fn wait_for_attach(
    mut rx: tokio::sync::watch::Receiver<AttachPhase>,
    timeout: Duration,
) -> (HandshakeWaitOutcome, Duration) {
    let start = std::time::Instant::now();
    let outcome = match tokio::time::timeout(timeout, rx.wait_for(|p| !p.is_attaching())).await {
        Ok(Ok(phase)) if *phase == AttachPhase::Ready => HandshakeWaitOutcome::Ready,
        Ok(Ok(_)) | Ok(Err(_)) => HandshakeWaitOutcome::Aborted,
        Err(_) => HandshakeWaitOutcome::TimedOut,
    };
    (outcome, start.elapsed())
}

/// A connection that has left the map while its process may still be running.
struct DrainingChild {
    agent: AgentType,
    /// The connection's live pid cell. `on_spawn` publishes the pid and
    /// `on_exit` zeroes it on a real reap.
    pid: Arc<std::sync::atomic::AtomicU32>,
    parked_at: std::time::Instant,
}

type DrainingChildren = Vec<DrainingChild>;

/// How long a child whose pid reads zero is still treated as possibly running.
///
/// Zero is ambiguous: it means "reaped" AND "not spawned yet". A connection
/// torn down mid-spawn can publish a live pid moments later, so dropping it
/// immediately would hide a real writer. The grace resolves the ambiguity in
/// the safe direction — a false positive only downgrades a restore to the side
/// location, while a false negative unlinks a file an agent is writing.
const DRAIN_GRACE: std::time::Duration = std::time::Duration::from_secs(30);

/// Every live (not deleted) conversation title in `folder_id`, archived ones
/// included: what a new fork's `[Fork-N]` number is picked against.
async fn folder_titles<C: sea_orm::ConnectionTrait>(
    db: &C,
    folder_id: i32,
) -> Result<Vec<String>, sea_orm::DbErr> {
    use sea_orm::{ColumnTrait, QueryFilter, QuerySelect};

    let titles: Vec<Option<String>> = conversation::Entity::find()
        .select_only()
        .column(conversation::Column::Title)
        .filter(conversation::Column::FolderId.eq(folder_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .into_tuple()
        .all(db)
        .await?;
    Ok(titles.into_iter().flatten().collect())
}

/// Drop entries that are provably finished: pid back to zero and long enough
/// ago that it cannot be a spawn still in flight.
fn prune_reaped(draining: &mut DrainingChildren) {
    draining.retain(|c| {
        c.pid.load(std::sync::atomic::Ordering::SeqCst) != 0
            || c.parked_at.elapsed() < DRAIN_GRACE
    });
}

/// A connection holding a conversation open
/// (`ConnectionManager::connections_holding_conversation`).
#[derive(Debug, Clone)]
pub(crate) struct HeldConnection {
    pub connection_id: String,
    /// A turn or background work runs in it.
    pub busy: bool,
    /// Its agent process; 0 once reaped.
    pub child_pid: Arc<std::sync::atomic::AtomicU32>,
}

/// Everything the separate agent process of a mid-run fork needs, settled
/// before it is launched (see
/// `ConnectionManager::fork_session_to_new_conversation`).
#[derive(Debug, Clone)]
pub(crate) struct MidRunForkJob {
    pub agent_type: AgentType,
    /// The source connection's: the agent finds the session's transcript by
    /// the directory it ran in.
    pub working_dir: Option<String>,
    pub owner_window_label: String,
    pub source_session_id: String,
    /// `None` forks at the tail: only between turns, see
    /// [`crate::acp::fork::settle_latest_reply_fork_point`].
    pub fork_point: Option<crate::acp::fork::ForkPoint>,
}

/// The conversation a fork into a new one copies, as read off its live
/// connection or, with none, off its row (see
/// [`ConnectionManager::fork_conversation_to_new_conversation`]).
struct NewConversationForkSource {
    agent_type: AgentType,
    adapter: crate::acp::fork::ForkAdapter,
    /// Where the new row is announced.
    emitter: EventEmitter,
    owner_window_label: String,
    conversation_id: i32,
    working_dir: Option<String>,
    /// The session the connection runs; the row's own wins when it has one.
    live_session_id: Option<String>,
    running: bool,
    pending: Option<(
        crate::acp::session_state::PendingUserMessage,
        Option<chrono::DateTime<chrono::Utc>>,
    )>,
    /// When the running turn began, for a run Pi started by itself, which has
    /// no prompt (`SessionState::pi_agent_turn_started_at`).
    pi_agent_turn_started_at: Option<chrono::DateTime<chrono::Utc>>,
    /// The connection's prompt lock, held for the whole fork by an adapter
    /// that cannot fork while a turn runs.
    turn_gate: Option<tokio::sync::OwnedMutexGuard<()>>,
}

/// What [`ConnectionManager::release`] did with a connection.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseOutcome {
    /// Kept alive and parked: one of the most recently viewed sessions, or
    /// busy with a turn or background work.
    KeptWarm,
    /// Disconnected, as an explicit disconnect would.
    Disconnected,
    /// Already gone.
    Gone,
}

/// What [`ConnectionManager::preconnect`] did.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum PreconnectOutcome {
    /// A speculative connection is opening the session.
    Opening { connection_id: String },
    /// A live connection already represents the session; nothing started.
    AlreadyOpen { connection_id: String },
    /// Skipped: the speculative cap or every attach slot is taken.
    Busy,
    /// Skipped: nothing to reopen (no session id), a live connection
    /// elsewhere runs it, or a process codeg did not start does.
    Skipped,
    /// Speculative connects are turned off.
    Disabled,
}

/// Whether a connect may resume a session a process codeg did not start is
/// running (see [`crate::acp::outside_writer`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutsideWriterPolicy {
    /// Refuse with [`AcpError::SessionRunningElsewhere`]: two processes
    /// appending to one session's transcript split its history.
    Refuse,
    /// The user saw that another process runs the session and chose to
    /// connect anyway.
    Allow,
}

/// Unclaimed speculative connections allowed at once, by default.
pub const DEFAULT_MAX_SPECULATIVE_CONNECTS: usize = 1;

/// The speculative cap: `CODEG_ACP_MAX_SPECULATIVE_CONNECTS` (`0` disables
/// pre-connecting), else [`DEFAULT_MAX_SPECULATIVE_CONNECTS`]. Read once.
pub fn max_speculative_connects() -> usize {
    static N: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *N.get_or_init(|| {
        std::env::var("CODEG_ACP_MAX_SPECULATIVE_CONNECTS")
            .ok()
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(DEFAULT_MAX_SPECULATIVE_CONNECTS)
    })
}

/// Whether another speculative open may start with `opening` already in
/// flight under a cap of `max`.
pub(crate) fn speculative_slot_free(opening: usize, max: usize) -> bool {
    max > 0 && opening < max
}

/// Decide whether a new speculative open may start, and which unclaimed
/// pre-opened connections to drop first so that no more than `max` speculative
/// connections are alive at once — opening or open. `None` means it may not
/// start: `max` opens are already in flight. Otherwise the ids to drop, oldest
/// first (empty when there is room).
///
/// Bounding only the opens in flight would not bound memory: hovering one row
/// after another would leave a trail of idle agents, each held until the idle
/// sweep, at ~150-200 MB apiece.
pub(crate) fn plan_speculative_open(
    opening: usize,
    mut open_unclaimed: Vec<(String, std::time::Instant)>,
    max: usize,
) -> Option<Vec<String>> {
    if !speculative_slot_free(opening, max) {
        return None;
    }
    let alive = opening + open_unclaimed.len();
    if alive < max {
        return Some(Vec::new());
    }
    open_unclaimed.sort_by_key(|(_, started)| *started);
    Some(
        open_unclaimed
            .into_iter()
            .take(alive + 1 - max)
            .map(|(id, _)| id)
            .collect(),
    )
}

/// The answer to a client prompt (`acp_prompt`). `duplicate` is true when the
/// message was already accepted under the same client message id and was not
/// sent again (see [`ConnectionManager::send_client_prompt`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct PromptAccepted {
    pub duplicate: bool,
}

/// What waits on the owner in a live session.
#[derive(Debug, Clone, PartialEq)]
pub struct SessionWait {
    /// `permission` | `question` | `plan`.
    pub kind: &'static str,
    /// The tool call's title, the question, the plan's first line.
    pub text: String,
    pub since: chrono::DateTime<chrono::Utc>,
}

/// One live session at a glance ([`ConnectionManager::session_glances`]).
#[derive(Debug, Clone)]
pub struct SessionGlance {
    pub connection_id: String,
    pub conversation_id: Option<i32>,
    pub folder_id: Option<i32>,
    pub agent_type: AgentType,
    pub status: ConnectionStatus,
    /// An assistant's own brain session.
    pub personal_agent: bool,
    pub wait: Option<SessionWait>,
    /// A turn runs.
    pub running: bool,
    pub turn_started_at: Option<chrono::DateTime<chrono::Utc>>,
    pub last_activity_at: chrono::DateTime<chrono::Utc>,
}

pub struct ConnectionManager {
    pub(crate) connections: Arc<Mutex<HashMap<String, AgentConnection>>>,
    /// Connections whose teardown was requested but whose child process has
    /// not been reaped yet.
    ///
    /// `disconnect` drops the map entry immediately and only then signals the
    /// child, so without this an agent that is still exiting — and still able
    /// to append to its transcript — is invisible to the backup restore gate,
    /// which would then unlink files it is still writing.
    ///
    /// Each entry holds the connection's live `child_pid` cell. `on_exit`
    /// zeroes it on a REAL reap; a connection that merely ended keeps its pid,
    /// because `ChildGuard::drop` signals the tree without waiting. So
    /// "non-zero" is exactly the codebase's existing definition of "this
    /// process may still be running", the same one the shutdown backstop
    /// relies on. Pruned on every push and every read, so it stays small.
    draining: Arc<Mutex<DrainingChildren>>,
    /// Read-held for the whole of `spawn_agent`, write-held while a backup
    /// restore writes transcripts back to the agents' own directories.
    ///
    /// Enumerating live connections and then writing is a check-then-use with
    /// a gap wide enough to drive through: staging a large archive takes
    /// minutes, and automations, the work-task engine and MCP delegation all
    /// start connections without a user clicking anything. Taking the write
    /// lock BEFORE enumerating closes it — no connection can appear between
    /// the count and the writes.
    external_restore_lock: Arc<tokio::sync::RwLock<()>>,
    /// Per-(agent, working_dir, session_id) async mutex. Held across the
    /// dedup-lookup + spawn critical section — only until the new connection
    /// is in the map, which carries the session id it was spawned to reopen —
    /// so two concurrent `spawn_agent` calls for the same logical session
    /// can't both miss dedup. Entries persist for process lifetime — bounded
    /// by the number of distinct sessions ever connected.
    spawn_locks: Arc<Mutex<HashMap<SpawnDedupKey, Arc<Mutex<()>>>>>,
    /// Bound on how long `spawn_agent` waits for a resumed session to become
    /// usable before returning the connection id anyway. Configurable
    /// per-instance for tests; in production initialized from env via
    /// `spawn_handshake_timeout_from_env`.
    spawn_handshake_timeout: Duration,
    /// Shared General Settings shell used by ACP terminal fallbacks. Cloned
    /// into each connection runtime so a setting update applies to existing
    /// model sessions as well as newly spawned ones.
    terminal_shell_config: TerminalShellRuntimeConfig,
    /// Delegation broker + token registry + UDS path installed during app
    /// bootstrap (`install_delegation`). When present, `spawn_agent` propagates
    /// the injection to `spawn_agent_connection`, which makes
    /// `codeg-mcp` appear in the agent's MCP server list during ACP
    /// init. `Arc<OnceLock>` so the inner `Self` cloned from `clone_ref` sees
    /// the install too — the lock is set once at startup and never mutated.
    delegation_injection: Arc<std::sync::OnceLock<crate::acp::connection::DelegationInjection>>,
    /// Chat-channel manager installed during bootstrap so live title writes
    /// can sync Telegram topic names without threading the manager through
    /// every `send_prompt_linked` caller. Optional in tests.
    chat_channel: Arc<std::sync::OnceLock<crate::chat_channel::manager::ChatChannelManager>>,
    /// Per-agent-type serialization for `probe_agent_options`. Without
    /// this, rapid agent-tab clicks in the settings UI would fan out one
    /// real CLI process per click — each one running up to 60s. The
    /// mutex bounds concurrent probes for the same agent_type to one;
    /// different agent_types remain parallel.
    probe_locks: Arc<Mutex<HashMap<AgentType, Arc<tokio::sync::Mutex<()>>>>>,
    /// In-flight `ask_user_question` calls awaiting the user's answer, keyed by
    /// the globally-unique `question_id`. The listener parks on the receiver;
    /// the answer / cancel path resolves (and removes) the matching sender.
    /// Shared across `clone_ref` clones so the listener-facing
    /// `register_question` and the command-facing `answer_question` touch the
    /// same map. Size tracks live concurrency (the agent is blocked per ask) —
    /// no cap, no cumulative growth; entries are removed on answer / cancel /
    /// connection teardown.
    pending_questions: Arc<Mutex<HashMap<String, PendingQuestionEntry>>>,
    /// Held across a question's registration AND its publication. A newer
    /// question may withdraw a yielding one (codex's async question), so two
    /// registrations on one connection can overlap; without this, the older
    /// one's `QuestionRequest` could be published after the newer one's and
    /// overwrite its card, and its drained-entry compensation would then clear
    /// the card altogether, leaving the newer question waiting unseen.
    question_registration: Arc<Mutex<()>>,
    /// In-flight Grok `exit_plan_mode` approvals awaiting the user's decision,
    /// keyed by the globally-unique `approval_id`. The connection's ext handler
    /// parks on the receiver; the answer / cancel path resolves (and removes) the
    /// matching sender. Shared across `clone_ref` clones so the connection-facing
    /// `register_plan_approval` and the command-facing `answer_plan_approval`
    /// touch the same map. At most one per connection (the agent is blocked in
    /// its `exit_plan_mode` call) — no cap, no cumulative growth.
    pending_plan_approvals: Arc<Mutex<HashMap<String, PendingPlanApprovalEntry>>>,
    /// Receipts for user messages already accepted, by the client's message
    /// id, so a retry of a send whose answer was lost is not delivered twice.
    /// Shared across `clone_ref` clones. See [`crate::acp::message_receipts`].
    message_receipts: Arc<crate::acp::message_receipts::MessageReceipts>,
    /// Where to look for processes codeg did not start that run a session it
    /// is about to resume (see [`crate::acp::outside_writer`]): the Claude
    /// Code registry and the OS, or a test's stand-ins.
    outside_writers: OutsideWriterLookup,
    /// How the latest questions and plan approvals settled, by request id
    /// (7.3.1): the one record of whose answer took effect, read by a later
    /// answer that came too late. Written under the pending map's lock, in the
    /// same step that takes the entry out, so a second answer racing the first
    /// always finds it. Bounded ([`ANSWER_LOG_CAP`]).
    answers: Arc<std::sync::Mutex<AnswerLog>>,
    /// Conversations a user moved to another folder during this process's
    /// life (root and the delegation children that moved with it).
    ///
    /// Membership only. The fences that consult it — prompt admission in
    /// `send_prompt_linked_full` and live-connection discovery — read the
    /// row's CURRENT folder from the database and compare it with the
    /// connection's launch directory, so a second move, or a move into a
    /// worktree that is later removed and re-parented, is judged by where the
    /// row is now, never by where some earlier move put it. Conversations that
    /// were never moved are not in here, so nothing about them changes: a
    /// to-do task's retry still resumes its session wherever the task put it.
    /// Bounded by the number of conversations moved in one process lifetime.
    relocated: Arc<std::sync::Mutex<std::collections::HashSet<i32>>>,
    /// Per-conversation selection persistence: the serialized persister and
    /// the one-writer-per-row authority map (see `acp::selection`).
    pub(crate) selection: Arc<crate::acp::selection::SelectionPersister>,
}

/// How many settled questions and plan approvals the manager remembers.
const ANSWER_LOG_CAP: usize = 512;

/// The settled requests, oldest first, and their resolutions by id.
#[derive(Default)]
struct AnswerLog {
    order: std::collections::VecDeque<String>,
    by_id: HashMap<String, crate::acp::types::AnswerResolution>,
}

impl AnswerLog {
    fn record(&mut self, id: &str, resolution: crate::acp::types::AnswerResolution) {
        if self.by_id.insert(id.to_string(), resolution).is_none() {
            self.order.push_back(id.to_string());
        }
        while self.order.len() > ANSWER_LOG_CAP {
            if let Some(old) = self.order.pop_front() {
                self.by_id.remove(&old);
            }
        }
    }
}

/// A parked `ask_user_question` awaiting its answer. The `sender` resolves the
/// blocked listener round-trip; `questions` is retained so `answer_question` can
/// build the self-describing outcome without a `SessionState` read (race-free).
/// A test-only stop between a question's registration and its publication,
/// per connection, so a test can line up the interleaving that
/// `ConnectionManager::question_registration` rules out.
#[cfg(test)]
pub(crate) mod question_registration_test_gate {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, OnceLock};
    use tokio::sync::Notify;

    struct Gate {
        reached: Arc<Notify>,
        resume: Arc<Notify>,
    }

    fn gates() -> &'static Mutex<HashMap<String, Gate>> {
        static GATES: OnceLock<Mutex<HashMap<String, Gate>>> = OnceLock::new();
        GATES.get_or_init(Default::default)
    }

    /// Stop the next registration on `conn` before it publishes. Returns
    /// (reached, resume): wait on the first, notify the second to let it go.
    pub(crate) fn install(conn: &str) -> (Arc<Notify>, Arc<Notify>) {
        let reached = Arc::new(Notify::new());
        let resume = Arc::new(Notify::new());
        gates().lock().unwrap().insert(
            conn.to_string(),
            Gate {
                reached: reached.clone(),
                resume: resume.clone(),
            },
        );
        (reached, resume)
    }

    pub(crate) async fn pause(conn: &str) {
        let gate = gates().lock().unwrap().remove(conn);
        if let Some(gate) = gate {
            gate.reached.notify_one();
            gate.resume.notified().await;
        }
    }
}

struct PendingQuestionEntry {
    parent_connection_id: String,
    questions: Vec<QuestionSpec>,
    sender: tokio::sync::oneshot::Sender<QuestionOutcome>,
    /// Withdrawn when the connection asks another question (see
    /// `SessionQuestionAccess::register_yielding_question`).
    yields_to_newer: bool,
}

/// A parked Grok `exit_plan_mode` approval awaiting the user's decision. The
/// `sender` resolves the blocked ext-request round-trip in the connection's
/// handler. `parent_connection_id` routes the resolved event + answer.
struct PendingPlanApprovalEntry {
    parent_connection_id: String,
    sender: tokio::sync::oneshot::Sender<PlanApprovalAnswer>,
}

/// Why ending a connection right now would kill work the user started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionBusy {
    /// A turn is in flight.
    Turn,
    /// The agent is waiting on a permission answer.
    PendingPermission,
    /// Launched-but-unresolved background work (async sub-agent, background
    /// shell) — it runs inside the agent CLI and dies with it.
    BackgroundWork,
    /// Claude Code's Remote Control: the session was handed to claude.ai/code
    /// or a phone.
    RemoteControl,
    /// A codeg delegation whose child is still running; ending the parent
    /// cancels it.
    DelegatedChild,
    /// A goal loop is open and driving work the agent starts on its own.
    Goal,
    /// A side question (`/btw`, or another session asking) is waiting for its
    /// answer: ending the agent now loses an answer the model may already have
    /// been paid for.
    SideQuestion,
}

/// The work a connection is carrying that its teardown would kill — the
/// conditions the idle sweep honours on a `Connected` connection, shared with
/// "move conversation", which must not pull a working agent out of its folder
/// either. `child_live` answers whether a delegated child connection is still
/// in the connection map: an entry whose terminal frame never arrived must not
/// pin the parent forever.
fn teardown_blocker(
    state: &crate::acp::session_state::SessionState,
    now: chrono::DateTime<chrono::Utc>,
    child_live: impl Fn(&str) -> bool,
) -> Option<ConnectionBusy> {
    if state.pending_permission.is_some() {
        return Some(ConnectionBusy::PendingPermission);
    }
    if state.has_active_background_work(now) || state.has_scheduled_work(now) {
        return Some(ConnectionBusy::BackgroundWork);
    }
    // A side question runs beside the turn, never as one, so `Prompting`
    // does not show it. A connection opened only to answer side questions
    // (`acp::side_question`) is never anything but `Connected`, and the sweep
    // once ended one 4.5 s into an answer the model had already given.
    if state.side_questions_in_flight > 0 {
        return Some(ConnectionBusy::SideQuestion);
    }
    // Claude Code's Remote Control runs in the agent CLI: the user handed the
    // session to claude.ai/code or a phone, and disconnecting would end it
    // there. It stays until they turn it off or close the connection
    // themselves. Not Remote Control that started with the session on its
    // own (`RemoteControlInfo::at_startup`): nobody handed that one over, and
    // with the setting on every Claude session would stay up for good.
    if state
        .remote_control
        .as_ref()
        .is_some_and(|remote_control| !remote_control.at_startup)
    {
        return Some(ConnectionBusy::RemoteControl);
    }
    // A codeg delegation still running. It outlives the turn that started it,
    // so its parent is idle by design while the child works, and ending the
    // parent cancels every child it has in flight (`cancel_by_parent`). Every
    // delegation is counted, not just the ones bound to a card
    // (`active_delegations`).
    if state
        .delegated_children
        .iter()
        .any(|child| child_live(child))
    {
        return Some(ConnectionBusy::DelegatedChild);
    }
    None
}

/// A side question waiting for its answer on one connection, counted in
/// [`SessionState::side_questions_in_flight`](crate::acp::session_state::SessionState::side_questions_in_flight)
/// for as long as this lives. Starting and ending both count as activity, so
/// the idle allowance runs from the answer, not from the last turn.
struct SideQuestionInFlight {
    state: Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
}

impl SideQuestionInFlight {
    async fn start(
        state: Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
    ) -> Self {
        {
            let mut s = state.write().await;
            s.side_questions_in_flight += 1;
            s.last_activity_at = chrono::Utc::now();
        }
        Self { state }
    }
}

impl Drop for SideQuestionInFlight {
    fn drop(&mut self) {
        fn end(s: &mut crate::acp::session_state::SessionState) {
            s.side_questions_in_flight = s.side_questions_in_flight.saturating_sub(1);
            s.last_activity_at = chrono::Utc::now();
        }
        // Usually free at once. When a writer holds it, a task finishes the
        // count: a drop cannot wait, and a count left up would keep the
        // connection from ever being swept.
        if let Ok(mut s) = self.state.try_write() {
            end(&mut s);
            return;
        }
        let state = Arc::clone(&self.state);
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { end(&mut *state.write().await) });
        }
    }
}

/// Whether a connection launched in `launch` is running in `current` (a folder
/// path from the database). Compared as the parsers compare paths first, then
/// — only if that says no — with both sides canonicalized, so a symlinked or
/// differently-spelled path to the same directory still matches. A connection
/// with no launch directory never matches.
pub(crate) fn launch_dir_matches(launch: Option<&std::path::Path>, current: &str) -> bool {
    let Some(launch) = launch else {
        return false;
    };
    if crate::parsers::path_eq_for_matching(&launch.to_string_lossy(), current) {
        return true;
    }
    match (
        std::fs::canonicalize(launch),
        std::fs::canonicalize(current),
    ) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// A conversation "move to project" is about to relocate: what identifies the
/// connections working on it.
#[derive(Debug, Clone)]
pub struct RelocatingConversation {
    pub id: i32,
    pub agent_type: AgentType,
    pub external_id: Option<String>,
}

/// The prompt locks of every connection working on a set of conversations,
/// held — in connection-id order — while they are checked for work in flight,
/// the rows are moved, and the idle connections are ended. No prompt can be
/// admitted on any of them meanwhile. Dropping it releases the locks.
pub struct ConversationConnectionsLock {
    connection_ids: Vec<String>,
    _guards: Vec<tokio::sync::OwnedMutexGuard<()>>,
}

impl ConversationConnectionsLock {
    pub fn connection_ids(&self) -> &[String] {
        &self.connection_ids
    }
}

/// What [`ConnectionManager::spawn_agent_with_outcome`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnOutcome {
    pub connection_id: String,
    /// The connection already existed and was handed back by the dedup.
    pub reused: bool,
}

impl Default for ConnectionManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ConnectionManager {
    pub fn new() -> Self {
        Self {
            connections: Arc::new(Mutex::new(HashMap::new())),
            external_restore_lock: Arc::new(tokio::sync::RwLock::new(())),
            draining: Arc::new(Mutex::new(Vec::new())),
            spawn_locks: Arc::new(Mutex::new(HashMap::new())),
            spawn_handshake_timeout: spawn_handshake_timeout_from_env(),
            terminal_shell_config: TerminalShellRuntimeConfig::new(),
            delegation_injection: Arc::new(std::sync::OnceLock::new()),
            chat_channel: Arc::new(std::sync::OnceLock::new()),
            probe_locks: Arc::new(Mutex::new(HashMap::new())),
            pending_questions: Arc::new(Mutex::new(HashMap::new())),
            question_registration: Arc::new(Mutex::new(())),
            pending_plan_approvals: Arc::new(Mutex::new(HashMap::new())),
            message_receipts: Arc::new(crate::acp::message_receipts::MessageReceipts::new()),
            outside_writers: OutsideWriterLookup::system(),
            answers: Arc::new(std::sync::Mutex::new(AnswerLog::default())),
            relocated: Arc::new(std::sync::Mutex::new(Default::default())),
            selection: Arc::new(crate::acp::selection::SelectionPersister::default()),
        }
    }

    /// Returns a shallow clone sharing the same underlying connection map.
    pub fn clone_ref(&self) -> Self {
        Self {
            connections: self.connections.clone(),
            external_restore_lock: self.external_restore_lock.clone(),
            draining: self.draining.clone(),
            spawn_locks: self.spawn_locks.clone(),
            spawn_handshake_timeout: self.spawn_handshake_timeout,
            terminal_shell_config: self.terminal_shell_config.clone(),
            delegation_injection: self.delegation_injection.clone(),
            chat_channel: self.chat_channel.clone(),
            probe_locks: self.probe_locks.clone(),
            pending_questions: self.pending_questions.clone(),
            question_registration: self.question_registration.clone(),
            pending_plan_approvals: self.pending_plan_approvals.clone(),
            message_receipts: self.message_receipts.clone(),
            outside_writers: self.outside_writers.clone(),
            answers: self.answers.clone(),
            relocated: self.relocated.clone(),
            selection: self.selection.clone(),
        }
    }

    /// Look for outside processes in a test's registry and process table
    /// instead of the machine's.
    #[cfg(any(test, feature = "test-utils"))]
    pub fn with_outside_writer_lookup(mut self, lookup: OutsideWriterLookup) -> Self {
        self.outside_writers = lookup;
        self
    }

    /// Set the delegation injection context exactly once during bootstrap.
    /// Calling twice is a no-op — protects against accidental re-init in
    /// the unlikely event a second `build_delegation_stack` runs.
    pub fn install_delegation(&self, injection: crate::acp::connection::DelegationInjection) {
        let _ = self.delegation_injection.set(injection);
    }

    /// Install the chat-channel manager exactly once during bootstrap so
    /// live title writes can sync bound forum topics. Calling twice is a
    /// no-op. Tests leave this unset and skip the remote sync.
    pub fn install_chat_channel(
        &self,
        manager: crate::chat_channel::manager::ChatChannelManager,
    ) {
        let _ = self.chat_channel.set(manager);
    }

    pub(crate) fn chat_channel(
        &self,
    ) -> Option<crate::chat_channel::manager::ChatChannelManager> {
        self.chat_channel.get().map(|c| c.clone_ref())
    }

    fn delegation_snapshot(&self) -> Option<crate::acp::connection::DelegationInjection> {
        self.delegation_injection.get().cloned()
    }

    /// [`Self::cancel`] for an explicit stop of the work a connection does:
    /// stops its turn AND every delegated child it runs, the connection itself
    /// staying up. A plain turn cancel leaves the children running (they are
    /// background work — see `DelegationBroker::detach_parent_turn`); a
    /// disconnect cascades by itself.
    ///
    /// Queues [`ConnectionCommand::StopWork`], whose handler in the connection
    /// loop cascades when it runs — reaching a child the stopped turn started
    /// while the stop waited in the queue — and cancels the children running
    /// now right away as well (a loop held up on the agent may not read the
    /// stop for a while).
    ///
    /// The right-away sweep goes BEFORE the stop is queued: once queued, the
    /// loop can handle it, finish the turn and take the next prompt while
    /// `send_cancel` still awaits the row update — a sweep after it, keyed by
    /// the connection alone, would then stop that next turn's children.
    pub async fn cancel_with_delegated_children(
        &self,
        db: &DatabaseConnection,
        conn_id: &str,
    ) -> Result<(), AcpError> {
        if let Some(injection) = self.delegation_injection.get() {
            injection.broker.cancel_children_of_parent(conn_id).await;
        }
        self.send_cancel(db, conn_id, ConnectionCommand::StopWork)
            .await
    }

    /// Returns the shared terminal-shell setting consumed by ACP terminal
    /// runtimes. Keeping the handle shared makes saves apply immediately to
    /// connections that are already running.
    pub fn terminal_shell_config(&self) -> TerminalShellRuntimeConfig {
        self.terminal_shell_config.clone()
    }

    /// Test-only constructor that overrides the spawn-handshake timeout.
    /// Production code should use `new()`.
    #[cfg(test)]
    fn with_spawn_handshake_timeout(timeout: Duration) -> Self {
        Self {
            connections: Arc::new(Mutex::new(HashMap::new())),
            external_restore_lock: Arc::new(tokio::sync::RwLock::new(())),
            draining: Arc::new(Mutex::new(Vec::new())),
            spawn_locks: Arc::new(Mutex::new(HashMap::new())),
            spawn_handshake_timeout: timeout,
            terminal_shell_config: TerminalShellRuntimeConfig::new(),
            delegation_injection: Arc::new(std::sync::OnceLock::new()),
            chat_channel: Arc::new(std::sync::OnceLock::new()),
            probe_locks: Arc::new(Mutex::new(HashMap::new())),
            pending_questions: Arc::new(Mutex::new(HashMap::new())),
            question_registration: Arc::new(Mutex::new(())),
            pending_plan_approvals: Arc::new(Mutex::new(HashMap::new())),
            message_receipts: Arc::new(crate::acp::message_receipts::MessageReceipts::new()),
            outside_writers: OutsideWriterLookup::system(),
            answers: Arc::new(std::sync::Mutex::new(AnswerLog::default())),
            relocated: Arc::new(std::sync::Mutex::new(Default::default())),
            selection: Arc::new(crate::acp::selection::SelectionPersister::default()),
        }
    }

    /// Insert a synthetic `AgentConnection` for tests that need to exercise
    /// downstream code (attach, event broadcast, conversation linking)
    /// without spawning a real agent process. The returned connection is
    /// marked `Connected` and has a dropped `cmd_tx` receiver, so any
    /// attempt to send a prompt resolves to `ProcessExited` — fine for
    /// tests asserting on event-bus or session-state behavior.
    ///
    /// Gated behind `cfg(test)` (in-crate unit tests) and the `test-utils`
    /// feature (integration tests in `tests/*.rs`); the item is physically
    /// uncompiled in release builds so no production caller can reach it.
    #[cfg(any(test, feature = "test-utils"))]
    pub async fn insert_test_connection(
        &self,
        id: &str,
        agent_type: AgentType,
        working_dir: Option<PathBuf>,
        emitter: EventEmitter,
    ) {
        use crate::acp::session_state::SessionState;
        let (tx, _rx) = tokio::sync::mpsc::channel(1);
        let mut state = SessionState::new(
            id.to_string(),
            agent_type,
            working_dir,
            "test-window".to_string(),
            None,
        );
        state.status = ConnectionStatus::Connected;
        // A synthetic connection stands for one whose session is open, and says
        // so to whoever waits for that too: a caller resuming onto it would
        // otherwise sit out the whole handshake timeout.
        state.set_attach_phase(AttachPhase::Ready);
        let conn = AgentConnection {
            id: id.to_string(),
            agent_type,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(tokio::sync::RwLock::new(state)),
            emitter,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
            attach_lifeline: crate::acp::connection::AttachLifeline::detached(),
        };
        let mut map = self.connections.lock().await;
        map.insert(id.to_string(), conn);
    }

    /// As [`insert_test_connection`], but keeps the command receiver ALIVE and
    /// returns it, so `send_prompt` can reach the concurrency gate (a dropped
    /// receiver fails `reserve()` with `ProcessExited` BEFORE the gate check,
    /// making the `TurnInProgress` branch untestable). Hold the returned
    /// receiver for the test's duration; drop it to simulate the process dying.
    ///
    /// Gated identically to [`insert_test_connection`] so it never compiles into
    /// a release build.
    #[cfg(any(test, feature = "test-utils"))]
    pub async fn insert_test_connection_live(
        &self,
        id: &str,
        agent_type: AgentType,
        working_dir: Option<PathBuf>,
        emitter: EventEmitter,
    ) -> tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand> {
        use crate::acp::session_state::SessionState;
        let (tx, rx) = tokio::sync::mpsc::channel(4);
        let mut state = SessionState::new(
            id.to_string(),
            agent_type,
            working_dir,
            "test-window".to_string(),
            None,
        );
        state.status = ConnectionStatus::Connected;
        // A synthetic connection stands for one whose session is open, and says
        // so to whoever waits for that too: a caller resuming onto it would
        // otherwise sit out the whole handshake timeout.
        state.set_attach_phase(AttachPhase::Ready);
        let conn = AgentConnection {
            id: id.to_string(),
            agent_type,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(tokio::sync::RwLock::new(state)),
            emitter,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
            attach_lifeline: crate::acp::connection::AttachLifeline::detached(),
        };
        self.connections.lock().await.insert(id.to_string(), conn);
        rx
    }

    /// Spawn (or share) a connection. When `session_id` is set, the call
    /// returns once that session accepts prompts — or failed, or
    /// `spawn_handshake_timeout` passed — so an in-process caller can act on
    /// it straight away. UI clients use [`Self::spawn_agent_detached`].
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_agent(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<String, AcpError> {
        self.spawn_agent_with_outcome(
            agent_type,
            working_dir,
            session_id,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
        )
        .await
        .map(|outcome| outcome.connection_id)
    }

    /// [`Self::spawn_agent`], also saying whether the connection was REUSED:
    /// for a resumed session (`session_id` given), the dedup below hands back a
    /// live connection that already represents it — one a user may be driving
    /// in an open tab — instead of spawning. The answer is the dedup's own,
    /// decided under its lock, so it cannot be fooled by a connection that
    /// appears between a caller's look-up and this call.
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_agent_with_outcome(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<SpawnOutcome, AcpError> {
        self.spawn_agent_with(
            agent_type,
            working_dir,
            session_id,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
            AttachWait::UntilReady,
            false,
            OutsideWriterPolicy::Refuse,
            crate::acp::connection::SpawnSeed::default(),
        )
        .await
    }

    /// As [`Self::spawn_agent`], but returns as soon as the connection exists.
    /// The session keeps opening in the background; the caller follows it
    /// through `AttachProgress` events and the snapshot's `attach_phase`.
    ///
    /// This is what the UI's connect uses. A resume can take anywhere from a
    /// second to minutes (Claude Code runs the user's SessionStart hooks
    /// first), and holding the request open for that long is how a remote
    /// client's 30 s HTTP timeout turned a slow-but-healthy attach into a
    /// "connection failed" — and, by dropping the request mid-wait, let the
    /// next client start a duplicate agent for the same session.
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_agent_detached(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<String, AcpError> {
        self.spawn_agent_detached_with_policy(
            agent_type,
            working_dir,
            session_id,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
            OutsideWriterPolicy::Refuse,
        )
        .await
    }

    /// As [`Self::spawn_agent_detached`], saying whether the session may be
    /// resumed while a process codeg did not start runs it: only a user who
    /// was told so, and chose to connect anyway, gets
    /// [`OutsideWriterPolicy::Allow`].
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_agent_detached_with_policy(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        outside_writer: OutsideWriterPolicy,
    ) -> Result<String, AcpError> {
        self.spawn_agent_with(
            agent_type,
            working_dir,
            session_id,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
            AttachWait::No,
            false,
            outside_writer,
            crate::acp::connection::SpawnSeed::default(),
        )
        .await
        .map(|outcome| outcome.connection_id)
    }

    /// A fresh connection for the root of a `codeg-cli` run, marked as the
    /// run's from the moment it exists — before its agent starts, so the
    /// codeg-mcp it is given knows the run ([`crate::cli_run::RootSeed`]).
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_cli_root(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        seed: crate::cli_run::RootSeed,
    ) -> Result<String, AcpError> {
        self.spawn_agent_with(
            agent_type,
            working_dir,
            None,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
            AttachWait::UntilReady,
            false,
            OutsideWriterPolicy::Refuse,
            crate::acp::connection::SpawnSeed {
                cli_root: Some(seed),
                ..Default::default()
            },
        )
        .await
        .map(|outcome| outcome.connection_id)
    }

    /// A connection for the personal agent: marked as its own before its agent
    /// starts, so the codeg-mcp it is given carries the personal-agent tools and
    /// none of the delegation or board-authoring ones. `session_id` resumes the
    /// segment's session; `reused` is reported like [`Self::spawn_agent_with_outcome`].
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn_personal_agent(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<SpawnOutcome, AcpError> {
        self.spawn_agent_with(
            agent_type,
            working_dir,
            session_id,
            runtime_env,
            owner_window_label,
            emitter,
            preferred_mode_id,
            preferred_config_values,
            AttachWait::UntilReady,
            false,
            OutsideWriterPolicy::Refuse,
            crate::acp::connection::SpawnSeed {
                personal_agent: true,
                ..Default::default()
            },
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_agent_with(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        mut runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        wait: AttachWait,
        speculative: bool,
        outside_writer: OutsideWriterPolicy,
        seed: crate::acp::connection::SpawnSeed,
    ) -> Result<SpawnOutcome, AcpError> {
        // Held until the new connection is in the map. A restore writing back
        // to the agents' own directories takes the write side, so it can never
        // see an empty connection list and then have one appear underneath
        // it. Not re-entrant: nothing reachable from here calls `spawn_agent`
        // again.
        let restore_guard = self.external_restore_lock.read().await;

        // Connection dedup: when resuming an agent session (session_id is
        // Some), look for a live AgentConnection that already represents
        // the same external session in the same working_dir for the same
        // agent_type and is not torn down — including one that is still
        // opening it. If found, share it instead of spawning a fresh process:
        // this is what makes a second window, a remote client or a browser
        // refresh join the existing attach rather than race it.
        let working_dir_path = working_dir.as_ref().map(PathBuf::from);

        // Acquire a per-(agent, working_dir, session_id) async mutex so two
        // concurrent connects for the same logical session can't both miss
        // dedup. It covers only lookup → spawn: the new connection enters the
        // map carrying the session id it is reopening, so from that moment
        // every later connect finds and shares it, and nobody has to wait for
        // the agent's handshake under the lock. (It used to be held until the
        // session was confirmed, bounded by a 60 s timeout — a slow resume then
        // released the lock with the session still unconfirmed, and the next
        // caller spawned a duplicate agent for it.) Skipped entirely when
        // `session_id` is None (fresh sessions can't dedup — by design — since
        // the agent assigns the id).
        let session_id_for_log = session_id.clone();
        let dedup_lock = if let Some(sid) = session_id.as_deref() {
            let key = SpawnDedupKey {
                agent_type,
                working_dir: working_dir_path.clone(),
                session_id: sid.to_string(),
            };
            let mu = {
                let mut locks = self.spawn_locks.lock().await;
                locks
                    .entry(key)
                    .or_insert_with(|| Arc::new(Mutex::new(())))
                    .clone()
            };
            Some(mu.lock_owned().await)
        } else {
            None
        };

        let (connection_id, reused) = if let Some(existing) = self
            .find_connection_for_reuse(agent_type, working_dir_path.as_ref(), session_id.as_deref())
            .await
        {
            // A copy nobody has claimed (a released warm session, a
            // pre-open) sat idle while another process may have taken the
            // session over: handed out, its next prompt would append from a
            // context that misses that process's turns. Not handed out while
            // that process runs; the idle copy goes, and the session is
            // resumed afresh once the other process is done.
            if outside_writer == OutsideWriterPolicy::Refuse {
                if let Some(sid) = session_id.as_deref() {
                    self.refuse_unclaimed_copy_of_outside_session(
                        agent_type,
                        sid,
                        &existing,
                        &runtime_env,
                    )
                    .await?;
                }
            }
            let phase = self.attach_phase_of(&existing).await;
            tracing::info!(
                "[ACP] reusing connection id={} for session_id={} owner_window={} attach_phase={}",
                existing,
                session_id.as_deref().unwrap_or(""),
                owner_window_label,
                phase.map(AttachPhase::as_str).unwrap_or("gone"),
            );
            (existing, true)
        } else {
            // Never a second writer next to a process codeg did not start
            // (see `acp::outside_writer`). Checked before anything else
            // happens, so a refusal leaves every connection as it was.
            if let Some(sid) = session_id.as_deref() {
                self.outside_writer_gate(agent_type, sid, &runtime_env, outside_writer)
                    .await?;
            }
            let connection_id = uuid::Uuid::new_v4().to_string();
            tracing::info!(
                "[ACP] spawning connection id={} owner_window={} agent={:?} session_id={}{}",
                connection_id,
                owner_window_label,
                agent_type,
                session_id.as_deref().unwrap_or("<new>"),
                if speculative { " (speculative)" } else { "" }
            );
            // Every connection's processes know which connection they belong
            // to, whoever started it (UI, automation, delegation, CLI), so a
            // nested `codeg-cli` call can be traced back to it. Kept out of
            // the config fingerprint (`is_volatile_fingerprint_key`).
            runtime_env.insert(
                crate::cli_run::CLI_CALLER_ENV.to_string(),
                connection_id.clone(),
            );
            runtime_env.insert(
                crate::acp::escaped_process_watch::OWNER_PID_ENV.to_string(),
                std::process::id().to_string(),
            );

            // One live process per agent session. Reuse above only matches a
            // connection in the same working directory, so one somewhere else
            // can still hold this session: close it — and wait until its
            // process is gone — before a second one resumes it. A pre-open
            // never closes anything (`preconnect` does not start one next to a
            // live holder; should one race in, the lifecycle check closes the
            // pre-open, not the connection in use).
            if let Some(sid) = session_id.as_deref().filter(|_| !speculative) {
                self.close_other_holders(
                    agent_type,
                    Some(sid),
                    None,
                    None,
                    "another connection is about to resume it",
                )
                .await;
            }

            // `spawn_agent_connection` inserts the entry into
            // `self.connections` (stamped with the session id it is reopening)
            // and registers a cleanup hook. Any spawn failure short-circuits
            // here, before the lock is released.
            spawn_agent_connection(
                connection_id.clone(),
                agent_type,
                working_dir,
                session_id,
                runtime_env,
                owner_window_label,
                emitter,
                self.connections.clone(),
                preferred_mode_id,
                preferred_config_values,
                self.delegation_snapshot(),
                self.terminal_shell_config.clone(),
                None,
                speculative,
                seed,
                Some(self.selection.clone()),
            )
            .await?;
            (connection_id, false)
        };
        drop(dedup_lock);
        drop(restore_guard);

        if wait == AttachWait::UntilReady && session_id_for_log.is_some() {
            let timeout = self.spawn_handshake_timeout;
            let (outcome, elapsed) = match self.subscribe_attach(&connection_id).await {
                Some(rx) => wait_for_attach(rx, timeout).await,
                None => (HandshakeWaitOutcome::Aborted, Duration::ZERO),
            };
            tracing::info!(
                "[ACP] attach_wait connection_id={} session_id={} outcome={} \
                 elapsed_ms={} timeout_ms={}",
                connection_id,
                session_id_for_log.as_deref().unwrap_or(""),
                outcome.as_str(),
                elapsed.as_millis(),
                timeout.as_millis(),
            );
        }

        Ok(SpawnOutcome {
            connection_id,
            reused,
        })
    }

    /// Every live connection that belongs to the CLI run `run_id`: its root and
    /// the delegation children that inherited its tag.
    pub async fn connections_of_cli_run(
        &self,
        run_id: &str,
    ) -> Vec<(String, Arc<tokio::sync::RwLock<crate::acp::SessionState>>)> {
        let all: Vec<_> = {
            let conns = self.connections.lock().await;
            conns
                .iter()
                .map(|(id, conn)| (id.clone(), conn.state.clone()))
                .collect()
        };
        let mut tagged = Vec::new();
        for (id, state) in all {
            let belongs = state
                .read()
                .await
                .cli_run
                .as_ref()
                .is_some_and(|tag| tag.run_id == run_id);
            if belongs {
                tagged.push((id, state));
            }
        }
        tagged
    }

    /// Carry a CLI run's tag from `parent` to `child`, a connection the
    /// delegation spawner has just created for it — before the child's first
    /// prompt, so it is in place before the child can ask for anything. A
    /// no-op when the parent belongs to no run. Never call it for a REUSED
    /// connection: that one belongs to whoever already drives it.
    async fn inherit_cli_run_tag(&self, parent_connection_id: &str, child_connection_id: &str) {
        let (parent, child) = {
            let conns = self.connections.lock().await;
            (
                conns.get(parent_connection_id).map(|c| c.state.clone()),
                conns.get(child_connection_id).map(|c| c.state.clone()),
            )
        };
        let (Some(parent), Some(child)) = (parent, child) else {
            return;
        };
        let tag = parent.read().await.cli_run.clone();
        if let Some(tag) = tag {
            child.write().await.cli_run = Some(tag);
        }
    }

    /// Wait until `conn_id` has finished opening its session: `Some(Ready)` or
    /// `Some(Failed)`, the phase it is still in once `timeout` passes, or
    /// `None` when the connection is gone. For in-process callers that spawned
    /// detached and follow the attach themselves (the automatic resume).
    pub(crate) async fn wait_until_attached(
        &self,
        conn_id: &str,
        timeout: Duration,
    ) -> Option<AttachPhase> {
        let mut rx = self.subscribe_attach(conn_id).await?;
        let outcome = tokio::time::timeout(timeout, rx.wait_for(|p| !p.is_attaching()))
            .await
            .map(|settled| settled.map(|phase| *phase));
        match outcome {
            Ok(Ok(phase)) => Some(phase),
            Ok(Err(_)) => None,
            Err(_) => Some(*rx.borrow()),
        }
    }

    /// The attach phase of a live connection, `None` if it is gone.
    async fn attach_phase_of(&self, conn_id: &str) -> Option<AttachPhase> {
        let state = {
            let connections = self.connections.lock().await;
            connections.get(conn_id)?.state.clone()
        };
        let phase = state.read().await.attach_phase;
        Some(phase)
    }

    /// Subscribe to a live connection's attach phase, `None` if it is gone.
    async fn subscribe_attach(
        &self,
        conn_id: &str,
    ) -> Option<tokio::sync::watch::Receiver<AttachPhase>> {
        let state = {
            let connections = self.connections.lock().await;
            connections.get(conn_id)?.state.clone()
        };
        let rx = state.read().await.subscribe_attach();
        Some(rx)
    }

    /// Bump `last_activity_at` for a live connection so the idle sweep
    /// won't reap it. Used by the frontend keepalive loop to protect
    /// connections backing currently-open conversation tabs (the
    /// frontend is the only side that knows which tabs the user has
    /// open). Silently no-ops if the connection is missing or already
    /// in a terminal state — touch must never resurrect a dead
    /// connection or contend with the spawn/disconnect paths.
    pub async fn touch(&self, conn_id: &str) -> bool {
        let state_arc = {
            let connections = self.connections.lock().await;
            match connections.get(conn_id) {
                Some(conn) => conn.state.clone(),
                None => return false,
            }
        };
        let mut state = state_arc.write().await;
        if matches!(
            state.status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        ) {
            return false;
        }
        state.last_activity_at = chrono::Utc::now();
        true
    }

    /// Record that a UI is showing this session now (it connected to it, or
    /// it is the active tab): ranks it for the warm set and counts as
    /// activity. `false` if the connection is gone or terminal.
    pub async fn mark_viewed(&self, conn_id: &str) -> bool {
        let Some(state_arc) = self.get_state(conn_id).await else {
            return false;
        };
        let mut state = state_arc.write().await;
        if matches!(
            state.status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        ) {
            return false;
        }
        let now = chrono::Utc::now();
        state.last_viewed_at = Some(now);
        state.last_activity_at = now;
        true
    }

    /// Record an explicit client interaction (prompt, steering note, approval
    /// answer, WS attach, mode/config switch, or active focus from a phone or
    /// other client). Holds the connection warm for
    /// [`WarmPolicy::client_warm_timeout`] (30 min by default) regardless of
    /// warm-slot count, so phone-driven or multi-client sessions do not suffer
    /// a cold resume between turns.
    pub async fn note_client_interaction(&self, conn_id: &str) {
        let Some(state_arc) = self.get_state(conn_id).await else {
            return;
        };
        let mut state = state_arc.write().await;
        if matches!(
            state.status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        ) {
            return;
        }
        let now = chrono::Utc::now();
        state.last_client_interaction_at = Some(now);
        state.last_activity_at = now;
    }

    /// Same as [`Self::note_client_interaction`], addressed by conversation id.
    pub async fn note_client_interaction_by_conversation(&self, conversation_id: i32) {
        if let Some(conn_id) = self.find_connection_by_conversation_id(conversation_id).await {
            self.note_client_interaction(&conn_id).await;
        }
    }

    /// A UI connect landed on `conn_id` (spawned or shared through the dedup):
    /// it is that client's connection now. Takes over a parked or speculative
    /// connection — viewer discovery stops skipping it — and marks it viewed.
    pub async fn claim_for_view(&self, conn_id: &str) {
        let Some(state_arc) = self.get_state(conn_id).await else {
            return;
        };
        let mut state = state_arc.write().await;
        if matches!(
            state.status,
            ConnectionStatus::Disconnected | ConnectionStatus::Error
        ) {
            return;
        }
        let now = chrono::Utc::now();
        if state.parked || state.speculative {
            let session = state
                .external_id
                .clone()
                .or_else(|| state.requested_session_id.clone())
                .unwrap_or_else(|| "<new>".to_string());
            let idle_secs = now
                .signed_duration_since(state.last_activity_at)
                .num_seconds()
                .max(0);
            let progress = if state.attach_phase.is_attaching() {
                format!("still opening, {} ms in", state.attach_elapsed_ms())
            } else {
                format!("idle {idle_secs} s")
            };
            tracing::info!(
                "[ACP][attach] conn={conn_id} session={session} reopened a {} connection \
                 (attach_phase={}, {progress})",
                if state.speculative { "pre-opened" } else { "warm" },
                state.attach_phase.as_str(),
            );
        }
        state.parked = false;
        state.speculative = false;
        state.last_viewed_at = Some(now);
        state.last_activity_at = now;
    }

    /// A client let go of `conn_id` because its surface went away (a tab
    /// closed, a preview replaced) — not because anyone asked to stop it.
    ///
    /// One of the few most recently viewed sessions (see
    /// [`WarmPolicy`](crate::acp::idle_sweep::WarmPolicy)) is kept alive and
    /// parked, so reopening it is instant; the idle sweep reclaims it after the
    /// warm allowance. Anything else is disconnected now, as before. A
    /// connection with a turn or background work in flight is never killed
    /// here: it is parked and left to the sweep.
    pub async fn release(&self, conn_id: &str) -> Result<ReleaseOutcome, AcpError> {
        self.release_with(conn_id, crate::acp::idle_sweep::WarmPolicy::current())
            .await
    }

    pub(crate) async fn release_with(
        &self,
        conn_id: &str,
        warm: crate::acp::idle_sweep::WarmPolicy,
    ) -> Result<ReleaseOutcome, AcpError> {
        let Some(state_arc) = self.get_state(conn_id).await else {
            return Ok(ReleaseOutcome::Gone);
        };
        let warm_ids = self.warm_set(warm).await;
        // Connections still in the map: a delegated child among them keeps
        // its parent busy (see `teardown_blocker`).
        let live: std::collections::HashSet<String> =
            self.connections.lock().await.keys().cloned().collect();
        let keep = {
            let mut state = state_arc.write().await;
            if matches!(
                state.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            ) {
                return Ok(ReleaseOutcome::Gone);
            }
            let now = chrono::Utc::now();
            // What upstream's passive release refuses for (a turn in flight,
            // a pending permission, background work, Remote Control handed
            // over, a running delegation) parks it instead of killing it.
            let busy = state.status == ConnectionStatus::Prompting
                || state.turn_in_flight
                || teardown_blocker(&state, now, |child| live.contains(child)).is_some();
            // Worth keeping only if it can be reopened: a private session keeps
            // no transcript, and a brand-new one that never took a prompt has
            // nothing for anyone to come back to.
            let reopenable = state.keeps_transcript
                && (state.requested_session_id.is_some() || state.turns_completed > 0);
            let keep = busy || (reopenable && warm_ids.contains(conn_id));
            if keep {
                state.parked = true;
                // The idle allowance runs from the moment nobody shows it.
                state.last_activity_at = now;
            }
            keep
        };
        if keep {
            tracing::info!(
                "[ACP] release connection={conn_id}: kept ({} warm slot(s), {} s idle allowance)",
                warm.slots,
                warm.idle_timeout.as_secs()
            );
            return Ok(ReleaseOutcome::KeptWarm);
        }
        tracing::info!("[ACP] release connection={conn_id}: not in the warm set; disconnecting");
        match self.disconnect(conn_id).await {
            Ok(()) => Ok(ReleaseOutcome::Disconnected),
            Err(AcpError::ConnectionNotFound(_)) => Ok(ReleaseOutcome::Gone),
            Err(e) => Err(e),
        }
    }

    /// Ids of the connections the warm policy currently covers: the
    /// `warm.slots` most recently viewed live connections.
    async fn warm_set(
        &self,
        warm: crate::acp::idle_sweep::WarmPolicy,
    ) -> std::collections::HashSet<String> {
        if !warm.is_enabled() {
            return std::collections::HashSet::new();
        }
        let views: Vec<(String, Option<chrono::DateTime<chrono::Utc>>)> = {
            let connections = self.connections.lock().await;
            let mut views = Vec::with_capacity(connections.len());
            for (id, conn) in connections.iter() {
                let state = conn.state.read().await;
                if matches!(
                    state.status,
                    ConnectionStatus::Disconnected | ConnectionStatus::Error
                ) {
                    continue;
                }
                views.push((id.clone(), state.last_viewed_at));
            }
            views
        };
        warm.warm_set(views.iter().map(|(id, at)| (id.as_str(), *at)))
    }

    /// Open `session_id` in the background because the user is about to look
    /// at it (hovering its row, selecting it). The connection starts parked,
    /// so the client that then opens the session takes it over through the
    /// ordinary connect dedup; if nobody does, it is an idle connection like
    /// any other and the idle sweep reclaims it.
    ///
    /// Bounded, and never in the way of a real open: at most
    /// [`max_speculative_connects`] unclaimed speculative connections exist at
    /// once (a newer intent replaces the oldest one already open; none starts
    /// while that many are still opening), and none starts (or ever queues)
    /// while every attach slot is busy.
    #[allow(clippy::too_many_arguments)]
    pub async fn preconnect(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: String,
        runtime_env: BTreeMap<String, String>,
        owner_window_label: String,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<PreconnectOutcome, AcpError> {
        let max_speculative = max_speculative_connects();
        if max_speculative == 0 {
            return Ok(PreconnectOutcome::Disabled);
        }
        if session_id.is_empty() {
            return Ok(PreconnectOutcome::Skipped);
        }
        let working_dir_path = working_dir.as_ref().map(PathBuf::from);
        if let Some(existing) = self
            .find_connection_for_reuse(agent_type, working_dir_path.as_ref(), Some(session_id.as_str()))
            .await
        {
            return Ok(PreconnectOutcome::AlreadyOpen {
                connection_id: existing,
            });
        }
        // One agent process per session: a pre-open never starts a second one
        // next to a live connection elsewhere (another working directory) —
        // and never closes that one either, which someone may be using.
        if let Some(holder) = self.live_holder_of_session(agent_type, &session_id).await {
            tracing::debug!(
                "[ACP] preconnect session={session_id} skipped: connection={holder} already runs it"
            );
            return Ok(PreconnectOutcome::Skipped);
        }
        // Nor next to a process codeg did not start: a hover must never be
        // what makes a second writer of a session.
        if let Some(writer) = self
            .outside_writer_of(agent_type, &session_id, &runtime_env)
            .await
        {
            tracing::debug!(
                "[ACP] preconnect session={session_id} skipped: process {} runs it outside codeg",
                writer.pid
            );
            return Ok(PreconnectOutcome::Skipped);
        }
        let (opening, open_unclaimed) = self.speculative_census().await;
        let Some(evict) = plan_speculative_open(opening, open_unclaimed, max_speculative) else {
            tracing::debug!(
                "[ACP] preconnect session={session_id} skipped: {opening} speculative open(s) in flight"
            );
            return Ok(PreconnectOutcome::Busy);
        };
        if !crate::acp::connection::attach_slot_available() {
            tracing::debug!("[ACP] preconnect session={session_id} skipped: attach slots busy");
            return Ok(PreconnectOutcome::Busy);
        }
        // The pointer has moved on: the newest intent is the better guess, and
        // an unclaimed pre-open is a whole agent process held for nobody.
        for id in evict {
            tracing::info!(
                "[ACP] preconnect session={session_id}: dropping unclaimed pre-opened connection={id}"
            );
            let _ = self.disconnect(&id).await;
        }
        let opened = self
            .spawn_agent_with(
                agent_type,
                working_dir,
                Some(session_id),
                runtime_env,
                owner_window_label,
                emitter,
                preferred_mode_id,
                preferred_config_values,
                AttachWait::No,
                true,
                OutsideWriterPolicy::Refuse,
                crate::acp::connection::SpawnSeed::default(),
            )
            .await;
        match opened {
            Ok(outcome) => Ok(PreconnectOutcome::Opening {
                connection_id: outcome.connection_id,
            }),
            // An outside process started meanwhile: nothing was opened.
            Err(AcpError::SessionRunningElsewhere { .. }) => Ok(PreconnectOutcome::Skipped),
            Err(e) => Err(e),
        }
    }

    /// Unclaimed speculative connections: how many are still opening their
    /// session, and the ids of those already open with when they started.
    async fn speculative_census(&self) -> (usize, Vec<(String, std::time::Instant)>) {
        let connections = self.connections.lock().await;
        let mut opening = 0;
        let mut open = Vec::new();
        for (id, conn) in connections.iter() {
            let state = conn.state.read().await;
            if !state.speculative
                || matches!(
                    state.status,
                    ConnectionStatus::Disconnected | ConnectionStatus::Error
                )
            {
                continue;
            }
            if state.attach_phase.is_attaching() {
                opening += 1;
            } else {
                open.push((id.clone(), state.attach_started_at));
            }
        }
        (opening, open)
    }

    /// Disconnect connections that have been idle longer than `idle_timeout`.
    /// "Idle" means: status is `Connected`, no `pending_permission`, no
    /// launched-but-unresolved background work (async sub-agent / background
    /// shell — disconnecting kills the agent CLI and the background work with
    /// it), no side question waiting for its answer, no Claude Remote Control (it runs in the same CLI), no codeg
    /// delegation whose child is still running (ending the parent cancels it),
    /// and no activity (no events, no commands) for at least
    /// `idle_timeout`. `Prompting` connections are always preserved (a turn is
    /// in flight). The few most recently viewed connections get the longer
    /// allowance of the process-wide
    /// [`WarmPolicy`](crate::acp::idle_sweep::WarmPolicy). Returns the number
    /// of connections that were disconnected.
    pub async fn sweep_idle(&self, idle_timeout: Duration) -> usize {
        self.sweep_idle_with(idle_timeout, crate::acp::idle_sweep::WarmPolicy::current())
            .await
    }

    pub(crate) async fn sweep_idle_with(
        &self,
        idle_timeout: Duration,
        warm: crate::acp::idle_sweep::WarmPolicy,
    ) -> usize {
        let now = chrono::Utc::now();
        let warm_ids = self.warm_set(warm).await;
        // Each victim with the inactivity deadline it was picked by (its own
        // allowance: warm connections get the longer one), rechecked when it is
        // released.
        let to_disconnect: Vec<(String, chrono::DateTime<chrono::Utc>)> = {
            let connections = self.connections.lock().await;
            let mut victims = Vec::new();
            for (id, conn) in connections.iter() {
                let Ok(state) = conn.state.try_read() else {
                    // Per-state writer holds the lock; a future tick will
                    // re-evaluate this entry. Don't block the connections
                    // mutex on it.
                    continue;
                };
                if state.status != ConnectionStatus::Connected {
                    continue;
                }
                // Still opening its session: not idle, busy. `Connected`
                // arrives with `initialize`, long before a slow resume
                // finishes, and sweeping it here killed attaches that were
                // making progress. A hung attach is bounded by the attach
                // ceiling in the connection driver instead, which says why.
                if state.attach_phase.is_attaching() {
                    continue;
                }
                // Likewise a question waiting for the user: it stays open
                // until they answer it, however long that takes.
                if state.pending_question.is_some() {
                    continue;
                }
                if teardown_blocker(&state, now, |child| connections.contains_key(child)).is_some()
                {
                    continue;
                }
                if warm.is_client_warm(state.last_client_interaction_at, now) {
                    continue;
                }
                let threshold = warm.threshold(idle_timeout, warm_ids.contains(id));
                let Ok(timeout) = chrono::Duration::from_std(threshold) else {
                    continue;
                };
                let elapsed = now.signed_duration_since(state.last_activity_at);
                if elapsed >= timeout {
                    victims.push((id.clone(), now - timeout));
                }
            }
            victims
        };
        let mut disconnected = 0;
        for (id, deadline) in to_disconnect {
            if matches!(self.release_idle(&id, deadline).await, Ok(true)) {
                tracing::info!("[ACP] idle sweep disconnected connection={}", id);
                disconnected += 1;
            }
        }
        disconnected
    }

    /// Snapshot of connection activity and protected child PIDs for the
    /// escaped detached-helper watchdog (`acp::escaped_process_watch`).
    pub async fn escaped_watch_snapshot(
        &self,
    ) -> crate::acp::escaped_process_watch::ConnectionWatchSnapshot {
        use crate::acp::escaped_process_watch::{ConnectionActivity, ConnectionWatchSnapshot};
        let now = chrono::Utc::now();
        let mut snap = ConnectionWatchSnapshot::default();
        {
            let connections = self.connections.lock().await;
            for (id, conn) in connections.iter() {
                let child_pid = conn.child_pid.load(std::sync::atomic::Ordering::SeqCst);
                if child_pid > 0 {
                    snap.protected_pids.insert(child_pid);
                }
                let activity = match conn.state.try_read() {
                    Ok(state) => {
                        let busy = state.status != ConnectionStatus::Connected
                            || state.turn_in_flight
                            || state.attach_phase.is_attaching()
                            || state.pending_question.is_some()
                            || state.pending_plan_approval.is_some()
                            || teardown_blocker(&state, now, |child| {
                                connections.contains_key(child)
                            })
                            .is_some();
                        if busy {
                            ConnectionActivity::Busy
                        } else {
                            ConnectionActivity::Idle {
                                last_turn_completed_at: state.last_turn_completed_at,
                            }
                        }
                    }
                    // Writer holds the lock: treat as busy on this tick.
                    Err(_) => ConnectionActivity::Busy,
                };
                snap.connections.insert(id.clone(), activity);
            }
            let mut draining = self.draining.lock().await;
            prune_reaped(&mut draining);
            for child in draining.iter() {
                let pid = child.pid.load(std::sync::atomic::Ordering::SeqCst);
                if pid > 0 {
                    snap.protected_pids.insert(pid);
                }
            }
        }
        snap
    }

    /// Compare each running connection's spawn-time config fingerprint against a
    /// freshly recomputed one (keyed by agent type in `fresh`) and notify those
    /// that drifted. Drives the conversation-side "restart to apply" banner after
    /// a settings save.
    ///
    /// Emit policy, per connection:
    /// - emit `SessionConfigStale { stale }` only when the current fingerprint
    ///   differs from the one we last observed for it — a no-op save (identical
    ///   values) stays silent, while a second real change re-emits so a dismissed
    ///   banner reappears.
    /// - `stale = (current != spawn)`, so reverting a setting back to its
    ///   launch-time value emits `stale = false` and clears the banner.
    ///
    /// Returns the count of running connections currently on stale config across
    /// the affected agents (for the settings-side "N sessions need restart"
    /// toast). Connections whose agent type isn't in `fresh` are left untouched.
    ///
    /// `emit_with_state` is deferred until AFTER the connections-map lock is
    /// released (we collect targets first) so the SessionState write lock is
    /// never taken while holding the map lock.
    pub async fn refresh_connection_staleness(
        &self,
        fresh: &HashMap<AgentType, String>,
        kind: ConfigStaleKind,
    ) -> usize {
        let mut targets = Vec::new();
        let mut stale_count = 0usize;
        {
            let mut connections = self.connections.lock().await;
            for conn in connections.values_mut() {
                let Some(current) = fresh.get(&conn.agent_type) else {
                    continue;
                };
                let stale = *current != conn.config_fingerprint;
                if stale {
                    stale_count += 1;
                }
                if *current != conn.last_observed_fingerprint {
                    conn.last_observed_fingerprint = current.clone();
                    targets.push((Arc::clone(&conn.state), conn.emitter.clone(), stale));
                }
            }
        }
        for (state, emitter, stale) in targets {
            emit_with_state(&state, &emitter, AcpEvent::SessionConfigStale { stale, kind }).await;
        }
        stale_count
    }

    /// Look up an existing live connection that we can reuse instead of
    /// spawning a new process. Reuse criteria, ALL must hold:
    /// - `session_id` is Some (we never dedup speculative / fresh connects)
    /// - the connection represents `session_id`: its `state.external_id`
    ///   equals it, or it was spawned to reopen it and is still opening it
    ///   (`SessionState::represents_session`) — so a client that connects
    ///   while another client's attach is in flight shares that attach
    /// - the connection's `agent_type` equals the requested one
    /// - the connection's `working_dir` equals the requested one (compared as
    ///   `Option<PathBuf>` so canonicalization is the caller's concern)
    /// - the connection's `state.status` is neither `Disconnected` nor `Error`
    ///
    /// Per-session state is acquired via `read().await` rather than `try_read`:
    /// the only writer is `emit_with_state`, whose critical section is
    /// microseconds (apply_event + seq++ + broadcast::send), so contention
    /// resolves quickly and the previous "skip on writer" behavior was just
    /// trading correctness (false-negative dedup → duplicate process spawn)
    /// for an imperceptible latency win. The connections-map mutex is held
    /// across the awaits — fine because no path takes `state.write()` while
    /// holding the connections mutex (no lock-cycle).
    pub(crate) async fn find_connection_for_reuse(
        &self,
        agent_type: AgentType,
        working_dir: Option<&PathBuf>,
        session_id: Option<&str>,
    ) -> Option<String> {
        // No session_id → caller is opening a fresh session; never dedup.
        let session_id = session_id?;
        let connections = self.connections.lock().await;
        for (id, conn) in connections.iter() {
            if conn.agent_type != agent_type {
                continue;
            }
            let state = conn.state.read().await;
            if !state.represents_session(session_id) {
                continue;
            }
            if state.working_dir.as_ref() != working_dir {
                continue;
            }
            if matches!(
                state.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            ) {
                continue;
            }
            return Some(id.clone());
        }
        None
    }

    /// Keep "one conversation, one live agent session, one agent process":
    /// close every OTHER live connection that runs agent session `session_id`
    /// (same agent type, any working directory) or is linked to
    /// `conversation_id`, and wait until each one's process tree is gone —
    /// ending it if it does not exit by itself. `keep` is the connection that
    /// stays (`None` when the caller is about to spawn one). Each one closed is
    /// logged as a duplicate, with both sides' ids. Returns the ids it closed.
    ///
    /// Inside one agent process the same rule is kept by `one_session`: a
    /// session a connection hands over is closed there.
    pub(crate) async fn close_other_holders(
        &self,
        agent_type: AgentType,
        session_id: Option<&str>,
        conversation_id: Option<i32>,
        keep: Option<&str>,
        reason: &str,
    ) -> Vec<String> {
        if session_id.is_none() && conversation_id.is_none() {
            return Vec::new();
        }
        struct Holder {
            id: String,
            session: Option<String>,
            conversation: Option<i32>,
            speculative: bool,
            pid: Arc<std::sync::atomic::AtomicU32>,
        }
        let (mut holders, keeper): (Vec<Holder>, Option<Holder>) = {
            let connections = self.connections.lock().await;
            let mut out = Vec::new();
            let mut keeper = None;
            for (id, conn) in connections.iter() {
                let state = conn.state.read().await;
                let holder = || Holder {
                    id: id.clone(),
                    session: state
                        .external_id
                        .clone()
                        .or_else(|| state.requested_session_id.clone()),
                    conversation: state.conversation_id,
                    speculative: state.speculative,
                    pid: Arc::clone(&conn.child_pid),
                };
                if Some(id.as_str()) == keep {
                    keeper = Some(holder());
                    continue;
                }
                if !matches!(
                    state.status,
                    ConnectionStatus::Connecting
                        | ConnectionStatus::Connected
                        | ConnectionStatus::Prompting
                ) {
                    continue;
                }
                let same_session = conn.agent_type == agent_type
                    && session_id.is_some_and(|sid| state.represents_session(sid));
                let same_conversation =
                    conversation_id.is_some() && state.conversation_id == conversation_id;
                if same_session || same_conversation {
                    out.push(holder());
                }
            }
            (out, keeper)
        };
        // Who stays, for the log: the caller's connection, or the one about to
        // be spawned for `session_id`.
        let mut stays = (
            keep.unwrap_or("the connection about to start").to_string(),
            session_id.map(str::to_string),
            conversation_id,
        );
        // A pre-open nobody has claimed yet never evicts a connection that is
        // in use: when it turns out to duplicate one, the pre-open goes.
        if let Some(keeper) = keeper.filter(|k| k.speculative) {
            if let Some(in_use) = holders.iter().find(|h| !h.speculative) {
                stays = (
                    in_use.id.clone(),
                    in_use.session.clone(),
                    in_use.conversation,
                );
                holders = vec![keeper];
            }
        }
        let show = |v: Option<&str>| v.unwrap_or("-").to_string();
        let mut closed = Vec::new();
        for holder in holders {
            tracing::warn!(
                "[ACP] duplicate session: connection {} (session {}, conversation {}) and {} \
                 (session {}, conversation {}) hold the same conversation; closing {} so one \
                 agent process runs it ({reason})",
                holder.id,
                show(holder.session.as_deref()),
                show(holder.conversation.map(|c| c.to_string()).as_deref()),
                stays.0,
                show(stays.1.as_deref()),
                show(stays.2.map(|c| c.to_string()).as_deref()),
                holder.id,
            );
            if self.disconnect(&holder.id).await.is_err() {
                // Someone else removed it meanwhile; its own teardown runs.
                continue;
            }
            let pid = holder.pid;
            let _ = tokio::task::spawn_blocking(move || {
                if !wait_for_reap(&pid, HOLDER_EXIT_GRACE) {
                    kill_tree_and_wait(&pid);
                }
            })
            .await;
            closed.push(holder.id);
        }
        closed
    }

    /// A live connection (any working directory) that runs agent session
    /// `session_id`, if there is one.
    async fn live_holder_of_session(
        &self,
        agent_type: AgentType,
        session_id: &str,
    ) -> Option<String> {
        let connections = self.connections.lock().await;
        for (id, conn) in connections.iter() {
            if conn.agent_type != agent_type {
                continue;
            }
            let state = conn.state.read().await;
            if state.represents_session(session_id)
                && matches!(
                    state.status,
                    ConnectionStatus::Connecting
                        | ConnectionStatus::Connected
                        | ConnectionStatus::Prompting
                )
            {
                return Some(id.clone());
            }
        }
        None
    }

    /// Every connection that holds `conversation_id` open: linked to its row,
    /// or — linked to no row yet — running its session (`session_id`). What a
    /// move to another project closes first, and what makes it refuse while
    /// one is busy (see `crate::session_move`).
    ///
    /// Busy: a turn in flight (or the connection prompting), or background
    /// work still running in it — closing either would cut that work off.
    pub(crate) async fn connections_holding_conversation(
        &self,
        conversation_id: i32,
        agent_type: AgentType,
        session_id: Option<&str>,
    ) -> Vec<HeldConnection> {
        let now = chrono::Utc::now();
        let connections = self.connections.lock().await;
        let mut held = Vec::new();
        for (id, conn) in connections.iter() {
            if conn.agent_type != agent_type {
                continue;
            }
            let state = conn.state.read().await;
            let holds = match state.conversation_id {
                Some(linked) => linked == conversation_id,
                None => session_id.is_some_and(|sid| state.represents_session(sid)),
            };
            if !holds {
                continue;
            }
            held.push(HeldConnection {
                connection_id: id.clone(),
                busy: state.turn_in_flight
                    || state.status == ConnectionStatus::Prompting
                    || state.has_active_background_work(now)
                    || state.has_scheduled_work(now),
                child_pid: Arc::clone(&conn.child_pid),
            });
        }
        held
    }

    /// Close `held` and wait until its agent process has been reaped, so
    /// nothing of it writes to the session's files afterwards. `false` when
    /// the process was still there at `timeout`.
    pub(crate) async fn disconnect_and_wait(
        &self,
        held: &HeldConnection,
        timeout: std::time::Duration,
    ) -> bool {
        use std::sync::atomic::Ordering;
        let _ = self.disconnect(&held.connection_id).await;
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            let pid = held.child_pid.load(Ordering::SeqCst);
            if pid == 0
                || crate::acp::scratch_dir::probe_pid(pid)
                    == crate::acp::scratch_dir::PidState::Dead
            {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
    }

    /// The pids of the agent processes codeg runs: every connection's, and
    /// those of connections still exiting. claude-agent-acp starts each
    /// Claude Code process as its own child, so a Claude Code process whose
    /// parent is in here is codeg's (see [`crate::acp::outside_writer`]).
    pub(crate) async fn own_agent_pids(&self) -> HashSet<u32> {
        use std::sync::atomic::Ordering;
        // Map lock first, as `disconnect` takes them: a connection moving into
        // `draining` is seen in one place or the other, never in neither.
        let connections = self.connections.lock().await;
        let mut pids: HashSet<u32> = connections
            .values()
            .map(|conn| conn.child_pid.load(Ordering::SeqCst))
            .filter(|pid| *pid != 0)
            .collect();
        let mut draining = self.draining.lock().await;
        prune_reaped(&mut draining);
        pids.extend(
            draining
                .iter()
                .map(|child| child.pid.load(Ordering::SeqCst))
                .filter(|pid| *pid != 0),
        );
        pids
    }

    /// The process codeg did not start that runs agent session `session_id`,
    /// if one does. Claude Code only: its live-session registry is the one
    /// signal there is. `runtime_env` is the launch's: a `CLAUDE_CONFIG_DIR`
    /// there names the registry the agent would register in.
    pub(crate) async fn outside_writer_of(
        &self,
        agent_type: AgentType,
        session_id: &str,
        runtime_env: &BTreeMap<String, String>,
    ) -> Option<OutsideWriter> {
        if agent_type != AgentType::ClaudeCode || session_id.is_empty() {
            return None;
        }
        let own = self.own_agent_pids().await;
        let lookup = self.outside_writers.clone();
        let session_id = session_id.to_string();
        let config_dir = launch_config_dir(runtime_env);
        tokio::task::spawn_blocking(move || lookup.find(&session_id, &own, config_dir.as_deref()))
            .await
            .ok()
            .flatten()
    }

    /// Whether a process codeg did not start runs `session_id`, and how its
    /// transcript stands: what a session view polls while it waits for that
    /// process to finish before connecting.
    pub async fn outside_writer_status(
        &self,
        agent_type: AgentType,
        session_id: &str,
    ) -> OutsideWriterStatus {
        let writer = self
            .outside_writer_of(agent_type, session_id, &BTreeMap::new())
            .await;
        let transcript = if agent_type == AgentType::ClaudeCode {
            let lookup = self.outside_writers.clone();
            let session_id = session_id.to_string();
            tokio::task::spawn_blocking(move || lookup.transcript_stamp(&session_id))
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        OutsideWriterStatus { writer, transcript }
    }

    /// Refuse to resume `session_id` while a process codeg did not start runs
    /// it, unless the user chose to connect anyway.
    pub(crate) async fn outside_writer_gate(
        &self,
        agent_type: AgentType,
        session_id: &str,
        runtime_env: &BTreeMap<String, String>,
        policy: OutsideWriterPolicy,
    ) -> Result<(), AcpError> {
        let Some(writer) = self
            .outside_writer_of(agent_type, session_id, runtime_env)
            .await
        else {
            return Ok(());
        };
        match policy {
            OutsideWriterPolicy::Allow => {
                tracing::warn!(
                    "[ACP] resuming session={session_id} although process {} runs it outside \
                     codeg: the user chose to connect anyway",
                    writer.pid
                );
                Ok(())
            }
            OutsideWriterPolicy::Refuse => {
                tracing::info!(
                    "[ACP] not resuming session={session_id}: process {} ({}) runs it outside codeg",
                    writer.pid,
                    writer.status.as_deref().unwrap_or("status unknown"),
                );
                Err(AcpError::SessionRunningElsewhere {
                    pid: writer.pid,
                    started_at: writer.started_at,
                })
            }
        }
    }

    /// For the reuse branch of `spawn_agent_with`: refuse to hand out
    /// `conn_id`, a copy of `session_id` nobody has claimed (parked or
    /// pre-opened), while a process codeg did not start runs the session —
    /// and end that idle copy, unless background work still runs in it. A
    /// connection somebody uses is never touched here.
    async fn refuse_unclaimed_copy_of_outside_session(
        &self,
        agent_type: AgentType,
        session_id: &str,
        conn_id: &str,
        runtime_env: &BTreeMap<String, String>,
    ) -> Result<(), AcpError> {
        let state = {
            let connections = self.connections.lock().await;
            match connections.get(conn_id) {
                Some(conn) => Arc::clone(&conn.state),
                None => return Ok(()),
            }
        };
        let (unclaimed, background) = {
            let s = state.read().await;
            let now = chrono::Utc::now();
            (
                s.parked || s.speculative,
                s.has_active_background_work(now) || s.has_scheduled_work(now),
            )
        };
        if !unclaimed {
            return Ok(());
        }
        let Some(writer) = self
            .outside_writer_of(agent_type, session_id, runtime_env)
            .await
        else {
            return Ok(());
        };
        if background {
            tracing::info!(
                "[ACP] not handing out connection={conn_id} (session={session_id}): process {} \
                 runs the session outside codeg; kept for its background work",
                writer.pid
            );
        } else {
            tracing::info!(
                "[ACP] ending idle connection={conn_id} (session={session_id}): process {} runs \
                 the session outside codeg",
                writer.pid
            );
            let _ = self.disconnect(conn_id).await;
        }
        Err(AcpError::SessionRunningElsewhere {
            pid: writer.pid,
            started_at: writer.started_at,
        })
    }

    /// Forwards a prompt to the connection's command channel without
    /// touching `prompt_lock`. Internal helper — both `send_prompt` and
    /// `send_prompt_linked` acquire the lock externally and then call
    /// this. Re-entering through `send_prompt` from `send_prompt_linked`
    /// while holding the lock would deadlock, hence the split.
    #[allow(clippy::too_many_arguments)]
    async fn send_prompt_inner(
        &self,
        conn_id: &str,
        mut blocks: Vec<PromptInputBlock>,
        user_message: Option<(String, Vec<crate::acp::UserMessageBlock>)>,
        talk: PromptTalk,
        internal_suffix: Vec<PromptInputBlock>,
        reply_token: Option<String>,
        receipt: Option<crate::acp::prompt_receipt::PromptReceipt>,
        // The token of a `RewindHold` this prompt is the edited message for.
        hold_token: Option<&str>,
    ) -> Result<(), AcpError> {
        // Reject an empty prompt BEFORE touching the concurrency gate. An empty
        // prompt produces no turn — and thus no `TurnComplete` to clear the gate
        // — so enqueuing one with the gate set would wedge the connection into
        // rejecting every future send. `map_prompt_blocks` is 1:1, so empty
        // input blocks is the only way the loop could see an empty prompt; we
        // stop it here at the single shared enqueue path.
        if blocks.is_empty() {
            return Err(AcpError::protocol(
                "prompt must contain at least one content block".to_string(),
            ));
        }
        if strip_route_separator_from_prompt(&mut blocks) {
            tracing::debug!(
                "[ACP][{conn_id}] removed the reserved routing separator from an outgoing prompt"
            );
        }
        let (cmd_tx, state_arc) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (conn.cmd_tx.clone(), conn.state.clone())
        };
        // Concurrency gate: reject a second prompt while a turn is already in
        // flight on this connection. Reserve channel capacity FIRST — that
        // `reserve().await` is the only point that can block or be cancelled.
        // Then check+set the gate and hand the command to the permit
        // synchronously: because there is NO await between setting
        // `turn_in_flight` and the infallible `permit.send`, a dropped/cancelled
        // future can never strand the flag true (it is either never set — when
        // cancelled during reserve or the lock acquisition — or always followed
        // by the enqueue). The flag is set BEFORE the enqueue so it is in place
        // before the loop can dequeue and clear it on `TurnComplete`. Without
        // the gate the second `Prompt` would queue behind the active turn and be
        // silently dropped by the loop's in-turn handler (`_ => {}`) while the
        // caller saw success. `send_prompt` callers (e.g. the chat channel)
        // rely on this gate alone (no `prompt_lock`).
        let permit = cmd_tx
            .reserve()
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        {
            let mut s = state_arc.write().await;
            if s.turn_in_flight {
                // Names the gate, not just the outcome: the linked path checks
                // the same flag once before its side effects and again here, and
                // the two lines share a module target with no file/line in the
                // default format — identical text would be unattributable.
                tracing::debug!(
                    connection_id = %conn_id,
                    "[ACP] prompt rejected at the send gate: a turn is already in flight"
                );
                return Err(AcpError::TurnInProgress);
            }
            // A rewound session is reserved for its edited message (see
            // `RewindHold`); that message releases it.
            let message_id =
                hold_token.or_else(|| user_message.as_ref().map(|(id, _)| id.as_str()));
            if crate::acp::rewind::hold_blocks(s.rewind_hold.as_ref(), message_id) {
                tracing::debug!(
                    connection_id = %conn_id,
                    "[ACP] prompt rejected at the send gate: the session waits for an edited message"
                );
                return Err(AcpError::TurnInProgress);
            }
            s.rewind_hold = None;
            s.turn_in_flight = true;
            if reply_token.is_none()
                && user_message.is_some()
                && crate::acp::session_state::owner_composes_prompts(&s.owner_window_label)
            {
                let now = chrono::Utc::now();
                s.last_client_interaction_at = Some(now);
                s.last_activity_at = now;
            }
        }
        permit.send(ConnectionCommand::Prompt {
            blocks,
            user_message,
            talk,
            internal_suffix,
            reply_token,
            receipt,
        });
        Ok(())
    }

    /// Clone the connection's `prompt_lock` under a short connections-map lock.
    /// Returned Arc allows the caller to hold the prompt lock without
    /// keeping the connections map locked.
    async fn clone_prompt_lock(
        &self,
        conn_id: &str,
    ) -> Result<Arc<tokio::sync::Mutex<()>>, AcpError> {
        let connections = self.connections.lock().await;
        let conn = connections
            .get(conn_id)
            .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
        Ok(conn.prompt_lock.clone())
    }

    /// A user's prompt to a Claude Code connection while the local account
    /// pool has no account that can take a request: refused before it reaches
    /// the agent (`AcpError::PoolExhausted`, with when the first account frees
    /// up), so the client keeps it queued and sends it then. Sent anyway, it
    /// would sit in the agent's own 429 backoff with nothing said. `Ok` for
    /// every other agent, without a pool, or while some account has headroom.
    pub async fn check_pool_for_prompt(&self, conn_id: &str) -> Result<(), AcpError> {
        let state = {
            let connections = self.connections.lock().await;
            match connections.get(conn_id) {
                Some(conn) => Arc::clone(&conn.state),
                // The send itself reports a missing connection.
                None => return Ok(()),
            }
        };
        let agent_type = state.read().await.agent_type;
        if agent_type != AgentType::ClaudeCode {
            return Ok(());
        }
        match crate::commands::usage_pool::claude_pool_block().await {
            Some(block) => Err(AcpError::PoolExhausted {
                agent: crate::acp::registry::get_agent_meta(agent_type)
                    .name
                    .to_string(),
                resumes_at: block.resumes_at,
            }),
            None => Ok(()),
        }
    }

    pub async fn send_prompt(
        &self,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
    ) -> Result<(), AcpError> {
        let prompt_lock = self.clone_prompt_lock(conn_id).await?;
        let _guard = prompt_lock.lock_owned().await;
        self.send_prompt_inner(
            conn_id,
            blocks,
            None,
            PromptTalk::default(),
            Vec::new(),
            None,
            None,
            None,
        )
            .await
    }

    /// Send a prompt that is deliberately NOT linked to a conversation row.
    ///
    /// For a Quick Ask private question: it must not appear in the sidebar,
    /// the message search index or the history, so no row is created for it
    /// at all. Refused on a connection that already belongs to a conversation,
    /// so it can never be used to slip a prompt into a recorded conversation
    /// without the recording — those go through
    /// [`Self::send_prompt_linked_with_message_id`].
    pub async fn send_prompt_unlinked(
        &self,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
    ) -> Result<(), AcpError> {
        self.send_prompt_unlinked_from(conn_id, blocks, &crate::paths::codeg_uploads_root())
            .await
    }

    /// [`Self::send_prompt_unlinked`] with the uploads root images are
    /// re-hydrated from injected (tests).
    pub(crate) async fn send_prompt_unlinked_from(
        &self,
        conn_id: &str,
        mut blocks: Vec<PromptInputBlock>,
        uploads_root: &std::path::Path,
    ) -> Result<(), AcpError> {
        let prompt_lock = self.clone_prompt_lock(conn_id).await?;
        let _guard = prompt_lock.lock_owned().await;
        let state_arc = {
            let connections = self.connections.lock().await;
            connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?
                .state
                .clone()
        };
        let (linked, turn_in_flight) = {
            let s = state_arc.read().await;
            (s.conversation_id.is_some(), s.turn_in_flight)
        };
        if linked {
            return Err(AcpError::protocol(
                "connection belongs to a conversation; unlinked prompts are only for private sessions"
                    .to_string(),
            ));
        }
        // Busy: rejected before any upload is read, as on the linked path
        // (`send_prompt_inner` re-checks and sets the gate authoritatively).
        if turn_in_flight {
            return Err(AcpError::TurnInProgress);
        }
        // Images a private question uploaded (web / remote-workspace mode)
        // arrive as empty-payload markers, exactly like a linked prompt's;
        // without this the agent would get image blocks with no bytes.
        crate::acp::prompt_hydration::hydrate_prompt_blocks(&mut blocks, uploads_root).await?;
        self.send_prompt_inner(
            conn_id,
            blocks,
            None,
            PromptTalk::default(),
            Vec::new(),
            None,
            None,
            None,
        )
            .await
    }

    /// Send a prompt while ensuring a `Conversation` DB row is bound to this
    /// connection. On the first call (when `state.conversation_id` is None),
    /// either:
    /// - **Caller-supplied path** — if `conversation_id` is `Some(id)`, the
    ///   caller (the frontend) has already created the row and we adopt it via
    ///   `ConversationLinked`. Requires `folder_id` to be `Some` so the event
    ///   carries both ids without forcing subscribers to re-query the DB.
    /// - **Backend-creates path** — if `conversation_id` is `None`, we create
    ///   the row from `folder_id` (required) and emit `ConversationLinked`.
    ///   Returns an error if `folder_id` is also `None`.
    ///
    /// Subsequent calls (when state is already linked) ignore both
    /// `folder_id` and `conversation_id` and just forward the prompt.
    ///
    /// Back-compat wrapper for callers that don't supply a client message id
    /// (the delegation broker, internal/test paths). The UI send path uses
    /// [`send_prompt_linked_with_message_id`] so the sender's optimistic turn
    /// dedups against the broadcast `UserMessage` echo by exact id.
    pub async fn send_prompt_linked(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_with_message_id(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            delegation,
            None,
        )
        .await
    }

    /// The conversation a connection is linked to, if any.
    async fn linked_conversation_id(&self, conn_id: &str) -> Option<i32> {
        let state = self.get_state(conn_id).await?;
        let guard = state.read().await;
        guard.conversation_id
    }

    /// A user prompt from a client (`acp_prompt`), sent at most once per
    /// `client_message_id`.
    ///
    /// A client that lost the answer to a send resends the same message with
    /// the same id. When the conversation already holds a receipt for that id
    /// the prompt is NOT sent again: the answer is `duplicate: true`, and the
    /// client takes the message as delivered. Checked before the account-pool
    /// gate and the busy gate, so a retry that arrives while the original's
    /// turn still runs is recognised rather than bounced.
    ///
    /// Runs detached from the caller, like the first link: a client that
    /// disconnects mid-request (the very failure a retry recovers from) must
    /// not leave a prompt sent but unrecorded, which its retry would then
    /// deliver a second time. Without an id this is a plain
    /// [`Self::send_prompt_linked_with_message_id`] behind the pool gate.
    pub async fn send_client_prompt(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        client_message_id: Option<String>,
    ) -> Result<PromptAccepted, AcpError> {
        self.send_client_prompt_spoken(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            client_message_id,
            false,
        )
        .await
    }

    /// [`Self::send_client_prompt`] for a message the user may have SPOKEN
    /// (`spoken`: the phone's Talk mode). Talk mode decides the frame the
    /// prompt carries, and a spoken one turns Talk on (see `crate::talk`).
    #[allow(clippy::too_many_arguments)]
    pub async fn send_client_prompt_spoken(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        client_message_id: Option<String>,
        spoken: bool,
    ) -> Result<PromptAccepted, AcpError> {
        let mgr = self.clone_ref();
        let db = AppDatabase {
            conn: db.conn.clone(),
        };
        let conn_id = conn_id.to_string();
        let task = tokio::spawn(async move {
            mgr.client_prompt_detached(
                &db,
                &conn_id,
                blocks,
                folder_id,
                conversation_id,
                client_message_id,
                spoken,
            )
            .await
        });
        match task.await {
            Ok(result) => result,
            Err(join_err) => Err(AcpError::protocol(format!(
                "prompt task did not complete: {join_err}"
            ))),
        }
    }

    /// The body of [`Self::send_client_prompt_spoken`], run detached.
    #[allow(clippy::too_many_arguments)]
    async fn client_prompt_detached(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        client_message_id: Option<String>,
        spoken: bool,
    ) -> Result<PromptAccepted, AcpError> {
        let id = client_message_id
            .as_deref()
            .map(str::trim)
            .filter(|id| crate::acp::message_receipts::is_valid_id(id))
            .map(str::to_string);
        let Some(id) = id else {
            self.check_pool_for_prompt(conn_id).await?;
            self.send_talking_prompt(
                db,
                conn_id,
                blocks,
                folder_id,
                conversation_id,
                client_message_id,
                spoken,
            )
            .await?;
            return Ok(PromptAccepted { duplicate: false });
        };
        let _same_id = self.message_receipts.lock_id(&id).await;
        // A connection this server does not have (it restarted) is reported
        // as such even for a repeat: the client then opens a fresh one,
        // instead of taking the answer as a sign its old one still works.
        if self.get_state(conn_id).await.is_none() {
            return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
        }
        let known_conversation = match conversation_id {
            Some(cid) => Some(cid),
            None => self.linked_conversation_id(conn_id).await,
        };
        if let Some(cid) = known_conversation {
            if self.message_receipts.contains(db, cid, &id).await {
                tracing::info!(
                    connection_id = %conn_id,
                    conversation_id = cid,
                    "[ACP] prompt already accepted under this client message id; not sending it again"
                );
                return Ok(PromptAccepted { duplicate: true });
            }
        }
        self.check_pool_for_prompt(conn_id).await?;
        let linked = self
            .send_talking_prompt(
                db,
                conn_id,
                blocks,
                folder_id,
                conversation_id,
                Some(id.clone()),
                spoken,
            )
            .await?;
        if let Some(cid) = linked.or(known_conversation) {
            self.message_receipts.record(db, cid, &id).await;
        }
        Ok(PromptAccepted { duplicate: false })
    }

    /// A client's prompt with Talk mode applied (see `crate::talk`): the frame
    /// it carries is decided before the send, and recorded as delivered once
    /// the prompt is accepted. Outside Talk this is exactly
    /// [`Self::send_prompt_linked_with_message_id`].
    #[allow(clippy::too_many_arguments)]
    async fn send_talking_prompt(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        client_message_id: Option<String>,
        spoken: bool,
    ) -> Result<Option<i32>, AcpError> {
        let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await else {
            return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
        };
        let known_conversation = match conversation_id {
            Some(cid) => Some(cid),
            None => state.read().await.conversation_id,
        };
        let talk = crate::talk::plan_frame(
            &db.conn,
            &emitter,
            &state,
            known_conversation,
            &blocks,
            spoken,
        )
        .await;
        let linked = self
            .send_prompt_linked_full(
                db,
                conn_id,
                blocks,
                folder_id,
                conversation_id,
                None,
                client_message_id,
                PromptTalk {
                    frame: talk.frame.clone(),
                    spoken,
                },
                Vec::new(),
                None,
                None,
                None,
            )
            .await?;
        crate::talk::finish_frame(
            &db.conn,
            &emitter,
            &state,
            linked.or(known_conversation),
            &talk,
            true,
        )
        .await;
        Ok(linked)
    }

    /// A message delivered into the running turn (`submit_session_feedback`),
    /// at most once per `client_id`.
    ///
    /// The id becomes the note's id. A retry finds the note this turn already
    /// recorded, or the conversation's receipt for the id (left by this insert
    /// or by a prompt that carried the same message), and answers with that
    /// instead of delivering it again — in particular it never answers
    /// "no active turn" for a message the agent already has, which would send
    /// it once more as the next prompt. Detached from the caller for the same
    /// reason as [`Self::send_client_prompt`].
    pub async fn submit_client_feedback(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
        client_id: Option<String>,
    ) -> Result<FeedbackItem, AcpError> {
        self.submit_client_feedback_spoken(db, conn_id, text, blocks, client_id, false)
            .await
    }

    /// [`Self::submit_client_feedback`] for a message the user may have
    /// SPOKEN (`spoken`: the phone's Talk mode); see
    /// [`Self::send_client_prompt_spoken`].
    pub async fn submit_client_feedback_spoken(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
        client_id: Option<String>,
        spoken: bool,
    ) -> Result<FeedbackItem, AcpError> {
        self.note_client_interaction(conn_id).await;
        let id = client_id
            .as_deref()
            .map(str::trim)
            .filter(|id| crate::acp::message_receipts::is_valid_id(id))
            .map(str::to_string);
        let Some(id) = id else {
            return self
                .submit_talking_feedback(db, conn_id, text, blocks, None, spoken)
                .await;
        };
        let mgr = self.clone_ref();
        let db = AppDatabase {
            conn: db.conn.clone(),
        };
        let conn_id = conn_id.to_string();
        let task = tokio::spawn(async move {
            mgr.client_feedback_detached(&db, &conn_id, text, blocks, id, spoken)
                .await
        });
        match task.await {
            Ok(result) => result,
            Err(join_err) => Err(AcpError::protocol(format!(
                "feedback task did not complete: {join_err}"
            ))),
        }
    }

    /// The body of [`Self::submit_client_feedback_spoken`], run detached.
    async fn client_feedback_detached(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
        id: String,
        spoken: bool,
    ) -> Result<FeedbackItem, AcpError> {
        let _same_id = self.message_receipts.lock_id(&id).await;
        if let Some(state) = self.get_state(conn_id).await {
            let existing = state
                .read()
                .await
                .feedback
                .iter()
                .find(|item| item.id == id)
                .cloned();
            if let Some(item) = existing {
                return Ok(item);
            }
        }
        let conversation = self.linked_conversation_id(conn_id).await;
        if let Some(cid) = conversation {
            if self.message_receipts.contains(db, cid, &id).await {
                tracing::info!(
                    connection_id = %conn_id,
                    conversation_id = cid,
                    "[ACP] message already delivered under this client id; not delivering it again"
                );
                return Ok(FeedbackItem::new_delivered(
                    id.clone(),
                    text.trim().to_string(),
                    chrono::Utc::now(),
                    None,
                ));
            }
        }
        let item = self
            .submit_talking_feedback(db, conn_id, text, blocks, Some(id.clone()), spoken)
            .await?;
        if let Some(cid) = conversation {
            self.message_receipts.record(db, cid, &id).await;
        }
        Ok(item)
    }

    /// A client's message into the running turn with Talk mode applied (see
    /// `crate::talk`): the frame rides a native insert only, and counts as
    /// delivered only when the insert reports `injected`.
    async fn submit_talking_feedback(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
        note_id: Option<String>,
        spoken: bool,
    ) -> Result<FeedbackItem, AcpError> {
        let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await else {
            return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
        };
        let conversation = state.read().await.conversation_id;
        // What the agent would read: the draft, or the note's text alone.
        let wire = match &blocks {
            Some(blocks) if !blocks.is_empty() => blocks.clone(),
            _ => vec![PromptInputBlock::Text { text: text.clone() }],
        };
        let talk =
            crate::talk::plan_frame(&db.conn, &emitter, &state, conversation, &wire, spoken).await;
        let (item, delivered) = self
            .submit_feedback_talking(conn_id, text, blocks, note_id, None, &talk)
            .await?;
        crate::talk::finish_frame(&db.conn, &emitter, &state, conversation, &talk, delivered).await;
        Ok(item)
    }

    /// As [`send_prompt_linked`], plus an optional `client_message_id`: the
    /// id the sending UI assigned to its own optimistic user turn. When the
    /// user prompt is broadcast as [`AcpEvent::UserMessage`] (for cross-client
    /// viewers), this id becomes the event's `message_id`, so the sender's
    /// runtime dedups the echo against its optimistic turn by EXACT id rather
    /// than a heuristic — and an unrelated optimistic turn on another client
    /// never suppresses a different sender's prompt. `None` falls back to a
    /// connection-scoped id for non-UI senders.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_prompt_linked_with_message_id(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
        client_message_id: Option<String>,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            delegation,
            client_message_id,
            PromptTalk::default(),
            Vec::new(),
            None,
            None,
            None,
        )
        .await
    }

    /// The personal agent engine's send: as [`Self::send_prompt_linked`],
    /// tagged with `reply_token` so the connection builds the reply of this
    /// prompt's turn under it (see [`crate::acp::reply_turn`]).
    pub async fn send_personal_agent_prompt(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        reply_token: Option<String>,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            None,
            None,
            PromptTalk::default(),
            Vec::new(),
            reply_token,
            None,
            None,
        )
        .await
    }

    /// The personal agent's follow-up into a dispatched conversation: as
    /// [`Self::send_prompt_linked_with_message_id`], with `internal_suffix`
    /// (the prompt's operation frame) and the `receipt` that proves — or
    /// refuses — the send (see [`crate::acp::prompt_receipt`]).
    #[allow(clippy::too_many_arguments)]
    pub async fn send_prompt_with_receipt(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        client_message_id: Option<String>,
        internal_suffix: Vec<PromptInputBlock>,
        receipt: crate::acp::prompt_receipt::PromptReceipt,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            None,
            client_message_id,
            PromptTalk::default(),
            internal_suffix,
            None,
            Some(receipt),
            None,
        )
        .await
    }

    /// As [`send_prompt_linked`], plus `internal_suffix`: Codeg-authored
    /// blocks appended after `blocks` at the final agent boundary only (the
    /// assistant brief of a delegated child's first and resume prompts). They
    /// never reach the conversation row, a broadcast, the ledger or the title
    /// seed — see [`ConnectionCommand::Prompt`].
    #[allow(clippy::too_many_arguments)]
    pub async fn send_prompt_linked_with_suffix(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
        internal_suffix: Vec<PromptInputBlock>,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            delegation,
            None,
            PromptTalk::default(),
            internal_suffix,
            None,
            None,
            None,
        )
        .await
    }

    /// [`Self::send_prompt_linked_with_suffix`] under `client_message_id`:
    /// the personal agent's first round of a dispatched session, whose
    /// `UserMessage` it knows its own turn by (`personal_agent::guide`).
    #[allow(clippy::too_many_arguments)]
    pub async fn send_prompt_linked_with_suffix_as(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        internal_suffix: Vec<PromptInputBlock>,
        client_message_id: String,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            None,
            Some(client_message_id),
            PromptTalk::default(),
            internal_suffix,
            None,
            None,
            None,
        )
        .await
    }

    /// The linked send everything above funnels into. `talk` is Talk mode's
    /// part of the prompt (see `crate::talk`): the frame appended at the agent
    /// boundary, and whether the `UserMessage` broadcast says it was spoken.
    /// `internal_suffix` is as in [`Self::send_prompt_linked_with_suffix`].
    #[allow(clippy::too_many_arguments)]
    async fn send_prompt_linked_full(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        mut blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
        client_message_id: Option<String>,
        talk: PromptTalk,
        internal_suffix: Vec<PromptInputBlock>,
        reply_token: Option<String>,
        receipt: Option<crate::acp::prompt_receipt::PromptReceipt>,
        // An edited message's rewind, done in the same step as its admission
        // (see `send_prompt_linked_rewinding`).
        rewind: Option<crate::acp::rewind::RewindTarget>,
    ) -> Result<Option<i32>, AcpError> {
        // Reject an empty prompt up front, BEFORE any side effects: linking /
        // creating the conversation row, flipping it to InProgress, or emitting
        // events. An empty prompt is never accepted, so it must not mutate
        // persisted state (create a row, or flip an existing one — which would
        // then be rolled back to Cancelled). `send_prompt_inner` keeps a
        // defensive copy of this guard for the non-linked `send_prompt` path.
        if blocks.is_empty() {
            return Err(AcpError::protocol(
                "prompt must contain at least one content block".to_string(),
            ));
        }
        // Scrub the reserved separator HERE, before the conversation row, the
        // optimistic broadcast, and the ledger all take their copy of `blocks`,
        // so every persisted / displayed / on-the-wire copy is byte-identical.
        if strip_route_separator_from_prompt(&mut blocks) {
            tracing::debug!(
                "[ACP][{conn_id}] removed the reserved routing separator from an outgoing prompt"
            );
        }
        // Caller-supplied conversation_id requires folder_id (we include it in
        // the emitted ConversationLinked event so subscribers don't have to
        // re-query the DB). Validate before touching any state.
        if conversation_id.is_some() && folder_id.is_none() {
            return Err(AcpError::protocol(
                "conversation_id provided without folder_id".to_string(),
            ));
        }
        // Delegation is only meaningful on the create-new-row branch — adopting
        // an existing caller-supplied row already has its own (or no) parent
        // linkage. Reject the combination loudly so a misuse from the broker
        // doesn't silently drop the linkage.
        if delegation.is_some() && conversation_id.is_some() {
            return Err(AcpError::protocol(
                "delegation link is incompatible with caller-supplied conversation_id".to_string(),
            ));
        }

        // Acquire the per-connection prompt lock for the entire link-check
        // + DB write + emit + cmd_tx.send sequence. Two concurrent prompts
        // (multiple browser tabs of the same conversation; chat-channel
        // racing the UI) are now strictly serialized — the second waiter
        // observes `already_linked == true` after the first commits, so
        // it can't double-create a conversation row.
        let prompt_lock = self.clone_prompt_lock(conn_id).await?;
        let _prompt_guard = prompt_lock.lock_owned().await;

        // Snapshot what we need from the connection map under one short lock.
        // The conversation-linked check happens INSIDE the prompt lock so
        // any racing send sees a consistent post-link state.
        let (
            state_arc,
            emitter,
            agent_type,
            already_linked,
            turn_in_flight,
            bound_conversation_id,
            launch_dir,
        ) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            let (bound, in_flight, launch_dir) = {
                let s = conn.state.read().await;
                (
                    s.conversation_id,
                    // A session held for an edited message is busy for any
                    // other prompt (see `RewindHold`), checked here before any
                    // side effect like the flag itself.
                    s.turn_in_flight
                        || crate::acp::rewind::hold_blocks(
                            s.rewind_hold.as_ref(),
                            client_message_id.as_deref(),
                        ),
                    s.working_dir.clone(),
                )
            };
            (
                conn.state.clone(),
                conn.emitter.clone(),
                conn.agent_type,
                bound.is_some(),
                in_flight,
                bound,
                launch_dir,
            )
        };

        // Reject a concurrent prompt while a turn is already in flight, BEFORE
        // any side effects (row creation, InProgress emit, user-message
        // broadcast). `send_prompt_inner` re-checks and sets the flag
        // authoritatively below; doing it here too — while still holding
        // `prompt_lock`, so the value can't change underneath us (the loop only
        // ever clears it) — keeps a rejected prompt from flipping the row to
        // InProgress or broadcasting a phantom user message. The frontend turns
        // this rejection into a queued message above the input box.
        if turn_in_flight {
            // Distinct from `send_prompt_inner`'s send-gate line so a log reader
            // can tell which of the two checks bounced the prompt.
            tracing::debug!(
                connection_id = %conn_id,
                "[ACP] prompt rejected before admission: a turn is already in flight"
            );
            return Err(AcpError::TurnInProgress);
        }

        // A conversation the user moved to another folder must not run a turn
        // on a connection started in the folder it left — on the already-linked
        // fast path, or when adopting the caller's row (Branch A). Checked under
        // `prompt_lock`, which the move holds while it writes the row and marks
        // it, so a prompt is judged either entirely before the move (and the
        // move waits for it, then sees the turn and skips) or after it. Before
        // any side effect: a refusal changes no row and broadcasts nothing.
        if let Some(cid) = bound_conversation_id.or(conversation_id) {
            self.admit_relocated(&db.conn, cid, launch_dir.as_deref())
                .await?;
        }

        // Re-hydrate uploaded image attachments (web / remote-workspace mode
        // sends empty-payload marker blocks with a `file://` uri into the
        // uploads root; see `prompt_hydration`). Deliberately placed AFTER
        // admission — the connection-exists check (`clone_prompt_lock` above)
        // and the busy reject — so garbage or concurrent prompts never
        // trigger file reads, and the prompt lock we hold serializes
        // hydration per connection (a natural concurrency bound). Still
        // BEFORE any side effect (linking / row creation / status flip) and
        // before the `user_blocks_from_prompt` projection below, so a failure
        // aborts cleanly and the viewer broadcast, the sender echo, and the
        // agent all see the full bytes.
        crate::acp::prompt_hydration::hydrate_prompt_blocks(
            &mut blocks,
            &crate::paths::codeg_uploads_root(),
        )
        .await?;

        // An edited message: cut the session back to just before the message
        // it replaces, still before any side effect and under the prompt lock,
        // so the prompt below is the cut session's first turn — no other
        // prompt, fork or rewind takes the lock in between, and the hold keeps
        // out the one path that does not take it. A declined rewind changes
        // nothing and sends nothing.
        let hold_token = match rewind.as_ref() {
            None => None,
            Some(target) => {
                // Everything the admission below can still refuse is checked
                // first: a cut the edited prompt then fails to follow would
                // leave the conversation shortened with nothing in its place.
                // An edited message replaces one in an existing row — this
                // connection's, or the one the caller names (the first-link
                // adoption below; a NEW row needs nothing rewound).
                if !already_linked && conversation_id.is_none() {
                    return Err(AcpError::protocol(
                        "Editing a message requires its conversation".to_string(),
                    ));
                }
                if delegation.is_some() {
                    return Err(AcpError::protocol(
                        "Editing a message is not available for a delegated prompt".to_string(),
                    ));
                }
                // The first-link adoption below binds the caller's row to the
                // session this connection runs, and refuses when another row
                // holds that session (a stale reconnect after a fork). Cutting
                // the session first would then leave it shortened with no
                // prompt. An edit adopts only the row that already names it.
                if !already_linked {
                    let row_id = conversation_id.unwrap_or_default();
                    let row = conversation_service::get_by_id(&db.conn, row_id)
                        .await
                        .map_err(|e| AcpError::protocol(e.to_string()))?;
                    let session = state_arc.read().await.external_id.clone();
                    if session.is_none() || row.external_id != session {
                        return Err(AcpError::protocol(
                            "This conversation is not the session the agent is running; \
                             reopen it and edit the message again"
                                .to_string(),
                        ));
                    }
                }
                let token = client_message_id
                    .clone()
                    .filter(|id| !id.trim().is_empty())
                    .unwrap_or_else(|| format!("rewind-{}", uuid::Uuid::new_v4()));
                let outcome = self
                    .rewind_locked(
                        db,
                        conn_id,
                        &state_arc,
                        bound_conversation_id.or(conversation_id),
                        target,
                        &token,
                    )
                    .await?;
                if !outcome.rewound {
                    return Err(AcpError::RewindRefused(outcome.reason.unwrap_or_else(
                        || crate::acp::rewind::REASON_UNAVAILABLE.to_string(),
                    )));
                }
                Some(token)
            }
        };

        // CANCELLATION SHIELD around the first link, same shape and for the same
        // reason as `fork_session` below.
        //
        // Everything above this point is side-effect-free: drop this future and
        // `_prompt_guard` drops with it, having changed nothing. What follows is
        // not. `bind_external_id` COMMITS ownership of the agent session to a
        // row, and only the publication after it makes that row reachable —
        // `ConversationLinked` latches `state.conversation_id` (which is exactly
        // what `already_linked` reads), and the upsert puts the row in every
        // client's sidebar. Leaving that pair tied to this future means a
        // dropped caller (server mode: an HTTP client disconnecting
        // mid-request) can commit the bind and never publish, stranding a row
        // that owns the session but that nothing was told about — after which
        // Branch B fails EVERY retry with a `Conflict` naming that invisible
        // row, until the connection is re-established.
        //
        // Reordering does not solve it, it only moves the damage: publishing
        // first means a drop during the bind leaves the link latched onto a row
        // that does NOT hold the session, so the next prompt takes the
        // `already_linked` fast path and silently misfiles into the holder's
        // transcript. Both orderings are unsafe under cancellation, so the
        // phase must not be cancellable at all. It runs in a DETACHED task that
        // OWNS the guard and hands it back: dropping this future no longer
        // aborts the phase, it runs to completion and releases the lock when its
        // result is dropped. The handle is awaited only to hand the outcome to a
        // caller that is still there.
        let _prompt_guard = if already_linked {
            _prompt_guard
        } else {
            // Seed a delegation child's title from the task prompt so the
            // sidebar shows a meaningful label immediately. `list_children`
            // returns the raw DB title, so a child born with NULL reads
            // "Untitled" until the first detail load backfills it. Roots keep
            // `None` here and get the same first-prompt seed after the send
            // succeeds (so a failed enqueue does not name a cancelled row).
            // Computed out here so `blocks` stays with the caller for the
            // actual prompt.
            let seed_title = if delegation.is_some() {
                delegation_child_title_seed(&blocks)
            } else {
                None
            };
            let db_conn = db.conn.clone();
            let task_state = state_arc.clone();
            let task_emitter = emitter.clone();
            let task_conn_id = conn_id.to_string();
            let task_delegation = delegation.clone();
            let task_selection = self.selection.clone();
            let handle = tokio::spawn(async move {
                // Holding the owned guard for the whole task is what shields the
                // bind + publication from caller cancellation.
                let guard = _prompt_guard;
                let outcome: Result<(), AcpError> = async {
                    // Resolve which row this prompt belongs to WITHOUT
                    // announcing it yet — the announce is held back until the
                    // session id has actually been bound to that row below.
                    let (
                        linked_conversation_id,
                        linked_folder_id,
                        parent_conv_for_event,
                        parent_tool_for_event,
                    ) = match (conversation_id, folder_id) {
                        // Branch A: caller already owns a row — adopt it. No DB write.
                        (Some(caller_conv_id), Some(caller_folder_id)) => {
                            (caller_conv_id, caller_folder_id, None, None)
                        }
                        // Function-entry guard rejects this combination.
                        (Some(_), None) => unreachable!(
                            "conversation_id without folder_id should have been rejected at function entry"
                        ),
                        // Branch B: backend creates the row from caller-supplied
                        // folder_id. Phase 3c-1 made folder_id required here —
                        // every production caller that reaches this branch passes
                        // one, and silent fallback to working_dir-based
                        // find-or-create masked contract violations.
                        (None, Some(folder_id)) => {
                            // Snapshot the delegation link before
                            // move-into-create: we still need the parent ids for
                            // the ConversationLinked event payload.
                            let parent_conversation_id_for_event =
                                task_delegation.as_ref().map(|d| d.parent_conversation_id);
                            let parent_tool_use_id_for_event = task_delegation
                                .as_ref()
                                .map(|d| d.parent_tool_use_id.clone());
                            let row = conversation_service::create_with_delegation(
                                &db_conn,
                                folder_id,
                                agent_type,
                                seed_title,
                                None,
                                task_delegation,
                            )
                            .await
                            .map_err(|e| AcpError::protocol(e.to_string()))?;
                            (
                                row.id,
                                folder_id,
                                parent_conversation_id_for_event,
                                parent_tool_use_id_for_event,
                            )
                        }
                        (None, None) => {
                            return Err(AcpError::protocol(
                                "folder_id required for new conversation row".to_string(),
                            ));
                        }
                    };

                    // UI new-conversation path: SessionStarted applied
                    // state.external_id back during acp_connect, but
                    // conversation_id was None then so the lifecycle
                    // subscriber's SessionStarted handler skipped the DB write.
                    // Now that we have resolved the row in the same prompt_lock
                    // critical section, snapshot external_id and persist it
                    // synchronously — no dependence on broadcaster eventual
                    // consistency. The chat_channel reverse-order path (link
                    // before SessionStarted) is unaffected and continues to be
                    // handled by the lifecycle subscriber.
                    let eid_opt = task_state.read().await.external_id.clone();
                    let preserved = if let Some(eid) = eid_opt {
                        // THE codeg#500 write. Branch A above adopts a row the
                        // caller supplied, which may still be bound to an older
                        // session — a connection spawned with `session_id = None`
                        // (a reconnect that lost the id, or an unclassified
                        // `session/load` failure that fell through to
                        // `session/new`) arrives here holding a session that has
                        // nothing to do with the row's history.
                        // `bind_external_id` splits that history onto its own row
                        // instead of overwriting it.
                        let continues = crate::acp::continued_session_ids(agent_type, &eid);
                        match conversation_service::bind_external_id(
                            &db_conn,
                            linked_conversation_id,
                            &eid,
                            &continues,
                        )
                        .await
                        {
                            Ok(preserved) => preserved,
                            Err(e) => {
                                // Refused, or a genuine DB failure. Either way
                                // this row does not hold the session, so the
                                // prompt must not go out and the link must not
                                // stick.
                                //
                                // Branch B minted a row moments ago that no
                                // client has been told about — it was never
                                // announced, because the announce is below this
                                // bind. Drop it, or every refused attempt would
                                // leave another empty conversation behind for the
                                // sidebar's next full refetch to surface. Branch
                                // A creates nothing and has nothing to undo.
                                if conversation_id.is_none() {
                                    if let Err(cleanup) = conversation_service::soft_delete(
                                        &db_conn,
                                        linked_conversation_id,
                                    )
                                    .await
                                    {
                                        tracing::warn!(
                                            conversation_id = linked_conversation_id,
                                            error = %cleanup,
                                            "[manager] failed to drop the unannounced row left \
                                             by a refused bind"
                                        );
                                    }
                                }
                                return Err(AcpError::protocol(e.to_string()));
                            }
                        }
                    } else {
                        tracing::info!(
                            "[manager] send_prompt_linked: conversation resolved but \
                             external_id not yet on state (conn={task_conn_id}); lifecycle \
                             subscriber will catch up when SessionStarted arrives"
                        );
                        None
                    };

                    // Bound (or nothing to bind). NOW the link is real, so
                    // announce it: this is the write that makes `already_linked`
                    // true for every subsequent prompt on this connection.
                    //
                    // The connection becomes the row's selection writer here,
                    // synchronously — not when the lifecycle worker gets to the
                    // event, which may be after the connection ended
                    // (codeg#1179).
                    task_selection
                        .take_authority_on_link(&task_conn_id, &task_state, linked_conversation_id)
                        .await;
                    emit_with_state(
                        &task_state,
                        &task_emitter,
                        AcpEvent::ConversationLinked {
                            conversation_id: linked_conversation_id,
                            folder_id: linked_folder_id,
                            parent_conversation_id: parent_conv_for_event,
                            parent_tool_use_id: parent_tool_for_event,
                        },
                    )
                    .await;
                    // Sidebar sync: a conversation born here (agent path — a
                    // prompt sent without a pre-created row, not the create
                    // button) must reach every client immediately via the global
                    // `conversation://changed` channel. Roots land in the sidebar
                    // list; delegation children (parent set) are routed into
                    // their parent's expanded sub-session subtree and bump its
                    // chevron. Emitted after the bind, so — unlike before, when
                    // Branch B broadcast an `external_id: null` summary and a
                    // second upsert corrected it — this carries the complete
                    // summary first time.
                    crate::commands::conversations::emit_conversation_upsert(
                        &task_emitter,
                        &db_conn,
                        linked_conversation_id,
                    )
                    .await;
                    // A new delegation child changes its parent's child_count
                    // (0 → >0 makes the parent's expand chevron appear). Re-emit
                    // the parent so every client converges its count from the
                    // authoritative DB aggregate rather than a drift-prone
                    // per-client increment. The parent may itself be a root or a
                    // nested child — the upsert routes correctly either way by
                    // its own parent_id.
                    if let Some(parent_id) = parent_conv_for_event {
                        crate::commands::conversations::emit_conversation_upsert(
                            &task_emitter,
                            &db_conn,
                            parent_id,
                        )
                        .await;
                    }
                    crate::commands::conversations::emit_preserved_conversation(
                        &task_emitter,
                        &db_conn,
                        preserved,
                    )
                    .await;
                    Ok(())
                }
                .await;
                // Logged HERE, not just returned. Once the phase is detached the
                // caller may be gone by now, and `handle.await`'s result is then
                // dropped unread — a `Conflict` (or any failure) would leave no
                // trace at all in exactly the disconnect case this shield exists
                // to handle.
                if let Err(e) = &outcome {
                    tracing::warn!(
                        connection_id = %task_conn_id,
                        error = %e,
                        "[manager] conversation link phase failed"
                    );
                }
                (outcome, guard)
            });
            let (outcome, guard) = handle.await.map_err(|e| {
                AcpError::protocol(format!("conversation link phase failed to join: {e}"))
            })?;
            outcome?;
            guard
        };

        // Centralized status transition: every prompt send flips the
        // conversation row to InProgress. This MUST happen on every call
        // (including the already-linked path) so that a follow-up turn whose
        // row is currently `pending_review` correctly transitions back. The
        // DB write precedes the event emit so any subscriber observing
        // `ConversationStatusChanged` can assume the row is consistent.
        // `update_status` is a single UPDATE — idempotent with respect to
        // the same status value, so re-writing `InProgress` is a benign no-op
        // on the row (touches `updated_at` only).
        let conversation_id_for_status = state_arc.read().await.conversation_id;
        if let Some(cid) = conversation_id_for_status {
            conversation_service::update_status(&db.conn, cid, ConversationStatus::InProgress)
                .await
                .map_err(|e| AcpError::protocol(e.to_string()))?;
            // A new turn asked for by anyone but the automatic resume (whose
            // own prompt goes out while its claim is still `claimed`) spends
            // the single resume an earlier interruption got, so an exit during
            // this turn is due its own. Best-effort: a missed clear only costs
            // that one automatic resume.
            if let Err(e) = conversation_service::clear_spent_auto_resume(&db.conn, cid).await {
                tracing::warn!(
                    conversation_id = cid,
                    error = %e,
                    "[manager] failed to clear a spent auto-resume mark"
                );
            }
            emit_with_state(
                &state_arc,
                &emitter,
                AcpEvent::ConversationStatusChanged {
                    conversation_id: cid,
                    status: ConversationStatus::InProgress,
                },
            )
            .await;
        }

        // Capture a bounded preview of the user's message BEFORE `blocks` is
        // moved into `send_prompt_inner`. Only on the genuine UI path
        // (`delegation.is_none()`): delegation / sub-agent prompts are not user
        // messages. Emitted after the send succeeds (below) so a prompt that
        // never reached the agent produces no "user message" notification.
        let user_prompt_preview = if delegation.is_none() {
            user_prompt_text_preview(&blocks)
        } else {
            None
        };
        // Seed an unlocked title from the first prompt so the sidebar is not
        // "Untitled" while the agent is still working. Native ACP titles
        // (session_info_update) replace this later via refresh_auto_title.
        // Delegation children are already seeded at row create.
        let first_prompt_title = if delegation.is_none() {
            delegation_child_title_seed(&blocks)
        } else {
            None
        };

        // What other sessions left for this conversation rides along (see
        // `crate::session_notes`): after the preview and the title above, which
        // are the user's words, and before the broadcast below, so every client
        // shows what the agent was given.
        let notes = match conversation_id_for_status {
            Some(cid)
                if delegation.is_none()
                    && rewind.is_none()
                    && crate::talk::carries_frame(&blocks) =>
            {
                crate::session_notes::waiting(&db.conn, cid).await
            }
            _ => None,
        };
        if let Some(notes) = &notes {
            blocks.push(PromptInputBlock::Text {
                text: notes.text.clone(),
            });
        }

        // Project the user's prompt blocks for the cross-client viewer
        // broadcast BEFORE `send_prompt_inner` consumes `blocks`, and hand the
        // payload to the connection loop (via `ConnectionCommand::Prompt`) so it
        // emits the `UserMessage` event in-order, right before the agent
        // request — guaranteeing its seq precedes the turn's agent events and
        // that it only fires for a prompt actually processed (a failed enqueue
        // delivers no command, so nothing strands a `pending_user_message`).
        // Gated on `delegation.is_none()` (children surface kickoff text
        // separately) and a bound conversation row (a sidebar-visible turn). The
        // `message_id` prefers the sender's client-supplied id (exact echo
        // dedup), falling back to a connection-scoped id for non-UI senders.
        let user_message: Option<(String, Vec<crate::acp::UserMessageBlock>)> =
            if delegation.is_none() && conversation_id_for_status.is_some() {
                let user_blocks = crate::acp::user_blocks_from_prompt(&blocks);
                if user_blocks.is_empty() {
                    None
                } else {
                    // A client-supplied id in the parsers' turn-id namespace
                    // (`turn-<digits>`, which every parser assigns) would collide
                    // with a persisted transcript turn id and break id-keyed dedup
                    // — a colliding id can suppress or hide a prompt. The id is
                    // untrusted (the web/Tauri prompt API accepts it verbatim), so
                    // reject that shape and fall back to a connection-scoped id;
                    // legitimate UI senders use `optimistic-<uuid>`.
                    let message_id = match client_message_id {
                        Some(id) if !is_reserved_turn_id(&id) => id,
                        _ => format!("user-{}-{}", conn_id, state_arc.read().await.event_seq),
                    };
                    Some((message_id, user_blocks))
                }
            } else {
                None
            };

        // We hold `_prompt_guard` here, so call the lock-free inner helper —
        // re-entering `send_prompt` would try to acquire the same mutex and
        // deadlock. The helper reserves channel capacity FIRST and only then
        // sets the turn-in-flight gate, with no await before the infallible
        // `permit.send`; so a failure (channel closed / process exited) happens
        // at the reserve step, BEFORE the gate is set — there is nothing to roll
        // back. On that failure we still flip the row to `Cancelled` so the UI
        // doesn't strand on `in_progress`: no `TurnComplete` will ever arrive
        // for a prompt that never reached the agent, so without this the
        // lifecycle subscriber's PendingReview write also never fires and the
        // row would be stuck until a follow-up `send_prompt_linked` re-flipped it.
        //
        // A session just moved to another project with its files tells the
        // agent so with the first message after the move (see
        // `crate::session_move`): a note in front of the talk frame, at the
        // agent boundary only. Not on a delegation child's task, and not on a
        // slash command or a message without text (the talk frame's rule).
        let move_note = match conversation_id_for_status {
            Some(cid) if delegation.is_none() && crate::talk::carries_frame(&blocks) => {
                crate::session_move::pending_note(&db.conn, cid, &state_arc).await
            }
            _ => None,
        };
        let talk = match &move_note {
            Some(note) => PromptTalk {
                frame: Some(match talk.frame {
                    Some(talk_frame) => format!("{}{talk_frame}", note.frame),
                    None => note.frame.clone(),
                }),
                spoken: talk.spoken,
            },
            None => talk,
        };
        match self
            .send_prompt_inner(
                conn_id,
                blocks,
                user_message,
                talk,
                internal_suffix,
                reply_token,
                receipt,
                hold_token.as_deref(),
            )
            .await
        {
            Ok(()) => {
                if let (Some(note), Some(cid)) = (&move_note, conversation_id_for_status) {
                    crate::session_move::note_delivered(&db.conn, cid, note).await;
                }
                if let Some(notes) = &notes {
                    crate::session_notes::delivered(&db.conn, notes).await;
                }
                // The prompt reached the agent: surface it to the chat-channel
                // "user message" event feed. Notification-only — never gates the
                // send result.
                if let Some(text_preview) = user_prompt_preview {
                    emit_with_state(
                        &state_arc,
                        &emitter,
                        AcpEvent::UserPromptSent { text_preview },
                    )
                    .await;
                }
                if let (Some(cid), Some(title)) =
                    (conversation_id_for_status, first_prompt_title)
                {
                    match conversation_service::seed_auto_title_if_empty(&db.conn, cid, title)
                        .await
                    {
                        Ok(true) => {
                            crate::commands::conversations::emit_conversation_upsert(
                                &emitter, &db.conn, cid,
                            )
                            .await;
                            if let Some(ccm) = self.chat_channel() {
                                crate::commands::conversations::spawn_sync_conversation_title_until_current(
                                    db.conn.clone(),
                                    ccm,
                                    cid,
                                );
                            }
                        }
                        Ok(false) => {}
                        Err(e) => tracing::warn!(
                            conversation_id = cid,
                            error = %e,
                            "[manager] first-prompt title seed failed"
                        ),
                    }
                }
                Ok(conversation_id_for_status)
            }
            Err(send_err) => {
                if let Some(cid) = conversation_id_for_status {
                    match conversation_service::update_status(
                        &db.conn,
                        cid,
                        ConversationStatus::Cancelled,
                    )
                    .await
                    {
                        Ok(_) => {
                            emit_with_state(
                                &state_arc,
                                &emitter,
                                AcpEvent::ConversationStatusChanged {
                                    conversation_id: cid,
                                    status: ConversationStatus::Cancelled,
                                },
                            )
                            .await;
                        }
                        Err(rollback_err) => {
                            // Best-effort: original send error is the load-bearing
                            // signal; rollback failure is logged but not surfaced.
                            tracing::error!(
                                "[ACP][ERROR] failed to mark conversation {cid} cancelled \
                                 after send failure (original={send_err}): {rollback_err}"
                            );
                        }
                    }
                }
                Err(send_err)
            }
        }
    }

    pub async fn set_mode(&self, conn_id: &str, mode_id: String) -> Result<(), AcpError> {
        self.note_client_interaction(conn_id).await;
        let cmd_tx = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            conn.cmd_tx.clone()
        };
        cmd_tx
            .send(ConnectionCommand::SetMode {
                mode_id,
                reply: None,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)
    }

    /// [`Self::set_mode`], then wait for the agent's answer to this request —
    /// see [`SetterOutcome`] for why the broadcasts cannot stand in for it.
    /// Unbounded: the caller sets the deadline. A connection that ends before
    /// answering drops the reply and reads as `ProcessExited`; an agent error
    /// is `Protocol`.
    pub async fn set_mode_and_wait(
        &self,
        conn_id: &str,
        mode_id: String,
    ) -> Result<SetterOutcome, AcpError> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.cmd_sender(conn_id)
            .await?
            .send(ConnectionCommand::SetMode {
                mode_id,
                reply: Some(tx),
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        Self::await_setter_reply(rx).await
    }

    pub async fn set_config_option(
        &self,
        conn_id: &str,
        config_id: String,
        value_id: String,
    ) -> Result<(), AcpError> {
        self.note_client_interaction(conn_id).await;
        let cmd_tx = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            conn.cmd_tx.clone()
        };
        cmd_tx
            .send(ConnectionCommand::SetConfigOption {
                config_id,
                value_id,
                reply: None,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)
    }

    /// [`Self::set_config_option`], then wait for the agent's answer, as
    /// [`Self::set_mode_and_wait`].
    pub async fn set_config_option_and_wait(
        &self,
        conn_id: &str,
        config_id: String,
        value_id: String,
    ) -> Result<SetterOutcome, AcpError> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.cmd_sender(conn_id)
            .await?
            .send(ConnectionCommand::SetConfigOption {
                config_id,
                value_id,
                reply: Some(tx),
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        Self::await_setter_reply(rx).await
    }

    /// Settle the pending restore of `config_id` on a connection (see
    /// `acp::config_restore`): try the conversation's value again, or `keep`
    /// what the session runs. Waits for the loop's answer: whether nothing is
    /// pending for the option any more.
    pub async fn resolve_config_restore(
        &self,
        conn_id: &str,
        config_id: String,
        keep: bool,
    ) -> Result<bool, AcpError> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.cmd_sender(conn_id)
            .await?
            .send(ConnectionCommand::ResolveConfigRestore {
                config_id,
                keep,
                reply: tx,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        // The loop dropped the reply unanswered: the connection ended.
        rx.await.map_err(|_| AcpError::ProcessExited)
    }

    async fn cmd_sender(
        &self,
        conn_id: &str,
    ) -> Result<tokio::sync::mpsc::Sender<ConnectionCommand>, AcpError> {
        let connections = self.connections.lock().await;
        connections
            .get(conn_id)
            .map(|conn| conn.cmd_tx.clone())
            .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))
    }

    async fn await_setter_reply(
        rx: tokio::sync::oneshot::Receiver<Result<SetterOutcome, String>>,
    ) -> Result<SetterOutcome, AcpError> {
        match rx.await {
            Ok(Ok(outcome)) => Ok(outcome),
            Ok(Err(message)) => Err(AcpError::Protocol(message)),
            // The loop dropped the reply unanswered: the connection ended.
            Err(_) => Err(AcpError::ProcessExited),
        }
    }

    /// Pause or clear the session's active goal via the connection loop
    /// (codex-acp #293; the provider-neutral `_session/goal` since codex 1.2 /
    /// claude 0.66). Looked up by connectionId; the loop sources the sessionId
    /// from the live session, so callers only supply the action.
    ///
    /// STOPS THE RUNNING TURN TOO, for adapters whose control request travels
    /// out of band (see `registry::goal_control_is_out_of_band`). Without that,
    /// the button is a lie: codex's pause/clear are pure app-server metadata
    /// that only take hold at the next idle point, so the user clicks 暂停 and
    /// watches the agent keep working — the whole reason the goal card's
    /// controls were once ripped out.
    ///
    /// Two conditions guard it, and neither is "is a turn running?":
    /// * the goal must have been ACTIVE when the user clicked
    ///   (`SessionState.goal_active`, read before the request goes out). An
    ///   active goal is the thing driving the work, so stopping the work is
    ///   what the click means. A PAUSED goal drives nothing — clearing one is
    ///   housekeeping, and must never abort a turn the user started themselves
    ///   in the meantime.
    /// * the control must have LANDED. The loop reports that back over a
    ///   oneshot; a rejected request (or a closed channel) leaves the turn
    ///   alone, so a goal that is still `active` never gets its work killed
    ///   only to have codex resume it at the next idle point. The round-trip
    ///   also makes the interrupt strictly second: the goal is already
    ///   non-active when the abort lands, so nothing auto-continues on the way
    ///   out.
    ///
    /// Liveness deliberately does NOT gate it. `ConnectionStatus::Prompting`
    /// (and `turn_in_flight` with it) tracks turns CODEG started, and a goal
    /// loop's continuations are started by codex itself — detached turns no host
    /// request owns — so gating on them would skip the interrupt in exactly the
    /// case that motivated this. Any post-hoc read is unsound anyway: by the
    /// time the manager acts on it the turn it described may have ended. With
    /// the goal known active, the interrupt means precisely "press Stop on the
    /// user's behalf": `cancel()`'s row write is CAS'd from `InProgress`, a
    /// `session/cancel` with nothing running is a no-op, and its permission
    /// drain / delegation cascade are the semantics the Stop button already has
    /// (including its own turn-boundary race, which is not made worse here).
    ///
    /// Awaiting the round-trip is deliberate and cheap — an out-of-band control
    /// is a plain RPC that returns without waiting for the turn. It is NOT
    /// cancellation-shielded (unlike `submit_feedback_native`): a caller that
    /// disappears mid-await simply doesn't get the follow-up interrupt, which is
    /// the pre-existing behavior, never worse. The control itself is owned by
    /// the loop from the moment it is enqueued.
    pub async fn goal_control(
        &self,
        db: &DatabaseConnection,
        conn_id: &str,
        action: GoalControlAction,
    ) -> Result<(), AcpError> {
        let (cmd_tx, agent_type, state_arc) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (conn.cmd_tx.clone(), conn.agent_type, conn.state.clone())
        };
        // Read the goal state as it was when the user clicked — reading it after
        // the round-trip would see the transition we just asked for.
        let interrupts = crate::acp::registry::goal_control_is_out_of_band(agent_type)
            && state_arc.read().await.goal_active;
        // Only ask for an answer when it would change what we do next.
        let (reply_tx, reply_rx) = if interrupts {
            let (tx, rx) = tokio::sync::oneshot::channel();
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };
        cmd_tx
            .send(ConnectionCommand::GoalControl {
                action,
                reply: reply_tx,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;

        let Some(reply_rx) = reply_rx else {
            return Ok(());
        };
        if !matches!(reply_rx.await, Ok(true)) {
            return Ok(());
        }
        tracing::info!(
            "[ACP] goal {:?} landed; interrupting so the work stops now connection={}",
            action,
            conn_id
        );
        self.cancel(db, conn_id).await
    }

    /// Stop one AIR async task (`_session/async_task/stop`).
    ///
    /// Returns the adapter's own verdict, not "the request went through": it
    /// answers `false` for a task it declines to stop. Unshielded, unlike
    /// `submit_feedback_native` — there is nothing to persist on this path, so a
    /// caller that disconnects mid-await leaves no half-written state, and the
    /// user-visible result arrives on the session channel regardless of who is
    /// still listening for the reply.
    ///
    /// The task id is NOT pre-validated against `SessionState.async_tasks`. The
    /// adapter owns that table's real lifecycle (its `claimStop` already refuses
    /// unknown, terminal, and already-stopping tasks), and a local check could
    /// only ever be staler than the adapter's — it would turn a race into a
    /// silent no-op rather than the `false` the caller can report.
    pub async fn stop_async_task(&self, conn_id: &str, task_id: &str) -> Result<bool, AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?
                .cmd_tx
                .clone()
        };
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        cmd_tx
            .send(ConnectionCommand::StopAsyncTask {
                task_id: task_id.to_string(),
                reply: reply_tx,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        reply_rx
            .await
            .map_err(|_| AcpError::protocol("Async task stop reply channel closed".to_string()))?
    }

    /// Ask a side question (`/btw`) on a live connection: the agent answers it
    /// from the session's context without tools, and nothing of it reaches
    /// the transcript (see `acp::side_question`).
    ///
    /// Takes no prompt lock and checks no turn on purpose: a side question
    /// runs beside whatever the session is doing — mid-turn is the case it
    /// exists for — and the connection loop hands it to a task of its own, so
    /// the running turn goes on undisturbed. A connection still opening is
    /// waited for (bounded): only an open session can answer, and whether its
    /// adapter can is known only after `initialize`.
    pub async fn side_question(
        &self,
        conn_id: &str,
        question: String,
        history: Vec<crate::acp::side_question::SideQuestionExchange>,
    ) -> Result<crate::acp::side_question::SideQuestionReply, AcpError> {
        let phase = match self.attach_phase_of(conn_id).await {
            None => None,
            Some(phase) if !phase.is_attaching() => Some(phase),
            Some(_) => {
                self.wait_until_attached(conn_id, SIDE_QUESTION_ATTACH_WAIT)
                    .await
            }
        };
        match phase {
            None => return Err(AcpError::ConnectionNotFound(conn_id.into())),
            Some(AttachPhase::Ready) => {}
            Some(AttachPhase::Failed) => {
                return Err(AcpError::SideQuestionFailed(
                    "The session could not be opened, so nothing can answer the side question."
                        .to_string(),
                ))
            }
            Some(_) => {
                return Err(AcpError::SideQuestionFailed(
                    "The session is still opening. Ask again in a moment.".to_string(),
                ))
            }
        }
        let (cmd_tx, state) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (conn.cmd_tx.clone(), conn.state.clone())
        };
        if !state.read().await.codeg_extensions.side_question {
            return Err(AcpError::SideQuestionUnsupported);
        }
        // Counted from before the request goes out until its answer is back
        // (or whoever asked gave up): the connection is busy meanwhile, and
        // its idle allowance starts over once the answer is in, so the next
        // question of a quick series finds it still up.
        let _in_flight = SideQuestionInFlight::start(state).await;
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        cmd_tx
            .send(ConnectionCommand::SideQuestion {
                question,
                history,
                reply: reply_tx,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)?;
        // The reply's sender is dropped only when the connection loop is gone
        // before it handed the question on: the session ended mid-question.
        reply_rx
            .await
            .map_err(|_| AcpError::SideQuestionInterrupted)?
    }

    /// Record a client's report that it showed (or the user accepted) the
    /// connection's prompt suggestion `id`, and return the `app_metadata`
    /// counters it adds to: none for a prediction already counted, a stale
    /// one, or one this connection never published (see
    /// `acp::prompt_suggestions::SuggestionReports`).
    pub async fn record_prompt_suggestion_report(
        &self,
        conn_id: &str,
        id: u64,
        action: crate::acp::prompt_suggestions::SuggestionAction,
    ) -> Result<Vec<&'static str>, AcpError> {
        let state = self
            .get_state(conn_id)
            .await
            .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
        let counters = state
            .write()
            .await
            .record_prompt_suggestion_report(id, action);
        Ok(counters)
    }

    /// Send an edited message in place of the one it replaces: as
    /// [`Self::send_prompt_linked_with_message_id`], but the session is first
    /// cut back to just before that message (`_session/rewind`, see
    /// `crate::acp::rewind`) — in the same call and under the same prompt lock
    /// as the admission, so the edited message is the cut session's next turn.
    /// A declined rewind is [`AcpError::RewindRefused`] and sends nothing.
    #[allow(clippy::too_many_arguments)]
    pub async fn send_prompt_linked_rewinding(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
        client_message_id: Option<String>,
        rewind: crate::acp::rewind::RewindTarget,
    ) -> Result<Option<i32>, AcpError> {
        self.send_prompt_linked_full(
            db,
            conn_id,
            blocks,
            folder_id,
            conversation_id,
            None,
            client_message_id,
            PromptTalk::default(),
            Vec::new(),
            None,
            None,
            Some(rewind),
        )
        .await
    }

    /// The rewind half of [`Self::send_prompt_linked_rewinding`]; the caller
    /// holds the prompt lock and has checked that no turn is in flight.
    ///
    /// The message is named by its agent id (`MessageTurn::agent_message_id`)
    /// and checked by its text against a fresh parse of the transcript.
    /// Protocol only: the transcript is the agent's, and the conversation row
    /// does not change (it still names the same session). The hold named
    /// `hold_token` is set before the rewind goes out and stays only when it
    /// cut the session; the edited prompt's admission releases it.
    async fn rewind_locked(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        state_arc: &Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
        conversation_id: Option<i32>,
        target: &crate::acp::rewind::RewindTarget,
        hold_token: &str,
    ) -> Result<crate::acp::rewind::RewindOutcome, AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?
                .cmd_tx
                .clone()
        };
        // A reopened conversation is bound to its row (`selection`) before
        // its first prompt links it; either names the transcript to read.
        let (conversation_id, supported) = {
            let state = state_arc.read().await;
            (
                conversation_id
                    .or(state.conversation_id)
                    .or(state.selection_conversation_id),
                state.rewind_supported,
            )
        };
        if !supported {
            return Err(AcpError::protocol(
                "This agent does not support editing a sent message".to_string(),
            ));
        }
        let conversation_id = conversation_id.ok_or_else(|| {
            AcpError::protocol("Editing a message requires a saved conversation".to_string())
        })?;

        let (detail, _) = crate::commands::conversations::get_folder_conversation_with_text(
            &db.conn,
            conversation_id,
            crate::parsers::codex::CodexText::Display,
        )
        .await
        .map_err(|e| {
            AcpError::protocol(format!(
                "Cannot read the conversation to locate the message to edit: {e}"
            ))
        })?;
        let cursor_id = match crate::acp::rewind::resolve_rewind_point(
            &detail.turns,
            &target.agent_message_id,
            &target.text,
        )? {
            crate::acp::rewind::RewindPoint::Cursor(cursor_id) => cursor_id,
            // The transcript already says the agent can't cut there (a
            // forked Codex thread's inherited history or its first own
            // message, a history codex can't revert): refused without a
            // round trip, nothing held and nothing sent.
            crate::acp::rewind::RewindPoint::Blocked(reason) => {
                tracing::info!("[ACP] rewind not sent: the transcript rules it out ({reason})");
                return Ok(crate::acp::rewind::RewindOutcome::refused(reason));
            }
        };

        state_arc.write().await.rewind_hold =
            Some(crate::acp::rewind::RewindHold::new(hold_token.to_string()));
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        let outcome = match cmd_tx
            .send(ConnectionCommand::Rewind {
                cursor_id,
                reply: reply_tx,
            })
            .await
        {
            Ok(()) => reply_rx
                .await
                .map_err(|_| AcpError::protocol("Rewind reply channel closed".to_string()))
                .and_then(|r| r),
            Err(_) => Err(AcpError::ProcessExited),
        };
        if !matches!(outcome, Ok(ref o) if o.rewound) {
            state_arc.write().await.rewind_hold = None;
        }
        outcome
    }

    /// Apply a Google Antigravity Bypass permissions switch now instead of
    /// when the running turn ends (see `acp::antigravity_bypass`): mark the
    /// switch, stop that turn — the switch's restart follows its end — and,
    /// once the agent is back, continue the conversation with the prompt a
    /// stopped session's Continue sends. Between turns the restart already
    /// runs at once. Whether a switch was waiting.
    pub async fn antigravity_bypass_restart_now(
        &self,
        db: &AppDatabase,
        conn_id: &str,
    ) -> Result<bool, AcpError> {
        let (state, emitter) = self
            .get_state_and_emitter(conn_id)
            .await
            .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
        let (turn, relaunches, folder_id, conversation_id) = {
            let mut s = state.write().await;
            if s.agent_type != AgentType::Antigravity
                || !s.antigravity_bypass.request_restart_now()
            {
                return Ok(false);
            }
            (
                s.turn_in_flight.then_some(s.turns_completed),
                s.antigravity_bypass.relaunches,
                s.folder_id,
                s.conversation_id,
            )
        };
        crate::acp::connection::emit_antigravity_bypass_state(&state, &emitter, false).await;
        let Some(turn) = turn else {
            return Ok(true);
        };
        tracing::info!(
            "[ACP] conn={conn_id}: stopping the running turn to apply Google Antigravity's Bypass \
             permissions switch now"
        );
        self.interrupt_turn_if(conn_id, turn).await?;
        let manager = self.clone_ref();
        let db = AppDatabase {
            conn: db.conn.clone(),
        };
        let conn_id = conn_id.to_string();
        tokio::spawn(async move {
            manager
                .continue_after_antigravity_bypass_restart(
                    &db,
                    &conn_id,
                    turn,
                    relaunches,
                    folder_id,
                    conversation_id,
                )
                .await;
        });
        Ok(true)
    }

    /// The second half of [`Self::antigravity_bypass_restart_now`]: wait for
    /// the agent to be relaunched past `relaunches`, then — when it was the
    /// stop that ended `turn`, not the turn finishing by itself first — send
    /// the continuation through the normal prompt path. The restarted
    /// connection holds the prompt until its resumed session takes commands.
    async fn continue_after_antigravity_bypass_restart(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        turn: u64,
        relaunches: u64,
        folder_id: Option<i32>,
        conversation_id: Option<i32>,
    ) {
        const WAIT: Duration = Duration::from_secs(120);
        let deadline = tokio::time::Instant::now() + WAIT;
        let stopped_by_us = loop {
            let Some(state) = self.get_state(conn_id).await else {
                return;
            };
            {
                let s = state.read().await;
                if s.antigravity_bypass.relaunches > relaunches {
                    break s.cancel_applied_for_turn == Some(turn);
                }
            }
            if tokio::time::Instant::now() >= deadline {
                tracing::warn!(
                    "[ACP] conn={conn_id}: the Google Antigravity agent was not restarted within \
                     {}s; not continuing the conversation",
                    WAIT.as_secs()
                );
                return;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        };
        if !stopped_by_us {
            tracing::info!(
                "[ACP] conn={conn_id}: the turn ended by itself before the stop; nothing to continue"
            );
            return;
        }
        let blocks = vec![PromptInputBlock::Text {
            text: crate::acp::antigravity_bypass::RESTART_CONTINUE_PROMPT.to_string(),
        }];
        let message_id = format!("agy-bypass-continue-{}", uuid::Uuid::new_v4());
        match self
            .send_prompt_linked_with_message_id(
                db,
                conn_id,
                blocks,
                folder_id,
                conversation_id,
                None,
                Some(message_id),
            )
            .await
        {
            Ok(_) => tracing::info!(
                "[ACP] conn={conn_id}: continued the conversation after the Bypass permissions restart"
            ),
            // Someone sent a message first: that continues it.
            Err(AcpError::TurnInProgress) => {}
            Err(e) => tracing::warn!(
                "[ACP] conn={conn_id}: could not continue after the Bypass permissions restart: {e}"
            ),
        }
    }

    pub async fn cancel(&self, db: &DatabaseConnection, conn_id: &str) -> Result<(), AcpError> {
        self.send_cancel(db, conn_id, ConnectionCommand::Cancel)
            .await
    }

    /// Stop the running turn so another prompt can follow it straight away
    /// (a work task's guidance, see `work_task::engine::guide`). The same
    /// `Cancel` as [`Self::cancel`], minus its eager `Cancelled` write on the
    /// conversation row: the session is not being stopped, the next prompt
    /// marks it `InProgress` again, and that write — landing after it — would
    /// leave a running session shown as stopped.
    pub async fn interrupt_turn(&self, conn_id: &str) -> Result<(), AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?
                .cmd_tx
                .clone()
        };
        cmd_tx
            .send(ConnectionCommand::Cancel)
            .await
            .map_err(|_| AcpError::ProcessExited)
    }

    /// [`Self::interrupt_turn`] for one turn only: the turn whose
    /// `SessionState.turns_completed` is `expect_turns_completed`, as the
    /// connection sees it when it takes the command. A turn that ended
    /// meanwhile is not stopped, nor the one after it; one that is stopped
    /// shows in `SessionState.cancel_applied_for_turn`.
    pub async fn interrupt_turn_if(
        &self,
        conn_id: &str,
        expect_turns_completed: u64,
    ) -> Result<(), AcpError> {
        let cmd_tx = {
            let connections = self.connections.lock().await;
            connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?
                .cmd_tx
                .clone()
        };
        cmd_tx
            .send(ConnectionCommand::CancelTurn {
                expect_turns_completed,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)
    }

    /// Queue `command` — [`ConnectionCommand::Cancel`] or
    /// [`ConnectionCommand::StopWork`] — and settle the row the way a cancel
    /// does.
    async fn send_cancel(
        &self,
        db: &DatabaseConnection,
        conn_id: &str,
        command: ConnectionCommand,
    ) -> Result<(), AcpError> {
        let (cmd_tx, state_arc, emitter) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (
                conn.cmd_tx.clone(),
                conn.state.clone(),
                conn.emitter.clone(),
            )
        };
        cmd_tx
            .send(command)
            .await
            .map_err(|_| AcpError::ProcessExited)?;

        // Eagerly flip the row to `Cancelled` so the sidebar/tabs leave the
        // "running" state immediately. The agent typically replies with
        // `TurnComplete{cancelled}` which the lifecycle subscriber ignores,
        // and stays connected (so `handle_terminal_event` doesn't fire either)
        // — without this write the row would strand on `InProgress`.
        // CAS-guarded so we don't overwrite a `PendingReview`/`Completed`
        // status if the turn happened to end just before the user clicked.
        let conversation_id = state_arc.read().await.conversation_id;
        if let Some(cid) = conversation_id {
            // The user stopped this turn: if codeg exits before the agent
            // confirms, the next start must not resume it.
            if let Err(e) = conversation_service::mark_turn_cancelled_by_user(db, cid).await {
                tracing::warn!(
                    conversation_id = cid,
                    error = %e,
                    "[ACP] failed to record the user's stop for the auto-resume"
                );
            }
            match conversation_service::update_status_if(
                db,
                cid,
                ConversationStatus::InProgress,
                ConversationStatus::Cancelled,
            )
            .await
            {
                Ok(true) => {
                    emit_with_state(
                        &state_arc,
                        &emitter,
                        AcpEvent::ConversationStatusChanged {
                            conversation_id: cid,
                            status: ConversationStatus::Cancelled,
                        },
                    )
                    .await;
                }
                Ok(false) => {}
                Err(e) => {
                    tracing::error!(
                        "[ACP][ERROR] failed to mark conversation {cid} cancelled \
                         on user cancel (conn={conn_id}): {e}"
                    );
                }
            }
        }

        Ok(())
    }

    /// Answer a permission card as the person looking at it.
    pub async fn respond_permission(
        &self,
        conn_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<(), AcpError> {
        self.respond_permission_from(conn_id, request_id, option_id, PermissionAnswerOrigin::User)
            .await
    }

    /// Answer a permission card on behalf of `origin`. Queued, like every
    /// command: success means the connection has it, not that it took effect —
    /// the first answer wins, and `PermissionResolved` names whose that was.
    pub async fn respond_permission_from(
        &self,
        conn_id: &str,
        request_id: &str,
        option_id: &str,
        origin: PermissionAnswerOrigin,
    ) -> Result<(), AcpError> {
        if matches!(origin, PermissionAnswerOrigin::User) {
            self.note_client_interaction(conn_id).await;
        }
        let cmd_tx = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            conn.cmd_tx.clone()
        };
        cmd_tx
            .send(ConnectionCommand::RespondPermission {
                request_id: request_id.into(),
                option_id: option_id.into(),
                origin,
            })
            .await
            .map_err(|_| AcpError::ProcessExited)
    }

    /// Fork the agent's session and persist the resulting two-row layout in
    /// one backend call: the current row gets re-pointed at S2 (the forked
    /// session) with a `[Fork]` title prefix, and a freshly-created sibling
    /// row preserves the pre-fork (S1) history at `PendingReview`. Frontend
    /// no longer touches `external_id` or fork-related row creation —
    /// the wire `ForkResultInfo` carries `sibling_conversation_id` for tab/UI
    /// reconciliation.
    ///
    /// `mode` is what the fork is for: an edit of a past message
    /// ([`ForkMode::Edit`] / [`ForkMode::EditInPlace`]) refuses a fork point it
    /// cannot name instead of forking at the tail, and titles the two rows
    /// differently; [`ForkMode::EditInPlace`] also hides the sibling, so the
    /// user is left with the one conversation they edited — see [`ForkMode`].
    pub async fn fork_session(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        // Caller-supplied linkage for a connection that resumed a historical
        // conversation but hasn't sent a prompt through it yet. Such a
        // connection is bound to its session via `session_id` (resume) but its
        // conversation ROW isn't linked until the first prompt fires
        // `ConversationLinked` (see `send_prompt_linked`). A fork-send forks
        // BEFORE that first prompt, so without adopting the row here the fork
        // would reject as unlinked. Ignored when the connection is already
        // linked (the common new-conversation-then-fork path), and both must be
        // `Some` to link (a `conversation_id` needs its `folder_id`, mirroring
        // `send_prompt_linked`'s Branch A contract).
        link_conversation_id: Option<i32>,
        link_folder_id: Option<i32>,
        // Fork at this rendered turn instead of at the tail ("fork from here").
        // Resolved to an agent-specific `ForkPoint` below; a turn this agent
        // cannot name simply forks at the tail, which is what fork-send has
        // always done — unless `mode` is `Edit`, which refuses instead, or the
        // turn is a historical Codex reply (see `fork::requested_fork_point`).
        fork_from_turn_id: Option<String>,
        mode: ForkMode,
    ) -> Result<ForkResultInfo, AcpError> {
        let (state_arc, cmd_tx, emitter) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (
                conn.state.clone(),
                conn.cmd_tx.clone(),
                conn.emitter.clone(),
            )
        };

        // Serialize the fork against concurrent prompts on this connection via
        // the same per-connection `prompt_lock` that `send_prompt`/
        // `send_prompt_linked` hold. A fork re-points the live session, so a
        // prompt must never start a turn underneath it. The lock is held for the
        // WHOLE operation (gate check → enqueue → protocol round-trip →
        // persistence); because the LOCK (not a flag) provides the exclusion,
        // the fork never SETS `turn_in_flight`, so there is no flag a dropped
        // future could strand and no window where a prompt's side effects (row
        // create / InProgress) commit only to lose the gate to a fork and roll
        // back to `Cancelled`.
        let prompt_lock = self.clone_prompt_lock(conn_id).await?;
        let prompt_guard = prompt_lock.lock_owned().await;

        // An in-place fork forks the connection's LIVE session at a reply
        // named from the conversation's transcript, then moves that row to the
        // fork. Both only line up when the live session is the row's own, so
        // check it first — under the prompt lock, and before the row is
        // linked: a connection that opened a brand-new session for a
        // conversation whose session id it did not know yet would otherwise
        // be linked to that row for good, and the agent asked to fork a
        // session that has no such reply ("Session … not found").
        if let Some(reason) =
            Self::fork_session_mismatch(db, &state_arc, link_conversation_id).await
        {
            tracing::warn!(connection_id = %conn_id, "[ACP] fork refused: {reason}");
            return Err(AcpError::ForkSessionMismatch(reason));
        }

        // Link the conversation row on demand, under the prompt lock so it
        // can't race a concurrent first prompt. A conversation opened from
        // history resumes via `session_id`, but its row is bound to the
        // connection only when the first prompt fires `ConversationLinked`;
        // fork-send forks first, so adopt the caller-supplied row here (the
        // same existing-row path as `send_prompt_linked` Branch A). No-op when
        // already linked, or when the caller didn't supply both ids (the check
        // below then rejects, unchanged).
        if state_arc.read().await.conversation_id.is_none() {
            if let (Some(cid), Some(fid)) = (link_conversation_id, link_folder_id) {
                self.selection
                    .take_authority_on_link(conn_id, &state_arc, cid)
                    .await;
                emit_with_state(
                    &state_arc,
                    &emitter,
                    AcpEvent::ConversationLinked {
                        conversation_id: cid,
                        folder_id: fid,
                        parent_conversation_id: None,
                        parent_tool_use_id: None,
                    },
                )
                .await;
            }
        }

        // Fork requires a linked conversation row — the sibling we're about
        // to create exists to preserve THIS row's pre-fork history. Without
        // a current row, fork would either orphan S1 or violate the
        // no-pre-prompt-row invariant.
        let conversation_id = state_arc.read().await.conversation_id.ok_or_else(|| {
            AcpError::protocol("fork_session requires a linked conversation row".to_string())
        })?;

        // Resolve the fork point BEFORE the cancellation shield below: this is
        // a read-only parse, so a caller that disappears here has changed
        // nothing. For a plain fork, failing to resolve is not an error — it
        // degrades to the tail fork rather than refusing the user's click —
        // except that a historical Codex point must not silently select a
        // later tail. An edit refuses instead (see `ForkMode::Edit`), and doing
        // it here means the agent was never asked to fork at all.
        let fork_point = match fork_from_turn_id {
            None if mode.is_edit() => {
                return Err(AcpError::ForkPointUnresolved(
                    "no reply to fork at was named".to_string(),
                ));
            }
            None => None,
            Some(turn_id) => {
                let adapter = fork_adapter_of(&*state_arc.read().await);
                let agent_type = adapter.agent_type;
                // Codex's agent text as Codex stored it, which is what its
                // fork point hashes.
                let turns = crate::commands::conversations::get_folder_conversation_with_text(
                    &db.conn,
                    conversation_id,
                    crate::parsers::codex::CodexText::Fork,
                )
                .await
                .map(|(detail, _)| detail.turns)
                .map_err(|e| e.to_string());
                if let Err(e) = &turns {
                    tracing::warn!(
                        connection_id = %conn_id,
                        turn_id = %turn_id,
                        ?mode,
                        "[ACP] could not read the conversation to resolve a fork point ({e})"
                    );
                }
                let point = crate::acp::fork::settle_fork_point(
                    turns.as_deref().map_err(String::as_str),
                    &turn_id,
                    adapter,
                    mode,
                )?;
                if point.is_none() {
                    tracing::info!(
                        connection_id = %conn_id,
                        turn_id = %turn_id,
                        agent = %agent_type,
                        "[ACP] no fork point for this turn; forking at the tail"
                    );
                }
                point
            }
        };

        // Reject if a turn is already in flight. `prompt_lock` is FREE between a
        // prompt's enqueue and its `TurnComplete` (it is released the moment the
        // command is queued), so the lock alone can't catch a turn the loop is
        // mid-processing — only the gate can. We CHECK the gate (bouncing with
        // `TurnInProgress` so the caller re-queues) under the prompt lock, where
        // the loop is the only writer and the value can't flip to true
        // underneath us, but we never SET it: not setting the gate is precisely
        // why a dropped fork can't wedge the connection.
        if state_arc.read().await.turn_in_flight {
            tracing::debug!(
                connection_id = %conn_id,
                "[ACP] fork rejected: a turn is already in flight"
            );
            return Err(AcpError::TurnInProgress);
        }
        // A session cut for an edited message waits for it (`RewindHold`): a
        // fork now would move the connection off the session it was cut on.
        if crate::acp::rewind::hold_blocks(state_arc.read().await.rewind_hold.as_ref(), None) {
            return Err(AcpError::TurnInProgress);
        }

        // CANCELLATION SHIELD. Up to here the fork is side-effect-free: if THIS
        // future is dropped now (e.g. an HTTP client disconnecting mid-fork), the
        // `prompt_guard` drops and nothing happened. But the instant we enqueue
        // `ConnectionCommand::Fork`, the connection loop executes the agent
        // `session/fork` and re-points the live session to S2 REGARDLESS of
        // whether this caller survives — `handle_fork_or_exit` ignores a dead
        // reply channel and still attaches + emits `SessionStarted{S2}`. So the
        // DB persistence (sibling row preserving S1 + `[Fork]` title) must NOT be
        // tied to this future; otherwise a dropped caller would strand the live
        // session on S2 with the pre-fork S1 history orphaned and no sibling row.
        // We run enqueue → reply → persist → emit in a DETACHED task that OWNS
        // the `prompt_guard`: dropping this future no longer aborts the
        // persistence — it runs to completion and only then releases the lock.
        // We await the task's handle purely to hand the result back to a live
        // caller; the result is harmlessly discarded if the caller is gone.
        let db_conn = db.conn.clone();
        let conn_id_for_task = conn_id.to_string();
        let selection = self.selection.clone();
        let handle = tokio::spawn(async move {
            // Holding the owned guard for the whole task is what shields the
            // persistence from caller cancellation.
            let _prompt_guard = prompt_guard;
            let outcome: Result<ForkResultInfo, AcpError> = async {
                // Protocol-only round trip — no DB writes inside the loop.
                let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
                cmd_tx
                    .send(ConnectionCommand::Fork {
                        fork_point,
                        reply: reply_tx,
                    })
                    .await
                    .map_err(|_| AcpError::ProcessExited)?;
                let protocol_result = reply_rx
                    .await
                    .map_err(|_| AcpError::protocol("Fork reply channel closed".to_string()))??;

                let forked_session_id = protocol_result.forked_session_id;
                let original_session_id = protocol_result.original_session_id;

                // A branch hands the critical mark to the sibling, and the
                // watchdog's state for this row — an alert waiting for an
                // acknowledgement, the acknowledgement, the timing — goes with
                // it. Held from before the write, so no watchdog pass applies
                // a read of the critical rows that straddles it; a failed
                // write releases it with nothing moved.
                let critical_move =
                    (mode == ForkMode::Branch).then(crate::acp::critical_watch::hold_for_move);
                // The re-pointed row is written only while this connection
                // holds its selection write authority (`acp::selection`) —
                // checked and written under the persister lock, so a newer
                // writer cannot bind and save in between.
                let owners = selection.lock().await;
                let write_current = owners
                    .get(&conversation_id)
                    .is_some_and(|owner| owner == &conn_id_for_task);
                let sibling_id = Self::persist_fork_outcome(
                    &db_conn,
                    conversation_id,
                    forked_session_id.clone(),
                    original_session_id.clone(),
                    mode,
                    Some(protocol_result.inherited_selection.to_json()),
                    write_current,
                )
                .await;
                drop(owners);
                let sibling_id = sibling_id?;
                if let Some(hold) = critical_move {
                    hold.moved(&emitter, conversation_id, sibling_id);
                }

                Self::broadcast_fork_rows(&emitter, &db_conn, conversation_id, sibling_id, mode)
                    .await;

                // Codex lists every thread, a fork under its parent's first
                // message: name both after their rows, and take a sibling
                // codeg hides off Codex's list as well.
                crate::acp::codex_threads::after_in_place_fork(
                    &db_conn,
                    conversation_id,
                    sibling_id,
                    mode == ForkMode::EditInPlace,
                )
                .await;
                // A forked ask's sibling hangs off the same conversation, whose
                // `child_count` (its sidebar chevron) just grew — re-broadcast
                // it too.
                if let Ok(sibling) =
                    crate::db::service::conversation_service::get_by_id(&db_conn, sibling_id)
                        .await
                {
                    if let Some(parent_id) = sibling.parent_id {
                        crate::commands::conversations::emit_conversation_upsert(
                            &emitter, &db_conn, parent_id,
                        )
                        .await;
                    }
                }

                Ok(ForkResultInfo {
                    forked_session_id,
                    original_session_id,
                    sibling_conversation_id: sibling_id,
                })
            }
            .await;
            // Surface failures even when the caller is gone (the detached task's
            // Result would otherwise be dropped silently).
            if let Err(ref e) = outcome {
                tracing::error!("[ACP][ERROR] fork persistence failed (conn={conn_id_for_task}): {e}");
            }
            outcome
        });

        match handle.await {
            Ok(result) => result,
            Err(join_err) => {
                tracing::error!(
                    "[ACP][ERROR] fork persistence task did not complete (conn={conn_id}): \
                     {join_err}"
                );
                Err(AcpError::protocol(format!(
                    "fork persistence task did not complete: {join_err}"
                )))
            }
        }
    }

    /// Why an in-place fork must not run on this connection, if it must not:
    /// the connection is linked to another conversation than the caller's, or
    /// it runs an agent session that is not the conversation's own.
    ///
    /// The conversation is the one the connection is linked to, else the
    /// caller's (`requested_conversation_id`, the row a not-yet-linked
    /// connection is about to adopt). Its session is the row's `external_id`.
    /// The connection runs it when it is the live session, a transcript that
    /// session rolled over to (a Claude `/clear`), or one the live session
    /// continues (a custom agent that forgot it), or — still opening — when it
    /// is the session the connection was spawned to reopen.
    ///
    /// Only a known difference refuses. A row that cannot be read, a row with
    /// no session yet and a connection that has confirmed no session yet are
    /// left to the steps after this one, as before.
    async fn fork_session_mismatch(
        db: &AppDatabase,
        state_arc: &Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
        requested_conversation_id: Option<i32>,
    ) -> Option<String> {
        let (linked, agent_type) = {
            let s = state_arc.read().await;
            (s.conversation_id, s.agent_type)
        };
        if let (Some(linked), Some(requested)) = (linked, requested_conversation_id) {
            if linked != requested {
                return Some(format!(
                    "This connection belongs to conversation {linked}, not to conversation \
                     {requested}, so it cannot fork it. Reopen the conversation and fork again."
                ));
            }
        }
        let conversation_id = linked.or(requested_conversation_id)?;
        let row_session = conversation_service::get_by_id(&db.conn, conversation_id)
            .await
            .ok()?
            .external_id?;
        let (live, opening) = {
            let s = state_arc.read().await;
            if s.represents_session(&row_session) {
                return None;
            }
            (
                s.external_id.clone(),
                s.requested_session_id
                    .clone()
                    .filter(|_| s.attach_phase.is_attaching()),
            )
        };
        match (live, opening) {
            (Some(live), _) => {
                if crate::acp::continued_session_ids(agent_type, &live).contains(&row_session) {
                    return None;
                }
                Some(format!(
                    "This connection runs agent session {live}, not the session of \
                     conversation {conversation_id} ({row_session}), so it cannot fork it. \
                     Reopen the conversation and fork again."
                ))
            }
            (None, Some(opening)) => Some(format!(
                "This connection is opening agent session {opening}, not the session of \
                 conversation {conversation_id} ({row_session}), so it cannot fork it. \
                 Reopen the conversation and fork again."
            )),
            (None, None) => None,
        }
    }

    /// Tell every client what a persisted fork did to the sidebar.
    ///
    /// A fork changes it in ways the rest of the system never sees otherwise:
    /// the current row's title (`[Fork] …`) and external_id (→ S2) changed, and
    /// a sibling row now holds S1. Both go out on `conversation://changed` so
    /// every other client converges in real time instead of waiting for a
    /// manual refresh. Both rows are roots; the upsert helper still guards
    /// `parent_id` internally.
    ///
    /// Under [`ForkMode::EditInPlace`] the sibling is announced as DELETED
    /// instead. It was born soft-deleted — or, when the lifecycle subscriber
    /// made it first, has just been turned so — and an upsert for it would be
    /// dropped silently, which is not enough: in that race the lifecycle side
    /// may already have broadcast it as a live row. The race is rare to begin
    /// with (the fork's reply reaches the persistence task before the
    /// connection even starts resuming the fork, and `SessionStarted` only
    /// follows the resume), and once the persistence has committed any later
    /// lifecycle upsert re-reads the row, finds it deleted and stays silent.
    async fn broadcast_fork_rows(
        emitter: &EventEmitter,
        db_conn: &DatabaseConnection,
        conversation_id: i32,
        sibling_id: i32,
        mode: ForkMode,
    ) {
        use crate::commands::conversations::{emit_conversation_deleted, emit_conversation_upsert};
        emit_conversation_upsert(emitter, db_conn, conversation_id).await;
        if mode == ForkMode::EditInPlace {
            emit_conversation_deleted(emitter, sibling_id);
        } else {
            emit_conversation_upsert(emitter, db_conn, sibling_id).await;
        }
    }

    /// Persist the two-row fork layout: re-point the current row at S2 under a
    /// locked `[Fork]` title prefix, and INSERT a sibling row preserving the
    /// pre-fork (S1) history at `PendingReview`, which inherits the original's
    /// title lock. Returns the sibling row id.
    ///
    /// An edit fork ([`ForkMode::Edit`]) names the rows the other way round:
    /// the current row — still the conversation the user is editing — keeps
    /// its title, now locked, and the sibling holding the original branch is
    /// titled `<title> (before edit)` under a lock. [`ForkMode::EditInPlace`]
    /// lays the rows out exactly the same way, then soft-deletes the sibling
    /// in the same transaction — whether it inserted it or adopted the one the
    /// lifecycle subscriber made — so the only conversation left visible is
    /// the one being edited.
    ///
    /// The critical mark (with its stall switch) splits the same way. A
    /// branch hands it to the sibling — the original's work is what the user
    /// marked, and an idle fork must not alert — and resets the forked row; an
    /// edit leaves it on the row being edited, with the sibling unmarked.
    /// [`Self::fork_session`] moves the watchdog's state for the row along
    /// with it.
    ///
    /// Whatever the mode, the current row's message-search rows go too: they
    /// were read from the session it just left, so search would keep finding
    /// text — the very message an edit replaces — that the row no longer
    /// shows. Its next indexer pass reads the forked session instead.
    ///
    /// Both titles outlive the per-turn auto-title backfill by design: neither
    /// the user's own name nor codeg's `[Fork] ` marker exists in the session
    /// file the backfill re-parses, so an unlocked row would silently revert to
    /// the parsed title on its next detail load.
    ///
    /// Factored out of [`fork_session`] so the cancellation-shielded task body
    /// stays readable. Everything runs in one transaction so a mid-sequence
    /// failure can't leak: if INSERT fails we don't re-point the current row at
    /// S2 (it stays bound to S1; the lifecycle subscriber's eventual
    /// `SessionStarted{S2}` write would still occur, but the user-visible row
    /// layout stays consistent until then). If the current-row UPDATE fails we
    /// never insert a sibling — no orphan.
    ///
    /// The transaction is deliberately WRITE-FIRST. SeaORM's SQLite backend
    /// always opens a transaction with a plain (deferred) `BEGIN` — access mode
    /// isn't configurable per-transaction for SQLite — so a transaction that
    /// LED with the `SELECT` of the current row would take a read snapshot
    /// first; if any other pooled connection commits a write before this
    /// transaction's later UPDATE (routine under this app's concurrent
    /// multi-conversation load), SQLite can't promote that now-stale snapshot
    /// to a writer and fails the whole transaction with `SQLITE_BUSY_SNAPSHOT`
    /// (code 517) — surfaced to the user as "database is locked" even though
    /// nothing was actually deadlocked, and NOT retried by `busy_timeout` (that
    /// only covers ordinary lock contention). So the FIRST statement is a write
    /// (bump `updated_at`, which we want anyway and which claims the writer
    /// lock), and only THEN do we read the row. Reading under the held write
    /// lock has a second payoff: because no other writer can interpose between
    /// the read and the UPDATE/INSERT, the title/metadata we derive can't be a
    /// stale snapshot that a concurrent rename/soft-delete already superseded —
    /// the fork observes the latest committed row and never clobbers a newer
    /// title or forks from stale routing.
    ///
    /// The claim write is filtered on `deleted_at IS NULL` (the codebase-wide
    /// "live row" predicate). Forking a soft-deleted conversation would
    /// otherwise resurrect it as a fresh, visible sibling (`deleted_at = None`),
    /// so a claim that matches no LIVE row is treated as not-found and the whole
    /// fork aborts without writing anything.
    async fn persist_fork_outcome(
        db_conn: &DatabaseConnection,
        conversation_id: i32,
        forked_session_id: String,
        original_session_id: String,
        mode: ForkMode,
        // The selection the fork actually inherited (JSON
        // `ConversationSelection`), read in the connection loop. The sibling
        // always gets it — whichever path created it — and the re-pointed row
        // gets it when `write_current` (the connection owns its selection).
        inherited_selection: Option<String>,
        write_current: bool,
    ) -> Result<i32, AcpError> {
        use sea_orm::sea_query::Expr;
        use sea_orm::{ColumnTrait, QueryFilter};

        db_conn
            .transaction::<_, i32, sea_orm::DbErr>(|txn| {
                Box::pin(async move {
                    let now = chrono::Utc::now();

                    // WRITE FIRST — see the fn doc. Bumping `updated_at` is the
                    // transaction's opening statement so SQLite acquires the
                    // writer lock immediately instead of taking a deferred read
                    // snapshot it would later have to (and might fail to)
                    // promote. Filtered on `deleted_at IS NULL` so a soft-deleted
                    // conversation can't be forked back into a live sibling;
                    // `rows_affected == 0` means the row is gone OR deleted.
                    let claimed = conversation::Entity::update_many()
                        .col_expr(conversation::Column::UpdatedAt, Expr::value(now))
                        .filter(conversation::Column::Id.eq(conversation_id))
                        .filter(conversation::Column::DeletedAt.is_null())
                        .exec(txn)
                        .await?;
                    if claimed.rows_affected == 0 {
                        return Err(sea_orm::DbErr::Custom(format!(
                            "conversation {conversation_id} not found or already deleted"
                        )));
                    }

                    // Read UNDER the write lock: this SELECT sees the latest
                    // committed state and no other writer can interpose before
                    // this transaction finishes, so the derived title/metadata
                    // below can't be superseded by a concurrent rename/delete.
                    // The successful live-row claim above guarantees this returns
                    // Some; the `ok_or_else` is defensive.
                    let current = conversation::Entity::find_by_id(conversation_id)
                        .one(txn)
                        .await?
                        .ok_or_else(|| {
                            sea_orm::DbErr::Custom(format!(
                                "conversation {conversation_id} not found"
                            ))
                        })?;

                    let folder_id = current.folder_id;
                    let agent_type_str = current.agent_type.clone();
                    let git_branch = current.git_branch.clone();
                    // Which row carries which name depends on what the fork is
                    // for. A branch marks the row moving to the fork `[Fork] …`
                    // and hands the sibling the clean title. An edit keeps this
                    // row's name — it is still the conversation the user is
                    // editing — and marks the sibling instead. Either way the
                    // forked row's name is written back under a lock (below).
                    let (forked_title, sibling_title, sibling_title_locked) = match mode {
                        ForkMode::Branch => (
                            match current.title.as_deref() {
                                Some(title) => Some(crate::acp::fork::numbered_fork_title(
                                    title,
                                    folder_titles(txn, folder_id)
                                        .await?
                                        .iter()
                                        .map(String::as_str),
                                )),
                                None => None,
                            },
                            // The sibling keeps the name this row had, so a
                            // fork of a fork leaves `[Fork] X` where it was
                            // and moves on as `[Fork-2] X`, rather than
                            // handing the sibling a bare `X` that the
                            // original already wears.
                            current.title.clone(),
                            // The lock rides along with the title it protects:
                            // the sibling holds the pre-fork history of the
                            // very row the user renamed, so a hand-picked name
                            // has to stay locked there too. Born unlocked, the
                            // sibling's first detail load re-parses S1 and lets
                            // `refresh_auto_title` adopt the session-file title
                            // — the rename silently reverting on the
                            // conversation the fork was supposed to leave
                            // untouched. Inheriting (not forcing) keeps an
                            // auto-titled sibling eligible for later backfills.
                            current.title_locked,
                        ),
                        ForkMode::Edit | ForkMode::EditInPlace => {
                            let marked = current
                                .title
                                .as_deref()
                                .map(crate::acp::fork::before_edit_title);
                            // `(before edit)` is codeg's own, like `[Fork] `: no
                            // transcript carries it, so an unlocked sibling
                            // would lose it to the auto-title backfill on its
                            // first detail load and end up wearing the SAME
                            // name as the edited conversation. A titleless row
                            // has nothing to protect and keeps its lock as is.
                            let locked = marked.is_some() || current.title_locked;
                            (current.title.clone(), marked, locked)
                        }
                    };
                    // The sibling keeps the original's sidebar routing (a forked
                    // chat conversation must stay in the Chat group, a forked
                    // ask or check under the same conversation). `Delegate` is
                    // unreachable here — children are never forked from the
                    // UI — but a delegation is one tool call of its parent's,
                    // which the sibling is not, so it degrades to a root
                    // `Regular`.
                    let (sibling_kind, sibling_parent_id) = match current.kind {
                        ConversationKind::Delegate => (ConversationKind::Regular, None),
                        ConversationKind::Ask => (ConversationKind::Ask, current.parent_id),
                        ConversationKind::Check => (ConversationKind::Check, current.parent_id),
                        ref kind => (kind.clone(), None),
                    };
                    // The sibling keeps the history this row SHOWED, which is
                    // the session the row held until now. That is normally the
                    // one the agent forked — but after a Claude `/clear` the
                    // row follows the new transcript while the ACP session id
                    // stays put (see `TranscriptRolledOver` in the lifecycle
                    // subscriber), and it is that transcript, not the
                    // pre-`/clear` one the ACP id names, that holds the history
                    // the fork leaves behind. Handing the sibling the ACP id
                    // there would preserve the wrong conversation and leave the
                    // right one held by no row at all. When the lifecycle side
                    // has already moved this row to the fork, the row no
                    // longer says, and the agent's answer is all there is.
                    let preserved_session_id = match current.external_id.as_deref() {
                        Some(held) if held != forked_session_id => held.to_string(),
                        _ => original_session_id,
                    };
                    // An interruption the row still carries belonged to a turn
                    // at the tail — past the point an edit forks at, so on the
                    // branch the edit leaves behind. Left in place it would
                    // offer to "continue" a turn the edited conversation never
                    // had. (A branch may fork at the tail, and keep that turn.)
                    let clear_interruption = mode.is_edit()
                        && current.turn_state == Some(ConversationTurnState::Interrupted);
                    // The critical mark and its stall switch, as the sibling
                    // gets them. A branch is an exploration: the work the user
                    // marked is the original's, so the mark goes with it to the
                    // sibling and the forked row drops back to the defaults (an
                    // idle fork must not alert). An edit continues the very
                    // conversation the user marked, so the mark stays on this
                    // row and the branch it leaves behind is born unmarked.
                    let sibling_critical = match mode {
                        ForkMode::Branch => (current.critical, current.critical_stall),
                        ForkMode::Edit | ForkMode::EditInPlace => (false, true),
                    };
                    // The pre-fork history was started where the original was.
                    let source = current.source.clone();
                    // ...and was recorded in the directory the original
                    // remembers as its origin (a worktree it was re-parented
                    // out of, the scratch dir of a chat it was moved out of).
                    // The stale-id history fallback matches on it, and the chat
                    // scratch-dir GC keeps the directory alive while some row
                    // remembers it — so the sibling must carry it too, or
                    // deleting the original would leave the sibling's history
                    // (and the files the agent wrote) to be reclaimed.
                    let origin_cwd = current.origin_cwd.clone();

                    // UPDATE current row → S2. Writing external_id explicitly
                    // here closes the race against `refreshConversations()`
                    // after this fn returns; the lifecycle subscriber's later
                    // SessionStarted{S2} write is an idempotent no-op.
                    let mut active: conversation::ActiveModel = current.into();
                    if let Some(title) = forked_title {
                        active.title = Set(Some(title));
                        // ...and lock it. The `[Fork] ` marker is codeg's own —
                        // no parser derives it from a transcript — so on an
                        // unlocked row it survives only until the next detail
                        // load, where the auto-title backfill adopts the
                        // session-file title and the two rows this fork just
                        // created end up wearing the SAME name. Forking is a
                        // deliberate user action on a conversation the user
                        // named (or accepted the name of), so treating the
                        // result as user-set is honest; the cost is that the
                        // forked row stops tracking the session file's title,
                        // exactly as a rename would. A titleless row writes no
                        // title here and stays unlocked, so the backfill can
                        // still give it its first name.
                        //
                        // An edit writes back the name the row already had and
                        // locks it for a reason of its own: the forked
                        // transcript can carry a title of its own — the
                        // `ClaudeCode` adapter's fork stamps a custom title,
                        // `<title> (fork)`, into it — which the backfill would
                        // otherwise adopt on the next detail load, renaming the
                        // very conversation the edit was meant to continue.
                        active.title_locked = Set(true);
                    }
                    active.external_id = Set(Some(forked_session_id));
                    active.updated_at = Set(now);
                    if clear_interruption {
                        active.turn_state = Set(None);
                    }
                    if mode == ForkMode::Branch {
                        active.critical = Set(false);
                        active.critical_stall = Set(true);
                    }
                    if write_current && inherited_selection.is_some() {
                        active.selector_state = Set(inherited_selection.clone());
                    }
                    active.update(txn).await?;

                    // The row now reads a different session — see the fn doc.
                    // Its `updated_at` just moved, so the indexer re-reads it
                    // once it settles; this only keeps search from finding the
                    // departed session's text under it until then.
                    crate::db::service::message_search_service::forget_conversation(
                        txn,
                        conversation_id,
                    )
                    .await?;

                    // An in-place edit leaves the original branch on a row the
                    // user never sees: soft-deleted like a conversation they
                    // deleted themselves, and restorable the same way.
                    let hidden = mode == ForkMode::EditInPlace;

                    // The lifecycle subscriber may have got here first. Its
                    // `SessionStarted{S2}` handler now runs the guarded
                    // `bind_external_id`, which preserves S1 on its own row
                    // when nothing else holds it — and that race is real, not
                    // theoretical: the fork reply is sent to us BEFORE
                    // `handle_fork_or_exit` emits `SessionStarted{S2}` (see
                    // `connection.rs`), so this detached persistence task and
                    // the lifecycle worker run concurrently from that point.
                    //
                    // Inserting a second S1 row would not merely duplicate it:
                    // `idx_conversation_external_agent` is UNIQUE over
                    // `(external_id, agent_type)`, so the INSERT would fail and
                    // roll back the whole fork. Adopt whatever already holds S1
                    // instead and return ITS id — the caller feeds that straight
                    // into `ForkResultInfo.sibling_conversation_id` and the
                    // sidebar upsert, both of which must name a real row.
                    if let Some(existing) = conversation::Entity::find()
                        .filter(conversation::Column::ExternalId.eq(preserved_session_id.clone()))
                        .filter(conversation::Column::AgentType.eq(agent_type_str.clone()))
                        .filter(conversation::Column::Id.ne(conversation_id))
                        .filter(conversation::Column::DeletedAt.is_null())
                        .one(txn)
                        .await?
                    {
                        // An edit still marks the branch it preserved, whoever
                        // inserted the row: the lifecycle side copies the
                        // original's title, which is the edited conversation's
                        // own name, so left alone both rows would wear it. An
                        // in-place edit hides it as well — the lifecycle side
                        // made it visible, not knowing what the fork was for.
                        // A branch's sibling takes over the critical mark, which
                        // the lifecycle side never carries over.
                        //
                        // It also copied whatever selection the column held
                        // when the lifecycle path split it off, which may
                        // predate the last pick — it gets what the fork really
                        // inherited.
                        let adopted_id = existing.id;
                        let retitle = mode.is_edit() && sibling_title.is_some();
                        let recritical =
                            (existing.critical, existing.critical_stall) != sibling_critical;
                        let reselect = inherited_selection.is_some()
                            && existing.selector_state != inherited_selection;
                        if retitle || hidden || recritical || reselect {
                            let mut adopted: conversation::ActiveModel = existing.into();
                            if retitle {
                                adopted.title = Set(sibling_title);
                                adopted.title_locked = Set(sibling_title_locked);
                            }
                            if hidden {
                                adopted.deleted_at = Set(Some(now));
                            }
                            if recritical {
                                adopted.critical = Set(sibling_critical.0);
                                adopted.critical_stall = Set(sibling_critical.1);
                            }
                            if reselect {
                                adopted.selector_state = Set(inherited_selection.clone());
                            }
                            adopted.update(txn).await?;
                        }
                        return Ok(adopted_id);
                    }

                    // INSERT sibling row preserving pre-fork (S1) history.
                    // PendingReview because no live agent is attached to S1.
                    let sibling = conversation::ActiveModel {
                        id: NotSet,
                        folder_id: Set(folder_id),
                        title: Set(sibling_title),
                        title_locked: Set(sibling_title_locked),
                        agent_type: Set(agent_type_str),
                        status: Set(ConversationStatus::PendingReview),
                        kind: Set(sibling_kind),
                        model: Set(None),
                        git_branch: Set(git_branch),
                        external_id: Set(Some(preserved_session_id)),
                        parent_id: Set(sibling_parent_id),
                        parent_tool_use_id: Set(None),
                        delegation_call_id: Set(None),
                        message_count: Set(0),
                        created_at: Set(now),
                        updated_at: Set(now),
                        deleted_at: Set(hidden.then_some(now)),
                        pinned_at: Set(None),
                        pin_order: Set(None),
                        archived_at: Set(None),
                        origin_cwd: Set(origin_cwd),
                        turn_state: Set(None),
                        selector_state: Set(inherited_selection.clone()),
                        auto_resume: Set(None),
                        critical: Set(sibling_critical.0),
                        critical_stall: Set(sibling_critical.1),
                        limit_resume_at: Set(None),
                        limit_resume_state: Set(None),
                        limit_resume_attempts: Set(0),
                        limit_auto_continue: Set(true),
                        limit_resume_reason: Set(None),
                        last_viewed_at: Set(None),
                        talk_state: Set(None),
                        moved_from_cwd: Set(None),
                        background_snapshot: Set(None),
                        auto_resume_reason: Set(None),
                        auto_resume_count: Set(0),
                        assistant_id: Set(None),
                        assistant_snapshot: Set(None),
                        bot_uid: Set(None),
                        source: Set(source),
                        continued_from_id: Set(None),
                    };
                    let inserted = sibling.insert(txn).await?;
                    // The sibling keeps the pre-fork history under the
                    // original's name, so it keeps the original's tags too —
                    // without them the user's tagging would appear to have
                    // fallen off the conversation they forked FROM.
                    crate::db::service::conversation_tag_service::copy_conversation_tags(
                        txn,
                        conversation_id,
                        inserted.id,
                    )
                    .await?;
                    Ok(inserted.id)
                })
            })
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))
    }

    /// "Fork from here" without waiting for the running turn: fork the
    /// conversation's session at a FINISHED reply in a separate agent process,
    /// into a NEW conversation row the caller opens in a new tab.
    ///
    /// [`Self::fork_session`] re-points this connection and its row at the
    /// fork, which is why it holds the prompt lock and refuses while a turn
    /// runs. This path touches neither. The source connection is only READ —
    /// no prompt lock, no command — and so is its row, so the running turn
    /// carries on exactly as before: its stream, the queue waiting behind it,
    /// auto-resume and the critical-session watch on its row. The fork itself
    /// is what native Claude Code does for `--resume <id> --fork-session`: a
    /// NEW agent process forks the session from its transcript on disk (see
    /// [`crate::acp::connection::DetachedForkRequest`]) and the new row holds
    /// the result. Its tab opens that row like any other conversation.
    ///
    /// Only for agents whose fork is safe against a transcript another process
    /// is still writing ([`crate::acp::fork::forks_while_running`]); the rest
    /// get [`AcpError::ForkNeedsIdle`] and fork in place once the turn ends. A
    /// branch only: an edit continues the conversation in place, so it still
    /// needs the turn to be over.
    ///
    /// Also correct with no turn running — a click that raced the turn's end
    /// simply lands in a new tab.
    pub async fn fork_session_to_new_conversation(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        // The conversation the tab shows, for a connection that resumed it
        // but has not linked it yet (no prompt sent). A running turn always
        // has its row linked; this only matters for a click racing the turn.
        conversation_id: Option<i32>,
        fork_from_turn_id: &str,
        // The environment the new agent process launches with — the same one
        // `acp_connect` builds for any conversation.
        runtime_env: BTreeMap<String, String>,
    ) -> Result<ForkToNewConversationInfo, AcpError> {
        let reader = db.conn.clone();
        let forker = self.clone_ref();
        self.fork_to_new_conversation_with(
            db,
            conn_id,
            conversation_id,
            fork_from_turn_id,
            move |conversation_id| async move {
                // Codex's agent text as Codex stored it, which is what its
                // fork point hashes.
                crate::commands::conversations::get_folder_conversation_with_text(
                    &reader,
                    conversation_id,
                    crate::parsers::codex::CodexText::Fork,
                )
                .await
                .map(|(detail, _)| (detail.turns, detail.summary.external_id))
                .map_err(|e| e.to_string())
            },
            move |job| async move { forker.fork_in_new_agent_process(job, runtime_env).await },
        )
        .await
    }

    /// [`Self::fork_session_to_new_conversation`] with its two outside effects
    /// handed in, so they can be stood in for: `read_conversation` parses the
    /// conversation (its turns, and the session its row holds), and `fork`
    /// runs the fork in a new agent process, answering the forked session id.
    async fn fork_to_new_conversation_with<R, RFut, F, FFut>(
        &self,
        db: &AppDatabase,
        conn_id: &str,
        conversation_id: Option<i32>,
        fork_from_turn_id: &str,
        read_conversation: R,
        fork: F,
    ) -> Result<ForkToNewConversationInfo, AcpError>
    where
        R: FnOnce(i32) -> RFut,
        RFut: std::future::Future<
            Output = Result<(Vec<crate::models::message::MessageTurn>, Option<String>), String>,
        >,
        F: FnOnce(MidRunForkJob) -> FFut + Send + 'static,
        FFut: std::future::Future<Output = Result<String, AcpError>> + Send + 'static,
    {
        let source = self.live_fork_source(conn_id, conversation_id, false).await?;
        self.fork_source_to_new_conversation(
            db,
            source,
            Some(fork_from_turn_id),
            read_conversation,
            fork,
        )
        .await
    }

    /// "Fork" on a whole conversation, from the sidebar or the conversation's
    /// menu: duplicate it, forked at its latest finished reply, into a NEW
    /// conversation, whether or not anything has it open.
    ///
    /// Given the row alone, this finds the rest itself — the agent, the
    /// session, and where the latest finished reply is — and forks in a
    /// separate agent process, as [`Self::fork_session_to_new_conversation`]
    /// does, sharing its code. Nothing about the original changes: not its
    /// row, not its connection, not a turn running on it.
    ///
    /// * No connection has the conversation open (most sidebar rows): nothing
    ///   is writing to its session, so any agent that forks can fork it, at
    ///   the last reply in its transcript.
    /// * A connection has it open: its adapter decides, as for "Fork from
    ///   here". One that forks while a turn runs forks at the last reply
    ///   before a running turn's prompt. Any other is refused while a turn
    ///   runs ([`AcpError::ForkNeedsIdle`]) and otherwise forks with that
    ///   connection's prompt lock held throughout, so no turn starts writing
    ///   to the session under the fork.
    ///
    /// `owner_window_label` and `emitter` stand in for a connection's when no
    /// connection has the conversation open: the window the forking process
    /// belongs to, and where the new row is announced.
    pub async fn fork_conversation_to_new_conversation(
        &self,
        db: &AppDatabase,
        conversation_id: i32,
        owner_window_label: String,
        emitter: EventEmitter,
        runtime_env: BTreeMap<String, String>,
    ) -> Result<ForkToNewConversationInfo, AcpError> {
        let reader = db.conn.clone();
        let forker = self.clone_ref();
        self.fork_conversation_to_new_conversation_with(
            db,
            conversation_id,
            owner_window_label,
            emitter,
            move |conversation_id| async move {
                // Codex's agent text as Codex stored it, which is what its
                // fork point hashes.
                crate::commands::conversations::get_folder_conversation_with_text(
                    &reader,
                    conversation_id,
                    crate::parsers::codex::CodexText::Fork,
                )
                .await
                .map(|(detail, _)| (detail.turns, detail.summary.external_id))
                .map_err(|e| e.to_string())
            },
            move |job| async move { forker.fork_in_new_agent_process(job, runtime_env).await },
        )
        .await
    }

    /// [`Self::fork_conversation_to_new_conversation`] with the same two
    /// outside effects handed in as [`Self::fork_to_new_conversation_with`].
    async fn fork_conversation_to_new_conversation_with<R, RFut, F, FFut>(
        &self,
        db: &AppDatabase,
        conversation_id: i32,
        owner_window_label: String,
        emitter: EventEmitter,
        read_conversation: R,
        fork: F,
    ) -> Result<ForkToNewConversationInfo, AcpError>
    where
        R: FnOnce(i32) -> RFut,
        RFut: std::future::Future<
            Output = Result<(Vec<crate::models::message::MessageTurn>, Option<String>), String>,
        >,
        F: FnOnce(MidRunForkJob) -> FFut + Send + 'static,
        FFut: std::future::Future<Output = Result<String, AcpError>> + Send + 'static,
    {
        let row = conversation_service::get_by_id(&db.conn, conversation_id)
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))?;
        let agent_type = row.agent_type;
        // A row with no agent session has never had a reply.
        let session_id = row.external_id.clone().ok_or_else(|| {
            AcpError::ForkPointUnresolved(crate::acp::fork::NO_FINISHED_REPLY.to_string())
        })?;
        let source = match self
            .live_holder_of_conversation(conversation_id, agent_type, &session_id)
            .await
        {
            Some(conn_id) => self.live_fork_source(&conn_id, Some(conversation_id), true).await?,
            None => {
                // The directory a connection would open it in: `working_dir`
                // on the summary — `origin_cwd` only while that directory is
                // still there (a removed worktree falls back to the folder,
                // where the agent would look for the transcript anyway).
                let working_dir = match row.working_dir.clone() {
                    Some(cwd) => Some(cwd),
                    None => crate::db::service::folder_service::get_folder_by_id(
                        &db.conn,
                        row.folder_id,
                    )
                    .await
                    .map_err(|e| AcpError::protocol(e.to_string()))?
                    .map(|folder| folder.path),
                };
                NewConversationForkSource {
                    agent_type,
                    adapter: agent_type.into(),
                    emitter,
                    owner_window_label,
                    conversation_id,
                    working_dir,
                    live_session_id: Some(session_id),
                    running: false,
                    pending: None,
                    pi_agent_turn_started_at: None,
                    turn_gate: None,
                }
            }
        };
        self.fork_source_to_new_conversation(db, source, None, read_conversation, fork)
            .await
    }

    /// The live connection that has this conversation open: linked to its
    /// row, or — not linked to any row yet — running its session.
    async fn live_holder_of_conversation(
        &self,
        conversation_id: i32,
        agent_type: AgentType,
        session_id: &str,
    ) -> Option<String> {
        let connections = self.connections.lock().await;
        for (id, conn) in connections.iter() {
            if conn.agent_type != agent_type {
                continue;
            }
            let state = conn.state.read().await;
            let holds = match state.conversation_id {
                Some(linked) => linked == conversation_id,
                None => state.represents_session(session_id),
            };
            if holds
                && matches!(
                    state.status,
                    ConnectionStatus::Connecting
                        | ConnectionStatus::Connected
                        | ConnectionStatus::Prompting
                )
            {
                return Some(id.clone());
            }
        }
        None
    }

    /// What a fork into a new conversation reads off a live connection.
    ///
    /// The connection is only READ. No prompt lock for an adapter that forks
    /// while a turn runs: the running turn — and every prompt queued behind
    /// it — must never wait on a fork it takes no part in. Any other adapter
    /// is refused ([`AcpError::ForkNeedsIdle`]), unless `gate_turns`: then it
    /// may fork between turns, holding the prompt lock until the fork is done
    /// so that no turn starts writing to the session it is reading.
    async fn live_fork_source(
        &self,
        conn_id: &str,
        conversation_id: Option<i32>,
        gate_turns: bool,
    ) -> Result<NewConversationForkSource, AcpError> {
        let (state_arc, emitter, owner_window_label, agent_type, prompt_lock) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
            (
                conn.state.clone(),
                conn.emitter.clone(),
                conn.owner_window_label.clone(),
                conn.agent_type,
                conn.prompt_lock.clone(),
            )
        };
        let adapter = fork_adapter_of(&*state_arc.read().await);
        let turn_gate = if adapter.caps.while_running {
            None
        } else if gate_turns {
            let gate = prompt_lock.lock_owned().await;
            if state_arc.read().await.turn_in_flight {
                return Err(AcpError::ForkNeedsIdle);
            }
            Some(gate)
        } else {
            return Err(AcpError::ForkNeedsIdle);
        };

        // Whether a turn runs, and what started it (a prompt, or Pi waking by
        // itself) — read BEFORE the transcript: a turn starting in between
        // only adds a prompt the parse may show, it can never move a finished
        // reply past one.
        let (linked, running, pending, pi_agent_turn_started_at, working_dir, live_session_id) = {
            let s = state_arc.read().await;
            (
                s.conversation_id,
                s.turn_in_flight,
                s.pending_user_message
                    .clone()
                    .map(|pending| (pending, s.pending_user_message_started_at)),
                s.pi_agent_turn_started_at,
                s.working_dir.clone(),
                s.external_id.clone(),
            )
        };
        let conversation_id = linked.or(conversation_id).ok_or_else(|| {
            AcpError::protocol("fork requires a conversation row".to_string())
        })?;
        Ok(NewConversationForkSource {
            agent_type,
            adapter,
            emitter,
            owner_window_label,
            conversation_id,
            working_dir: working_dir.map(|p| p.to_string_lossy().into_owned()),
            live_session_id,
            running,
            pending,
            pi_agent_turn_started_at,
            turn_gate,
        })
    }

    /// Fork `source` into a new conversation, at `fork_from_turn_id` — a
    /// finished reply — or, given none, at the conversation's latest finished
    /// reply.
    async fn fork_source_to_new_conversation<R, RFut, F, FFut>(
        &self,
        db: &AppDatabase,
        source: NewConversationForkSource,
        fork_from_turn_id: Option<&str>,
        read_conversation: R,
        fork: F,
    ) -> Result<ForkToNewConversationInfo, AcpError>
    where
        R: FnOnce(i32) -> RFut,
        RFut: std::future::Future<
            Output = Result<(Vec<crate::models::message::MessageTurn>, Option<String>), String>,
        >,
        F: FnOnce(MidRunForkJob) -> FFut + Send + 'static,
        FFut: std::future::Future<Output = Result<String, AcpError>> + Send + 'static,
    {
        let NewConversationForkSource {
            agent_type,
            adapter,
            emitter,
            owner_window_label,
            conversation_id,
            working_dir,
            live_session_id,
            running,
            pending,
            pi_agent_turn_started_at,
            turn_gate,
        } = source;

        let (mut turns, row_session_id) = match read_conversation(conversation_id).await {
            Ok((turns, session)) => (Ok(turns), session),
            Err(e) => {
                tracing::warn!(
                    conversation_id,
                    turn_id = ?fork_from_turn_id,
                    "[ACP] could not read the conversation to resolve a fork point ({e})"
                );
                (Err(e), None)
            }
        };
        // Where the running turn starts in that parse, named the way the
        // detail endpoint names it for a viewer (`in_flight_user_turn_id`):
        // the prompt of a turn codeg sent, matched to the parse (unmatched
        // falls back to the last user turn, see `settle_mid_run_fork_point`),
        // or, for a run Pi started by itself, which has no prompt, its
        // "woken by" divider, or a marker while none of the run is written.
        let in_flight_turn = match (&mut turns, pending, pi_agent_turn_started_at) {
            (Ok(turns), Some((pending, started_at)), _) if running => {
                crate::commands::conversations::apply_in_flight_message_id(
                    turns, &pending, started_at,
                )
            }
            (Ok(turns), None, Some(since)) if running => Some(
                crate::commands::conversations::pi_agent_turn_anchor(turns, since),
            ),
            _ => None,
        };
        let turns = turns.as_deref().map_err(String::as_str);
        let fork_point = match fork_from_turn_id {
            Some(turn_id) => Some(crate::acp::fork::settle_mid_run_fork_point(
                turns,
                turn_id,
                adapter,
                running,
                in_flight_turn.as_deref(),
            )?),
            None => crate::acp::fork::settle_latest_reply_fork_point(
                turns,
                adapter,
                running,
                in_flight_turn.as_deref(),
            )?,
        };

        // The transcript the row shows. That is the agent's session — except
        // after a Claude `/clear`, where the row follows the new transcript
        // and the connection's id stays on the old one (see
        // `persist_fork_outcome`), and the fork point lives in the one the
        // row shows.
        let source_session_id = row_session_id.or(live_session_id).ok_or_else(|| {
            AcpError::protocol("the conversation has no agent session to fork".to_string())
        })?;
        let job = MidRunForkJob {
            agent_type,
            working_dir,
            owner_window_label,
            source_session_id: source_session_id.clone(),
            fork_point,
        };
        tracing::info!(
            conversation_id,
            running,
            source_session = %source_session_id,
            fork_point = job
                .fork_point
                .as_ref()
                .map_or("<tail>", |point| point.message_id.as_str()),
            "[ACP] forking into a new conversation"
        );

        // CANCELLATION SHIELD, as in `fork_session`: once the agent has
        // forked, a transcript exists that only the row about to be written
        // will ever point at. A caller that goes away mid-fork (an HTTP client
        // disconnecting) must not leave it behind unrecorded, so fork →
        // record → broadcast run in a task of their own, and this future only
        // waits to hand the result back.
        let db_conn = db.conn.clone();
        let handle = tokio::spawn(async move {
            // Held until the fork is recorded, so no turn starts writing to
            // the session it reads (see `live_fork_source`).
            let _turn_gate = turn_gate;
            let forked_session_id = fork(job).await?;
            let row =
                Self::record_fork_to_new_conversation(&db_conn, conversation_id, &forked_session_id)
                    .await?;
            crate::commands::conversations::emit_conversation_upsert(&emitter, &db_conn, row.id)
                .await;
            // A Codex fork would otherwise be listed in Codex under its
            // parent's first message.
            crate::acp::codex_threads::name_thread_of(&db_conn, row.id).await;
            Ok::<_, AcpError>((forked_session_id, row))
        });
        let (forked_session_id, row) = match handle.await {
            Ok(Ok(done)) => done,
            Ok(Err(e)) => {
                tracing::error!("[ACP][ERROR] fork into a new conversation failed: {e}");
                return Err(e);
            }
            Err(join_err) => {
                return Err(AcpError::protocol(format!(
                    "fork into a new conversation did not complete: {join_err}"
                )))
            }
        };
        Ok(ForkToNewConversationInfo {
            forked_session_id,
            original_session_id: source_session_id,
            conversation_id: row.id,
            folder_id: row.folder_id,
            title: row.title,
        })
    }

    /// Fork `job.source_session_id` in a new agent process opened for nothing
    /// else, and answer the forked session id. The process ends as soon as
    /// the agent has answered.
    ///
    /// Launched like any conversation's agent (same binary, environment and
    /// working directory, under the window the source belongs to, so closing
    /// it stops this too) — except that it opens no session of its own, starts
    /// no MCP server, and reports to no one: its events go nowhere, so no
    /// client ever sees a connection that only exists for a second.
    async fn fork_in_new_agent_process(
        &self,
        job: MidRunForkJob,
        runtime_env: BTreeMap<String, String>,
    ) -> Result<String, AcpError> {
        let MidRunForkJob {
            agent_type,
            working_dir,
            owner_window_label,
            source_session_id,
            fork_point,
        } = job;
        let connection_id = uuid::Uuid::new_v4().to_string();
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        {
            // As in `spawn_agent_with`: no connection appears while a restore
            // is writing back to the agents' own directories.
            let _restore_guard = self.external_restore_lock.read().await;
            tracing::info!(
                "[ACP] spawning fork-only connection id={connection_id} agent={agent_type:?} \
                 source_session={source_session_id}"
            );
            spawn_agent_connection(
                connection_id.clone(),
                agent_type,
                working_dir,
                None,
                runtime_env,
                owner_window_label,
                EventEmitter::Noop,
                self.connections.clone(),
                None,
                BTreeMap::new(),
                None,
                self.terminal_shell_config.clone(),
                Some(crate::acp::connection::DetachedForkRequest {
                    source_session_id,
                    fork_point,
                    reply: reply_tx,
                }),
                false,
                crate::acp::connection::SpawnSeed::default(),
                None,
            )
            .await?;
        }
        let outcome = tokio::time::timeout(self.spawn_handshake_timeout, reply_rx).await;
        // Its one job is done (or abandoned): make sure the process goes now,
        // even if the agent never answered.
        let _ = self.disconnect(&connection_id).await;
        match outcome {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(AcpError::protocol(
                "the agent exited before it could fork the session".to_string(),
            )),
            Err(_) => Err(AcpError::protocol(format!(
                "the agent did not fork the session within {} seconds",
                self.spawn_handshake_timeout.as_secs()
            ))),
        }
    }

    /// Insert the row a fork into a new conversation leaves behind: the forked
    /// session, named after the original the way every fork names the row
    /// that moved to the fork (`[Fork] <title>`, locked — the marker is
    /// codeg's own and no transcript carries it), in the same folder, group
    /// and working directory, with the composer selectors the original had.
    ///
    /// The ORIGINAL row is only read: its turn is still running, and nothing
    /// about it changes — not even `updated_at`. No transaction for the same
    /// reason: the one write is the INSERT, which is atomic on its own.
    ///
    /// Born `PendingReview` with no turn state, like the sibling an in-place
    /// fork inserts: no agent is attached to it until its tab connects.
    async fn record_fork_to_new_conversation(
        db_conn: &DatabaseConnection,
        source_conversation_id: i32,
        forked_session_id: &str,
    ) -> Result<conversation::Model, AcpError> {
        use sea_orm::{ColumnTrait, QueryFilter};

        let source = conversation::Entity::find_by_id(source_conversation_id)
            .filter(conversation::Column::DeletedAt.is_null())
            .one(db_conn)
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))?
            .ok_or_else(|| {
                AcpError::protocol(format!(
                    "conversation {source_conversation_id} not found or already deleted"
                ))
            })?;
        let title = match source.title.as_deref() {
            Some(title) => {
                let taken = folder_titles(db_conn, source.folder_id)
                    .await
                    .map_err(|e| AcpError::protocol(e.to_string()))?;
                Some(crate::acp::fork::numbered_fork_title(
                    title,
                    taken.iter().map(String::as_str),
                ))
            }
            None => None,
        };
        // Same rule as the in-place fork's sibling: a forked chat stays in the
        // Chat group, and `delegate ⟺ parent_id set` wins over inheritance.
        let kind = match source.kind {
            ConversationKind::Delegate => ConversationKind::Regular,
            ref kind => kind.clone(),
        };
        let now = chrono::Utc::now();
        let row = conversation::ActiveModel {
            id: NotSet,
            folder_id: Set(source.folder_id),
            // A titleless original leaves the fork unlocked, so the auto-title
            // backfill can still name it.
            title_locked: Set(title.is_some()),
            title: Set(title),
            agent_type: Set(source.agent_type.clone()),
            status: Set(ConversationStatus::PendingReview),
            kind: Set(kind),
            model: Set(source.model.clone()),
            git_branch: Set(source.git_branch.clone()),
            external_id: Set(Some(forked_session_id.to_string())),
            parent_id: Set(None),
            parent_tool_use_id: Set(None),
            delegation_call_id: Set(None),
            message_count: Set(0),
            created_at: Set(now),
            updated_at: Set(now),
            deleted_at: Set(None),
            pinned_at: Set(None),
            pin_order: Set(None),
            archived_at: Set(None),
            // The fork's transcript sits beside the original's, so it ran in
            // the same directory.
            origin_cwd: Set(source.origin_cwd.clone()),
            turn_state: Set(None),
            selector_state: Set(source.selector_state.clone()),
            auto_resume: Set(None),
            critical: Set(false),
            critical_stall: Set(true),
            limit_resume_at: Set(None),
            limit_resume_state: Set(None),
            limit_resume_attempts: Set(0),
            limit_auto_continue: Set(true),
            limit_resume_reason: Set(None),
            last_viewed_at: Set(None),
            talk_state: Set(None),
            moved_from_cwd: Set(None),
            background_snapshot: Set(None),
            auto_resume_reason: Set(None),
            auto_resume_count: Set(0),
            // A fork is the user's own conversation, never an assistant run,
            // as the in-place fork's sibling; it keeps where the original
            // came from.
            assistant_id: Set(None),
            assistant_snapshot: Set(None),
            bot_uid: Set(None),
            source: Set(source.source.clone()),
            continued_from_id: Set(None),
        };
        row.insert(db_conn)
            .await
            .map_err(|e| AcpError::protocol(e.to_string()))
    }

    pub async fn disconnect(&self, conn_id: &str) -> Result<(), AcpError> {
        self.remove_connection(conn_id, None).await.map(|_| ())
    }

    /// Passive releases recheck the authoritative state while removing the
    /// entry. A client can be one background frame behind, and a selected
    /// sweep victim can have received a prompt in the meantime.
    pub(crate) async fn release_idle(
        &self,
        conn_id: &str,
        deadline: chrono::DateTime<chrono::Utc>,
    ) -> Result<bool, AcpError> {
        self.remove_connection(conn_id, Some(deadline)).await
    }

    async fn remove_connection(
        &self,
        conn_id: &str,
        idle_before: Option<chrono::DateTime<chrono::Utc>>,
    ) -> Result<bool, AcpError> {
        let removed = {
            // The map lock is held ACROSS the handoff into `draining`, and
            // readers take it in the same order, so an observer can never see
            // the connection in neither place.
            let mut connections = self.connections.lock().await;
            if let (Some(deadline), Some(conn)) = (idle_before, connections.get(conn_id)) {
                let Ok(state) = conn.state.try_read() else {
                    return Ok(false);
                };
                // Closing an unclaimed tab may still cancel an unused handshake.
                // A sweep selects connected sessions first and also rechecks
                // its original inactivity deadline below.
                if state.status == ConnectionStatus::Prompting
                    || state.turn_in_flight
                    || state.last_activity_at > deadline
                    || teardown_blocker(&state, chrono::Utc::now(), |id| {
                        connections.contains_key(id)
                    })
                    .is_some()
                {
                    return Ok(false);
                }
            }
            let removed = connections.remove(conn_id);
            if let Some(conn) = &removed {
                self.park_draining(conn).await;
            }
            removed
        };
        if let Some(conn) = removed {
            tracing::info!("[ACP] disconnect connection={}", conn_id);
            // A dying process may never report its turn's end.
            crate::agent_turn_files::end_turn(conn_id, false, std::time::SystemTime::now());
            // First: a connection still in its handshake is not reading
            // `cmd_tx`, and a full channel would hold the send below until it
            // did. Cancelled, it stops and drops the receiver instead.
            conn.handshake.cancel();
            let _ = conn.cmd_tx.send(ConnectionCommand::Disconnect).await;
            Ok(true)
        } else {
            Err(AcpError::ConnectionNotFound(conn_id.into()))
        }
    }

    /// Remember a connection's child until it is provably finished. Call while
    /// holding the connections lock, immediately after removing the entry.
    async fn park_draining(&self, conn: &AgentConnection) {
        let mut draining = self.draining.lock().await;
        prune_reaped(&mut draining);
        draining.push(DrainingChild {
            agent: conn.agent_type,
            pid: conn.child_pid.clone(),
            parked_at: std::time::Instant::now(),
        });
    }

    /// Every agent that could still be writing to its own files: connected or
    /// prompting, plus any whose connection is gone but whose process is not.
    ///
    /// Taken under the connections lock so the `disconnect` handoff into
    /// `draining` is atomic from here — otherwise a restore could look between
    /// the two and conclude nothing is running.
    pub async fn live_or_draining_agent_names(&self) -> Vec<String> {
        let connections = self.connections.lock().await;
        let mut names = Vec::new();
        for connection in connections.values() {
            let state = connection.state.read().await;
            if matches!(
                state.status,
                ConnectionStatus::Connecting
                    | ConnectionStatus::Connected
                    | ConnectionStatus::Prompting
            ) {
                names.push(connection.agent_type.to_string());
            }
        }
        let mut draining = self.draining.lock().await;
        prune_reaped(&mut draining);
        names.extend(draining.iter().map(|c| c.agent.to_string()));
        names.sort();
        names.dedup();
        names
    }

    /// Probe an agent for the modes / config_options it advertises on a fresh
    /// session, then immediately disconnect. The probe runs with
    /// `EventEmitter::Noop` so no event reaches the desktop webview, the
    /// global `WebEventBroadcaster`, or the `InternalEventBus` — the events
    /// land only in this probe connection's own (unsubscribed) per-connection
    /// stream and in its `SessionState` (which is the read source here).
    ///
    /// Used by the delegation-settings UI to enumerate the options the user
    /// can override, with the guarantee that what the UI shows is exactly
    /// what `codeg-mcp` will pass through to `session/set_config_option`
    /// when a delegation actually fires.
    ///
    /// `preferred_config_values` are applied on the probe session before the
    /// snapshot is read, exactly as a real launch would apply them: an agent
    /// that derives one option's choices from another's value (opencode
    /// re-lists `effort` per selected model) then answers for the user's
    /// selection instead of its own default. A value the agent rejects is
    /// logged and skipped — the snapshot still comes back. Each applied
    /// option itself still reports the agent's own pick as its current value
    /// (see [`report_agent_chosen_values`]).
    ///
    /// Returns `Ok(snapshot)` even when the agent advertises no options
    /// (empty `config_options`, `None` modes) — that's a valid outcome the
    /// UI can render as "this agent has nothing to configure."
    pub async fn probe_agent_options(
        &self,
        agent_type: AgentType,
        working_dir: Option<String>,
        runtime_env: BTreeMap<String, String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<AgentOptionsSnapshot, AcpError> {
        // Owner window label is informational only (used for
        // disconnect_by_owner_window), but worth being explicit so a probe
        // connection that somehow leaks past the disconnect below is easy to
        // identify in logs / debug snapshots.
        let owner_window = "delegation-probe".to_string();
        // Serialize concurrent probes for the same agent_type. Rapid tab
        // switching in the settings UI would otherwise fan out one real
        // CLI process per click — each one running up to 60s. The mutex
        // bounds this to one in-flight probe per agent type; different
        // agent_types still probe in parallel.
        //
        // The outer `probe_locks` guard MUST be dropped BEFORE the
        // `.lock_owned().await` on the per-agent mutex. If we held it
        // across the await, a probe queued behind another for the SAME
        // agent_type would keep the outer map locked, blocking probes
        // for every OTHER agent_type too — silently turning the
        // per-agent serialization into a global one.
        let per_agent_lock: Arc<tokio::sync::Mutex<()>> = {
            let mut locks = self.probe_locks.lock().await;
            locks
                .entry(agent_type)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        let _probe_guard = per_agent_lock.lock_owned().await;
        let requested = preferred_config_values.clone();
        let conn_id = self
            .spawn_agent(
                agent_type,
                working_dir,
                None, // brand-new session — no resume
                runtime_env,
                owner_window,
                EventEmitter::Noop,
                None,
                preferred_config_values,
            )
            .await?;

        // Hold an `Arc<RwLock<SessionState>>` alongside the manager's own
        // entry so the state survives even if the connection task cleans
        // up its map slot mid-handshake. Without this, an agent that
        // errors during Initialize would trigger cleanup before the
        // probe's poll loop sees the `AcpEvent::Error` payload, and
        // `wait_for_session_options` would surface the unhelpful
        // `ConnectionNotFound` instead of the agent's own error text.
        let state_arc = self.get_state(&conn_id).await;

        // Generous timeout because some agents (Gemini in particular) take
        // 8-10s just to answer Initialize before session/new can even start;
        // a tight cap here would consistently return an empty snapshot and
        // make the settings UI claim those agents have nothing to configure.
        // Matches the per-step Initialize timeout in `connection.rs`.
        let probe_timeout = Duration::from_secs(60);
        let raw_snapshot = self.wait_for_session_options(&conn_id, probe_timeout).await;

        // If the wait errored, prefer the agent's own captured error
        // message over the generic ProbeTimedOut / ConnectionNotFound —
        // an agent that died on Initialize already explained why.
        let snapshot = match raw_snapshot {
            Ok(s) => {
                let (pinned, asserted, agent_chosen) = match state_arc.as_ref() {
                    Some(state) => {
                        let guard = state.read().await;
                        (
                            guard.env_pinned_config_option_ids.clone(),
                            guard.asserted_config_values.clone(),
                            guard.agent_chosen_config_values.clone(),
                        )
                    }
                    None => (Vec::new(), BTreeMap::new(), BTreeMap::new()),
                };
                Ok(finish_probe_snapshot(
                    s,
                    agent_type,
                    &pinned,
                    &requested,
                    &asserted,
                    &agent_chosen,
                ))
            }
            Err(wait_err) => {
                let captured = if let Some(state) = state_arc.as_ref() {
                    state.read().await.last_error.clone()
                } else {
                    None
                };
                Err(match captured {
                    Some(err) => AcpError::protocol(err.message),
                    None => wait_err,
                })
            }
        };

        // Always disconnect — including on Err — so a failed probe doesn't
        // leak an agent process. Ignore disconnect errors (best-effort
        // cleanup; the agent will exit when its stdio is dropped anyway).
        let _ = self.disconnect(&conn_id).await;
        snapshot
    }

    /// Poll a connection's `SessionState` until the agent signals it has
    /// finished publishing its initial selectors (`SelectorsReady`), then
    /// give a small grace window for any tightly-following follow-up updates
    /// before snapshotting. Waiting on `selectors_ready` — not just
    /// `config_options.is_some()` — matters because some agents emit an
    /// empty `SessionConfigOptions` first and then push the real options
    /// in a subsequent update; returning on the first `Some(vec![])` would
    /// race ahead of those updates and report the agent as having nothing
    /// to configure.
    ///
    /// The `SessionConfigOptions` / `SelectorsReady` ACP events populate
    /// `SessionState` via `apply_event` regardless of which `EventEmitter`
    /// variant the connection uses — that's why the probe can rely on
    /// `Noop` and still observe the values here.
    ///
    /// Returns `AcpError::ProbeTimedOut` when the timeout elapses without
    /// `selectors_ready` ever flipping to `true`. Distinguishing that case
    /// from a clean "ready with no options" snapshot lets the UI tell the
    /// user "the agent never published its options — retry" instead of
    /// silently claiming the agent has nothing to configure.
    async fn wait_for_session_options(
        &self,
        conn_id: &str,
        timeout: Duration,
    ) -> Result<AgentOptionsSnapshot, AcpError> {
        let start = std::time::Instant::now();
        let poll_interval = Duration::from_millis(50);
        // Grace window between `selectors_ready` flipping true and the
        // snapshot we return. Lets a stragging `ConfigOptionUpdate` that
        // an agent emits in the same tick land before we read.
        let grace_period = Duration::from_millis(500);
        let mut selectors_ready_at: Option<std::time::Instant> = None;
        loop {
            let (
                config_options,
                modes,
                available_commands,
                prompt_capabilities,
                selectors_ready,
            ) = {
                let conns = self.connections.lock().await;
                let conn = conns
                    .get(conn_id)
                    .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
                let s = conn.state.read().await;
                (
                    s.config_options.clone(),
                    s.modes.clone(),
                    s.available_commands.clone(),
                    s.prompt_capabilities.clone(),
                    s.selectors_ready,
                )
            };
            if selectors_ready {
                let ready_at = *selectors_ready_at.get_or_insert_with(std::time::Instant::now);
                if ready_at.elapsed() >= grace_period {
                    // Commands ride along from the same probe session (the grace
                    // window lets a late `available_commands` land before we read).
                    return Ok(AgentOptionsSnapshot {
                        modes,
                        config_options: config_options.unwrap_or_default(),
                        available_commands,
                        prompt_capabilities,
                        // Filled by the probe, against this same snapshot.
                        unapplied_config_ids: Vec::new(),
                    });
                }
            }
            if start.elapsed() >= timeout {
                return Err(AcpError::ProbeTimedOut);
            }
            tokio::time::sleep(poll_interval).await;
        }
    }

    pub async fn disconnect_by_owner_window(&self, owner_window_label: &str) -> usize {
        let cmd_txs = {
            let mut connections = self.connections.lock().await;
            let ids: Vec<String> = connections
                .iter()
                .filter_map(|(id, conn)| {
                    if conn.owner_window_label == owner_window_label {
                        Some(id.clone())
                    } else {
                        None
                    }
                })
                .collect();

            let mut txs = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(conn) = connections.remove(&id) {
                    crate::agent_turn_files::end_turn(&id, false, std::time::SystemTime::now());
                    // Same handoff as `disconnect`: closing a window leaves
                    // the agents exiting, not exited.
                    self.park_draining(&conn).await;
                    conn.handshake.cancel();
                    txs.push(conn.cmd_tx);
                }
            }
            txs
        };

        let disconnected = cmd_txs.len();
        for cmd_tx in cmd_txs {
            let _ = cmd_tx.send(ConnectionCommand::Disconnect).await;
        }
        tracing::info!(
            "[ACP] disconnect by owner window owner_window={} count={}",
            owner_window_label, disconnected
        );
        disconnected
    }

    /// End every live connection bound to `conversation_id` and report how many
    /// there were. Called when the conversation is deleted: that is the user
    /// saying they are done with it, so the agent working on it goes too —
    /// including one a closed tab deliberately left running because it still
    /// had work in flight (a background task, Remote Control), which nothing
    /// could otherwise reach again. Covers every client, not only the one that
    /// deleted it.
    pub async fn disconnect_by_conversation_id(&self, conversation_id: i32) -> usize {
        // Read each state after letting go of the map, as `connections_of_cli_run`
        // does: never wait on a state lock while holding the map lock.
        let all: Vec<_> = {
            let conns = self.connections.lock().await;
            conns
                .iter()
                .map(|(id, conn)| (id.clone(), conn.state.clone()))
                .collect()
        };
        let mut disconnected = 0;
        for (id, state) in all {
            if state.read().await.conversation_id != Some(conversation_id) {
                continue;
            }
            if self.disconnect(&id).await.is_ok() {
                disconnected += 1;
            }
        }
        if disconnected > 0 {
            tracing::info!(
                "[ACP] disconnect by deleted conversation conversation_id={} count={}",
                conversation_id,
                disconnected
            );
        }
        disconnected
    }

    /// End every live connection running `agent_type` and report how many there
    /// were, not returning until this agent's processes — the ones just ended
    /// AND any it already had exiting — have been put past running, as far as
    /// the OS lets that be established ([`kill_tree_and_wait`] is precise about
    /// where that stops).
    ///
    /// Added for the Antigravity sign-out, and the reason is the shape of that
    /// agent's credential store rather than anything about connections. An
    /// Antigravity process caches its OAuth credentials in memory and writes
    /// them back to the keychain (or token file) on every silent refresh,
    /// behind a lock that is per-PROCESS. So a connection still running while
    /// the credential is cleared will, at its next token expiry, helpfully
    /// restore the account the user just signed out of — or overwrite the one
    /// they signed in as afterwards.
    ///
    /// That is why this borrows [`Self::disconnect_all`]'s shape rather than
    /// [`Self::disconnect_by_owner_window`]'s, despite reading like the latter.
    /// The caller needs "those processes are gone", not "those processes were
    /// asked to go", and it differs from the shutdown backstop in the two ways
    /// that follow from exactly that:
    ///
    /// - It sweeps the `draining` list, not just the map. A connection an
    ///   earlier `disconnect` (or a closed window) already removed is invisible
    ///   in the map while its process is still exiting — and that process holds
    ///   the same in-memory credential. Only `draining` knows about it, and
    ///   nothing else would ever kill it.
    /// - It waits for each process to be past acting, escalating to `SIGKILL`;
    ///   see [`kill_tree_and_wait`] for what that does and does not establish.
    ///   `kill_tree` on its own returns as soon as `SIGTERM` is delivered, and
    ///   `SIGTERM` can be caught or ignored, so its return says nothing about
    ///   whether the agent is still there to write the credential back.
    ///
    /// Everything `disconnect_all` says about `try_send`, about sleeping the
    /// WHOLE grace window, and about loading each pid only afterwards applies
    /// verbatim. In particular the pid must not be read early: a connection
    /// still `Connecting` reads zero now and publishes a live pid moments later,
    /// and that is exactly the child that would go on to rewrite the credential.
    ///
    /// The return value counts the LIVE connections ended, not the processes
    /// swept — a drainer was disconnected by whoever parked it, and counting it
    /// again here would report a teardown that did not happen. A pid the sweep
    /// could not settle is logged, not raised. On unix that means `kill(2)`
    /// answered something other than `ESRCH` — in practice `EPERM`, i.e. that
    /// pid is not ours to signal, which points at a recycled number rather than
    /// a surviving agent, though it does not prove either. Weighed against
    /// refusing to return on it, which would strand the sign-out in exactly the
    /// dead end it exists to undo: the agent restoring a credential costs the
    /// user another press of the button, and never signing out costs them the
    /// account.
    ///
    /// Callers that need no new connection to appear behind them must hold
    /// [`Self::lock_out_new_connections`] BEFORE calling, as `disconnect_all`'s
    /// shutdown caller does by construction.
    pub async fn disconnect_by_agent_type(&self, agent_type: AgentType) -> usize {
        let cmd_txs: Vec<tokio::sync::mpsc::Sender<ConnectionCommand>> = {
            let mut connections = self.connections.lock().await;
            let ids: Vec<String> = connections
                .iter()
                .filter(|(_, conn)| conn.agent_type == agent_type)
                .map(|(id, _)| id.clone())
                .collect();

            let mut txs = Vec::with_capacity(ids.len());
            for id in ids {
                if let Some(conn) = connections.remove(&id) {
                    crate::agent_turn_files::end_turn(&id, false, std::time::SystemTime::now());
                    // Same handoff as every other teardown: the entry goes
                    // immediately, so the child is parked as draining to stay
                    // visible while it exits — and, here, to be swept below.
                    self.park_draining(&conn).await;
                    conn.handshake.cancel();
                    txs.push(conn.cmd_tx);
                }
            }
            txs
        };

        let disconnected = cmd_txs.len();
        for cmd_tx in &cmd_txs {
            let _ = cmd_tx.try_send(ConnectionCommand::Disconnect);
        }
        tracing::info!(
            "[ACP] disconnect by agent type agent={:?} count={}",
            agent_type, disconnected
        );

        // Every child that could still be running as this agent: the ones just
        // parked above AND the ones an earlier teardown left draining. Cells,
        // not pids — each pid is loaded at the last possible moment, inside the
        // sweep.
        let pid_cells: Vec<Arc<std::sync::atomic::AtomicU32>> = {
            let mut draining = self.draining.lock().await;
            prune_reaped(&mut draining);
            draining
                .iter()
                .filter(|c| c.agent == agent_type)
                .map(|c| c.pid.clone())
                .collect()
        };
        if pid_cells.is_empty() {
            return disconnected;
        }

        tokio::time::sleep(DISCONNECT_ALL_GRACE).await;

        match tokio::task::spawn_blocking(move || {
            pid_cells
                .iter()
                .filter(|cell| !kill_tree_and_wait(cell))
                .count()
        })
        .await
        {
            Ok(0) => {}
            Ok(unconfirmed) => tracing::warn!(
                "[ACP] disconnect by agent type agent={:?}: {} process(es) could not be confirmed gone",
                agent_type, unconfirmed
            ),
            // Only reachable if the sweep panicked or the runtime is shutting
            // down under it. Nothing to retry against — but it must not pass
            // silently for "everything was confirmed".
            Err(e) => tracing::warn!(
                "[ACP] disconnect by agent type agent={:?}: sweep did not finish: {e}",
                agent_type
            ),
        }

        disconnected
    }

    /// Disconnect every connection, then hard-kill any surviving agent process
    /// trees as a shutdown backstop.
    ///
    /// The graceful path (send `Disconnect` → the connection driver thread
    /// breaks its command loop → `run_connection` unwinds →
    /// `acp::agent_process`'s `ChildGuard::drop` runs `kill_tree`) is enough on its own
    /// *when it gets to run*. It doesn't at process exit: `run_connection` is
    /// driven on a dedicated `std::thread` (see `spawn_agent`), and when the
    /// quit handler returns the process terminates those threads
    /// mid-flight — often before the driver reaches `ChildGuard::drop` — so the
    /// agent CLI (and its own children, e.g. MCP servers / a forked `node`) is
    /// reparented and lingers until it independently notices its stdin EOF
    /// (~30s for Claude Code / node).
    ///
    /// So: fire every `Disconnect`, give the graceful path a short grace window,
    /// then synchronously `kill_tree` whatever is still running.
    ///
    /// What the window actually buys is NOT a gentler death for the agent — the
    /// graceful path ends in the same `kill_tree` — it is time for the driver
    /// thread's own post-loop cleanup (delegation-token revoke, `cancel_by_parent`
    /// for delegations / questions / plan approvals), which at quit previously
    /// got no time at all.
    ///
    /// Each pid is read from its live cell as late as possible — after the
    /// window, inside the kill loop — never from an up-front snapshot. That is
    /// load-bearing in both directions:
    /// - A connection whose process was reaped during the window has already
    ///   had its cell zeroed by the `on_exit` callback, so the backstop skips it
    ///   instead of `kill_tree`-ing a pid the OS may have recycled onto an
    ///   unrelated process tree. A connection that merely *ended* keeps its pid
    ///   and still gets swept — `ChildGuard::drop` signals without waiting, so
    ///   "the driver returned" is not "the agent is gone".
    /// - A connection whose child spawned *after* quit began (still `Connecting`
    ///   when the map was drained) publishes its pid into the same cell, so the
    ///   backstop still reaches it — an up-front snapshot would read `0` and
    ///   leak exactly the orphan this exists to kill.
    ///
    /// Only pids this manager spawned (and their descendants) are touched;
    /// `child_pid == 0` (never spawned, already finished, or a test/viewer entry
    /// that owns no process) is skipped.
    pub async fn disconnect_all(&self) -> usize {
        let handles: Vec<(
            tokio::sync::mpsc::Sender<ConnectionCommand>,
            Arc<std::sync::atomic::AtomicU32>,
        )> = {
            let mut connections = self.connections.lock().await;
            connections
                .drain()
                .map(|(id, conn)| {
                    crate::agent_turn_files::end_turn(&id, false, std::time::SystemTime::now());
                    conn.handshake.cancel();
                    (conn.cmd_tx, conn.child_pid)
                })
                .collect()
        };
        let disconnected = handles.len();
        // `try_send`, not `send().await`: this is the shutdown path, and the
        // backstop below is only reachable if every send returns. A connection
        // whose command queue is full (32 deep) would otherwise park the whole
        // quit here — precisely the wedged connection whose tree most needs
        // killing. A dropped `Disconnect` just means that connection skips the
        // graceful path and gets hard-killed instead.
        for (cmd_tx, _) in &handles {
            let _ = cmd_tx.try_send(ConnectionCommand::Disconnect);
        }
        tracing::info!("[ACP] disconnect_all count={}", disconnected);

        if disconnected == 0 {
            return 0;
        }

        // Grace window: let the drivers unwind and run their own cleanup.
        tokio::time::sleep(DISCONNECT_ALL_GRACE).await;

        // Backstop: hard-kill whatever is still running. Runs on a blocking
        // thread so the synchronous `kill_tree` doesn't stall the async runtime
        // while a `block_on(disconnect_all())` shutdown caller waits on it.
        let pid_cells: Vec<Arc<std::sync::atomic::AtomicU32>> =
            handles.into_iter().map(|(_, pid)| pid).collect();
        let _ = tokio::task::spawn_blocking(move || {
            for cell in pid_cells {
                // Load here, not before the window — see the doc comment.
                let pid = cell.load(std::sync::atomic::Ordering::SeqCst);
                if pid == 0 {
                    continue;
                }
                match crate::process_tree::blocking::kill_tree(pid) {
                    Ok(_) => {
                        tracing::info!(
                            "[ACP] disconnect_all backstop killed process tree pid={pid}"
                        );
                    }
                    Err(e) => {
                        // The process can still exit between the load and the
                        // kill; that error is expected, not a failure.
                        tracing::debug!("[ACP] disconnect_all backstop kill_tree pid={pid}: {e}");
                    }
                }
            }
        })
        .await;

        disconnected
    }

    /// Block new connections from being established until the returned guard
    /// is dropped. The caller must enumerate live connections only AFTER
    /// holding this, never before.
    pub async fn lock_out_new_connections(
        &self,
    ) -> tokio::sync::OwnedRwLockWriteGuard<()> {
        self.external_restore_lock.clone().write_owned().await
    }

    pub async fn list_connections(&self) -> Vec<ConnectionInfo> {
        // Status comes from the shared SessionState: the connection driver
        // publishes every transition there (`emit_with_state`), and snapshots
        // and event consumers read the same field. Copy the state handles
        // while holding the map lock, then read them after releasing it, so
        // one connection's busy writer cannot stall the map for everyone.
        let entries = {
            let connections = self.connections.lock().await;
            connections
                .values()
                .map(|connection| {
                    (
                        connection.id.clone(),
                        connection.agent_type,
                        Arc::clone(&connection.state),
                    )
                })
                .collect::<Vec<_>>()
        };

        let mut result = Vec::with_capacity(entries.len());
        for (id, agent_type, state) in entries {
            result.push(ConnectionInfo {
                id,
                agent_type,
                status: state.read().await.status.clone(),
            });
        }
        result
    }

    /// Whether any live connection bound to `conversation_id`, or running in
    /// `folder_id`, has a turn going right now — prompted and not yet
    /// complete. Either id may be absent; with both absent nothing matches.
    /// Used by the work-task engine to hold an unattended merge off a task
    /// whose session (or worktree) someone is still working in.
    pub async fn has_turn_in_flight_for(
        &self,
        conversation_id: Option<i32>,
        folder_id: Option<i32>,
    ) -> bool {
        if conversation_id.is_none() && folder_id.is_none() {
            return false;
        }
        let states = {
            let connections = self.connections.lock().await;
            connections
                .values()
                .map(|connection| Arc::clone(&connection.state))
                .collect::<Vec<_>>()
        };
        for state in states {
            let state = state.read().await;
            let bound = (conversation_id.is_some() && state.conversation_id == conversation_id)
                || (folder_id.is_some() && state.folder_id == folder_id);
            if bound
                && (state.turn_in_flight || matches!(state.status, ConnectionStatus::Prompting))
            {
                return true;
            }
        }
        false
    }

    /// Raw per-connection rows for the pet panel's active-session list.
    /// "Active" = the connection is currently `Prompting`, awaiting a
    /// permission, or in an `Error` state — the sessions a user would want to
    /// see or act on from the floating pet. Idle `Connected` sessions are
    /// excluded to keep the list focused (mirrors the Codex pet "signal"
    /// model).
    ///
    /// `title` is left empty here: this layer has no DB handle. The command
    /// layer (`pet_list_active_sessions_core`) fills it from the conversation
    /// row. Connections without both a bound `conversation_id` and `folder_id`
    /// are skipped — the panel needs both to render a row and to navigate to
    /// it. Lock discipline mirrors `find_connection_by_conversation_id`: hold
    /// the connections mutex while taking each per-session read lock (the
    /// reads are microseconds and released each iteration).
    pub async fn list_active_sessions(&self) -> Vec<crate::models::pet::PetSessionEntry> {
        let connections = self.connections.lock().await;
        let mut out = Vec::new();
        for (id, conn) in connections.iter() {
            let state = conn.state.read().await;
            let (Some(conversation_id), Some(folder_id)) =
                (state.conversation_id, state.folder_id)
            else {
                continue;
            };
            let pending = state
                .pending_permission
                .as_ref()
                .map(crate::models::pet::PetPermissionSummary::from);
            let ask = pet_ask(&state);
            let is_active = pending.is_some()
                || ask.is_some()
                || matches!(
                    state.status,
                    ConnectionStatus::Prompting | ConnectionStatus::Error
                );
            if !is_active {
                continue;
            }
            out.push(crate::models::pet::PetSessionEntry {
                connection_id: id.clone(),
                conversation_id,
                folder_id,
                agent_type: state.agent_type,
                title: String::new(),
                status: state.status.clone(),
                pending,
                ask,
                // Same reason as `title`: resolving a delegation child's parent
                // needs the DB. Filled by `pet_list_active_sessions_core`.
                parent: None,
                assistant_name: None,
            });
        }
        out
    }

    /// Every live session's background activity, one value per conversation —
    /// the snapshot half of the `conversation://background` broadcast (see
    /// `acp::background_status`). Unbound connections are skipped, and two
    /// connections on one conversation are merged. Lock discipline mirrors
    /// `list_attention`.
    pub async fn background_by_conversation(
        &self,
    ) -> std::collections::HashMap<i32, crate::acp::background_status::ConversationBackground>
    {
        let now = chrono::Utc::now();
        let connections = self.connections.lock().await;
        let mut entries = Vec::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if let (Some(conversation_id), Some(background)) =
                (state.conversation_id, state.background_status(now))
            {
                entries.push((conversation_id, background));
            }
        }
        crate::acp::background_status::by_conversation(entries)
    }

    /// Re-announce any connection's background status that changed with no
    /// event to carry it (see `web::event_bridge::refresh_background_broadcast`).
    /// Run from the idle sweep's timer, which covers the agents the transcript
    /// watcher's own per-tick re-check doesn't (codex background terminals).
    pub async fn refresh_background_broadcasts(&self) {
        let targets: Vec<_> = {
            let connections = self.connections.lock().await;
            connections
                .values()
                .map(|conn| (conn.state.clone(), conn.emitter.clone()))
                .collect()
        };
        for (state, emitter) in targets {
            crate::web::event_bridge::refresh_background_broadcast(&state, &emitter).await;
        }
    }

    /// `(conversation_id, kind)` for every live session blocked on the user —
    /// the snapshot half of the `conversation://attention` broadcast (see
    /// `SessionState::attention_kind`). Connections not yet bound to a
    /// conversation are skipped: there is no row to flag. Lock discipline
    /// mirrors `list_active_sessions`.
    pub async fn list_attention(&self) -> Vec<(i32, crate::acp::session_state::AttentionKind)> {
        let connections = self.connections.lock().await;
        let mut out = Vec::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if let (Some(conversation_id), Some(kind)) =
                (state.conversation_id, state.attention_kind())
            {
                out.push((conversation_id, kind));
            }
        }
        out
    }

    /// A glance at every live session (the assistants' `session_list` and
    /// `overview`, plan 8.1): what waits on the owner — an approval, an
    /// answer, a plan — and what runs. The handles are taken under the map
    /// lock and each state is read after it is let go, so one busy session
    /// holds up nobody.
    pub async fn session_glances(&self) -> Vec<SessionGlance> {
        let handles: Vec<(String, std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>)> = {
            let connections = self.connections.lock().await;
            connections
                .iter()
                .map(|(id, c)| (id.clone(), c.state.clone()))
                .collect()
        };
        let mut out = Vec::with_capacity(handles.len());
        for (id, state) in handles {
            let s = state.read().await;
            let wait = if let Some(p) = &s.pending_permission {
                let title = p
                    .tool_call
                    .get("title")
                    .and_then(|t| t.as_str())
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .unwrap_or("a tool call");
                Some(SessionWait {
                    kind: "permission",
                    text: title.chars().take(200).collect(),
                    since: p.created_at,
                })
            } else {
                ask_wait(&s).map(|(kind, text, since)| SessionWait { kind, text, since })
            };
            let running = s.turn_in_flight || matches!(s.status, ConnectionStatus::Prompting);
            out.push(SessionGlance {
                connection_id: id,
                conversation_id: s.conversation_id,
                folder_id: s.folder_id,
                agent_type: s.agent_type,
                status: s.status.clone(),
                personal_agent: s.personal_agent,
                wait,
                running,
                turn_started_at: if running {
                    s.pending_user_message_started_at
                } else {
                    None
                },
                last_activity_at: s.last_activity_at,
            });
        }
        out
    }

    /// Every live connection's state, cloned out from under the connections
    /// mutex so the caller reads each without holding it (the pending
    /// registry's once-a-second pass, `crate::pending::watch`).
    pub async fn session_states(
        &self,
    ) -> Vec<std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>> {
        let connections = self.connections.lock().await;
        connections.values().map(|conn| conn.state.clone()).collect()
    }

    /// Install the database the selection persister writes to. Called once at
    /// bootstrap (`lifecycle_subscriber_task`).
    pub fn install_selection_db(&self, db: sea_orm::DatabaseConnection) {
        self.selection.install_db(db);
    }

    /// Bind a connection to an existing conversation row so its selection is
    /// persisted there before the first prompt links it (see
    /// `acp::selection::SelectionPersister::bind`).
    pub async fn bind_selection_conversation(
        &self,
        conn_id: &str,
        row_id: i32,
        stored_composer_mode_id: Option<String>,
    ) -> Result<(), AcpError> {
        let (state, emitter) = self
            .get_state_and_emitter(conn_id)
            .await
            .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
        self.selection
            .bind(conn_id, &state, &emitter, row_id, stored_composer_mode_id)
            .await
    }

    /// Record the composer's pending mode pick on a connection, without
    /// talking to the agent (see `acp::selection::set_composer_mode`).
    pub async fn set_composer_mode(
        &self,
        conn_id: &str,
        mode_id: Option<String>,
        initial: bool,
    ) -> Result<bool, AcpError> {
        let (state, emitter) = self
            .get_state_and_emitter(conn_id)
            .await
            .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.into()))?;
        crate::acp::selection::set_composer_mode(conn_id, &state, &emitter, mode_id, initial)
            .await
    }

    /// Clone the `Arc<RwLock<SessionState>>` for a given connection id so the
    /// caller can read/write state without holding the connections mutex.
    /// Returns `None` if no such connection is registered.
    pub async fn get_state(
        &self,
        conn_id: &str,
    ) -> Option<std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>> {
        let connections = self.connections.lock().await;
        connections.get(conn_id).map(|conn| conn.state.clone())
    }

    /// Like `get_state`, but also clones the connection's `EventEmitter`.
    /// Used by the lifecycle subscriber when it needs to both update the
    /// per-session state and re-broadcast a derived event (e.g. emitting
    /// `ConversationStatusChanged` after writing the row's status).
    /// One short lock on the connections map; both pieces are cheap to clone.
    pub async fn get_state_and_emitter(
        &self,
        conn_id: &str,
    ) -> Option<(
        std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
        EventEmitter,
    )> {
        let connections = self.connections.lock().await;
        connections
            .get(conn_id)
            .map(|conn| (conn.state.clone(), conn.emitter.clone()))
    }

    /// Wait (bounded) for the connected agent to say what a prompt may carry.
    ///
    /// `spawn_agent` returns as soon as the process is up and registered: it
    /// only holds for `SessionStarted` when deduplicating a RESUME, so a fresh
    /// session's `initialize` — which is what publishes these capabilities
    /// (`emit_prompt_capabilities`) — is still in flight when it returns. A
    /// caller that must know the encoding before its first prompt therefore has
    /// to ask, rather than read the state and find `None`.
    ///
    /// `None` means the wait ran out or the connection went away; callers treat
    /// that as "no information" and send what they already had, never as an
    /// error — the prompt itself is about to surface any real problem.
    pub async fn wait_for_prompt_capabilities(
        &self,
        conn_id: &str,
        timeout: Duration,
    ) -> Option<PromptCapabilitiesInfo> {
        let state = {
            let connections = self.connections.lock().await;
            connections.get(conn_id)?.state.clone()
        };
        let start = std::time::Instant::now();
        loop {
            {
                let s = state.read().await;
                if let Some(caps) = s.prompt_capabilities.clone() {
                    return Some(caps);
                }
                // A connection that already died will never advertise anything.
                if matches!(
                    s.status,
                    ConnectionStatus::Disconnected | ConnectionStatus::Error
                ) {
                    return None;
                }
            }
            if start.elapsed() >= timeout {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Append a live-feedback note to a connection's session and broadcast it.
    ///
    /// Validation: the text is trimmed and rejected when empty
    /// ([`AcpError::InvalidFeedback`]) or longer than [`MAX_FEEDBACK_CHARS`] —
    /// the full text rides in the broadcast event, the snapshot, and the MCP
    /// response, so a sanity bound keeps one pathological note from bloating
    /// them. (There is deliberately no per-turn COUNT cap: the set is cleared
    /// every turn, so its size scales with human typing, not unboundedly.)
    ///
    /// Rejected with [`AcpError::NoActiveTurn`] unless a turn is in flight —
    /// feedback is mid-turn steering, pulled by the agent via the
    /// `check_user_feedback` MCP tool; with no active turn there is nothing to
    /// steer and the note would strand (the frontend falls back to an ordinary
    /// prompt). The native channel also answers `NoActiveTurn` while a
    /// permission card is open on an agent that would drop the note
    /// (`registry::steering_waits_out_open_permission`). The append rides
    /// `emit_with_state` so `SessionState.feedback`, the ring buffer, and
    /// every attached client stay in lockstep.
    /// `blocks`, when present, is the full prompt-block draft (text plus
    /// image attachments) to deliver on the native wire instead of the bare
    /// `text` — `text` then serves as the recorded note. Only the native
    /// channel can carry blocks; see the pull-path gate below.
    pub async fn submit_feedback(
        &self,
        conn_id: &str,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
    ) -> Result<FeedbackItem, AcpError> {
        self.submit_feedback_with_id(conn_id, text, blocks, None)
            .await
    }

    /// As [`Self::submit_feedback`], recording the note under `note_id` (the
    /// sending client's message id) instead of a fresh one.
    pub async fn submit_feedback_with_id(
        &self,
        conn_id: &str,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
        note_id: Option<String>,
    ) -> Result<FeedbackItem, AcpError> {
        self.submit_feedback_talking(
            conn_id,
            text,
            blocks,
            note_id,
            None,
            &crate::talk::TalkSend::none(),
        )
        .await
        .map(|(item, _)| item)
    }

    /// [`Self::submit_feedback`] aimed at one turn: `expect_turns_completed`
    /// is `SessionState.turns_completed` as the caller saw it while that
    /// turn ran. Should another turn be running by the time the note goes
    /// out — the one aimed at ended and the next began — it is answered
    /// [`AcpError::NoActiveTurn`], the caller's reroute, at admission and
    /// again where the connection takes the steer. Native channel only: the
    /// pull path's note waits for whatever turn pulls it.
    pub async fn submit_feedback_for_turn(
        &self,
        conn_id: &str,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
        expect_turns_completed: Option<u64>,
    ) -> Result<FeedbackItem, AcpError> {
        self.submit_feedback_talking(
            conn_id,
            text,
            blocks,
            None,
            expect_turns_completed,
            &crate::talk::TalkSend::none(),
        )
        .await
        .map(|(item, _)| item)
    }

    /// As [`Self::submit_feedback_with_id`], with Talk mode's part (see
    /// `crate::talk`): the note says whether it was spoken, and a native
    /// insert carries the talk frame. Also answers whether the frame reached
    /// the agent (only an `injected` insert counts). `expect_turns_completed`
    /// is as in [`Self::submit_feedback_for_turn`].
    async fn submit_feedback_talking(
        &self,
        conn_id: &str,
        mut text: String,
        blocks: Option<Vec<PromptInputBlock>>,
        note_id: Option<String>,
        expect_turns_completed: Option<u64>,
        talk: &crate::talk::TalkSend,
    ) -> Result<(FeedbackItem, bool), AcpError> {
        let note_id = note_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        // The internal frames' separator is reserved here as on every prompt
        // (`strip_route_separator_from_prompt`): an insert now carries a talk
        // frame, and only codeg may write one.
        text.retain(|c| c != '\u{1e}');
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(AcpError::InvalidFeedback("empty note".into()));
        }
        if trimmed.chars().count() > MAX_FEEDBACK_CHARS {
            return Err(AcpError::InvalidFeedback(format!(
                "note exceeds {MAX_FEEDBACK_CHARS} characters"
            )));
        }
        let text = trimmed.to_string();
        let mut blocks = blocks.filter(|b| !b.is_empty());
        if let Some(blocks) = blocks.as_mut() {
            strip_route_separator_from_prompt(blocks);
        }
        let (state, cmd_tx, emitter) = {
            let connections = self.connections.lock().await;
            let conn = connections
                .get(conn_id)
                .ok_or_else(|| AcpError::ConnectionNotFound(conn_id.to_string()))?;
            (
                conn.state.clone(),
                conn.cmd_tx.clone(),
                conn.emitter.clone(),
            )
        };
        // Channel-aware eligibility: a note is deliverable natively (the
        // `_session/steering` push, synthesized at initialize) or through the
        // `check_user_feedback` pull tool. Reject only when NEITHER channel
        // exists — e.g. a session launched before the feature was enabled (no
        // tool) on an adapter without proven native steering.
        // `native_steering_available` is re-read on every call so a
        // `startedNewTurn` downgrade mid-session silently reroutes later
        // notes to the pull path.
        let (native, tool_available) = {
            let s = state.read().await;
            (s.native_steering_available, s.feedback_tool_available)
        };
        if !native && !tool_available {
            return Err(AcpError::FeedbackDisabled);
        }

        if native {
            return Self::submit_feedback_native(
                conn_id,
                state,
                cmd_tx,
                emitter,
                note_id,
                text,
                blocks,
                talk.frame.clone(),
                talk.spoken,
                expect_turns_completed,
            )
            .await;
        }

        // The pull tool delivers plain text (`PendingFeedback`), so a draft
        // carrying attachment blocks cannot ride it without silently dropping
        // them. Two ways to get here: an ordinary pull session (the composer
        // offers its mid-turn send on every session with a delivery channel,
        // so a codex/grok/gemini draft with an image lands right here), or a
        // native session that downgraded between the frontend's channel read
        // and this call (startedNewTurn latch). `NoActiveTurn` is the
        // rejection the caller already maps to its queue fallback, which
        // re-routes the WHOLE draft — attachments included — as the next
        // turn's prompt.
        if blocks.is_some() {
            return Err(AcpError::NoActiveTurn);
        }

        let mut item = FeedbackItem::new_pending(note_id, text, chrono::Utc::now());
        item.spoken = talk.spoken;
        // Gate on `turn_in_flight` and append in ONE critical section (via the
        // gated emit): a `TurnComplete` (flips the flag) or `UserMessage`
        // (clears `feedback`) can't slip between the gate and the append+seq, so
        // a note is never stranded on a finished turn nor re-added to a new one.
        let applied = emit_with_state_gated(
            &state,
            &emitter,
            AcpEvent::FeedbackSubmitted { item: item.clone() },
            |s| s.turn_in_flight,
        )
        .await;
        if !applied {
            return Err(AcpError::NoActiveTurn);
        }
        // The pull tool hands the agent the note's text alone: no frame.
        Ok((item, false))
    }

    /// Native `_session/steering` delivery — the push half of
    /// [`Self::submit_feedback`], cancellation-shielded.
    ///
    /// SHIELD (fork_session's pattern): once `ConnectionCommand::Steer` is
    /// enqueued, the connection loop performs the injection REGARDLESS of
    /// whether this caller survives. An HTTP caller disconnecting mid-await
    /// must not leave "injected but unrecorded" state — no `FeedbackItem`, no
    /// broadcast, absent from reconnect snapshots — so enqueue → outcome →
    /// record → emit runs in a DETACHED task and the caller merely awaits the
    /// JoinHandle to relay the result to a still-live client.
    ///
    /// Invariants (asserted by tests):
    /// * NO DOUBLE DELIVERY. A natively-injected note is `Delivered` from
    ///   birth, and `read_pending_feedback` only returns `Pending` — so even
    ///   with the `check_user_feedback` tool still injected (it is, by
    ///   design), a pull can never hand the agent the same text again.
    /// * UNGATED EMIT. The pull path's `emit_with_state_gated(turn_in_flight)`
    ///   is exactly wrong here: the adapter's `injected` reply is the
    ///   authoritative fact the content reached the turn. Gating on a
    ///   just-settled turn would misreport `NoActiveTurn`, and the caller
    ///   would resubmit the same text as a prompt → duplicate. A delivered
    ///   note recorded right after `TurnComplete` is harmless — the notes
    ///   list renders only while prompting, and the next turn's `UserMessage`
    ///   clears `feedback`.
    /// * `created_at` PRECEDES THE INJECTION. It is taken before the `Steer`
    ///   command is enqueued, so it is earlier than any transcript entry the
    ///   injection can cause. The frontend relies on that ordering to tell the
    ///   agent's own copy of the message from the same words sent in an
    ///   earlier round (`suppressPersistedSteeredPrompts`).
    #[allow(clippy::too_many_arguments)]
    async fn submit_feedback_native(
        conn_id: &str,
        state: Arc<tokio::sync::RwLock<crate::acp::session_state::SessionState>>,
        cmd_tx: tokio::sync::mpsc::Sender<ConnectionCommand>,
        emitter: EventEmitter,
        note_id: String,
        text: String,
        blocks: Option<Vec<PromptInputBlock>>,
        talk_frame: Option<String>,
        spoken: bool,
        expect_turns_completed: Option<u64>,
    ) -> Result<(FeedbackItem, bool), AcpError> {
        // Cheap pre-flight, NOT the authoritative check (that's the loop's
        // idle arm replying `NoActiveTurn`): skip the round-trip when no turn
        // is in flight at all. The counter read alongside it identifies WHICH
        // turn this steer was admitted against — see the re-check below.
        let admitted_turns_completed = {
            let s = state.read().await;
            if !s.turn_in_flight {
                return Err(AcpError::NoActiveTurn);
            }
            // An agent that drops an injected note when an open card's answer
            // aborts the turn (codex's `cancel`) takes it as the next prompt
            // instead — the same reroute as an ended turn. A card that opens
            // after this read is not covered: the request may already be on
            // the wire.
            if s.pending_permission.is_some()
                && crate::acp::registry::steering_waits_out_open_permission(s.agent_type)
            {
                return Err(AcpError::NoActiveTurn);
            }
            // Not the turn the caller aimed at: it ended meanwhile.
            if expect_turns_completed.is_some_and(|e| e != s.turns_completed) {
                return Err(AcpError::NoActiveTurn);
            }
            s.turns_completed
        };
        // The wire payload: the caller's full draft when it carried blocks
        // (attachments included), else the recorded text as a single block —
        // byte-identical to the historical text-only steer. Uploaded-image
        // markers (web / remote mode) are re-hydrated exactly like a prompt's,
        // AFTER the admission checks above so a rejected steer never triggers
        // file reads, and BEFORE the shield below so a failure aborts with no
        // side effects.
        // Whether the caller sent a real draft rather than bare text. Read
        // BEFORE `blocks` is consumed below, and the sole gate on recording a
        // block list at all: a text-only steer must keep producing exactly the
        // note it always produced.
        let had_blocks = blocks.is_some();
        let wire_blocks = match blocks {
            Some(mut blocks) => {
                crate::acp::prompt_hydration::hydrate_prompt_blocks(
                    &mut blocks,
                    &crate::paths::codeg_uploads_root(),
                )
                .await?;
                // Hydration is the ONLY await this path puts between admission
                // and the enqueue, and it runs for as long as reading the
                // uploads takes. The loop's idle arm already covers "the turn
                // ended" (it replies `NoActiveTurn`), but it cannot cover "the
                // NEXT turn started in the meantime": the loop would then be
                // in its active arm and inject the note into a turn the user
                // never aimed at, recorded `Delivered` while the composer
                // clears. Re-check the admitted turn's identity so that case
                // takes the caller's queue fallback instead — which re-routes
                // the whole draft, attachment included.
                let changed = {
                    let s = state.read().await;
                    steered_turn_changed(
                        admitted_turns_completed,
                        s.turn_in_flight,
                        s.turns_completed,
                    )
                };
                if changed {
                    return Err(AcpError::NoActiveTurn);
                }
                blocks
            }
            None => vec![PromptInputBlock::Text { text: text.clone() }],
        };
        // Project what the user sent for the broadcast, AFTER hydration and
        // from the same bytes the agent gets — the contract an ordinary prompt
        // already follows (`user_blocks_from_prompt` at the `UserMessage`
        // emit). Without it the note reaches the live transcript as `text`
        // alone, which is the composer's DISPLAY form: a steered image would
        // render as words about an image until a reload replaced it with the
        // agent's own copy.
        //
        // `None` for a text-only steer, so that path's note is unchanged and
        // the frontend keeps rendering it from `text`.
        //
        // Filtered on the ATTACHMENT bytes rather than on `blocks.is_some()`: a
        // draft that projects down to text alone says nothing `text` does not
        // already say, and recording a list for it would put one on a note the
        // field's contract calls text-only.
        //
        // No budget check here on purpose — the per-turn attachment bound lives
        // at the single authorized writer (`SessionState::apply_event`'s
        // `FeedbackSubmitted` arm), where the check and the append share one
        // critical section. Enforcing it here would be a read, an agent
        // round-trip, then a write: concurrent steers would both read the same
        // total and both pass it.
        let record_blocks = had_blocks
            .then(|| crate::acp::user_blocks_from_prompt(&wire_blocks))
            .filter(|projected| crate::acp::feedback::attachment_bytes(projected) > 0);
        let conn_id_for_task = conn_id.to_string();
        let carries_frame = talk_frame.is_some();
        let handle = tokio::spawn(async move {
            let outcome: Result<(FeedbackItem, bool), AcpError> = async {
                // Stamped BEFORE the command goes out, so the note's instant is
                // causally earlier than anything the injection can cause. The
                // adapter pushes the text to the agent before it answers, and
                // the agent may write its own transcript copy of the message
                // while this task is still awaiting that answer — a note
                // stamped on the way back would then look NEWER than the copy
                // it produced, and the frontend (which folds a persisted copy
                // away only when it postdates the injection — see
                // `suppressPersistedSteeredPrompts`) would show the message
                // twice. Same clock, same host: `created_at` is when the note
                // was created, which is also what the pull path records.
                let created_at = chrono::Utc::now();
                let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
                cmd_tx
                    .send(ConnectionCommand::Steer {
                        blocks: wire_blocks,
                        talk_frame,
                        expect_turns_completed,
                        reply: reply_tx,
                    })
                    .await
                    .map_err(|_| AcpError::ProcessExited)?;
                let steer = reply_rx.await.map_err(|_| {
                    AcpError::protocol("Steer reply channel closed".to_string())
                })??;
                // Only an injected insert counts as the talk frame having
                // reached the agent (see `crate::talk::finish_frame`).
                let frame_delivered = carries_frame && steer == SteerOutcome::Injected;
                match steer {
                    // Honored opt-in: the content was NOT consumed and is
                    // still host-owned. Surface the frontend's existing
                    // turn-end fallback (resubmit as a normal prompt).
                    SteerOutcome::PromptRequired => return Err(AcpError::NoActiveTurn),
                    SteerOutcome::Injected => {}
                    SteerOutcome::StartedNewTurn => {
                        // The adapter ignored the opt-in and detached a turn
                        // (stale binary lying about its version?). The content
                        // IS consumed — record it delivered, NEVER resend —
                        // but this adapter can't be trusted with the idle race
                        // again: downgrade to the MCP pull channel for the
                        // rest of the session.
                        tracing::warn!(
                            "[ACP][feedback] _session/steering returned startedNewTurn \
                             (conn={conn_id_for_task}); downgrading native steering for \
                             this session"
                        );
                        state.write().await.native_steering_available = false;
                    }
                }
                let mut item =
                    FeedbackItem::new_delivered(note_id, text, created_at, record_blocks);
                item.spoken = spoken;
                // Ungated on purpose — see the invariant on this fn's doc.
                emit_with_state(
                    &state,
                    &emitter,
                    AcpEvent::FeedbackSubmitted { item: item.clone() },
                )
                .await;
                Ok((item, frame_delivered))
            }
            .await;
            // Surface real failures even when the caller is gone (the
            // detached task's Result would otherwise drop silently).
            // `NoActiveTurn` is an expected reroute, not a failure.
            if let Err(ref e) = outcome {
                if !matches!(e, AcpError::NoActiveTurn) {
                    tracing::error!(
                        "[ACP][ERROR] native feedback submit failed (conn={conn_id_for_task}): {e}"
                    );
                }
            }
            outcome
        });
        match handle.await {
            Ok(result) => result,
            Err(join_err) => Err(AcpError::protocol(format!(
                "steer task did not complete: {join_err}"
            ))),
        }
    }

    /// Read the pending feedback for a connection WITHOUT marking it delivered.
    /// Returns an immediate snapshot. Read-only — backs the READ half of the
    /// `check_user_feedback` round-trip so the listener can commit delivery only
    /// after the response is actually written (a dropped / failed write leaves
    /// the notes pending for the agent's next check).
    pub async fn read_pending_feedback(&self, conn_id: &str) -> Vec<PendingFeedback> {
        let Some(state) = self.get_state(conn_id).await else {
            return Vec::new();
        };
        let pending: Vec<PendingFeedback> = {
            let s = state.read().await;
            s.feedback
                .iter()
                .filter(|f| f.status == FeedbackStatus::Pending)
                .map(|f| PendingFeedback {
                    id: f.id.clone(),
                    text: f.text.clone(),
                    created_at: f.created_at,
                })
                .collect()
        };
        bounded_feedback_batch(pending, MAX_FEEDBACK_RESPONSE_BYTES)
    }

    /// Mark the named notes `Delivered` and broadcast the consumption. Called by
    /// the listener ONLY after the `check_user_feedback` response was written to
    /// the companion, so a dropped / failed write leaves the notes pending and
    /// the agent's next check re-delivers them (at-least-once).
    ///
    /// Delivery boundary: "delivered" means the response reached the agent's MCP
    /// companion over the UDS. The one remaining hop (companion → agent stdout)
    /// can only fail when the agent process is gone/closing — i.e. the turn is
    /// being torn down, at which point the note is moot (the agent won't act on
    /// it). A mid-wait cancel is already handled upstream by the listener's
    /// peer-close race (no commit), and a cancel after the round-trip completes
    /// cannot suppress the response (the companion's inflight entry is already
    /// consumed). So this is the right boundary for a best-effort steering
    /// side-channel; an end-to-end ack would only cover the moot teardown tail.
    ///
    /// The mark happens under a single write lock; only notes still `Pending`
    /// flip (idempotent — a repeated commit, or a note already consumed by a
    /// racing call, is skipped) and only the ids actually flipped are emitted,
    /// so a double-commit can't double-broadcast.
    pub async fn commit_feedback_delivered(&self, conn_id: &str, ids: Vec<String>) {
        if ids.is_empty() {
            return;
        }
        let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await else {
            return;
        };
        let id_set: std::collections::HashSet<&String> = ids.iter().collect();
        let delivered_at = chrono::Utc::now();
        let marked: Vec<String> = {
            let mut s = state.write().await;
            let mut marked = Vec::new();
            for f in s.feedback.iter_mut() {
                if f.status == FeedbackStatus::Pending && id_set.contains(&f.id) {
                    f.status = FeedbackStatus::Delivered;
                    f.delivered_at = Some(delivered_at);
                    marked.push(f.id.clone());
                }
            }
            marked
        };
        if !marked.is_empty() {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::FeedbackConsumed {
                    ids: marked,
                    delivered_at,
                },
            )
            .await;
        }
    }

    /// Register a blocking `ask_user_question` on a connection: park a one-shot
    /// in `pending_questions` keyed by a fresh `question_id`, broadcast the
    /// `QuestionRequest` (so every attached client renders the interactive card
    /// and a mid-turn attach recovers it from the snapshot), and hand the
    /// receiver back to the listener to await. `None` when the connection is
    /// gone (nothing to ask) OR when this connection already has a pending ask
    /// — see below.
    ///
    /// One pending ask per connection: `SessionState.pending_question` and the
    /// frontend card are single slots, so a second concurrent ask would
    /// overwrite the first's card/snapshot and orphan the first (still-parked)
    /// tool call with no way to answer it. A single agent is blocked in its
    /// `ask_user_question` call and cannot issue a second, so this only guards a
    /// parallel / misbehaving MCP client; the refused second call resolves as
    /// `declined` (the listener's None path) so its agent proceeds with its own
    /// judgment instead of hanging. The check + insert are atomic under the
    /// registry lock.
    pub async fn register_question(
        &self,
        conn_id: &str,
        questions: Vec<QuestionSpec>,
    ) -> Option<RegisteredQuestion> {
        self.register_question_with(conn_id, questions, false).await
    }

    /// [`Self::register_question`] for a question that gives way to the next
    /// one asked on the connection (codex's `request_user_input_async`; see
    /// `SessionQuestionAccess::register_yielding_question`).
    pub async fn register_yielding_question(
        &self,
        conn_id: &str,
        questions: Vec<QuestionSpec>,
    ) -> Option<RegisteredQuestion> {
        self.register_question_with(conn_id, questions, true).await
    }

    async fn register_question_with(
        &self,
        conn_id: &str,
        mut questions: Vec<QuestionSpec>,
        yields_to_newer: bool,
    ) -> Option<RegisteredQuestion> {
        // Defense-in-depth: the companion validates, but the broker socket is
        // only token-gated, so refuse to broadcast malformed/oversized specs
        // (None → the listener declines the ask, as for any other None path).
        // An over-long or blank header is fitted here rather than refused.
        if crate::acp::question::validate_specs(&mut questions).is_err() {
            return None;
        }
        // Registration and publication happen as one step (see
        // `question_registration`). The answer / cancel paths do not take it.
        let _registering = self.question_registration.lock().await;
        let (state, emitter) = self.get_state_and_emitter(conn_id).await?;
        let question_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        // A pending question that yields is withdrawn for this one; any other
        // pending question refuses it. Dropping a withdrawn entry's sender
        // resolves its waiter with an error, as a cancel does.
        let withdrawn: Vec<(String, crate::acp::types::AnswerResolution)> = {
            let mut reg = self.pending_questions.lock().await;
            let held: Vec<(String, bool)> = reg
                .iter()
                .filter(|(_, e)| e.parent_connection_id == conn_id)
                .map(|(id, e)| (id.clone(), e.yields_to_newer))
                .collect();
            if held.iter().any(|(_, yields)| !yields) {
                return None;
            }
            for (id, _) in &held {
                reg.remove(id);
            }
            reg.insert(
                question_id.clone(),
                PendingQuestionEntry {
                    parent_connection_id: conn_id.to_string(),
                    questions: questions.clone(),
                    sender: tx,
                    yields_to_newer,
                },
            );
            // Recorded as withdrawn under the map's lock, in the step that
            // takes them out (see `answers`).
            held.into_iter()
                .map(|(id, _)| {
                    let resolution = self.settled(&id);
                    (id, resolution)
                })
                .collect()
        };
        #[cfg(test)]
        question_registration_test_gate::pause(conn_id).await;
        // Clear the withdrawn card before the new one goes up.
        for (id, resolution) in withdrawn {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::QuestionResolved {
                    question_id: id,
                    resolution: Some(resolution),
                },
            )
            .await;
        }
        // Ungated emit: the agent is blocked in the tool call, so the card must
        // show regardless of any turn-flag timing.
        emit_with_state(
            &state,
            &emitter,
            AcpEvent::QuestionRequest {
                question_id: question_id.clone(),
                questions,
            },
        )
        .await;
        // Teardown event-ordering race: `cancel_questions_by_parent` may have
        // drained this entry between the insert above and the emit just now. The
        // QuestionRequest we broadcast would then have no waiter, and the sweep's
        // QuestionResolved may have raced ahead of it — leaving a card up with no
        // live backend waiter. Emit a compensating QuestionResolved (ordered after
        // our QuestionRequest) and decline. (The listener's post-register token
        // re-check covers the complementary case: a register that lands entirely
        // after the sweep, which this presence check would not catch.)
        if self
            .compensate_if_question_drained(&question_id, &state, &emitter)
            .await
        {
            return None;
        }
        Some(RegisteredQuestion {
            question_id,
            answer_rx: rx,
        })
    }

    /// Returns `true` — after emitting a clearing `QuestionResolved` — when
    /// `question_id` is no longer pending, i.e. a teardown sweep drained it in the
    /// window after its `QuestionRequest` was broadcast. The compensating event is
    /// ordered after the request so no client keeps a card with no live backend
    /// waiter. Returns `false` (no emit) while the entry is still parked.
    async fn compensate_if_question_drained(
        &self,
        question_id: &str,
        state: &std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
        emitter: &EventEmitter,
    ) -> bool {
        let resolution = {
            let reg = self.pending_questions.lock().await;
            if reg.contains_key(question_id) {
                return false;
            }
            self.settled(question_id)
        };
        emit_with_state(
            state,
            emitter,
            AcpEvent::QuestionResolved {
                question_id: question_id.to_string(),
                resolution: Some(resolution),
            },
        )
        .await;
        true
    }

    /// How request `id` settled; a withdrawal is recorded when nothing was.
    /// Call with the request's pending map locked.
    fn settled(&self, id: &str) -> crate::acp::types::AnswerResolution {
        let mut log = self.answers.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(r) = log.by_id.get(id) {
            return r.clone();
        }
        let r = crate::acp::types::AnswerResolution::withdrawn();
        log.record(id, r.clone());
        r
    }

    /// Record how request `id` settled. Call with its pending map locked.
    fn record_settled(&self, id: &str, resolution: crate::acp::types::AnswerResolution) {
        self.answers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .record(id, resolution);
    }

    /// How a question or plan approval settled, when the manager still
    /// remembers it (7.3.1). `None`: still pending, or never seen here.
    pub fn resolution_of(&self, request_id: &str) -> Option<crate::acp::types::AnswerResolution> {
        self.answers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .by_id
            .get(request_id)
            .cloned()
    }

    /// Mark connection `conn_id` as answered for the owner by an assistant
    /// (7.3.1), or not (`None`), and tell its windows.
    pub async fn set_ask_delegate(
        &self,
        conn_id: &str,
        delegate: Option<crate::acp::types::AskDelegate>,
    ) {
        if let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await {
            if state.read().await.ask_delegate == delegate {
                return;
            }
            state.write().await.ask_delegate = delegate;
            emit_with_state(&state, &emitter, AcpEvent::AskDelegate { delegate }).await;
        }
    }

    /// A question or plan approval of `conn_id` the assistant was answering
    /// is now the owner's: its windows notify them (7.3.1).
    pub async fn ask_forwarded(&self, conn_id: &str, request_id: &str, kind: &str) {
        if let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::AskForwarded {
                    request_id: request_id.to_string(),
                    kind: kind.to_string(),
                },
            )
            .await;
        }
    }

    /// Resolve a pending `ask_user_question` with the user's submission (from any
    /// client). Removes the one-shot atomically (first answer wins; a duplicate /
    /// already-resolved id is an idempotent no-op), sends the self-describing
    /// outcome to the blocked listener, and broadcasts `QuestionResolved` so the
    /// card clears on every client. Routing uses the entry's stored parent
    /// connection (the `question_id` is the authoritative key), so a stale
    /// `conn_id` from the caller can't misroute.
    pub async fn answer_question(
        &self,
        conn_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
    ) -> Result<(), AcpError> {
        // Already answered / canceled / gone elsewhere — idempotent success.
        self.answer_question_from(
            conn_id,
            question_id,
            answer,
            crate::acp::types::AnswerOrigin::User,
        )
        .await;
        Ok(())
    }

    /// Answer a pending question as `origin` — the one point every answer
    /// goes through (7.3.1). The first answer wins: the entry is taken out
    /// and its resolution recorded in one step, so a later answer learns
    /// whose took effect (`AlreadyAnswered`) instead of a bare success; one
    /// to a request no longer there is `Withdrawn`. Routing uses the entry's
    /// stored parent connection, so a stale `conn_id` can't misroute.
    pub async fn answer_question_from(
        &self,
        conn_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
        origin: crate::acp::types::AnswerOrigin,
    ) -> crate::acp::types::AnswerOutcome {
        use crate::acp::types::{AnswerOutcome, AnswerResolution};
        let _ = conn_id;
        let (entry, outcome, resolution) = {
            let mut reg = self.pending_questions.lock().await;
            let Some(entry) = reg.remove(question_id) else {
                let earlier = self.resolution_of(question_id);
                return match earlier {
                    Some(r) if r.is_answer() => AnswerOutcome::AlreadyAnswered(r),
                    _ => AnswerOutcome::Withdrawn,
                };
            };
            let outcome = build_outcome(&entry.questions, &answer);
            // The record is read back to people and assistants: a secret
            // the owner typed is the executor's alone.
            let recorded = crate::acp::question::redacted_outcome(&entry.questions, &answer);
            let resolution = AnswerResolution {
                answer: serde_json::to_value(&recorded).ok(),
                origin: Some(origin),
                at: chrono::Utc::now(),
            };
            self.record_settled(question_id, resolution.clone());
            (entry, outcome, resolution)
        };
        // Ignore a dropped receiver: the listener may have abandoned the wait
        // (peer-close) at the same instant; the resolved-event below still clears
        // the card.
        let _ = entry.sender.send(outcome);
        if matches!(
            resolution.origin,
            Some(crate::acp::types::AnswerOrigin::User)
        ) {
            self.note_client_interaction(&entry.parent_connection_id)
                .await;
        }
        if let Some((state, emitter)) = self.get_state_and_emitter(&entry.parent_connection_id).await
        {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::QuestionResolved {
                    question_id: question_id.to_string(),
                    resolution: Some(resolution.clone()),
                },
            )
            .await;
        }
        AnswerOutcome::Answered(resolution)
    }

    /// Cancel a pending `ask_user_question` — the companion's tool call was
    /// canceled (peer-close) or the connection is tearing down. Removes the
    /// one-shot (dropping the sender unblocks the listener with a declined
    /// outcome) and broadcasts `QuestionResolved` so the card clears. No-op if
    /// the question was already answered / gone.
    pub async fn cancel_question(&self, conn_id: &str, question_id: &str) {
        let _ = conn_id;
        let (entry, resolution) = {
            let mut reg = self.pending_questions.lock().await;
            let Some(entry) = reg.remove(question_id) else {
                return;
            };
            (entry, self.settled(question_id))
        };
        if let Some((state, emitter)) = self.get_state_and_emitter(&entry.parent_connection_id).await
        {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::QuestionResolved {
                    question_id: question_id.to_string(),
                    resolution: Some(resolution),
                },
            )
            .await;
        }
    }

    /// Cancel every pending `ask_user_question` parked on a connection that is
    /// tearing down. The `run_connection` cleanup guard calls this (alongside
    /// the delegation `DelegationBroker::cancel_by_parent` cascade) so question
    /// entries — and the listener tasks parked on them — are reclaimed
    /// synchronously on disconnect, instead of lingering until the companion's
    /// ask socket happens to close. Dropping each entry's sender unblocks its
    /// listener with a declined outcome; the `QuestionResolved` broadcast clears
    /// the card on every client. No-op when nothing is pending for this parent.
    pub async fn cancel_questions_by_parent(&self, conn_id: &str) {
        // Remove every entry for this parent under the lock (dropping their
        // senders unblocks the parked listeners), then emit outside the lock —
        // the registry mutex is never held across an await.
        let drained: Vec<(String, crate::acp::types::AnswerResolution)> = {
            let mut reg = self.pending_questions.lock().await;
            let ids: Vec<String> = reg
                .iter()
                .filter(|(_, e)| e.parent_connection_id == conn_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .map(|id| {
                    reg.remove(&id);
                    let r = self.settled(&id);
                    (id, r)
                })
                .collect()
        };
        if drained.is_empty() {
            return;
        }
        // Best-effort card clear: depending on the teardown path the connection
        // may already be out of the map (`disconnect` removes it before the
        // run_connection cleanup guard fires this sweep), so tolerate `None` — the
        // core removal above already ran and the frontend clears on disconnect.
        if let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await {
            for (question_id, resolution) in drained {
                emit_with_state(
                    &state,
                    &emitter,
                    AcpEvent::QuestionResolved {
                        question_id,
                        resolution: Some(resolution),
                    },
                )
                .await;
            }
        }
    }

    /// Register a pending Grok `exit_plan_mode` approval on `conn_id`, broadcast
    /// `PlanApprovalRequest` (so every attached client renders the card and a
    /// mid-turn attach recovers it from the snapshot), and return the receiver
    /// the connection's ext handler awaits. `None` when the connection is gone
    /// (nothing to approve) OR when one is already pending on it (the agent is
    /// blocked in a single `exit_plan_mode` call; a second would orphan the
    /// first). Mirrors [`Self::register_question`].
    pub async fn register_plan_approval(
        &self,
        conn_id: &str,
        tool_call_id: String,
        plan_markdown: String,
    ) -> Option<RegisteredPlanApproval> {
        let (state, emitter) = self.get_state_and_emitter(conn_id).await?;
        let approval_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = tokio::sync::oneshot::channel();
        {
            let mut reg = self.pending_plan_approvals.lock().await;
            if reg.values().any(|e| e.parent_connection_id == conn_id) {
                return None;
            }
            reg.insert(
                approval_id.clone(),
                PendingPlanApprovalEntry {
                    parent_connection_id: conn_id.to_string(),
                    sender: tx,
                },
            );
        }
        // Ungated emit: the agent is blocked in the tool call, so the card must
        // show regardless of any turn-flag timing.
        emit_with_state(
            &state,
            &emitter,
            AcpEvent::PlanApprovalRequest {
                approval_id: approval_id.clone(),
                tool_call_id,
                plan_markdown,
            },
        )
        .await;
        // Teardown event-ordering race (mirrors `register_question`): the
        // cleanup guard's `cancel_plan_approvals_by_parent` may have drained this
        // entry between the insert above and the emit just now — its
        // `PlanApprovalResolved` could then have raced ahead of our
        // `PlanApprovalRequest`, leaving a card up with no live backend waiter.
        // Emit a compensating `PlanApprovalResolved` (ordered after our request)
        // and decline.
        if self
            .compensate_if_plan_approval_drained(&approval_id, &state, &emitter)
            .await
        {
            return None;
        }
        Some(RegisteredPlanApproval {
            approval_id,
            answer_rx: rx,
        })
    }

    /// Returns `true` — after emitting a clearing `PlanApprovalResolved` — when
    /// `approval_id` is no longer pending, i.e. a teardown sweep drained it in the
    /// window after its `PlanApprovalRequest` was broadcast. Mirrors
    /// [`Self::compensate_if_question_drained`].
    async fn compensate_if_plan_approval_drained(
        &self,
        approval_id: &str,
        state: &std::sync::Arc<tokio::sync::RwLock<crate::acp::SessionState>>,
        emitter: &EventEmitter,
    ) -> bool {
        let resolution = {
            let reg = self.pending_plan_approvals.lock().await;
            if reg.contains_key(approval_id) {
                return false;
            }
            self.settled(approval_id)
        };
        emit_with_state(
            state,
            emitter,
            AcpEvent::PlanApprovalResolved {
                approval_id: approval_id.to_string(),
                resolution: Some(resolution),
            },
        )
        .await;
        true
    }

    /// Resolve a pending plan approval with the user's decision (from any
    /// client). Removes the one-shot atomically (first answer wins; a duplicate /
    /// already-resolved id is an idempotent no-op), sends the decision to the
    /// blocked ext handler, and broadcasts `PlanApprovalResolved` so the card
    /// clears on every client. Routing uses the entry's stored parent connection
    /// (the `approval_id` is the authoritative key), so a stale `conn_id` from the
    /// caller can't misroute. Mirrors [`Self::answer_question`].
    pub async fn answer_plan_approval(
        &self,
        conn_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
    ) -> Result<(), AcpError> {
        // Already answered / canceled / gone elsewhere — idempotent success.
        self.answer_plan_approval_from(
            conn_id,
            approval_id,
            answer,
            crate::acp::types::AnswerOrigin::User,
        )
        .await;
        Ok(())
    }

    /// Answer a pending plan approval as `origin`: the one point every answer
    /// goes through. As [`Self::answer_question_from`].
    pub async fn answer_plan_approval_from(
        &self,
        conn_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
        origin: crate::acp::types::AnswerOrigin,
    ) -> crate::acp::types::AnswerOutcome {
        use crate::acp::types::{AnswerOutcome, AnswerResolution};
        let _ = conn_id;
        let (entry, resolution) = {
            let mut reg = self.pending_plan_approvals.lock().await;
            let Some(entry) = reg.remove(approval_id) else {
                let earlier = self.resolution_of(approval_id);
                return match earlier {
                    Some(r) if r.is_answer() => AnswerOutcome::AlreadyAnswered(r),
                    _ => AnswerOutcome::Withdrawn,
                };
            };
            let resolution = AnswerResolution {
                answer: serde_json::to_value(&answer).ok(),
                origin: Some(origin),
                at: chrono::Utc::now(),
            };
            self.record_settled(approval_id, resolution.clone());
            (entry, resolution)
        };
        // Ignore a dropped receiver: the handler may have abandoned the wait
        // (teardown) at the same instant; the resolved event below still clears
        // the card.
        let _ = entry.sender.send(answer);
        if matches!(
            resolution.origin,
            Some(crate::acp::types::AnswerOrigin::User)
        ) {
            self.note_client_interaction(&entry.parent_connection_id)
                .await;
        }
        if let Some((state, emitter)) =
            self.get_state_and_emitter(&entry.parent_connection_id).await
        {
            emit_with_state(
                &state,
                &emitter,
                AcpEvent::PlanApprovalResolved {
                    approval_id: approval_id.to_string(),
                    resolution: Some(resolution.clone()),
                },
            )
            .await;
        }
        AnswerOutcome::Answered(resolution)
    }

    /// Cancel every pending plan approval parked on a connection that is tearing
    /// down (the `run_connection` cleanup guard calls this). Dropping each
    /// entry's sender resolves the handler's await as a disconnect (Grok keeps
    /// plan mode active, re-surfaces on reconnect); the `PlanApprovalResolved`
    /// broadcast clears the card. Mirrors [`Self::cancel_questions_by_parent`].
    pub async fn cancel_plan_approvals_by_parent(&self, conn_id: &str) {
        let drained: Vec<(String, crate::acp::types::AnswerResolution)> = {
            let mut reg = self.pending_plan_approvals.lock().await;
            let ids: Vec<String> = reg
                .iter()
                .filter(|(_, e)| e.parent_connection_id == conn_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .map(|id| {
                    reg.remove(&id);
                    let r = self.settled(&id);
                    (id, r)
                })
                .collect()
        };
        if drained.is_empty() {
            return;
        }
        // Best-effort card clear: the connection may already be out of the map
        // (disconnect removes it before this sweep), so tolerate `None`.
        if let Some((state, emitter)) = self.get_state_and_emitter(conn_id).await {
            for (approval_id, resolution) in drained {
                emit_with_state(
                    &state,
                    &emitter,
                    AcpEvent::PlanApprovalResolved {
                        approval_id,
                        resolution: Some(resolution),
                    },
                )
                .await;
            }
        }
    }

    /// Take the prompt locks of every connection working on `rows`: those bound
    /// to one of the conversations, plus those not bound to any conversation
    /// yet whose session is one of theirs (`agent_type` + `external_id`) — a
    /// connection binds its conversation only on its first prompt, so a
    /// conversation opened but not yet prompted is still worked on by it.
    /// Locks are taken in connection-id order, so two moves can't deadlock.
    ///
    /// A connection that appears after this returns is not covered; the
    /// relocation fence (see [`Self::mark_relocated`]) is what stops it from
    /// running a turn in the old folder.
    pub async fn lock_conversation_connections(
        &self,
        rows: &[RelocatingConversation],
    ) -> ConversationConnectionsLock {
        // Read each state after letting go of the map: never wait on a state
        // lock while holding the map lock.
        let all: Vec<_> = {
            let conns = self.connections.lock().await;
            conns
                .iter()
                .map(|(id, conn)| {
                    (
                        id.clone(),
                        conn.agent_type,
                        conn.state.clone(),
                        conn.prompt_lock.clone(),
                    )
                })
                .collect()
        };
        let mut matched = Vec::new();
        for (id, agent_type, state, lock) in all {
            let s = state.read().await;
            let hit = match s.conversation_id {
                Some(cid) => rows.iter().any(|r| r.id == cid),
                None => s.external_id.as_deref().is_some_and(|eid| {
                    rows.iter().any(|r| {
                        r.agent_type == agent_type && r.external_id.as_deref() == Some(eid)
                    })
                }),
            };
            if hit {
                matched.push((id, lock));
            }
        }
        matched.sort_by(|a, b| a.0.cmp(&b.0));
        let mut guards = Vec::with_capacity(matched.len());
        let mut connection_ids = Vec::with_capacity(matched.len());
        for (id, lock) in matched {
            guards.push(lock.lock_owned().await);
            connection_ids.push(id);
        }
        ConversationConnectionsLock {
            connection_ids,
            _guards: guards,
        }
    }

    /// The first reason any connection under `lock` must not be ended now:
    /// everything the idle sweep honours, plus a turn in flight and an open
    /// goal loop (its continuations are turns the agent starts itself, which
    /// `Prompting` never shows). Read while the prompt locks are held, so no
    /// prompt can be admitted between this and the move.
    pub async fn busy_reason(&self, lock: &ConversationConnectionsLock) -> Option<ConnectionBusy> {
        let now = chrono::Utc::now();
        let (states, live): (Vec<_>, std::collections::HashSet<String>) = {
            let conns = self.connections.lock().await;
            (
                lock.connection_ids
                    .iter()
                    .filter_map(|id| conns.get(id).map(|c| c.state.clone()))
                    .collect(),
                conns.keys().cloned().collect(),
            )
        };
        for state in states {
            let s = state.read().await;
            if matches!(
                s.status,
                ConnectionStatus::Disconnected | ConnectionStatus::Error
            ) {
                continue;
            }
            if s.turn_in_flight || s.status == ConnectionStatus::Prompting {
                return Some(ConnectionBusy::Turn);
            }
            if let Some(reason) = teardown_blocker(&s, now, |child| live.contains(child)) {
                return Some(reason);
            }
            if s.goal_active {
                return Some(ConnectionBusy::Goal);
            }
        }
        None
    }

    /// What `conn_id` is still doing now that its turn has ended — the input
    /// of `acp::turn_end_hold`. `None` when the connection is gone or its
    /// agent has ended.
    pub(crate) async fn turn_end_probe(
        &self,
        conn_id: &str,
    ) -> Option<crate::acp::turn_end_hold::TurnEndProbe> {
        let now = chrono::Utc::now();
        let (state, agent_type, live): (_, _, std::collections::HashSet<String>) = {
            let conns = self.connections.lock().await;
            let conn = conns.get(conn_id)?;
            (
                conn.state.clone(),
                conn.agent_type,
                conns.keys().cloned().collect(),
            )
        };
        let s = state.read().await;
        crate::acp::turn_end_hold::probe(&s, agent_type, now, |child| live.contains(child))
    }

    /// End every connection under `lock` (all idle — the caller checked
    /// [`Self::busy_reason`]) and then release the locks. `disconnect` does not
    /// take the prompt lock, so ending them while it is held cannot deadlock.
    pub async fn disconnect_locked(&self, lock: ConversationConnectionsLock) -> usize {
        let mut ended = 0;
        for id in &lock.connection_ids {
            if self.disconnect(id).await.is_ok() {
                ended += 1;
            }
        }
        drop(lock);
        ended
    }

    /// Record that the user moved `conversation_ids` to another folder. Call
    /// after the rows are written and before the connection locks are
    /// released, so no prompt is admitted on an old-folder connection in
    /// between.
    pub fn mark_relocated(&self, conversation_ids: &[i32]) {
        let mut set = self.relocated.lock().unwrap_or_else(|e| e.into_inner());
        set.extend(conversation_ids.iter().copied());
    }

    /// For a conversation moved during this process's life, the folder it is in
    /// now (`(folder_id, path)`, read from the database); `None` when it was
    /// never moved — or its row or folder is gone — and no fence applies.
    pub(crate) async fn relocation_fence(
        &self,
        db: &DatabaseConnection,
        conversation_id: i32,
    ) -> Option<(i32, String)> {
        let moved = {
            let set = self.relocated.lock().unwrap_or_else(|e| e.into_inner());
            set.contains(&conversation_id)
        };
        if !moved {
            return None;
        }
        let row = conversation::Entity::find_by_id(conversation_id)
            .one(db)
            .await
            .ok()
            .flatten()?;
        let folder = crate::db::entities::folder::Entity::find_by_id(row.folder_id)
            .one(db)
            .await
            .ok()
            .flatten()?;
        Some((folder.id, folder.path))
    }

    /// Refuse a prompt for a moved conversation on a connection launched
    /// anywhere but the folder the conversation is in now.
    async fn admit_relocated(
        &self,
        db: &DatabaseConnection,
        conversation_id: i32,
        launch_dir: Option<&std::path::Path>,
    ) -> Result<(), AcpError> {
        match self.relocation_fence(db, conversation_id).await {
            Some((folder_id, path)) if !launch_dir_matches(launch_dir, &path) => {
                tracing::info!(
                    conversation_id,
                    folder_id,
                    "[ACP] prompt refused: the conversation was moved out of this \
                     connection's folder"
                );
                Err(AcpError::ConversationMoved {
                    conversation_id,
                    folder_id,
                })
            }
            _ => Ok(()),
        }
    }

    /// [`Self::find_connection_by_conversation_id`] restricted to connections
    /// launched in `dir` (`None`: any).
    pub(crate) async fn find_connection_by_conversation_id_in(
        &self,
        conversation_id: i32,
        dir: Option<&str>,
    ) -> Option<String> {
        let connections = self.connections.lock().await;
        for (id, conn) in connections.iter() {
            let state = conn.state.read().await;
            if state.conversation_id != Some(conversation_id) {
                continue;
            }
            if let Some(dir) = dir {
                if !launch_dir_matches(state.working_dir.as_deref(), dir) {
                    continue;
                }
            }
            return Some(id.clone());
        }
        None
    }

    /// [`Self::find_connection_by_external_id`] restricted to connections
    /// launched in `dir` (`None`: any).
    pub(crate) async fn find_connection_by_external_id_in(
        &self,
        external_id: &str,
        agent_type: AgentType,
        dir: Option<&str>,
    ) -> Option<String> {
        let connections = self.connections.lock().await;
        for (id, conn) in connections.iter() {
            if conn.agent_type != agent_type {
                continue;
            }
            let state = conn.state.read().await;
            // Includes a connection still OPENING this session: a second
            // client that looks while the first one's resume is in flight
            // must find it and attach as a viewer, not spawn (or be handed by
            // connect-time dedup) an owner of its own.
            if !state.represents_session(external_id) {
                continue;
            }
            if let Some(dir) = dir {
                if !launch_dir_matches(state.working_dir.as_deref(), dir) {
                    continue;
                }
            }
            return Some(id.clone());
        }
        None
    }

    /// Resolve a conversation_id to its currently-active connection id, if any.
    /// Used by the by-conversation snapshot endpoint and the LifecycleSubscriber.
    /// Per-session state is acquired via `read().await` to avoid the
    /// `try_read`-skip false negative that would intermittently return None
    /// while `emit_with_state` is mid-update — the wait is microseconds.
    pub async fn find_connection_by_conversation_id(&self, conversation_id: i32) -> Option<String> {
        self.find_connection_by_conversation_id_in(conversation_id, None)
            .await
    }

    /// Every conversation a live connection is bound to, with whether that
    /// connection is running a turn right now: the sessions the transcript
    /// watcher for outside activity (`acp::outside_activity`) leaves to the
    /// connection that drives them. A connection opened to view a session is
    /// bound only by its first prompt, so it is not in here. One lock pass over
    /// the connections map, mirroring `find_connection_by_conversation_id`.
    pub async fn bound_conversations(&self) -> HashMap<i32, bool> {
        let connections = self.connections.lock().await;
        let mut bound = HashMap::new();
        for conn in connections.values() {
            let state = conn.state.read().await;
            if let Some(conversation_id) = state.conversation_id {
                let prompting = state.status == ConnectionStatus::Prompting;
                *bound.entry(conversation_id).or_insert(false) |= prompting;
            }
        }
        bound
    }

    /// The in-flight user prompt for `conversation_id` and the instant its turn
    /// started, if a turn is currently running on its live connection. `Some`
    /// exactly between `UserMessage` and `TurnComplete` (see
    /// `SessionState.pending_user_message` / `pending_user_message_started_at`);
    /// `None` when no connection is bound to the conversation or no turn is in
    /// flight.
    ///
    /// Used by the detail endpoint to stamp the persisted in-flight user turn
    /// with the broadcast `message_id`, so a cross-client viewer's synthesized
    /// turn (keyed by that same id) dedups against it instead of rendering a
    /// second copy. The start instant lets the matcher tell the in-flight prompt
    /// apart from a prior identical one. One lock pass over the connections map,
    /// mirroring `find_connection_by_conversation_id`.
    pub async fn pending_user_message_for_conversation(
        &self,
        conversation_id: i32,
    ) -> Option<(
        crate::acp::session_state::PendingUserMessage,
        Option<chrono::DateTime<chrono::Utc>>,
    )> {
        let connections = self.connections.lock().await;
        for conn in connections.values() {
            let state = conn.state.read().await;
            if state.conversation_id == Some(conversation_id) {
                return state
                    .pending_user_message
                    .clone()
                    .map(|pending| (pending, state.pending_user_message_started_at));
            }
        }
        None
    }

    /// When the run Pi started by itself that is showing as this
    /// conversation's current turn began (`acp::pi_meta`), if one is.
    pub async fn pi_agent_turn_started_at_for_conversation(
        &self,
        conversation_id: i32,
    ) -> Option<chrono::DateTime<chrono::Utc>> {
        let connections = self.connections.lock().await;
        for conn in connections.values() {
            let state = conn.state.read().await;
            if state.conversation_id == Some(conversation_id) {
                if let Some(at) = state.pi_agent_turn_started_at {
                    return Some(at);
                }
            }
        }
        None
    }

    /// Resolve an `(external_id, agent_type)` (agent session) to its
    /// currently-active connection id, if any. Sibling to
    /// `find_connection_by_conversation_id`, used as the discovery fallback for
    /// the cross-client viewer attach: a connection binds its `conversation_id`
    /// only on the first prompt, but its `external_id` is set as soon as the
    /// session starts — so for a historical conversation opened by a second
    /// client *before* anyone has sent a prompt, the by-conversation lookup
    /// misses while this one still finds the live owner, letting the second
    /// client attach as a viewer instead of reusing the connection as a
    /// (mis-tagged) owner and later tearing it down.
    ///
    /// `agent_type` is part of the match because `external_id` is unique only
    /// per agent (`UNIQUE(external_id, agent_type)`), not globally — without it,
    /// a session id shared across two agents could attach a viewer to the wrong
    /// agent's connection.
    pub async fn find_connection_by_external_id(
        &self,
        external_id: &str,
        agent_type: AgentType,
    ) -> Option<String> {
        self.find_connection_by_external_id_in(external_id, agent_type, None)
            .await
    }
}

/// Production impl of `ConnectionSpawner` used by `DelegationBroker`.
///
/// Bundles `Arc<ConnectionManager>` with `Arc<AppDatabase>` because
/// `cancel` writes the cancelled status onto the conversation row, which
/// happens inside `ConnectionManager::cancel`. The wrapper exists so the
/// broker can depend on a small `dyn`-able interface instead of pulling
/// in the full `AppState` graph.
///
/// `data_dir` is required so `spawn` can build a runtime env that
/// includes the git credential helper — without it, delegated subagents
/// fail any git command that depends on the codeg-injected helper.
/// The internal suffix carrying an assistant brief, if there is one.
/// The question or plan approval a session waits on: its kind (`question`
/// or `plan`), the first question or the plan's first line, and since when.
fn ask_wait(
    s: &crate::acp::SessionState,
) -> Option<(&'static str, String, chrono::DateTime<chrono::Utc>)> {
    if let Some(q) = &s.pending_question {
        let text = q
            .questions
            .first()
            .map(|x| x.question.chars().take(200).collect())
            .unwrap_or_default();
        return Some(("question", text, q.created_at));
    }
    s.pending_plan_approval.as_ref().map(|p| {
        let text = p
            .plan_markdown
            .lines()
            .map(|l| l.trim().trim_start_matches('#').trim())
            .find(|l| !l.is_empty())
            .unwrap_or("")
            .chars()
            .take(200)
            .collect();
        ("plan", text, p.created_at)
    })
}

/// [`ask_wait`] as the pet panel shows it (18 #2).
fn pet_ask(s: &crate::acp::SessionState) -> Option<crate::models::pet::PetAsk> {
    ask_wait(s).map(|(kind, text, _)| crate::models::pet::PetAsk { kind, text })
}

fn brief_suffix(brief: Option<String>) -> Vec<PromptInputBlock> {
    brief
        .map(|text| vec![PromptInputBlock::Text { text }])
        .unwrap_or_default()
}

#[derive(Clone)]
pub struct ConnectionManagerSpawner {
    pub manager: Arc<ConnectionManager>,
    pub db: Arc<AppDatabase>,
    pub data_dir: Arc<PathBuf>,
}

#[async_trait::async_trait]
impl crate::acp::delegation::spawner::ConnectionSpawner for ConnectionManagerSpawner {
    async fn spawn(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<String, crate::acp::delegation::spawner::SpawnerError> {
        use crate::acp::delegation::spawner::SpawnerError;
        // Resolve the parent connection so we can inherit its emitter and
        // owner_window. Falling back is not safe: a child whose emitter is
        // wired to a different broadcaster would emit events the frontend
        // never sees.
        let (emitter, owner_window, parent_working_dir) = {
            let conns = self.manager.connections.lock().await;
            let parent = conns.get(parent_connection_id).ok_or_else(|| {
                SpawnerError::Spawn(format!(
                    "parent connection {parent_connection_id} not found"
                ))
            })?;
            let pwd = {
                let s = parent.state.read().await;
                s.working_dir
                    .as_ref()
                    .map(|p| p.to_string_lossy().to_string())
            };
            (
                parent.emitter.clone(),
                parent.owner_window_label.clone(),
                pwd,
            )
        };
        let effective_working_dir = working_dir.or(parent_working_dir);

        // Build the same runtime env `acp_connect` would build for a
        // user-initiated session — disabled check, settings overrides,
        // model provider creds, git helper. Without this, delegated
        // subagents would skip the user's configuration entirely.
        let runtime_env = crate::commands::acp::build_session_runtime_env(
            &self.db,
            agent_type,
            None,
            self.data_dir.as_path(),
        )
        .await
        .map_err(|e| SpawnerError::Spawn(e.to_string()))?;

        let connection_id = self
            .manager
            .spawn_agent(
                agent_type,
                effective_working_dir,
                None,
                runtime_env,
                owner_window,
                emitter,
                preferred_mode_id,
                preferred_config_values,
            )
            .await
            .map_err(|e| SpawnerError::Spawn(e.to_string()))?;
        // A fresh session is always a new connection. The broker sends the
        // child's prompt only after this returns, so the tag is in place first.
        self.manager
            .inherit_cli_run_tag(parent_connection_id, &connection_id)
            .await;
        Ok(connection_id)
    }

    async fn send_prompt_linked_for_delegation(
        &self,
        conn_id: &str,
        task: String,
        link: crate::acp::delegation::spawner::DelegationLink,
        brief: Option<String>,
    ) -> Result<i32, crate::acp::delegation::spawner::SpawnerError> {
        use crate::acp::delegation::spawner::SpawnerError;
        // The child has no caller-supplied conversation_id (it's brand new).
        // folder_id must be None too — the manager's create-new-row branch
        // requires folder_id, which we resolve from the child's working_dir
        // via folder_service. Do that lookup here so the trait stays small.
        let working_dir_pathbuf = {
            let conns = self.manager.connections.lock().await;
            let conn = conns
                .get(conn_id)
                .ok_or_else(|| SpawnerError::Send(format!("child {conn_id} not found")))?;
            let s = conn.state.read().await;
            s.working_dir.clone()
        };
        let folder_path = working_dir_pathbuf
            .ok_or_else(|| {
                SpawnerError::Send(
                    "child connection has no working_dir; cannot derive folder_id".into(),
                )
            })?
            .to_string_lossy()
            .to_string();
        // `ensure_folder_for_path`, NOT `add_folder`: the row exists to carry the
        // child's `folder_id` and to resolve its cwd on resume, and neither of
        // those reads `is_open`. Opening it would turn whatever `working_dir` the
        // agent picked — a PR checkout under /tmp, a throwaway worktree — into a
        // top-level project in the user's sidebar, and would silently reopen a
        // folder the user had closed.
        let folder =
            crate::db::service::folder_service::ensure_folder_for_path(&self.db.conn, &folder_path)
                .await
                .map_err(|e| SpawnerError::Send(format!("ensure_folder_for_path: {e}")))?;

        let result = self
            .manager
            .send_prompt_linked_with_suffix(
                &self.db,
                conn_id,
                vec![PromptInputBlock::Text { text: task }],
                Some(folder.id),
                None,
                Some(link),
                brief_suffix(brief),
            )
            .await
            .map_err(|e| SpawnerError::Send(e.to_string()))?;
        result.ok_or_else(|| {
            SpawnerError::Send(
                "send_prompt_linked succeeded but no conversation_id was bound".into(),
            )
        })
    }

    async fn spawn_for_resume(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        external_session_id: &str,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<crate::acp::delegation::spawner::ResumedSpawn, crate::acp::delegation::spawner::SpawnerError>
    {
        use crate::acp::delegation::spawner::{ResumedSpawn, SpawnerError};
        // Same parent inheritance as `spawn` — a resumed child whose emitter is
        // wired to a different broadcaster would stream to nobody.
        let (emitter, owner_window, parent_working_dir) = {
            let conns = self.manager.connections.lock().await;
            let parent = conns.get(parent_connection_id).ok_or_else(|| {
                SpawnerError::Spawn(format!(
                    "parent connection {parent_connection_id} not found"
                ))
            })?;
            let pwd = {
                let s = parent.state.read().await;
                s.working_dir
                    .as_ref()
                    .map(|p| p.to_string_lossy().to_string())
            };
            (
                parent.emitter.clone(),
                parent.owner_window_label.clone(),
                pwd,
            )
        };
        let effective_working_dir = working_dir.or(parent_working_dir);

        let runtime_env = crate::commands::acp::build_session_runtime_env(
            &self.db,
            agent_type,
            None,
            self.data_dir.as_path(),
        )
        .await
        .map_err(|e| SpawnerError::Spawn(e.to_string()))?;

        // `session_id = Some(..)` is the whole difference vs `spawn`: the
        // connection loads the child's prior agent session (and its context)
        // instead of minting a fresh one — unless a live connection already
        // represents that session (e.g. the user has the canceled child open
        // in a tab), which the dedup hands back instead. The broker must know
        // which, because its failure teardown may only disconnect a connection
        // this call actually created; and a reused connection must not take
        // the parent's CLI run tag, or the run's policy would answer the cards
        // of a session a person is driving. `reused` is the dedup's own
        // verdict, so a connection appearing just before the spawn cannot slip
        // past it.
        let outcome = self
            .manager
            .spawn_agent_with_outcome(
                agent_type,
                effective_working_dir,
                Some(external_session_id.to_string()),
                runtime_env,
                owner_window,
                emitter,
                preferred_mode_id,
                preferred_config_values,
            )
            .await
            .map_err(|e| SpawnerError::Spawn(e.to_string()))?;
        if !outcome.reused {
            self.manager
                .inherit_cli_run_tag(parent_connection_id, &outcome.connection_id)
                .await;
        }
        Ok(ResumedSpawn {
            connection_id: outcome.connection_id,
            reused: outcome.reused,
        })
    }

    async fn send_resume_prompt(
        &self,
        conn_id: &str,
        prompt: String,
        folder_id: i32,
        child_conversation_id: i32,
        brief: Option<String>,
    ) -> Result<(), crate::acp::delegation::spawner::SpawnerError> {
        use crate::acp::delegation::spawner::SpawnerError;
        // Adopt the child's EXISTING row (caller-supplied path) — no delegation
        // link: the row already carries parent_id / parent_tool_use_id /
        // delegation_call_id from the original delegation, and
        // `send_prompt_linked` rejects a link combined with an explicit
        // conversation_id precisely because adopted rows own their linkage.
        self.manager
            .send_prompt_linked_with_suffix(
                &self.db,
                conn_id,
                vec![PromptInputBlock::Text { text: prompt }],
                Some(folder_id),
                Some(child_conversation_id),
                None,
                brief_suffix(brief),
            )
            .await
            .map(|_| ())
            .map_err(|e| SpawnerError::Send(e.to_string()))
    }

    async fn has_live_connection_for_conversation(&self, conversation_id: i32) -> bool {
        self.manager
            .find_connection_by_conversation_id(conversation_id)
            .await
            .is_some()
    }

    async fn cancel(
        &self,
        conn_id: &str,
    ) -> Result<(), crate::acp::delegation::spawner::SpawnerError> {
        self.manager
            .cancel(&self.db.conn, conn_id)
            .await
            .map_err(|e| crate::acp::delegation::spawner::SpawnerError::Cancel(e.to_string()))
    }

    async fn disconnect(
        &self,
        conn_id: &str,
    ) -> Result<(), crate::acp::delegation::spawner::SpawnerError> {
        self.manager
            .disconnect(conn_id)
            .await
            .map_err(|e| crate::acp::delegation::spawner::SpawnerError::Disconnect(e.to_string()))
    }
}

/// Production impl of `ParentSessionLookup` for the delegation listener.
/// Resolves the parent's current `conversation_id` by reading its
/// `SessionState`. Bundled with `ConnectionManagerSpawner` here so the
/// concrete wiring lives next to the manager it depends on.
#[derive(Clone)]
pub struct ConnectionManagerParentLookup {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait::async_trait]
impl crate::acp::delegation::listener::ParentSessionLookup for ConnectionManagerParentLookup {
    async fn current_conversation_id(&self, parent_connection_id: &str) -> Option<i32> {
        let state = self.manager.get_state(parent_connection_id).await?;
        let snapshot = state.read().await;
        snapshot.conversation_id
    }
}

/// Production impl of `SessionFeedbackAccess` for the delegation listener's
/// `check_user_feedback` arm. Resolves the parent connection's pending feedback
/// by delegating to `ConnectionManager::read_pending_feedback` /
/// `commit_feedback_delivered`. Mirrors
/// `ConnectionManagerParentLookup` so the listener stays unit-testable with an
/// in-memory stub.
#[derive(Clone)]
pub struct ConnectionManagerFeedbackLookup {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait::async_trait]
impl SessionFeedbackAccess for ConnectionManagerFeedbackLookup {
    async fn read_pending_feedback(
        &self,
        parent_connection_id: &str,
    ) -> Vec<PendingFeedback> {
        self.manager
            .read_pending_feedback(parent_connection_id)
            .await
    }

    async fn commit_feedback_delivered(&self, parent_connection_id: &str, ids: Vec<String>) {
        self.manager
            .commit_feedback_delivered(parent_connection_id, ids)
            .await
    }
}

/// Production impl of `SessionQuestionAccess` for the delegation listener's
/// `ask_user_question` arm. Registers / cancels the parent connection's pending
/// question by delegating to `ConnectionManager`. Mirrors
/// `ConnectionManagerFeedbackLookup` so the listener stays unit-testable with an
/// in-memory stub.
#[derive(Clone)]
pub struct ConnectionManagerQuestionLookup {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait::async_trait]
impl SessionQuestionAccess for ConnectionManagerQuestionLookup {
    async fn register_question(
        &self,
        parent_connection_id: &str,
        questions: Vec<QuestionSpec>,
    ) -> Option<RegisteredQuestion> {
        self.manager
            .register_question(parent_connection_id, questions)
            .await
    }

    async fn register_yielding_question(
        &self,
        parent_connection_id: &str,
        questions: Vec<QuestionSpec>,
    ) -> Option<RegisteredQuestion> {
        self.manager
            .register_yielding_question(parent_connection_id, questions)
            .await
    }

    async fn cancel_question(&self, parent_connection_id: &str, question_id: &str) {
        self.manager
            .cancel_question(parent_connection_id, question_id)
            .await
    }

    async fn cancel_questions_by_parent(&self, parent_connection_id: &str) {
        self.manager
            .cancel_questions_by_parent(parent_connection_id)
            .await
    }

    async fn cancel_turn(&self, connection_id: &str) {
        // The database the lifecycle installed at bootstrap; there is no other
        // way to reach it from inside a connection.
        let Some(db) = self.manager.selection.db().cloned() else {
            tracing::warn!(
                "[ACP] cannot stop the turn conn={connection_id}: no database installed"
            );
            return;
        };
        if let Err(e) = self.manager.cancel(&db, connection_id).await {
            tracing::warn!("[ACP] stopping the turn failed conn={connection_id}: {e}");
        }
    }
}

/// Production impl of [`SessionPlanApprovalAccess`] for the Grok `exit_plan_mode`
/// ext bridge. Registers / cancels the parent connection's pending plan approval
/// by delegating to `ConnectionManager`. Mirrors `ConnectionManagerQuestionLookup`
/// so the connection handler stays unit-testable with an in-memory stub.
#[derive(Clone)]
pub struct ConnectionManagerPlanApprovalLookup {
    pub manager: Arc<ConnectionManager>,
}

#[async_trait::async_trait]
impl SessionPlanApprovalAccess for ConnectionManagerPlanApprovalLookup {
    async fn register_plan_approval(
        &self,
        parent_connection_id: &str,
        tool_call_id: String,
        plan_markdown: String,
    ) -> Option<RegisteredPlanApproval> {
        self.manager
            .register_plan_approval(parent_connection_id, tool_call_id, plan_markdown)
            .await
    }

    async fn cancel_plan_approvals_by_parent(&self, parent_connection_id: &str) {
        self.manager
            .cancel_plan_approvals_by_parent(parent_connection_id)
            .await
    }
}

/// Turn what the probe session holds into the snapshot an editor reads.
///
/// Three steps, in this order:
///   1. drop the options no launch replays a saved value for
///      ([`config_option_never_replayed`]) — an editor offering one would store
///      a pick that is never applied (cline's provider, owned by the agent's
///      settings panel; env-pinned ones never reach the snapshot at all);
///   2. record which requested options the session did not end up holding
///      (`unapplied_config_ids`) — off this same snapshot, so no later push
///      can make it disagree with the options returned. `asserted` is what the
///      establishment confirmed holding (`SessionState::asserted_config_values`):
///      a pick it replayed under the spelling the agent lists now
///      (`heal_retired_model_pick`) took if the session holds THAT spelling;
///   3. only then rewrite the applied options to the agent's own pick
///      ([`report_agent_chosen_values`]), after which a requested model the
///      session never switched to would be indistinguishable from one it did.
///
/// [`config_option_never_replayed`]: crate::acp::connection::config_option_never_replayed
fn finish_probe_snapshot(
    mut snapshot: AgentOptionsSnapshot,
    agent_type: AgentType,
    env_pinned: &[String],
    requested: &BTreeMap<String, String>,
    asserted: &BTreeMap<String, String>,
    agent_chosen: &BTreeMap<String, String>,
) -> AgentOptionsSnapshot {
    use crate::acp::connection::config_option_never_replayed;
    let never_replayed = |id: &str| config_option_never_replayed(agent_type, env_pinned, id);
    snapshot
        .config_options
        .retain(|option| !never_replayed(&option.id));
    snapshot.unapplied_config_ids = unapplied_config_ids(
        &snapshot.config_options,
        requested,
        asserted,
        never_replayed,
    );
    if !requested.is_empty() {
        let applied_ids: Vec<String> = requested.keys().cloned().collect();
        report_agent_chosen_values(&mut snapshot.config_options, &applied_ids, agent_chosen);
    }
    snapshot
}

/// The requested options the probe session does not hold the requested value
/// for: rejected, skipped as no longer offered, or not listed at all — in
/// request order. A value counts as held under its requested spelling or the
/// one the establishment replayed and confirmed (`asserted`, see
/// [`finish_probe_snapshot`]). Options codeg never replays (`never_replayed`)
/// are left out: they are not in the snapshot, and no request could have set
/// them.
fn unapplied_config_ids(
    options: &[crate::acp::types::SessionConfigOptionInfo],
    requested: &BTreeMap<String, String>,
    asserted: &BTreeMap<String, String>,
    never_replayed: impl Fn(&str) -> bool,
) -> Vec<String> {
    use crate::acp::types::SessionConfigKindInfo;
    let holds = |id: &str, value: &str| {
        options
            .iter()
            .find(|o| o.id == id)
            .is_some_and(|o| match &o.kind {
                SessionConfigKindInfo::Select(select) => select.current_value == value,
                SessionConfigKindInfo::Boolean(boolean) => {
                    boolean.current_value == (value == "true")
                }
            })
    };
    requested
        .iter()
        .filter(|(id, _)| !never_replayed(id))
        .filter(|(id, value)| {
            let replayed_as = asserted.get(*id).filter(|healed| healed != value);
            !(holds(id, value) || replayed_as.is_some_and(|healed| holds(id, healed)))
        })
        .map(|(id, _)| id.clone())
        .collect()
}

/// Make every option the probe applied a caller's selection to report the value
/// the agent picked on its own, instead of that selection.
///
/// Every consumer of the probe's snapshot reads an option's current value as
/// what it runs when the caller leaves it unset: the delegation settings panel
/// names its "Default" choice after it, and the task and automation editors
/// show and pin it for an option nobody touched. For an applied option that is
/// the agent's own pick, which the session no longer holds once the selection
/// is in — reporting the selection would label the user's model as the agent's
/// default. The options the agent derived from the selection (opencode's
/// `effort`, re-listed per model) keep the value it answered, because that is
/// what they run when unset given the selection.
///
/// `agent_chosen` is the establishment's own answer
/// (`SessionState::agent_chosen_config_values`). An applied id the agent never
/// answered with, or the snapshot does not carry, is left alone.
fn report_agent_chosen_values(
    options: &mut [crate::acp::types::SessionConfigOptionInfo],
    applied_ids: &[String],
    agent_chosen: &BTreeMap<String, String>,
) {
    use crate::acp::types::SessionConfigKindInfo;
    for option in options
        .iter_mut()
        .filter(|option| applied_ids.contains(&option.id))
    {
        let Some(chosen) = agent_chosen.get(&option.id) else {
            continue;
        };
        match &mut option.kind {
            SessionConfigKindInfo::Select(select) => select.current_value = chosen.clone(),
            SessionConfigKindInfo::Boolean(boolean) => boolean.current_value = chosen == "true",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::connection::AgentConnection;

    /// A select option holding `current`; its value list plays no part here.
    fn probe_option(id: &str, current: &str) -> crate::acp::types::SessionConfigOptionInfo {
        use crate::acp::types::{SessionConfigKindInfo, SessionConfigSelectInfo};
        crate::acp::types::SessionConfigOptionInfo {
            id: id.to_string(),
            name: id.to_string(),
            description: None,
            category: None,
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.to_string(),
                options: Vec::new(),
                groups: Vec::new(),
            }),
            recommended_value: None,
        }
    }

    fn probe_snapshot(
        options: Vec<crate::acp::types::SessionConfigOptionInfo>,
    ) -> AgentOptionsSnapshot {
        AgentOptionsSnapshot {
            modes: None,
            config_options: options,
            available_commands: Vec::new(),
            prompt_capabilities: None,
            unapplied_config_ids: Vec::new(),
        }
    }

    fn current_of(snapshot: &AgentOptionsSnapshot, id: &str) -> Option<String> {
        use crate::acp::types::SessionConfigKindInfo;
        snapshot
            .config_options
            .iter()
            .find(|o| o.id == id)
            .map(|o| match &o.kind {
                SessionConfigKindInfo::Select(select) => select.current_value.clone(),
                SessionConfigKindInfo::Boolean(boolean) => boolean.current_value.to_string(),
            })
    }

    /// Cline advertises `provider` whenever the launch did NOT pin it (no
    /// `CLINE_PROVIDER` — the env filter would otherwise have removed it before
    /// this, and the test would pass for the wrong reason). No launch replays a
    /// saved provider, so no editor may offer one. Another agent's option of
    /// the same id is untouched.
    #[test]
    fn the_probe_leaves_out_what_no_launch_replays() {
        let cline = finish_probe_snapshot(
            probe_snapshot(vec![
                probe_option("provider", "cline"),
                probe_option("model", "claude-sonnet"),
            ]),
            AgentType::Cline,
            &[],
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        assert_eq!(current_of(&cline, "provider"), None);
        assert_eq!(
            current_of(&cline, "model").as_deref(),
            Some("claude-sonnet")
        );

        let codex = finish_probe_snapshot(
            probe_snapshot(vec![probe_option("provider", "openai")]),
            AgentType::Codex,
            &[],
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        assert_eq!(current_of(&codex, "provider").as_deref(), Some("openai"));
    }

    /// The probe and the launch replay ask the SAME question.
    #[test]
    fn never_replayed_is_one_rule_for_the_probe_and_the_replay() {
        use crate::acp::connection::config_option_never_replayed as never;
        assert!(never(AgentType::Cline, &[], "provider"));
        assert!(!never(AgentType::Cline, &[], "model"));
        assert!(!never(AgentType::Codex, &[], "provider"));
        let pinned = vec!["sandbox".to_string()];
        assert!(never(AgentType::Codex, &pinned, "sandbox"));
    }

    /// The editor asked for model B. The session holding A — the switch was
    /// rejected or skipped — lists `model`; holding B lists nothing. Decided
    /// BEFORE the applied options are rewritten to the agent's own pick (A
    /// here, deliberately different from the request), or B-held and
    /// A-held would read the same.
    #[test]
    fn the_probe_says_whether_the_requested_model_took() {
        let requested = BTreeMap::from([("model".to_string(), "model-b".to_string())]);
        let agent_chosen = BTreeMap::from([("model".to_string(), "model-a".to_string())]);

        let switched = finish_probe_snapshot(
            probe_snapshot(vec![
                probe_option("model", "model-b"),
                probe_option("effort", "high"),
            ]),
            AgentType::OpenCode,
            &[],
            &requested,
            &BTreeMap::new(),
            &agent_chosen,
        );
        assert!(switched.unapplied_config_ids.is_empty());
        assert_eq!(
            current_of(&switched, "model").as_deref(),
            Some("model-a"),
            "the applied option still reports the agent's own pick"
        );

        let stuck = finish_probe_snapshot(
            probe_snapshot(vec![
                probe_option("model", "model-a"),
                probe_option("effort", "low"),
            ]),
            AgentType::OpenCode,
            &[],
            &requested,
            &BTreeMap::new(),
            &agent_chosen,
        );
        assert_eq!(stuck.unapplied_config_ids, vec!["model".to_string()]);

        // Not listed at all: not held either.
        let gone = finish_probe_snapshot(
            probe_snapshot(vec![probe_option("effort", "low")]),
            AgentType::Grok,
            &[],
            &requested,
            &BTreeMap::new(),
            &agent_chosen,
        );
        assert_eq!(gone.unapplied_config_ids, vec!["model".to_string()]);
    }

    /// A saved Claude Code pick under a retired spelling is replayed as the
    /// one the agent lists now (`heal_retired_model_pick`), and the
    /// establishment records that spelling as confirmed. Holding it means the
    /// request took; holding anything else still means it did not.
    #[test]
    fn a_replayed_respelling_counts_as_the_requested_model() {
        let requested = BTreeMap::from([("model".to_string(), "opus[1m]".to_string())]);
        let asserted = BTreeMap::from([("model".to_string(), "opus".to_string())]);
        let probe = |held: &str| {
            finish_probe_snapshot(
                probe_snapshot(vec![probe_option("model", held)]),
                AgentType::ClaudeCode,
                &[],
                &requested,
                &asserted,
                &BTreeMap::new(),
            )
            .unapplied_config_ids
        };
        assert!(probe("opus").is_empty());
        assert!(probe("opus[1m]").is_empty());
        assert_eq!(probe("sonnet"), vec!["model".to_string()]);
    }

    /// A switch is held when its state matches the request's wire spelling
    /// (`"true"` / `"false"`). An option codeg never replays is not reported:
    /// no request could have set it, so its absence says nothing.
    #[test]
    fn the_unapplied_list_reads_switches_and_skips_what_is_never_replayed() {
        use crate::acp::types::{SessionConfigBooleanInfo, SessionConfigKindInfo};
        let switch = |on: bool| crate::acp::types::SessionConfigOptionInfo {
            kind: SessionConfigKindInfo::Boolean(SessionConfigBooleanInfo { current_value: on }),
            ..probe_option("fast", "")
        };
        let requested = BTreeMap::from([
            ("fast".to_string(), "false".to_string()),
            ("provider".to_string(), "anthropic".to_string()),
        ]);
        let probe = |on: bool| {
            finish_probe_snapshot(
                probe_snapshot(vec![switch(on), probe_option("provider", "cline")]),
                AgentType::Cline,
                &[],
                &requested,
                &BTreeMap::new(),
                &BTreeMap::new(),
            )
            .unapplied_config_ids
        };
        assert!(probe(false).is_empty());
        assert_eq!(probe(true), vec!["fast".to_string()]);
    }

    /// A snapshot written before the field existed reads back as confirming
    /// nothing was left unapplied, rather than failing to deserialize.
    #[test]
    fn a_snapshot_without_the_unapplied_list_still_reads() {
        let snapshot: AgentOptionsSnapshot = serde_json::from_value(serde_json::json!({
            "modes": null,
            "config_options": [],
            "available_commands": [],
        }))
        .expect("an older snapshot deserializes");
        assert!(snapshot.unapplied_config_ids.is_empty());
    }

    #[test]
    fn the_unapplied_list_is_always_on_the_wire() {
        let snapshot = finish_probe_snapshot(
            probe_snapshot(Vec::new()),
            AgentType::Codex,
            &[],
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
        );
        let wire = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(wire["unapplied_config_ids"], serde_json::json!([]));
    }

    /// The probe applies the caller's model, so the session it reads holds that
    /// model; the delegation panel names its "Default" choice after the
    /// snapshot's current value. Model ids from a live opencode 2.0.24 probe:
    /// the agent opened on `exo-free` and the caller asked for
    /// `step-5-preview-free`. The agent's own effort differs from the one it
    /// answered after the switch, so the test can tell which one survives.
    #[test]
    fn the_probe_reports_the_agents_own_pick_for_the_options_it_applied() {
        use crate::acp::types::{
            SessionConfigBooleanInfo, SessionConfigKindInfo, SessionConfigOptionInfo,
            SessionConfigSelectInfo,
        };
        let option = |id: &str, kind: SessionConfigKindInfo| SessionConfigOptionInfo {
            id: id.to_string(),
            name: id.to_string(),
            description: None,
            category: None,
            kind,
            recommended_value: None,
        };
        let select = |current: &str| {
            SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.to_string(),
                options: Vec::new(),
                groups: Vec::new(),
            })
        };
        let current = |options: &[SessionConfigOptionInfo], id: &str| {
            let option = options.iter().find(|o| o.id == id).expect("present");
            match &option.kind {
                SessionConfigKindInfo::Select(select) => select.current_value.clone(),
                SessionConfigKindInfo::Boolean(boolean) => boolean.current_value.to_string(),
            }
        };
        let mut options = vec![
            option("model", select("opencode/step-5-preview-free")),
            option("effort", select("default")),
            option("mode", select("plan")),
            option(
                "auto_approve",
                SessionConfigKindInfo::Boolean(SessionConfigBooleanInfo {
                    current_value: true,
                }),
            ),
        ];
        let agent_chosen: BTreeMap<String, String> = [
            ("model", "opencode/exo-free"),
            ("effort", "high"),
            ("mode", "build"),
            ("auto_approve", "false"),
        ]
        .into_iter()
        .map(|(id, value)| (id.to_string(), value.to_string()))
        .collect();
        // `provider` was applied but neither answered nor in the snapshot.
        let applied = ["model", "auto_approve", "provider"].map(String::from);

        report_agent_chosen_values(&mut options, &applied, &agent_chosen);

        assert_eq!(current(&options, "model"), "opencode/exo-free");
        assert_eq!(current(&options, "auto_approve"), "false");
        // Not applied: what the agent answered GIVEN the selection stands — the
        // default effort of the selected model, and a mode nobody asked for.
        assert_eq!(current(&options, "effort"), "default");
        assert_eq!(current(&options, "mode"), "plan");
    }

    #[tokio::test]
    async fn list_connections_reports_live_session_status() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;

        // The connection driver advances the shared session state through its
        // status events; inventory must report that authoritative state.
        let state = {
            let connections = mgr.connections.lock().await;
            connections.get("c1").unwrap().state.clone()
        };
        state.write().await.status = ConnectionStatus::Prompting;

        let rows = mgr.list_connections().await;
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "c1");
        assert_eq!(rows[0].status, ConnectionStatus::Prompting);
    }

    /// The restore gate reads the same session status. A connection still in
    /// its handshake counts; one whose driver has already published a terminal
    /// status (it is unwinding, its map entry not yet removed) does not — the
    /// filter `restore::live_agent_names` documents, which the frozen spawn-time
    /// copy used to defeat by reporting every entry as `Connecting`.
    #[tokio::test]
    async fn live_or_draining_agent_names_follows_session_status() {
        let mgr = ConnectionManager::new();
        for (id, agent_type) in [
            ("handshake", AgentType::Codex),
            ("errored", AgentType::ClaudeCode),
            ("closed", AgentType::Gemini),
        ] {
            mgr.insert_test_connection(id, agent_type, None, EventEmitter::Noop)
                .await;
        }
        for (id, status) in [
            ("handshake", ConnectionStatus::Connecting),
            ("errored", ConnectionStatus::Error),
            ("closed", ConnectionStatus::Disconnected),
        ] {
            mgr.get_state(id).await.unwrap().write().await.status = status;
        }

        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Codex CLI".to_string()]
        );
    }

    /// An agent that has left the connection map but not yet exited can still
    /// be appending to the transcript a restore is about to unlink, so the
    /// gate has to see it. `disconnect` drops the map entry immediately, which
    /// is why the pid is parked separately rather than the entry being kept.
    #[tokio::test]
    async fn disconnect_keeps_a_live_child_visible_after_the_map_entry_is_gone() {
        use std::sync::atomic::Ordering::SeqCst;
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let pid = {
            let conns = mgr.connections.lock().await;
            conns.get("c1").unwrap().child_pid.clone()
        };
        pid.store(4242, SeqCst); // spawned

        mgr.disconnect("c1").await.unwrap();
        assert!(
            mgr.list_connections().await.is_empty(),
            "the map entry goes immediately — that is the whole problem"
        );
        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Claude Code".to_string()]
        );
    }

    /// Closing a window tears down its agents the same way, and leaves them
    /// exiting rather than exited.
    #[tokio::test]
    async fn closing_a_window_also_keeps_its_children_visible() {
        use std::sync::atomic::Ordering::SeqCst;
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        {
            let conns = mgr.connections.lock().await;
            conns.get("c1").unwrap().child_pid.store(777, SeqCst);
        }
        assert_eq!(mgr.disconnect_by_owner_window("test-window").await, 1);
        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Codex CLI".to_string()]
        );
    }

    /// The Antigravity sign-out ends that agent's connections and nobody
    /// else's. Precision is the point: their processes would write the cleared
    /// credential back on their next refresh, while an unrelated agent's
    /// session has nothing to do with it and must survive.
    #[tokio::test]
    async fn disconnecting_one_agent_type_leaves_the_others_running() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("agy1", AgentType::Antigravity, None, EventEmitter::Noop)
            .await;
        mgr.insert_test_connection("agy2", AgentType::Antigravity, None, EventEmitter::Noop)
            .await;
        mgr.insert_test_connection("cdx", AgentType::Codex, None, EventEmitter::Noop)
            .await;

        assert_eq!(
            mgr.disconnect_by_agent_type(AgentType::Antigravity).await,
            2
        );
        let left: Vec<String> = mgr
            .list_connections()
            .await
            .into_iter()
            .map(|c| c.id)
            .collect();
        assert_eq!(left, vec!["cdx".to_string()]);

        // And they leave exiting, not exited — the same handoff every other
        // teardown makes, so the shutdown backstop can still reach them. They
        // are out of the map yet still named here, alongside the live Codex.
        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Codex CLI".to_string(), "Google Antigravity".to_string()]
        );

        // Nothing of that type left: a second pass is a no-op rather than an
        // error, which is what makes the sign-out safe to retry.
        assert_eq!(
            mgr.disconnect_by_agent_type(AgentType::Antigravity).await,
            0
        );
    }

    /// A pid of zero means BOTH "reaped" and "not spawned yet", so a
    /// connection torn down mid-spawn — which can publish a live pid moments
    /// later — must not be dismissed. It ages out instead.
    #[tokio::test]
    async fn a_child_that_has_not_published_a_pid_is_still_assumed_live() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        mgr.disconnect("c1").await.unwrap();
        assert_eq!(
            mgr.live_or_draining_agent_names().await,
            vec!["Codex CLI".to_string()],
            "within the grace window an unpublished pid counts as running"
        );

        // Backdate past the grace: now zero can only mean finished.
        {
            let mut draining = mgr.draining.lock().await;
            for child in draining.iter_mut() {
                child.parked_at = std::time::Instant::now() - DRAIN_GRACE * 2;
            }
        }
        assert!(mgr.live_or_draining_agent_names().await.is_empty());
        assert_eq!(
            mgr.draining.lock().await.len(),
            0,
            "reading prunes, so the list cannot grow without bound"
        );
    }

    /// `spawn_agent` takes the read side of `external_restore_lock` as its
    /// very first statement, so holding the write side is what makes a backup
    /// restore's "are any agents running?" check a real gate rather than a
    /// check-then-use with a multi-minute gap.
    #[tokio::test]
    async fn lock_out_new_connections_blocks_connection_establishment() {
        let mgr = ConnectionManager::new();
        let guard = mgr.lock_out_new_connections().await;
        assert!(
            mgr.external_restore_lock.try_read().is_err(),
            "no connection may be established while the lockout is held"
        );
        drop(guard);
        assert!(mgr.external_restore_lock.try_read().is_ok());
    }
    // Test-only: the budget itself is enforced at the append in
    // `SessionState::apply_event`, so nothing in this module's production code
    // names it — only the tests that pin the bound do.
    use crate::acp::feedback::MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN;
    use crate::acp::session_state::SessionState;
    use crate::acp::types::ConnectionStatus;
    use crate::web::event_bridge::{EventEmitter, WebEvent, WebEventBroadcaster};
    use std::path::PathBuf;
    use std::sync::Arc;
    use tokio::sync::{broadcast, mpsc, RwLock};

    #[test]
    fn is_reserved_turn_id_matches_only_the_parser_namespace() {
        // Rejected: the parsers' `turn-<digits>` ids (an untrusted client id of
        // this shape would collide with a persisted transcript turn).
        assert!(is_reserved_turn_id("turn-0"));
        assert!(is_reserved_turn_id("turn-42"));
        // Accepted: anything else, including the real UI sender id shape and the
        // connection-scoped fallback shape.
        assert!(!is_reserved_turn_id("optimistic-9f3c1a2b"));
        assert!(!is_reserved_turn_id("user-conn-7"));
        assert!(!is_reserved_turn_id("turn-")); // no number
        assert!(!is_reserved_turn_id("turn-1a")); // not all digits
        assert!(!is_reserved_turn_id("turnabout-1"));
        assert!(!is_reserved_turn_id(""));
    }

    fn fake_connection(id: &str, conv_id: Option<i32>) -> AgentConnection {
        let (tx, _rx) = mpsc::channel(1);
        let mut state = SessionState::new(
            id.to_string(),
            crate::models::agent::AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = conv_id;
        state.status = ConnectionStatus::Connected;
        AgentConnection {
            id: id.to_string(),
            agent_type: crate::models::agent::AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
            attach_lifeline: crate::acp::connection::AttachLifeline::detached(),
        }
    }

    /// Spawn a two-level process tree: `sh` (the stand-in for the agent CLI)
    /// backgrounds a `sleep` grandchild (the stand-in for the agent's own
    /// children — an MCP server, a forked `node`) and records its pid. The
    /// grandchild is what the backstop assertions are about: it is the process
    /// that gets reparented and lingers when only the direct child is killed.
    ///
    /// Returns the direct child — keep it alive, dropping a `Child` does NOT
    /// kill it — and the grandchild pid.
    #[cfg(unix)]
    async fn spawn_process_tree(pidfile: &std::path::Path) -> (std::process::Child, i32) {
        let mut child = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!("sleep 30 & echo $! > '{}'; wait", pidfile.display()))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sh");
        for _ in 0..150 {
            if let Ok(raw) = std::fs::read_to_string(pidfile) {
                if let Ok(pid) = raw.trim().parse::<i32>() {
                    return (child, pid);
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // Bail-out path still reaps the tree, so a failing test can't leave a
        // `sleep` behind for 30s.
        let _ = crate::process_tree::blocking::kill_tree(child.id());
        let _ = child.wait();
        panic!("grandchild never recorded its pid");
    }

    /// True once `pid` is gone. `kill(pid, 0)` sends no signal, it only probes
    /// existence; polling keeps the assertion from racing kernel teardown.
    #[cfg(unix)]
    async fn wait_until_dead(pid: i32) -> bool {
        for _ in 0..150 {
            // SAFETY: signal 0 only probes for existence; it sends no signal.
            if unsafe { libc::kill(pid, 0) } != 0 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    #[cfg(unix)]
    fn is_alive(pid: i32) -> bool {
        // SAFETY: signal 0 only probes for existence; it sends no signal.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    /// Quit has to kill the agent's whole process TREE. Killing just the direct
    /// child leaves its children reparented and lingering — that orphan window
    /// is the entire reason the backstop exists.
    ///
    /// The test connection's command receiver is dropped, so the graceful path
    /// is unavailable and the kill can only come from the backstop.
    /// Unix-only (relies on `sh` / `kill(2)`).
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_all_backstop_kills_the_whole_agent_process_tree() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        let conn = fake_connection("conn-tree", None);
        conn.child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);
        mgr.connections
            .lock()
            .await
            .insert("conn-tree".to_string(), conn);

        assert_eq!(mgr.disconnect_all().await, 1);
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — the quit backstop did not kill the tree"
        );
        let _ = child.wait();
    }

    async fn insert_session_holder(
        mgr: &ConnectionManager,
        id: &str,
        agent_type: AgentType,
        working_dir: &str,
        external_id: &str,
        conversation_id: Option<i32>,
        status: ConnectionStatus,
    ) -> Arc<std::sync::atomic::AtomicU32> {
        let mut conn = fake_connection(id, conversation_id);
        conn.agent_type = agent_type;
        {
            let mut s = conn.state.write().await;
            s.agent_type = agent_type;
            s.working_dir = Some(PathBuf::from(working_dir));
            s.external_id = Some(external_id.to_string());
            s.status = status;
        }
        let pid = Arc::clone(&conn.child_pid);
        mgr.connections.lock().await.insert(id.to_string(), conn);
        pid
    }

    /// One agent session, one live connection: a second live connection for
    /// the same session (reuse only matches the same working directory, so one
    /// elsewhere can exist) is closed, the caller's stays. Session ids are per
    /// agent type, and a connection that is already going is left to its own
    /// teardown.
    #[tokio::test]
    async fn a_second_connection_for_the_same_session_is_closed_and_the_keeper_stays() {
        let mgr = ConnectionManager::new();
        let live = || ConnectionStatus::Connected;
        for (id, agent, wd, ext) in [
            ("keep", AgentType::ClaudeCode, "/a", "S"),
            ("dup", AgentType::ClaudeCode, "/b", "S"),
            ("other", AgentType::ClaudeCode, "/a", "T"),
            ("codex", AgentType::Codex, "/a", "S"),
        ] {
            insert_session_holder(&mgr, id, agent, wd, ext, None, live()).await;
        }
        insert_session_holder(
            &mgr,
            "going",
            AgentType::ClaudeCode,
            "/c",
            "S",
            None,
            ConnectionStatus::Disconnected,
        )
        .await;

        let closed = mgr
            .close_other_holders(AgentType::ClaudeCode, Some("S"), None, Some("keep"), "test")
            .await;
        assert_eq!(closed, vec!["dup".to_string()]);
        let left = live_ids(&mgr).await;
        assert_eq!(left, vec!["codex", "going", "keep", "other"]);
    }

    /// The handover shape: the conversation moved on to a new session, and a
    /// connection still running it under its old session id is a duplicate.
    #[tokio::test]
    async fn a_connection_still_running_the_conversation_under_an_old_session_is_closed() {
        let mgr = ConnectionManager::new();
        let live = || ConnectionStatus::Prompting;
        let claude = AgentType::ClaudeCode;
        for (id, ext, conversation) in [("new", "F", 7), ("stale", "P", 7), ("elsewhere", "Q", 8)] {
            insert_session_holder(&mgr, id, claude, "/a", ext, Some(conversation), live()).await;
        }

        let closed = mgr
            .close_other_holders(claude, Some("F"), Some(7), Some("new"), "test")
            .await;
        assert_eq!(closed, vec!["stale".to_string()]);
        assert_eq!(live_ids(&mgr).await, vec!["elsewhere", "new"]);
    }

    /// A pre-open (hover pre-connect) that turns out to duplicate a connection
    /// in use is the one that goes — a hover never closes the user's session.
    #[tokio::test]
    async fn a_pre_open_never_evicts_a_connection_in_use() {
        let mgr = ConnectionManager::new();
        let live = || ConnectionStatus::Connected;
        let claude = AgentType::ClaudeCode;
        insert_session_holder(&mgr, "in-use", claude, "/a", "S", Some(3), live()).await;
        insert_session_holder(&mgr, "pre", claude, "/b", "S", None, live()).await;
        {
            let map = mgr.connections.lock().await;
            map.get("pre").unwrap().state.write().await.speculative = true;
        }
        let closed = mgr
            .close_other_holders(claude, Some("S"), None, Some("pre"), "test")
            .await;
        assert_eq!(closed, vec!["pre".to_string()]);
        assert_eq!(live_ids(&mgr).await, vec!["in-use"]);
    }

    /// Nor does a pre-connect start a second process next to a live
    /// connection that runs the session from another working directory.
    #[tokio::test]
    async fn preconnect_starts_nothing_next_to_a_live_holder_elsewhere() {
        let mgr = ConnectionManager::new();
        let claude = AgentType::ClaudeCode;
        let live = ConnectionStatus::Connected;
        insert_session_holder(&mgr, "live", claude, "/a", "session-x", Some(1), live).await;
        let outcome = mgr
            .preconnect(
                claude,
                Some("/b".to_string()),
                "session-x".to_string(),
                BTreeMap::new(),
                "test-window".to_string(),
                EventEmitter::Noop,
                None,
                BTreeMap::new(),
            )
            .await
            .unwrap();
        assert_eq!(outcome, PreconnectOutcome::Skipped);
        assert_eq!(live_ids(&mgr).await, vec!["live"]);
    }

    // ── A session a process codeg did not start runs (acp::outside_writer) ──

    /// When the outside process registered: Mon Nov  2 10:48:09 2026 UTC.
    const OUTSIDE_STARTED: i64 = 1_793_616_489;
    /// The outside process's pid.
    const OUTSIDE_PID: u32 = 4242;
    /// A working directory that does not exist: should a refusal ever regress
    /// into a spawn, no agent can start there.
    const NOWHERE: &str = "/nonexistent/codeg-outside-writer-test";

    struct OutsideWorld {
        _dir: tempfile::TempDir,
        processes: Arc<crate::acp::outside_writer::testing::FakeProcesses>,
        mgr: ConnectionManager,
    }

    /// A manager reading a registry and a process table of the test's own, in
    /// which process [`OUTSIDE_PID`], a child of `parent`, runs `session`, and
    /// the session's transcript holds `transcript` bytes.
    fn outside_world_with_parent(session: &str, parent: u32) -> OutsideWorld {
        use crate::acp::outside_writer::testing::{write_record, FakeProcesses};
        let dir = tempfile::tempdir().unwrap();
        let processes = Arc::new(FakeProcesses::default());
        processes.start(OUTSIDE_PID, parent, OUTSIDE_STARTED);
        write_record(
            &dir.path().join("sessions"),
            OUTSIDE_PID,
            session,
            OUTSIDE_STARTED,
        );
        let project = dir.path().join("projects").join("-work-project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(format!("{session}.jsonl")), b"{}\n{}\n").unwrap();
        let lookup = OutsideWriterLookup::new(dir.path().to_path_buf(), processes.clone());
        OutsideWorld {
            _dir: dir,
            processes,
            mgr: ConnectionManager::new().with_outside_writer_lookup(lookup),
        }
    }

    /// As [`outside_world_with_parent`], the process started from a terminal.
    fn outside_world(session: &str) -> OutsideWorld {
        outside_world_with_parent(session, 1)
    }

    async fn connect_to(
        mgr: &ConnectionManager,
        working_dir: &str,
        session: &str,
        policy: OutsideWriterPolicy,
    ) -> Result<String, AcpError> {
        mgr.spawn_agent_detached_with_policy(
            AgentType::ClaudeCode,
            Some(working_dir.to_string()),
            Some(session.to_string()),
            BTreeMap::new(),
            "test-window".to_string(),
            EventEmitter::Noop,
            None,
            BTreeMap::new(),
            policy,
        )
        .await
    }

    fn is_running_elsewhere(err: &AcpError) -> bool {
        matches!(
            err,
            AcpError::SessionRunningElsewhere {
                pid: OUTSIDE_PID,
                started_at: Some(at),
            } if *at == OUTSIDE_STARTED * 1000
        )
    }

    async fn set_unclaimed(mgr: &ConnectionManager, id: &str, background: bool) {
        let map = mgr.connections.lock().await;
        let mut s = map.get(id).unwrap().state.write().await;
        s.parked = true;
        if background {
            s.background_outstanding = 1;
            s.background_activity_at = Some(chrono::Utc::now());
        }
    }

    /// The refusal comes before anything else a resume does: no agent is
    /// started, and a holder of the session elsewhere, which a resume would
    /// close, is left alone.
    #[tokio::test]
    async fn outside_writer_refuses_a_resume_and_changes_nothing() {
        let world = outside_world("session-x");
        let claude = AgentType::ClaudeCode;
        let live = ConnectionStatus::Connected;
        insert_session_holder(&world.mgr, "elsewhere", claude, "/a", "session-x", Some(1), live)
            .await;
        let err = connect_to(&world.mgr, NOWHERE, "session-x", OutsideWriterPolicy::Refuse)
            .await
            .unwrap_err();
        assert!(is_running_elsewhere(&err), "got {err:?}");
        assert_eq!(live_ids(&world.mgr).await, vec!["elsewhere"]);
    }

    /// The gate itself: shut while the process runs, open to a user who
    /// chose to connect anyway, and open once the process has exited — the
    /// moment a waiting view connects.
    #[tokio::test]
    async fn outside_writer_gate_opens_for_connect_anyway_and_once_the_process_exits() {
        let world = outside_world("session-x");
        let env = BTreeMap::new();
        let claude = AgentType::ClaudeCode;
        let refuse = OutsideWriterPolicy::Refuse;
        let gate = |agent, session: &'static str, policy| {
            let mgr = world.mgr.clone_ref();
            let env = env.clone();
            async move { mgr.outside_writer_gate(agent, session, &env, policy).await }
        };
        let err = gate(claude, "session-x", refuse).await.unwrap_err();
        assert!(is_running_elsewhere(&err), "got {err:?}");
        assert!(gate(claude, "session-x", OutsideWriterPolicy::Allow)
            .await
            .is_ok());
        // Another session, and an agent that keeps no registry, pass.
        assert!(gate(claude, "session-y", refuse).await.is_ok());
        assert!(gate(AgentType::Codex, "session-x", refuse).await.is_ok());

        world.processes.exit(OUTSIDE_PID);
        assert!(gate(claude, "session-x", refuse).await.is_ok());
    }

    /// A Claude Code process whose parent is a codeg agent process is
    /// codeg's own, whatever session it runs.
    #[tokio::test]
    async fn outside_writer_is_never_a_process_of_codegs_own() {
        let world = outside_world_with_parent("session-x", 7777);
        let pid = insert_session_holder(
            &world.mgr,
            "adapter",
            AgentType::ClaudeCode,
            "/a",
            "session-other",
            None,
            ConnectionStatus::Connected,
        )
        .await;
        pid.store(7777, std::sync::atomic::Ordering::SeqCst);
        let env = BTreeMap::new();
        assert!(world
            .mgr
            .outside_writer_gate(
                AgentType::ClaudeCode,
                "session-x",
                &env,
                OutsideWriterPolicy::Refuse
            )
            .await
            .is_ok());
    }

    /// Nor once the adapter is on its way out: its process can still be
    /// exiting, and so can the CLI below it.
    #[tokio::test]
    async fn outside_writer_own_pids_include_connections_still_exiting() {
        let mgr = ConnectionManager::new();
        let claude = AgentType::ClaudeCode;
        let live = || ConnectionStatus::Connected;
        let a = insert_session_holder(&mgr, "a", claude, "/a", "S", None, live()).await;
        a.store(1111, std::sync::atomic::Ordering::SeqCst);
        let b = insert_session_holder(&mgr, "b", claude, "/b", "T", None, live()).await;
        b.store(2222, std::sync::atomic::Ordering::SeqCst);
        insert_session_holder(&mgr, "c", claude, "/c", "U", None, live()).await;
        mgr.disconnect("b").await.unwrap();
        assert_eq!(mgr.own_agent_pids().await, HashSet::from([1111, 2222]));
    }

    /// A hover never starts an agent next to an outside process, and never
    /// drops the pre-open it already holds for something else either.
    #[tokio::test]
    async fn outside_writer_skips_a_hover_preconnect() {
        let world = outside_world("session-x");
        let claude = AgentType::ClaudeCode;
        let live = ConnectionStatus::Connected;
        insert_session_holder(&world.mgr, "pre", claude, "/p", "session-p", None, live).await;
        {
            let map = world.mgr.connections.lock().await;
            map.get("pre").unwrap().state.write().await.speculative = true;
        }
        let outcome = world
            .mgr
            .preconnect(
                claude,
                Some(NOWHERE.to_string()),
                "session-x".to_string(),
                BTreeMap::new(),
                "test-window".to_string(),
                EventEmitter::Noop,
                None,
                BTreeMap::new(),
            )
            .await
            .unwrap();
        assert_eq!(outcome, PreconnectOutcome::Skipped);
        assert_eq!(live_ids(&world.mgr).await, vec!["pre"]);
    }

    /// A released warm copy sat idle while the outside process ran the
    /// session: it is not handed out, and it goes.
    #[tokio::test]
    async fn outside_writer_ends_an_idle_unclaimed_copy_instead_of_handing_it_out() {
        let world = outside_world("session-x");
        let claude = AgentType::ClaudeCode;
        let live = ConnectionStatus::Connected;
        insert_session_holder(&world.mgr, "warm", claude, NOWHERE, "session-x", Some(1), live)
            .await;
        set_unclaimed(&world.mgr, "warm", false).await;
        let err = connect_to(&world.mgr, NOWHERE, "session-x", OutsideWriterPolicy::Refuse)
            .await
            .unwrap_err();
        assert!(is_running_elsewhere(&err), "got {err:?}");
        assert!(live_ids(&world.mgr).await.is_empty(), "the idle copy is ended");
    }

    /// One with background work still running in it is kept for that work,
    /// but not handed out either.
    #[tokio::test]
    async fn outside_writer_keeps_an_unclaimed_copy_with_background_work() {
        let world = outside_world("session-x");
        let claude = AgentType::ClaudeCode;
        let live = ConnectionStatus::Connected;
        insert_session_holder(&world.mgr, "warm", claude, NOWHERE, "session-x", Some(1), live)
            .await;
        set_unclaimed(&world.mgr, "warm", true).await;
        let err = connect_to(&world.mgr, NOWHERE, "session-x", OutsideWriterPolicy::Refuse)
            .await
            .unwrap_err();
        assert!(is_running_elsewhere(&err), "got {err:?}");
        assert_eq!(live_ids(&world.mgr).await, vec!["warm"]);
    }

    /// A connection somebody uses is joined as always, and an unclaimed one
    /// is handed to a user who chose to connect anyway.
    #[tokio::test]
    async fn outside_writer_leaves_a_connection_in_use_and_connect_anyway_alone() {
        let world = outside_world("session-x");
        let claude = AgentType::ClaudeCode;
        let live = || ConnectionStatus::Connected;
        insert_session_holder(&world.mgr, "used", claude, NOWHERE, "session-x", Some(1), live())
            .await;
        assert_eq!(
            connect_to(&world.mgr, NOWHERE, "session-x", OutsideWriterPolicy::Refuse)
                .await
                .unwrap(),
            "used"
        );

        let elsewhere = format!("{NOWHERE}-2");
        insert_session_holder(&world.mgr, "warm", claude, &elsewhere, "session-x", Some(1), live())
            .await;
        set_unclaimed(&world.mgr, "warm", false).await;
        assert_eq!(
            connect_to(&world.mgr, &elsewhere, "session-x", OutsideWriterPolicy::Allow)
                .await
                .unwrap(),
            "warm"
        );
        assert_eq!(live_ids(&world.mgr).await, vec!["used", "warm"]);
    }

    /// What a waiting view polls: the process, then nothing once it exits —
    /// with the transcript's size all along.
    #[tokio::test]
    async fn outside_writer_status_reports_the_process_until_it_exits() {
        let world = outside_world("session-x");
        let claude = AgentType::ClaudeCode;
        let status = world.mgr.outside_writer_status(claude, "session-x").await;
        assert_eq!(status.writer.map(|w| w.pid), Some(OUTSIDE_PID));
        assert_eq!(status.transcript.map(|t| t.len), Some(6));

        world.processes.exit(OUTSIDE_PID);
        let status = world.mgr.outside_writer_status(claude, "session-x").await;
        assert_eq!(status.writer, None);
        assert_eq!(status.transcript.map(|t| t.len), Some(6));
    }

    /// Before a spawn there is no keeper: every live holder of the session goes.
    #[tokio::test]
    async fn before_a_resume_every_live_holder_of_the_session_is_closed() {
        let mgr = ConnectionManager::new();
        insert_session_holder(
            &mgr,
            "x",
            AgentType::ClaudeCode,
            "/b",
            "S",
            None,
            ConnectionStatus::Connected,
        )
        .await;
        let closed = mgr
            .close_other_holders(AgentType::ClaudeCode, Some("S"), None, None, "test")
            .await;
        assert_eq!(closed, vec!["x".to_string()]);
        assert!(live_ids(&mgr).await.is_empty());
        // Nothing to match on: nothing happens.
        assert!(mgr
            .close_other_holders(AgentType::ClaudeCode, None, None, None, "test")
            .await
            .is_empty());
    }

    /// A duplicate whose agent process does not exit after the disconnect (its
    /// command channel is dead here, so nothing graceful can reach it) is
    /// ended, its whole tree with it, before `close_other_holders` returns.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_duplicate_whose_process_does_not_exit_is_ended() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;
        let mgr = ConnectionManager::new();
        let pid = insert_session_holder(
            &mgr,
            "dup",
            AgentType::ClaudeCode,
            "/b",
            "S",
            None,
            ConnectionStatus::Connected,
        )
        .await;
        pid.store(child.id(), std::sync::atomic::Ordering::SeqCst);

        let closed = mgr
            .close_other_holders(AgentType::ClaudeCode, Some("S"), None, None, "test")
            .await;
        assert_eq!(closed, vec!["dup".to_string()]);
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — the duplicate's tree was not ended"
        );
        let _ = child.wait();
    }

    /// A connection still `Connecting` when quit begins publishes its pid AFTER
    /// the map is drained. Reading the pids up front would see `0` there and
    /// skip it, leaking exactly the orphan this exists to kill — so the load
    /// has to happen after the grace window, from the live cell.
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_all_backstop_reaches_a_child_that_spawns_during_the_grace_window() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        let conn = fake_connection("conn-late", None);
        // Still 0 at drain time, exactly like a connection whose agent process
        // hasn't launched yet.
        let cell = Arc::clone(&conn.child_pid);
        mgr.connections
            .lock()
            .await
            .insert("conn-late".to_string(), conn);

        let pid = child.id();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            cell.store(pid, std::sync::atomic::Ordering::SeqCst);
        });

        assert_eq!(mgr.disconnect_all().await, 1);
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — a pid published during the grace window was missed"
        );
        let _ = child.wait();
    }

    /// The mirror image: once the agent process has been reaped, the `on_exit`
    /// callback zeroes the cell and the backstop must leave that pid alone.
    /// Without the clear, a quit fires `kill_tree` at a pid whose process is
    /// already dead and reaped — and if the OS recycled that number, the victim
    /// is an unrelated process tree.
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_all_backstop_leaves_a_cleared_pid_alone() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        let conn = fake_connection("conn-cleared", None);
        conn.child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);
        let cell = Arc::clone(&conn.child_pid);
        mgr.connections
            .lock()
            .await
            .insert("conn-cleared".to_string(), conn);

        // Stands in for the driver unwinding mid-window: the process is gone
        // and the guard has zeroed the cell.
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            cell.store(0, std::sync::atomic::Ordering::SeqCst);
        });

        assert_eq!(mgr.disconnect_all().await, 1);
        // Settle: a wrongly-issued SIGTERM would have landed by now.
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            is_alive(gpid),
            "backstop killed a tree whose pid the driver had already cleared"
        );

        let _ = crate::process_tree::blocking::kill_tree(child.id());
        let _ = child.wait();
    }

    /// The Antigravity sign-out needs "no process of this agent is running",
    /// and a child an earlier `disconnect` left draining is exactly the one the
    /// map cannot see. It was asked to go — `disconnect` sends and returns —
    /// but nothing ever checked that it went, and while it lives it still holds
    /// the credential the sign-out is about to clear.
    ///
    /// The test connection's command receiver is dropped, so the graceful path
    /// is unavailable: this process can only die from the sweep.
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_by_agent_type_sweeps_a_child_left_draining_by_an_earlier_teardown() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_process_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("agy-old", AgentType::Antigravity, None, EventEmitter::Noop)
            .await;
        mgr.connections
            .lock()
            .await
            .get("agy-old")
            .unwrap()
            .child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);

        // Out of the map, into `draining` — a closed tab, say.
        mgr.disconnect("agy-old").await.unwrap();
        assert!(mgr.list_connections().await.is_empty());

        // Nothing live to end, so nothing to report — but its process is still
        // there, and that is what has to be gone.
        assert_eq!(
            mgr.disconnect_by_agent_type(AgentType::Antigravity).await,
            0
        );
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — a draining child of the same agent was never swept"
        );
        let _ = child.wait();
    }

    /// `kill_tree` sends `SIGTERM` and returns; `SIGTERM` can be caught or
    /// ignored. So "the kill call returned" is not "the agent is gone", and the
    /// sign-out's whole premise is that it IS gone before the credential goes.
    /// A process that ignores `SIGTERM` must still end up dead, via `SIGKILL`.
    #[cfg(unix)]
    #[tokio::test]
    async fn disconnect_by_agent_type_escalates_to_sigkill_for_a_child_that_ignores_sigterm() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mut child, gpid) = spawn_sigterm_proof_tree(&dir.path().join("g.pid")).await;

        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("agy", AgentType::Antigravity, None, EventEmitter::Noop)
            .await;
        mgr.connections
            .lock()
            .await
            .get("agy")
            .unwrap()
            .child_pid
            .store(child.id(), std::sync::atomic::Ordering::SeqCst);

        assert_eq!(
            mgr.disconnect_by_agent_type(AgentType::Antigravity).await,
            1
        );

        // The target is this test's own child, so how it died is readable, and
        // signal 9 is the escalation: it ignores SIGTERM, so nothing softer did
        // this. `try_wait` rather than `wait` because it does not block — a
        // status from it means the process was dead by the time the sweep
        // returned, not merely that it died eventually. (Strictly it means
        // "dead a few microseconds after", which is as close to the ordering as
        // a caller outside the process can observe.)
        use std::os::unix::process::ExitStatusExt;
        let status = child
            .try_wait()
            .expect("read the target's status")
            .expect("target was still running when the sweep returned");
        assert_eq!(
            status.signal(),
            Some(libc::SIGKILL),
            "target survived SIGTERM and was never SIGKILLed"
        );
        assert!(
            wait_until_dead(gpid).await,
            "grandchild {gpid} survived — the escalation reached the target but not its tree"
        );
    }

    /// Every path that ends a connection also cancels its handshake. The
    /// `Disconnect` each sends goes unread until the session is established, so
    /// a path that skipped the cancel would leave a connection still starting
    /// up to finish its handshake — and its agent running — before it noticed.
    #[tokio::test]
    async fn every_disconnect_path_cancels_the_handshake() {
        let mgr = ConnectionManager::new();
        async fn connect(
            mgr: &ConnectionManager,
            id: &str,
            agent_type: AgentType,
        ) -> tokio_util::sync::CancellationToken {
            mgr.insert_test_connection(id, agent_type, None, EventEmitter::Noop)
                .await;
            mgr.connections.lock().await[id].handshake.clone()
        }

        let closed_tab = connect(&mgr, "closed-tab", AgentType::Codex).await;
        mgr.disconnect("closed-tab").await.unwrap();
        assert!(closed_tab.is_cancelled(), "disconnect");

        let closed_window = connect(&mgr, "closed-window", AgentType::Codex).await;
        mgr.disconnect_by_owner_window("test-window").await;
        assert!(closed_window.is_cancelled(), "disconnect_by_owner_window");

        let signed_out = connect(&mgr, "signed-out", AgentType::Antigravity).await;
        mgr.disconnect_by_agent_type(AgentType::Antigravity).await;
        assert!(signed_out.is_cancelled(), "disconnect_by_agent_type");

        let quit = connect(&mgr, "quit", AgentType::Codex).await;
        mgr.disconnect_all().await;
        assert!(quit.is_cancelled(), "disconnect_all");
    }

    /// The case that made it matter: a draft switching agents disconnects the
    /// connection it is leaving, whose agent may not have answered Initialize
    /// yet. The `Disconnect` goes unread until the conversation loop starts,
    /// and Initialize waits up to 60 s, so the agent process outlived the
    /// disconnect by up to a minute.
    ///
    /// The agent is `sleep`, launched as a custom binary agent: it never
    /// answers. Unix-only (relies on `sleep` / `kill(2)`).
    #[cfg(unix)]
    #[allow(clippy::await_holding_lock)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn disconnect_stops_an_agent_that_has_not_answered_initialize() {
        use crate::acp::custom_registry::{
            hydrate, hydrate_test_guard, BinaryPlatformSpec, CustomAgentDef, CustomAgentSpec,
            CustomDistributionKind,
        };

        // `hydrate` replaces a process-global map; hold its lock throughout.
        let _registry = hydrate_test_guard();
        let def = CustomAgentDef {
            registry_id: "never-answers".into(),
            name: "Never answers".into(),
            description: String::new(),
            version: "1.0.0".into(),
            distribution_kind: CustomDistributionKind::Binary,
            spec: CustomAgentSpec {
                binary: BTreeMap::from([(
                    crate::acp::registry::current_platform().to_string(),
                    BinaryPlatformSpec {
                        archive: "https://example.invalid/never-answers.tar.gz".into(),
                        // Nothing cached under this id, so the launch falls
                        // back to `sleep` on PATH.
                        cmd: "sleep".into(),
                        args: vec!["120".into()],
                        env: BTreeMap::new(),
                        sha256: None,
                    },
                )]),
                ..Default::default()
            },
            icon_url: None,
            skills_shared_store: false,
            skills_dir: None,
            source: Default::default(),
            version_probe: None,
            supports_mcp: true,
        };
        assert!(hydrate(std::slice::from_ref(&def)).is_empty());
        let agent_type = AgentType::custom("never-answers").unwrap();

        let mgr = ConnectionManager::new();
        let dir = tempfile::tempdir().expect("tempdir");
        let id = mgr
            .spawn_agent(
                agent_type,
                Some(dir.path().to_string_lossy().into_owned()),
                None,
                BTreeMap::new(),
                "test-window".to_string(),
                EventEmitter::Noop,
                None,
                BTreeMap::new(),
            )
            .await
            .expect("the agent launches");
        let pid_cell = Arc::clone(&mgr.connections.lock().await[&id].child_pid);
        let mut pid = 0;
        for _ in 0..500 {
            pid = pid_cell.load(std::sync::atomic::Ordering::SeqCst);
            if pid != 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_ne!(pid, 0, "the agent process never started");
        // Up and still waiting to be answered, so whatever ends it below is
        // the disconnect and not the agent leaving on its own.
        assert!(is_alive(pid as i32), "the agent exited on its own");

        mgr.disconnect(&id).await.unwrap();

        // Longer than `wait_until_dead` allows, for a loaded CI machine; the
        // handshake used to hold on for up to 60 s.
        let mut gone = false;
        for _ in 0..500 {
            if !is_alive(pid as i32) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        hydrate(&[]);
        assert!(
            gone,
            "agent {pid} outlived its disconnect — the handshake kept it running"
        );
    }

    /// Like [`spawn_process_tree`], but both levels ignore `SIGTERM`: the shell
    /// sets it to `SIG_IGN`, which `sleep` then inherits across `exec`. Stands
    /// in for an agent that traps it and takes its time — or never leaves.
    #[cfg(unix)]
    async fn spawn_sigterm_proof_tree(pidfile: &std::path::Path) -> (std::process::Child, i32) {
        let mut child = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!(
                "trap '' TERM; sleep 30 & echo $! > '{}'; wait",
                pidfile.display()
            ))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn sh");
        for _ in 0..150 {
            if let Ok(raw) = std::fs::read_to_string(pidfile) {
                if let Ok(pid) = raw.trim().parse::<i32>() {
                    return (child, pid);
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // SIGTERM would bounce off, so the bail-out path has to use SIGKILL.
        let config = kill_tree::Config {
            signal: "SIGKILL".to_string(),
            ..Default::default()
        };
        let _ = crate::process_tree::blocking::kill_tree_with_config(child.id(), &config);
        let _ = child.wait();
        panic!("grandchild never recorded its pid");
    }

    /// Build a broadcaster + subscribed receiver. Subscribing here (not lazily
    /// inside the test) ensures events emitted between construction and the
    /// first `recv` are buffered rather than dropped.
    fn make_test_broadcaster() -> (Arc<WebEventBroadcaster>, broadcast::Receiver<WebEvent>) {
        let bcast = Arc::new(WebEventBroadcaster::new());
        let rx = bcast.subscribe();
        (bcast, rx)
    }

    /// Thin wrapper around `ConnectionManager::insert_test_connection` so the
    /// existing in-crate tests keep their `insert_fake_connection(mgr, ...)`
    /// call shape after the public test helper landed.
    async fn insert_fake_connection(
        mgr: &ConnectionManager,
        id: &str,
        agent_type: crate::models::agent::AgentType,
        working_dir: Option<PathBuf>,
        emitter: EventEmitter,
    ) {
        mgr.insert_test_connection(id, agent_type, working_dir, emitter)
            .await;
    }

    #[tokio::test]
    async fn refresh_connection_staleness_flags_only_drifted_running_sessions() {
        let mgr = ConnectionManager::new();
        // Test connections spawn with an empty fingerprint (insert_test_connection).
        insert_fake_connection(&mgr, "c1", AgentType::Codex, None, EventEmitter::Noop).await;
        // A different agent type that must stay untouched.
        insert_fake_connection(&mgr, "c2", AgentType::ClaudeCode, None, EventEmitter::Noop).await;

        // A real config change for Codex (fresh fp differs from the "" spawn fp).
        let mut fresh = HashMap::new();
        fresh.insert(AgentType::Codex, "codex-v2".to_string());
        let n = mgr
            .refresh_connection_staleness(&fresh, ConfigStaleKind::AgentConfig)
            .await;
        assert_eq!(n, 1, "only the Codex session is stale");
        assert!(
            mgr.get_state("c1").await.unwrap().read().await.config_stale,
            "Codex session flagged stale"
        );
        assert!(
            !mgr.get_state("c2").await.unwrap().read().await.config_stale,
            "ClaudeCode session untouched (agent not in the fresh set)"
        );

        // Re-running with the SAME fingerprint keeps it stale but is idempotent.
        let n2 = mgr
            .refresh_connection_staleness(&fresh, ConfigStaleKind::AgentConfig)
            .await;
        assert_eq!(n2, 1);

        // Reverting Codex back to its spawn fingerprint ("") clears staleness.
        let mut reverted = HashMap::new();
        reverted.insert(AgentType::Codex, String::new());
        let n3 = mgr
            .refresh_connection_staleness(&reverted, ConfigStaleKind::AgentConfig)
            .await;
        assert_eq!(n3, 0, "reverted config is no longer stale");
        assert!(
            !mgr.get_state("c1").await.unwrap().read().await.config_stale,
            "staleness cleared after revert"
        );
    }

    /// Subscribe directly to the per-connection event stream. Phase 4b
    /// removed the dual-broadcast through the global `WebEventBroadcaster`
    /// for ACP events; the per-connection stream is now the only delivery
    /// path tests can observe. Subscribe BEFORE triggering the producing
    /// call so events emitted between subscribe and recv buffer rather
    /// than drop.
    async fn subscribe_conn_stream(
        mgr: &ConnectionManager,
        conn_id: &str,
    ) -> broadcast::Receiver<std::sync::Arc<crate::acp::types::EventEnvelope>> {
        let state = mgr
            .get_state(conn_id)
            .await
            .expect("connection should be registered");
        let stream = state.read().await.event_stream();
        stream.subscribe()
    }

    /// Receive the first envelope from a per-connection stream. Times out
    /// after 200 ms to keep tests honest.
    async fn recv_first_acp_event(
        rx: &mut broadcast::Receiver<std::sync::Arc<crate::acp::types::EventEnvelope>>,
    ) -> crate::acp::types::EventEnvelope {
        let evt = tokio::time::timeout(std::time::Duration::from_millis(200), rx.recv())
            .await
            .expect("timed out waiting for acp event")
            .expect("per-connection stream closed");
        (*evt).clone()
    }

    /// Drain the connection's command receiver (non-blocking) and return one
    /// entry per enqueued `Prompt` command: its attached `user_message` payload
    /// (the cross-client broadcast the loop emits before the agent request),
    /// flattened to `(message_id, text blocks)`. The inner `Option` is `None`
    /// for a `Prompt` carrying no user message (delegation child / unbound).
    /// The vec length is the number of `Prompt` commands enqueued — useful for
    /// asserting the concurrency gate stopped a second one. Call after the
    /// producing await.
    fn drain_prompt_user_messages(
        cmd_rx: &mut mpsc::Receiver<crate::acp::connection::ConnectionCommand>,
    ) -> Vec<Option<(String, Vec<String>)>> {
        let mut out = Vec::new();
        while let Ok(cmd) = cmd_rx.try_recv() {
            if let crate::acp::connection::ConnectionCommand::Prompt { user_message, .. } = cmd {
                out.push(user_message.map(|(id, blocks)| {
                    let texts = blocks
                        .iter()
                        .filter_map(|b| match b {
                            crate::acp::types::UserMessageBlock::Text { text } => {
                                Some(text.clone())
                            }
                            _ => None,
                        })
                        .collect::<Vec<String>>();
                    (id, texts)
                }));
            }
        }
        out
    }

    /// A minimal non-empty prompt for tests that exercise linking / status /
    /// caller-id behavior and don't care about the prompt content. (Empty
    /// prompts are now rejected before any side effects, so these tests must
    /// pass real content to reach the link path.)
    fn one_text_block() -> Vec<PromptInputBlock> {
        vec![PromptInputBlock::Text {
            text: "test prompt".into(),
        }]
    }

    /// Insert a connection with a LIVE command receiver so `send_prompt_inner`'s
    /// enqueue SUCCEEDS (the UserMessage broadcast is deferred until after a
    /// successful enqueue). Returns the receiver — keep it in scope for the
    /// test, otherwise the channel closes and the send fails.
    async fn insert_live_connection(
        mgr: &ConnectionManager,
        conn_id: &str,
        agent_type: AgentType,
        working_dir: Option<PathBuf>,
    ) -> tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand> {
        use crate::acp::connection::AgentConnection;
        use crate::acp::session_state::SessionState;
        let (tx, rx) = mpsc::channel::<crate::acp::connection::ConnectionCommand>(4);
        let mut state = SessionState::new(
            conn_id.to_string(),
            agent_type,
            working_dir,
            "test-window".to_string(),
            None,
        );
        state.status = ConnectionStatus::Connected;
        // A synthetic connection stands for one whose session is open.
        state.attach_phase = AttachPhase::Ready;
        let conn = AgentConnection {
            id: conn_id.to_string(),
            agent_type,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
            attach_lifeline: crate::acp::connection::AttachLifeline::detached(),
        };
        mgr.connections
            .lock()
            .await
            .insert(conn_id.to_string(), conn);
        rx
    }

    /// Put a turn in flight on a connection inserted by
    /// [`insert_live_connection`] (which starts them `Connected`).
    async fn mark_prompting(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.expect("connection");
        state.write().await.status = ConnectionStatus::Prompting;
    }

    /// Mirror what a live `active` goal snapshot leaves on the state.
    async fn mark_goal_active(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.expect("connection");
        state.write().await.goal_active = true;
    }

    /// Stand in for the connection loop's `GoalControl` arm: take the command,
    /// assert the action, answer `landed`, and hand the receiver back so the
    /// test can see what (if anything) the manager enqueues next. Returns a
    /// JoinHandle because `goal_control` blocks on that answer.
    fn answer_goal_control(
        mut rx: tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand>,
        expected: GoalControlAction,
        landed: bool,
    ) -> tokio::task::JoinHandle<tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand>>
    {
        tokio::spawn(async move {
            match rx.recv().await.expect("goal control enqueued") {
                ConnectionCommand::GoalControl { action, reply } => {
                    assert_eq!(action, expected);
                    reply
                        .expect("an interrupting caller attaches a reply")
                        .send(landed)
                        .expect("manager is listening");
                }
                _ => panic!("expected a GoalControl command"),
            }
            rx
        })
    }

    fn cli_tag(run_id: &str) -> crate::cli_run::CliRunTag {
        crate::cli_run::CliRunTag {
            run_id: run_id.to_string(),
            policy: crate::cli_run::PermissionPolicy::Deny,
            depth: 0,
        }
    }

    async fn state_of(mgr: &ConnectionManager, id: &str) -> Arc<tokio::sync::RwLock<SessionState>> {
        let conns = mgr.connections.lock().await;
        conns.get(id).expect("connection").state.clone()
    }

    async fn cli_run_of(mgr: &ConnectionManager, id: &str) -> Option<crate::cli_run::CliRunTag> {
        state_of(mgr, id).await.read().await.cli_run.clone()
    }

    /// A resume the dedup answers with a connection someone is already
    /// driving says so, and that connection does NOT take the parent's CLI
    /// run tag — the run's policy must not answer a person's cards. The
    /// verdict is the dedup's own: there is no look-up before the spawn for a
    /// newly opened tab to slip past.
    #[tokio::test]
    async fn a_resume_onto_a_live_connection_is_reused_and_keeps_no_cli_tag() {
        use crate::acp::delegation::spawner::{ConnectionSpawner, ResumedSpawn};
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let mgr = Arc::new(ConnectionManager::new());
        let wd = PathBuf::from("/tmp/cli-tag-resume");
        for id in ["parent", "users-child"] {
            let wd = Some(wd.clone());
            mgr.insert_test_connection(id, AgentType::ClaudeCode, wd, EventEmitter::Noop)
                .await;
        }
        state_of(&mgr, "parent").await.write().await.cli_run = Some(cli_tag("run-1"));
        let child = state_of(&mgr, "users-child").await;
        child.write().await.external_id = Some("child-session".to_string());

        let spawner = ConnectionManagerSpawner {
            manager: Arc::clone(&mgr),
            db: Arc::new(db),
            data_dir: Arc::new(data_dir.path().to_path_buf()),
        };
        let resumed = spawner
            .spawn_for_resume(
                "parent",
                AgentType::ClaudeCode,
                Some(wd.to_string_lossy().into_owned()),
                "child-session",
                None,
                BTreeMap::new(),
            )
            .await
            .expect("the live connection is reused");
        assert_eq!(
            resumed,
            ResumedSpawn {
                connection_id: "users-child".to_string(),
                reused: true,
            }
        );
        assert_eq!(cli_run_of(&mgr, "users-child").await, None);
    }

    #[tokio::test]
    async fn a_new_child_inherits_its_parents_cli_tag() {
        let mgr = ConnectionManager::new();
        for id in ["parent", "child", "plain-parent", "plain-child"] {
            mgr.insert_test_connection(id, AgentType::ClaudeCode, None, EventEmitter::Noop)
                .await;
        }
        {
            let parent = state_of(&mgr, "parent").await;
            let mut parent = parent.write().await;
            parent.cli_run = Some(cli_tag("run-2"));
            parent.cli_output_schema = Some(Arc::new(
                crate::cli_run::OutputSchema::compile(serde_json::json!({"type": "object"}))
                    .unwrap(),
            ));
        }

        mgr.inherit_cli_run_tag("parent", "child").await;
        mgr.inherit_cli_run_tag("plain-parent", "plain-child").await;
        mgr.inherit_cli_run_tag("gone", "plain-child").await;

        assert_eq!(cli_run_of(&mgr, "child").await, Some(cli_tag("run-2")));
        assert_eq!(cli_run_of(&mgr, "plain-child").await, None);
        // The run's result is its root's to hand in: never a child's.
        assert!(state_of(&mgr, "child")
            .await
            .read()
            .await
            .cli_output_schema
            .is_none());
    }

    /// The waiting setters hand back whatever the connection loop answered,
    /// and read a loop that went away without answering as the process gone.
    #[tokio::test]
    async fn waiting_setters_return_the_loops_answer() {
        use crate::acp::connection::SetterOutcome;
        let mgr = ConnectionManager::new();
        let mut rx = insert_live_connection(&mgr, "c-setter", AgentType::Codex, None).await;
        let loop_stub = tokio::spawn(async move {
            match rx.recv().await.expect("set mode enqueued") {
                ConnectionCommand::SetMode { mode_id, reply } => {
                    assert_eq!(mode_id, "plan");
                    let _ = reply.expect("a waiting caller attaches a reply").send(Ok(
                        SetterOutcome::Confirmed {
                            current: "plan".to_string(),
                        },
                    ));
                }
                _ => panic!("expected SetMode"),
            }
            match rx.recv().await.expect("set config option enqueued") {
                ConnectionCommand::SetConfigOption { reply, .. } => {
                    let _ = reply
                        .expect("a waiting caller attaches a reply")
                        .send(Err("agent says no".to_string()));
                }
                _ => panic!("expected SetConfigOption"),
            }
            match rx.recv().await.expect("set config option enqueued") {
                // Dropped unanswered, as a loop that ends mid-request does.
                ConnectionCommand::SetConfigOption { reply, .. } => drop(reply),
                _ => panic!("expected SetConfigOption"),
            }
            rx
        });

        assert_eq!(
            mgr.set_mode_and_wait("c-setter", "plan".to_string())
                .await
                .unwrap(),
            SetterOutcome::Confirmed {
                current: "plan".to_string()
            }
        );
        assert!(matches!(
            mgr.set_config_option_and_wait("c-setter", "model".into(), "x".into())
                .await,
            Err(AcpError::Protocol(message)) if message == "agent says no"
        ));
        assert!(matches!(
            mgr.set_config_option_and_wait("c-setter", "model".into(), "x".into())
                .await,
            Err(AcpError::ProcessExited)
        ));
        loop_stub.await.unwrap();
        assert!(matches!(
            mgr.set_mode_and_wait("missing", "plan".to_string()).await,
            Err(AcpError::ConnectionNotFound(_))
        ));
    }

    #[tokio::test]
    async fn a_codex_goal_pause_mid_turn_interrupts_the_turn_after_the_goal_rpc() {
        // codex's pause is app-server metadata: it stops the goal from starting
        // ANOTHER turn but never touches the one that is running, so without
        // the interrupt the user clicks Pause and watches the agent keep
        // working. Order matters — the goal RPC has to LAND first, so the goal
        // is already non-active when the turn aborts and nothing auto-continues
        // on the way out.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let rx = insert_live_connection(&mgr, "c-goal-codex", AgentType::Codex, None).await;
        mark_prompting(&mgr, "c-goal-codex").await;
        mark_goal_active(&mgr, "c-goal-codex").await;
        let loop_stub = answer_goal_control(rx, GoalControlAction::Pause, true);

        mgr.goal_control(&db.conn, "c-goal-codex", GoalControlAction::Pause)
            .await
            .unwrap();

        let mut rx = loop_stub.await.unwrap();
        assert!(matches!(rx.try_recv(), Ok(ConnectionCommand::Cancel)));
        assert!(rx.try_recv().is_err(), "nothing else is enqueued");
    }

    #[tokio::test]
    async fn a_rejected_goal_control_leaves_the_turn_alone() {
        // The agent refused the pause (bad params, unknown session, dead
        // process). The goal is still active, so killing the turn would destroy
        // in-flight work AND let codex resume the goal at the next idle point —
        // strictly worse than the error banner the loop already emitted.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let rx = insert_live_connection(&mgr, "c-goal-refused", AgentType::Codex, None).await;
        mark_prompting(&mgr, "c-goal-refused").await;
        mark_goal_active(&mgr, "c-goal-refused").await;
        let loop_stub = answer_goal_control(rx, GoalControlAction::Pause, false);

        mgr.goal_control(&db.conn, "c-goal-refused", GoalControlAction::Pause)
            .await
            .unwrap();

        let mut rx = loop_stub.await.unwrap();
        assert!(rx.try_recv().is_err(), "a failed control cancels nothing");
    }

    #[tokio::test]
    async fn a_codex_goal_clear_interrupts_even_when_codeg_thinks_it_is_idle() {
        // Codeg's `Prompting` only covers turns IT started. A goal loop's
        // continuations are started by codex — detached turns no host request
        // owns — so the session reads "connected" while the agent is very much
        // working, which is precisely when the user hits Clear. Gating on our
        // own turn bookkeeping would skip the interrupt exactly there, so the
        // interrupt is not gated on liveness: with an ACTIVE goal, whatever is
        // running is the goal's work, and with nothing running the interrupt is
        // the same harmless no-op the Stop button is.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let rx = insert_live_connection(&mgr, "c-goal-idle", AgentType::Codex, None).await;
        mark_goal_active(&mgr, "c-goal-idle").await;
        let loop_stub = answer_goal_control(rx, GoalControlAction::Clear, true);

        mgr.goal_control(&db.conn, "c-goal-idle", GoalControlAction::Clear)
            .await
            .unwrap();

        let mut rx = loop_stub.await.unwrap();
        assert!(matches!(rx.try_recv(), Ok(ConnectionCommand::Cancel)));
        assert!(rx.try_recv().is_err(), "nothing else is enqueued");
    }

    #[tokio::test]
    async fn clearing_a_paused_goal_never_touches_the_users_own_turn() {
        // A paused goal drives nothing, so a turn running alongside it is
        // something the user started themselves. Dismissing the stale card is
        // housekeeping — killing that prompt (and draining its permissions, and
        // cascading to its delegations) would be destroying unrelated work.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let mut rx = insert_live_connection(&mgr, "c-goal-paused", AgentType::Codex, None).await;
        mark_prompting(&mgr, "c-goal-paused").await; // the user's own prompt
        // `goal_active` stays false: the last snapshot was `paused`.

        mgr.goal_control(&db.conn, "c-goal-paused", GoalControlAction::Clear)
            .await
            .unwrap();

        match rx.try_recv() {
            Ok(ConnectionCommand::GoalControl { action, reply }) => {
                assert_eq!(action, GoalControlAction::Clear);
                assert!(reply.is_none(), "no interrupt is intended, so none waits");
            }
            _ => panic!("expected a GoalControl command"),
        }
        assert!(rx.try_recv().is_err(), "the user's turn survives");
    }

    #[tokio::test]
    async fn a_claude_goal_clear_never_interrupts_the_turn_carrying_it() {
        // claude-agent-acp implements `_session/goal` by STEERING the text
        // "/goal clear" into the running turn (or prompting when idle).
        // Cancelling would kill the message that carries the clear and leave
        // the goal armed — worse than doing nothing. Same for every adapter
        // whose control channel we haven't verified. No interrupt is intended,
        // so no reply is even asked for and the call doesn't wait.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let mut rx =
            insert_live_connection(&mgr, "c-goal-claude", AgentType::ClaudeCode, None).await;
        mark_prompting(&mgr, "c-goal-claude").await;
        mark_goal_active(&mgr, "c-goal-claude").await;

        mgr.goal_control(&db.conn, "c-goal-claude", GoalControlAction::Clear)
            .await
            .unwrap();

        match rx.try_recv() {
            Ok(ConnectionCommand::GoalControl { action, reply }) => {
                assert_eq!(action, GoalControlAction::Clear);
                assert!(reply.is_none(), "nobody waits on an in-band control");
            }
            _ => panic!("expected a GoalControl command"),
        }
        assert!(rx.try_recv().is_err(), "the carrying turn survives");
    }

    #[tokio::test]
    async fn send_prompt_linked_attaches_user_message_to_prompt_for_root() {
        // A root send attaches the projected user-message payload to the
        // enqueued Prompt command (the connection loop emits the UserMessage
        // event itself, ordered before the agent request). With a live receiver
        // the enqueue succeeds and the payload is observable on the command.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-root").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-root";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-root")),
        )
        .await;

        let result = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "hello viewers".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(
            result.is_ok(),
            "enqueue should succeed with a live receiver"
        );

        let prompts = drain_prompt_user_messages(&mut cmd_rx);
        assert_eq!(prompts.len(), 1, "exactly one Prompt enqueued");
        let um = prompts[0]
            .as_ref()
            .expect("root Prompt carries a user_message");
        assert!(
            um.0.starts_with("user-"),
            "connection-scoped id fallback, got {:?}",
            um.0
        );
        assert!(
            um.1.iter().any(|t| t == "hello viewers"),
            "user_message must carry the prompt text, got {um:?}"
        );
    }

    /// Notes other sessions left wait through a slash command and a refused
    /// prompt, then go with the next message, once, for the agent and for every
    /// client watching.
    #[tokio::test]
    async fn waiting_notes_go_with_the_next_message_once() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/notes").await;
        let conversation =
            test_helpers::seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
        crate::session_notes::leave(&db.conn, conversation, "Beds watered.")
            .await
            .unwrap();
        crate::session_notes::leave(&db.conn, conversation, "Roses pruned.")
            .await
            .unwrap();

        // One connection per message: each starts a turn of its own.
        let send = |conn_id: &'static str, text: &'static str, alive: bool| {
            let db = &db;
            async move {
                let mgr = ConnectionManager::new();
                let dir = Some(PathBuf::from("/tmp/notes"));
                let mut rx =
                    insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, dir).await;
                if !alive {
                    rx.close();
                }
                let sent = mgr
                    .send_prompt_linked(
                        db,
                        conn_id,
                        vec![PromptInputBlock::Text { text: text.into() }],
                        Some(folder_id),
                        Some(conversation),
                        None,
                    )
                    .await;
                assert_eq!(sent.is_ok(), alive, "{text}");
                match rx.try_recv() {
                    Ok(crate::acp::connection::ConnectionCommand::Prompt {
                        blocks,
                        user_message,
                        ..
                    }) => {
                        let texts: Vec<String> = blocks
                            .into_iter()
                            .map(|block| match block {
                                PromptInputBlock::Text { text } => text,
                                other => panic!("{other:?}"),
                            })
                            .collect();
                        let shown = user_message.expect("a root prompt is broadcast").1.len();
                        assert_eq!(shown, texts.len(), "clients see what the agent gets");
                        texts
                    }
                    _ => Vec::new(),
                }
            }
        };

        assert_eq!(send("c-1", "/compact", true).await, ["/compact"]);
        assert!(send("c-2", "Lost on the way", false).await.is_empty());
        assert_eq!(
            send("c-3", "What next?", true).await,
            ["What next?", "Beds watered.\n\nRoses pruned."]
        );
        assert_eq!(send("c-4", "And then?", true).await, ["And then?"]);
    }

    #[tokio::test]
    async fn linked_ui_prompt_leaves_the_user_blocks_untouched() {
        use crate::db::test_helpers;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/agent-routes").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-agent-routes";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/agent-routes")),
        )
        .await;

        mgr.send_prompt_linked_with_message_id(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "ask [@Antigravity](codeg://agent/antigravity) to review".into(),
            }],
            Some(folder_id),
            None,
            None,
            Some("optimistic-route".into()),
        )
        .await
        .unwrap();

        let command = cmd_rx.try_recv().expect("one prompt command");
        let ConnectionCommand::Prompt {
            blocks,
            user_message,
            ..
        } = command
        else {
            panic!("expected prompt command");
        };
        // The routing frame is appended at the agent boundary in the connection
        // loop, never here: what the manager enqueues, persists and broadcasts
        // is exactly what the user typed.
        assert!(matches!(
            blocks.as_slice(),
            [PromptInputBlock::Text { text }]
                if text == "ask [@Antigravity](codeg://agent/antigravity) to review"
        ));
        let (message_id, user_blocks) = user_message.expect("root prompt is broadcast");
        assert_eq!(message_id, "optimistic-route");
        assert!(matches!(
            user_blocks.as_slice(),
            [crate::acp::types::UserMessageBlock::Text { text }]
                if text == "ask [@Antigravity](codeg://agent/antigravity) to review"
        ));
    }

    /// A delegated assistant child's brief rides ITS prompt command and
    /// nothing else: the separators it is framed with survive (ingress scrubs
    /// only the user's blocks), and the child row's seeded title, the stored
    /// prompt and any broadcast see the task alone.
    #[tokio::test]
    async fn an_internal_suffix_rides_its_own_prompt_command_only() {
        use crate::acp::delegation::spawner::{AssistantLink, DelegationLink};
        use crate::db::test_helpers;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/brief-suffix").await;
        let parent_id = test_helpers::seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-brief-suffix";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/brief-suffix")),
        )
        .await;

        let brief = crate::acp::agent_mentions::render_assistant_brief("Reviewer", "Cite lines.")
            .expect("brief");
        let child_id = mgr
            .send_prompt_linked_with_suffix(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "Review the diff".into(),
                }],
                Some(folder_id),
                None,
                Some(DelegationLink {
                    parent_conversation_id: parent_id,
                    parent_tool_use_id: "pt-brief".into(),
                    delegation_call_id: "call-brief".into(),
                    assistant: Some(AssistantLink {
                        id: Some(3),
                        bot_uid: None,
                        snapshot: crate::models::AssistantRunSnapshot {
                            name: "Reviewer".into(),
                            agent_options: Default::default(),
                            instructions: "Cite lines.".into(),
                            avatar: None,
                        },
                    }),
                }),
                vec![PromptInputBlock::Text {
                    text: brief.clone(),
                }],
            )
            .await
            .unwrap()
            .expect("child row bound");

        let ConnectionCommand::Prompt {
            blocks,
            user_message,
            internal_suffix,
            ..
        } = cmd_rx.try_recv().expect("one prompt command")
        else {
            panic!("expected prompt command");
        };
        assert!(matches!(
            blocks.as_slice(),
            [PromptInputBlock::Text { text }] if text == "Review the diff"
        ));
        assert!(user_message.is_none(), "a delegation child broadcasts no user message");
        assert!(matches!(
            internal_suffix.as_slice(),
            [PromptInputBlock::Text { text }] if text == &brief
        ));
        assert!(brief.contains('\u{1e}'), "the brief keeps its separators");

        let row = crate::db::service::conversation_service::get_by_id(&db.conn, child_id)
            .await
            .unwrap();
        assert_eq!(row.title.as_deref(), Some("Review the diff"));
        assert_eq!(row.assistant_id, Some(3));
        assert_eq!(row.assistant_name.as_deref(), Some("Reviewer"));
        let snapshot =
            crate::db::service::conversation_service::get_assistant_run(&db.conn, child_id)
                .await
                .unwrap()
                .expect("assistant run recorded");
        assert_eq!(
            snapshot.expect("snapshot readable").instructions,
            "Cite lines."
        );

        // The next prompt on the same connection — a user typing into the
        // child's tab — carries no brief.
        mgr.get_state(conn_id)
            .await
            .expect("live connection")
            .write()
            .await
            .turn_in_flight = false;
        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "and also this".into(),
            }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .unwrap();
        let ConnectionCommand::Prompt {
            internal_suffix, ..
        } = cmd_rx.try_recv().expect("second prompt command")
        else {
            panic!("expected prompt command");
        };
        assert!(internal_suffix.is_empty());
    }

    #[tokio::test]
    async fn reserved_route_separator_is_scrubbed_not_rejected() {
        // The separator is invisible and usually arrives inside content the user
        // did not author — an attached file's bytes land in `Resource.text`.
        // Rejecting made such a message permanently unsendable; the prompt must
        // go through with the character removed from EVERY copy.
        use crate::db::test_helpers;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/route-separator").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-route-separator";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/route-separator")),
        )
        .await;

        mgr.send_prompt_linked_with_message_id(
            &db,
            conn_id,
            vec![
                PromptInputBlock::Text {
                    text: "user\u{001e}frame".into(),
                },
                PromptInputBlock::Resource {
                    uri: "file:///tmp/records.dat".into(),
                    mime_type: Some("text/plain".into()),
                    text: Some("row-a\u{001e}row-b".into()),
                    blob: None,
                },
            ],
            Some(folder_id),
            None,
            None,
            Some("optimistic-reserved".into()),
        )
        .await
        .expect("an invisible control character must not block the send");

        let ConnectionCommand::Prompt {
            blocks,
            user_message,
            ..
        } = cmd_rx.try_recv().expect("the prompt still reaches the agent")
        else {
            panic!("expected prompt command");
        };
        assert!(matches!(
            blocks.as_slice(),
            [
                PromptInputBlock::Text { text },
                PromptInputBlock::Resource { text: Some(resource), .. },
            ] if text == "userframe" && resource == "row-arow-b"
        ));
        // The broadcast copy is projected from the SAME scrubbed blocks, so the
        // stored, displayed, and on-the-wire messages cannot drift apart.
        let (_, user_blocks) = user_message.expect("root prompt is broadcast");
        assert!(matches!(
            user_blocks.first(),
            Some(crate::acp::types::UserMessageBlock::Text { text }) if text == "userframe"
        ));
    }

    #[tokio::test]
    async fn send_prompt_linked_preserves_history_when_the_session_was_re_minted() {
        // codeg#500, end to end, in the exact shape the reporter described:
        // an existing completed conversation, then a new session started in the
        // same folder and pane.
        //
        // The connection was spawned with `session_id = None` (a reconnect that
        // lost the id, or an unclassified `session/load` failure that fell
        // through to `session/new`), so it holds S2 while the row the UI still
        // points at holds S1. Branch A adopts that row and persists the session
        // id onto it. Before the guard, S1 was left with no row at all — and
        // since the conversation list is built purely from DB rows, the user's
        // 49-minute conversation simply vanished from the sidebar.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/reminted").await;
        let existing = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("nouveauté de cette version".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, existing.id, "S1", &[])
            .await
            .unwrap();
        conversation_service::update_status(
            &db.conn,
            existing.id,
            ConversationStatus::PendingReview,
        )
        .await
        .unwrap();

        let mgr = ConnectionManager::new();
        let conn_id = "conn-reminted";
        let _cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/reminted")),
        )
        .await;
        // The connection came up on a session of its own — nobody told it about
        // S1, which is the whole problem.
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("S2".into());

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "tu peux faire 2 couleur".into(),
            }],
            Some(folder_id),
            Some(existing.id),
            None,
        )
        .await
        .expect("the prompt itself must still go through");

        // The row the user has open follows the live session...
        let current = conversation_service::get_by_id(&db.conn, existing.id)
            .await
            .expect("current row");
        assert_eq!(current.external_id.as_deref(), Some("S2"));

        // ...and S1 is still indexed, under the title the user recognises, so
        // it remains visible and reopenable from the sidebar.
        let listed = crate::commands::conversations::list_all_conversations_core(
            &db.conn,
            &EventEmitter::Noop,
            &crate::chat_channel::manager::ChatChannelManager::new(),
            crate::commands::conversations::ListAllConversationsOptions::default(),
        )
        .await
        .expect("list");
        let preserved = listed
            .iter()
            .find(|c| c.external_id.as_deref() == Some("S1"))
            .expect("the previous session must remain in the conversation index");
        assert_eq!(
            preserved.title.as_deref(),
            Some("nouveauté de cette version")
        );
        assert_ne!(
            preserved.id, existing.id,
            "the preserved history lives on its own row"
        );
        assert_eq!(listed.len(), 2, "exactly two conversations, got {listed:?}");
    }

    #[tokio::test]
    async fn send_prompt_linked_refuses_a_session_owned_by_another_conversation() {
        // The connection holds a session that ALREADY belongs to a different
        // row, so no bind can make this row own it.
        //
        // The retry is the whole point of the test. `ConversationLinked` is
        // applied to `SessionState`, and `already_linked` is read from exactly
        // that field — so announcing the link before the bind meant the first
        // call failed with the link latched, and the SECOND call skipped the
        // entire link/bind block and dispatched the turn into a session this
        // row does not own. Both calls must fail identically, and neither may
        // enqueue a prompt.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/conflict").await;

        let holder = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("owns the session".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, holder.id, "S_SHARED", &[])
            .await
            .unwrap();
        let target = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::Codex,
            Some("the row the user is looking at".into()),
            None,
        )
        .await
        .unwrap();

        let mgr = ConnectionManager::new();
        let conn_id = "conn-conflict";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/conflict")),
        )
        .await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("S_SHARED".into());

        for attempt in 1..=2 {
            let err = mgr
                .send_prompt_linked(
                    &db,
                    conn_id,
                    vec![PromptInputBlock::Text {
                        text: "should never reach the agent".into(),
                    }],
                    Some(folder_id),
                    Some(target.id),
                    None,
                )
                .await
                .expect_err("a session owned by another row must be refused");
            assert!(
                err.to_string().contains("already bound"),
                "attempt {attempt} must name the conflict, got {err}"
            );
            assert!(
                mgr.get_state(conn_id)
                    .await
                    .unwrap()
                    .read()
                    .await
                    .conversation_id
                    .is_none(),
                "attempt {attempt} must leave the connection UNLINKED, or the next \
                 prompt takes the already_linked fast path and skips the bind"
            );
            assert!(
                drain_prompt_user_messages(&mut cmd_rx).is_empty(),
                "attempt {attempt} must not enqueue a prompt"
            );
        }

        // Neither row moved, and no split row was manufactured.
        assert_eq!(
            conversation_service::get_by_id(&db.conn, target.id)
                .await
                .expect("target")
                .external_id,
            None
        );
        assert_eq!(
            conversation_service::get_by_id(&db.conn, holder.id)
                .await
                .expect("holder")
                .external_id
                .as_deref(),
            Some("S_SHARED")
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_drops_the_row_it_minted_when_the_bind_is_refused() {
        // Branch B mints the row before the bind can be attempted. Since the
        // announce now happens AFTER the bind, a refused one leaves a row no
        // client was ever told about — invisible until the sidebar's next full
        // refetch surfaces it as an empty untitled conversation. Every retry
        // would add another.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/conflict-b").await;

        let holder =
            conversation_service::create(&db.conn, folder_id, AgentType::Codex, None, None)
                .await
                .unwrap();
        conversation_service::bind_external_id(&db.conn, holder.id, "S_SHARED", &[])
            .await
            .unwrap();

        let mgr = ConnectionManager::new();
        let conn_id = "conn-conflict-b";
        let _cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/conflict-b")),
        )
        .await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("S_SHARED".into());

        for _ in 0..2 {
            mgr.send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text { text: "hi".into() }],
                Some(folder_id),
                // No conversation_id — Branch B.
                None,
                None,
            )
            .await
            .expect_err("must be refused");
        }

        let listed = crate::commands::conversations::list_all_conversations_core(
            &db.conn,
            &EventEmitter::Noop,
            &crate::chat_channel::manager::ChatChannelManager::new(),
            crate::commands::conversations::ListAllConversationsOptions::default(),
        )
        .await
        .expect("list");
        assert_eq!(
            listed.len(),
            1,
            "only the pre-existing holder may remain, got {listed:?}"
        );
        assert_eq!(listed[0].id, holder.id);
    }

    #[tokio::test]
    async fn send_prompt_linked_rejects_second_prompt_while_turn_in_flight() {
        // Two clients co-controlling one connection can send near-
        // simultaneously. The first accepted prompt marks the turn in flight;
        // the second must be REJECTED with TurnInProgress (not enqueued behind
        // the active turn and silently dropped by the loop) so the frontend can
        // re-queue it. Only one Prompt reaches the connection loop.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-gate").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-gate";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-gate")),
        )
        .await;

        let first = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "first".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(first.is_ok(), "first prompt accepted");

        let second = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "second".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(
            matches!(second, Err(AcpError::TurnInProgress)),
            "second concurrent prompt must be rejected with TurnInProgress, got {second:?}"
        );

        let prompts = drain_prompt_user_messages(&mut cmd_rx);
        assert_eq!(
            prompts.len(),
            1,
            "only the first prompt reaches the loop; the second is rejected, not queued"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_rejects_empty_prompt_without_wedging_gate() {
        // An empty prompt is rejected BEFORE any side effects: it must NOT
        // create/link a conversation row, must NOT set the concurrency gate
        // (which — with no TurnComplete to clear it — would 409 every future
        // send), and the connection must stay usable for a real prompt.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-empty").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-empty";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-empty")),
        )
        .await;

        let rows_before = count_conversation_rows(&db).await;
        let empty = mgr
            .send_prompt_linked(&db, conn_id, vec![], Some(folder_id), None, None)
            .await;
        assert!(empty.is_err(), "an empty prompt must be rejected");
        assert_eq!(
            count_conversation_rows(&db).await,
            rows_before,
            "a rejected empty prompt must NOT create/link a conversation row"
        );
        assert!(
            !mgr.get_state(conn_id)
                .await
                .unwrap()
                .read()
                .await
                .turn_in_flight,
            "a rejected empty prompt must NOT set the concurrency gate"
        );

        // The connection is not wedged: a real prompt afterwards is accepted.
        let ok = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text { text: "hi".into() }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(
            ok.is_ok(),
            "a real prompt after an empty one must still be accepted"
        );
        assert_eq!(
            drain_prompt_user_messages(&mut cmd_rx).len(),
            1,
            "exactly the one real prompt reached the loop"
        );
    }

    #[tokio::test]
    async fn send_prompt_returns_turn_in_progress_when_busy() {
        // The non-linked `send_prompt` path (used by the chat channel) must
        // surface `TurnInProgress` — NOT a connection-loss error — when a turn
        // is already in flight, so the chat channel treats it as a transient
        // busy rejection instead of tearing down the session.
        let mgr = ConnectionManager::new();
        let conn_id = "conn-busy";
        let _rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .turn_in_flight = true;

        let res = mgr
            .send_prompt(conn_id, vec![PromptInputBlock::Text { text: "hi".into() }])
            .await;
        assert!(
            matches!(res, Err(AcpError::TurnInProgress)),
            "send_prompt must return TurnInProgress when a turn is in flight, got {res:?}"
        );
    }

    #[tokio::test]
    async fn unlinked_prompt_goes_out_without_a_conversation() {
        // A Quick Ask private question: the prompt reaches the agent, and the
        // connection stays unlinked (no conversation row is ever created).
        let mgr = ConnectionManager::new();
        let conn_id = "conn-private";
        let mut rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        mgr.send_prompt_unlinked(
            conn_id,
            vec![PromptInputBlock::Text {
                text: "quick question".into(),
            }],
        )
        .await
        .expect("unlinked prompt is accepted");
        assert!(matches!(
            rx.try_recv(),
            Ok(crate::acp::connection::ConnectionCommand::Prompt { .. })
        ));
        let state = mgr.get_state(conn_id).await.unwrap();
        assert!(state.read().await.conversation_id.is_none());
    }

    #[tokio::test]
    async fn unlinked_prompt_is_refused_on_a_linked_connection() {
        // Never a way to slip an unrecorded prompt into a saved conversation.
        let mgr = ConnectionManager::new();
        let conn_id = "conn-linked";
        let mut rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .conversation_id = Some(42);
        let res = mgr
            .send_prompt_unlinked(conn_id, vec![PromptInputBlock::Text { text: "hi".into() }])
            .await;
        assert!(res.is_err(), "linked connection must refuse, got {res:?}");
        assert!(rx.try_recv().is_err(), "nothing was sent to the agent");
    }

    #[tokio::test]
    async fn unlinked_prompt_rehydrates_uploaded_images() {
        // A private Quick Ask question from a web / remote window: its image
        // was uploaded and arrives as an empty-payload marker. The agent must
        // get the bytes, as on the linked path.
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let uploads = tempfile::tempdir().unwrap();
        let bucket = uploads
            .path()
            .join("quick-ask-0123456789abcdef0123456789abcdef");
        std::fs::create_dir_all(&bucket).unwrap();
        let image = bucket.join("square.png");
        std::fs::write(&image, b"png-bytes").unwrap();

        let mgr = ConnectionManager::new();
        let conn_id = "conn-private-image";
        let mut rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        mgr.send_prompt_unlinked_from(
            conn_id,
            vec![
                PromptInputBlock::Text {
                    text: "what color is this square?".into(),
                },
                PromptInputBlock::Image {
                    data: String::new(),
                    mime_type: "image/png".into(),
                    uri: Some(format!("file://{}", image.display())),
                },
            ],
            uploads.path(),
        )
        .await
        .expect("unlinked prompt with an uploaded image is accepted");

        match rx.try_recv() {
            Ok(crate::acp::connection::ConnectionCommand::Prompt { blocks, .. }) => {
                match &blocks[1] {
                    PromptInputBlock::Image { data, .. } => {
                        assert_eq!(data, &STANDARD.encode(b"png-bytes"));
                    }
                    other => panic!("unexpected block: {other:?}"),
                }
            }
            _ => panic!("the prompt did not reach the agent"),
        }
    }

    #[tokio::test]
    async fn unlinked_prompt_is_refused_while_a_turn_runs() {
        let mgr = ConnectionManager::new();
        let conn_id = "conn-private-busy";
        let mut rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .turn_in_flight = true;
        let res = mgr
            .send_prompt_unlinked(conn_id, vec![PromptInputBlock::Text { text: "hi".into() }])
            .await;
        assert!(matches!(res, Err(AcpError::TurnInProgress)), "got {res:?}");
        assert!(rx.try_recv().is_err(), "nothing was sent to the agent");
    }

    #[tokio::test]
    async fn fork_session_rejects_when_turn_in_flight() {
        // A fork re-points the live session; it must not run while a turn is in
        // flight (a racing send would route to the wrong session, and the Fork
        // command would be dropped by the in-turn loop). It rejects with
        // TurnInProgress so the caller re-queues, WITHOUT enqueuing a Fork.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-fork-busy";
        let mut cmd_rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            let mut s = state.write().await;
            s.conversation_id = Some(7); // fork requires a linked row
            s.turn_in_flight = true; // a turn is already running
        }

        let res = mgr
            .fork_session(&db, conn_id, None, None, None, ForkMode::Branch)
            .await;
        assert!(
            matches!(res, Err(AcpError::TurnInProgress)),
            "fork must reject with TurnInProgress while a turn is in flight, got {res:?}"
        );
        assert!(
            cmd_rx.try_recv().is_err(),
            "a rejected fork must NOT enqueue a Fork command"
        );
    }

    #[tokio::test]
    async fn fork_session_failure_leaves_gate_clear_and_lock_free() {
        // A fork holds `prompt_lock` for its whole critical section and never
        // SETS `turn_in_flight`, so even when the fork FAILS (here: a dead
        // command receiver makes the `Fork` send error) the connection isn't
        // wedged — the gate stays clear and the prompt lock is released on the
        // error path. (A fork emits no TurnComplete, so a gate it had set would
        // have had nothing to clear it.)
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-fork-fail";
        // insert_fake_connection drops the cmd receiver → the Fork send fails.
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .conversation_id = Some(9);

        let res = mgr
            .fork_session(&db, conn_id, None, None, None, ForkMode::Branch)
            .await;
        assert!(res.is_err(), "fork with a dead receiver must fail");
        assert!(
            !mgr.get_state(conn_id)
                .await
                .unwrap()
                .read()
                .await
                .turn_in_flight,
            "a failed fork must leave the gate clear"
        );
        let lock = mgr.clone_prompt_lock(conn_id).await.unwrap();
        assert!(
            lock.try_lock().is_ok(),
            "a failed fork must release prompt_lock so the connection stays usable"
        );
    }

    #[tokio::test]
    async fn fork_persists_despite_caller_cancellation() {
        // Cancellation-shield regression. Once `fork_session` enqueues the `Fork`
        // command, the connection loop re-points the live session to S2 and emits
        // `SessionStarted{S2}` REGARDLESS of caller liveness (it ignores a dead
        // reply channel). So the DB persistence that records the two-row layout
        // must NOT be tied to the caller's future — a dropped caller (HTTP client
        // disconnect) must not strand the live session on S2 with the pre-fork S1
        // history orphaned. We drop the caller mid-fork (reply withheld), then
        // release the reply and assert the detached task STILL persists the
        // current row (→ S2, `[Fork]` title) and the sibling (→ S1).
        use crate::acp::connection::ConnectionCommand;
        use crate::db::test_helpers;
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-shield").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();

        // Connection with a GATED fake fork reply: withheld until `go_tx` fires,
        // so we can drop the caller before the reply (and thus the persistence).
        let (tx, mut rx) = mpsc::channel::<ConnectionCommand>(4);
        let mut state = SessionState::new(
            "c-shield".to_string(),
            AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = Some(pre.id);
        state.status = ConnectionStatus::Connected;
        // A synthetic connection stands for one whose session is open.
        state.attach_phase = AttachPhase::Ready;
        let conn = AgentConnection {
            id: "c-shield".to_string(),
            agent_type: AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
            attach_lifeline: crate::acp::connection::AttachLifeline::detached(),
        };
        let mgr = ConnectionManager::new();
        mgr.connections
            .lock()
            .await
            .insert("c-shield".to_string(), conn);

        let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
        let fake_loop = tokio::spawn(async move {
            if let Some(ConnectionCommand::Fork { reply, .. }) = rx.recv().await {
                go_rx.await.ok(); // withhold the reply until the test releases it
                let _ = reply.send(Ok(crate::acp::types::ForkProtocolResult {
                    forked_session_id: "session-S2".into(),
                    original_session_id: "session-S1".into(),
                    inherited_selection: Default::default(),
                }));
            }
            rx // keep the receiver alive
        });

        // Drive fork under a short timeout: it spawns the shielded task (which
        // enqueues `Fork` and blocks on the withheld reply), then the timeout
        // DROPS this caller future. The detached persistence task must survive.
        let timed = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            mgr.fork_session(&db, "c-shield", None, None, None, ForkMode::Branch),
        )
        .await;
        assert!(
            timed.is_err(),
            "caller must be dropped before the withheld reply is delivered"
        );

        // Nothing persisted yet (reply still withheld) — the row is untouched.
        let mid = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(
            mid.external_id.as_deref(),
            Some("session-S1"),
            "fork must not persist before the protocol reply"
        );

        // Release the reply: the DETACHED task completes the persistence even
        // though the caller is long gone.
        go_tx.send(()).ok();
        let _ = fake_loop.await;

        // Poll (bounded) until the two-row layout appears.
        let mut persisted = false;
        for _ in 0..200 {
            let current = conversation_service::get_by_id(&db.conn, pre.id)
                .await
                .unwrap();
            let rows = conversation::Entity::find().all(&db.conn).await.unwrap();
            let has_sibling = rows
                .iter()
                .any(|r| r.id != pre.id && r.external_id.as_deref() == Some("session-S1"));
            if current.external_id.as_deref() == Some("session-S2")
                && current.title.as_deref() == Some("[Fork] Topic")
                && has_sibling
            {
                persisted = true;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(
            persisted,
            "fork persistence must complete despite caller cancellation"
        );
    }

    #[tokio::test]
    async fn send_prompt_inner_does_not_set_gate_while_blocked_on_capacity() {
        // Cancellation-safety: the gate is set only AFTER reserving channel
        // capacity, with no await between the set and the send. If the future is
        // dropped while awaiting capacity (channel full), `turn_in_flight` must
        // remain false — otherwise a cancelled send would wedge the connection.
        let mgr = ConnectionManager::new();
        let conn_id = "conn-cancel";
        let _rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        // Fill the command channel to capacity (4, per insert_live_connection)
        // by sending DIRECTLY on the cloned sender — bypassing the gate — so the
        // next reserve() blocks.
        let tx = mgr
            .connections
            .lock()
            .await
            .get(conn_id)
            .unwrap()
            .cmd_tx
            .clone();
        for _ in 0..4 {
            tx.send(crate::acp::connection::ConnectionCommand::Prompt {
                blocks: vec![PromptInputBlock::Text {
                    text: "filler".into(),
                }],
                user_message: None,
                talk: PromptTalk::default(),
                internal_suffix: Vec::new(),
                reply_token: None,
                receipt: None,
            })
            .await
            .unwrap();
        }

        // send_prompt_inner now blocks on reserve(); drop it via a short timeout.
        let fut = mgr.send_prompt_inner(
            conn_id,
            vec![PromptInputBlock::Text {
                text: "blocked".into(),
            }],
            None,
            PromptTalk::default(),
            Vec::new(),
            None,
            None,
            None,
        );
        let res = tokio::time::timeout(std::time::Duration::from_millis(50), fut).await;
        assert!(
            res.is_err(),
            "send_prompt_inner should still be blocked on channel capacity"
        );
        assert!(
            !mgr.get_state(conn_id)
                .await
                .unwrap()
                .read()
                .await
                .turn_in_flight,
            "the gate must NOT be set while blocked on channel capacity (cancellation-safe)"
        );
    }

    /// A session cut for an edited message takes that message and nothing
    /// else (`RewindHold`): another prompt is busy, the edited one is admitted
    /// and releases the hold.
    #[tokio::test]
    async fn a_rewind_hold_admits_only_the_edited_message() {
        let mgr = ConnectionManager::new();
        let conn_id = "conn-hold";
        let _rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        let state = mgr.get_state(conn_id).await.unwrap();
        state.write().await.rewind_hold = Some(crate::acp::rewind::RewindHold::new(
            "optimistic-edit".into(),
        ));
        let prompt = |id: Option<&str>| {
            (
                vec![PromptInputBlock::Text { text: "x".into() }],
                id.map(|id| (id.to_string(), Vec::new())),
            )
        };

        let (blocks, user) = prompt(Some("optimistic-other"));
        let other = mgr
            .send_prompt_inner(
                conn_id,
                blocks,
                user,
                PromptTalk::default(),
                Vec::new(),
                None,
                None,
                None,
            )
            .await;
        assert!(matches!(other, Err(AcpError::TurnInProgress)));
        let (blocks, user) = prompt(None);
        let anonymous = mgr
            .send_prompt_inner(
                conn_id,
                blocks,
                user,
                PromptTalk::default(),
                Vec::new(),
                None,
                None,
                None,
            )
            .await;
        assert!(matches!(anonymous, Err(AcpError::TurnInProgress)));
        assert!(!state.read().await.turn_in_flight);

        let (blocks, user) = prompt(Some("optimistic-edit"));
        mgr.send_prompt_inner(
            conn_id,
            blocks,
            user,
            PromptTalk::default(),
            Vec::new(),
            None,
            None,
            None,
        )
        .await
        .expect("the edited message is admitted");
        let s = state.read().await;
        assert!(s.turn_in_flight);
        assert!(s.rewind_hold.is_none());
    }

    /// An edited message whose rewind cannot even be asked for (here: the
    /// agent does not offer it) fails before any side effect — no turn, no
    /// hold, no prompt on the wire.
    #[tokio::test]
    async fn an_edited_message_the_agent_cannot_rewind_sends_nothing() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/rw-none").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-rw-none";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/rw-none")),
        )
        .await;

        let err = mgr
            .send_prompt_linked_rewinding(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "edited".into(),
                }],
                Some(folder_id),
                None,
                Some("optimistic-edit".to_string()),
                crate::acp::rewind::RewindTarget {
                    agent_message_id: "u2".into(),
                    text: "original".into(),
                },
            )
            .await
            .expect_err("no rewind, no send");
        assert!(!matches!(err, AcpError::RewindRefused(_)));
        let state = mgr.get_state(conn_id).await.unwrap();
        let s = state.read().await;
        assert!(!s.turn_in_flight);
        assert!(s.rewind_hold.is_none());
        drop(s);
        assert!(drain_prompt_user_messages(&mut cmd_rx).is_empty());
    }

    #[tokio::test]
    async fn send_prompt_linked_uses_client_message_id_for_user_message() {
        // The UI threads its optimistic turn id as `client_message_id`; the
        // broadcast UserMessage must carry it verbatim so the sender dedups its
        // own echo by exact id (not a heuristic).
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-cmid").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-cmid";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-cmid")),
        )
        .await;

        mgr.send_prompt_linked_with_message_id(
            &db,
            conn_id,
            vec![PromptInputBlock::Text { text: "hi".into() }],
            Some(folder_id),
            None,
            None,
            Some("optimistic-abc".to_string()),
        )
        .await
        .expect("send");

        let prompts = drain_prompt_user_messages(&mut cmd_rx);
        assert_eq!(
            prompts
                .first()
                .and_then(|um| um.as_ref())
                .map(|(id, _)| id.as_str()),
            Some("optimistic-abc"),
            "Prompt's user_message must carry the client-supplied message_id verbatim"
        );
    }

    /// Bind a test connection to a conversation row, as a resumed session is.
    async fn link_to_conversation(mgr: &ConnectionManager, conn_id: &str, conversation_id: i32) {
        let state = mgr.get_state(conn_id).await.unwrap();
        state.write().await.conversation_id = Some(conversation_id);
    }

    async fn seeded_conversation(db: &AppDatabase, dir: &str) -> i32 {
        use crate::db::test_helpers;
        let folder_id = test_helpers::seed_folder(db, dir).await;
        test_helpers::seed_conversation(db, folder_id, AgentType::Codex).await
    }

    fn text_blocks(text: &str) -> Vec<PromptInputBlock> {
        vec![PromptInputBlock::Text { text: text.into() }]
    }

    #[tokio::test]
    async fn client_prompt_resent_with_the_same_id_reaches_the_agent_once() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let cid = seeded_conversation(&db, "/tmp/cp-once").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-cp-once";
        let mut cmd_rx = insert_live_connection(&mgr, conn_id, AgentType::Codex, None).await;
        link_to_conversation(&mgr, conn_id, cid).await;

        let first = mgr
            .send_client_prompt(
                &db,
                conn_id,
                text_blocks("hi"),
                None,
                None,
                Some("optimistic-1".into()),
            )
            .await
            .expect("first send");
        assert!(!first.duplicate);
        // The answer was lost and the client sends the same message again
        // while its turn still runs: recognised, not bounced as busy.
        let retry = mgr
            .send_client_prompt(
                &db,
                conn_id,
                text_blocks("hi"),
                None,
                Some(cid),
                Some("optimistic-1".into()),
            )
            .await
            .expect("the retry is answered");
        assert!(retry.duplicate);
        assert_eq!(
            drain_prompt_user_messages(&mut cmd_rx).len(),
            1,
            "the agent got it once"
        );

        // Another message is not a duplicate: it meets the busy gate.
        let other = mgr
            .send_client_prompt(
                &db,
                conn_id,
                text_blocks("next"),
                None,
                None,
                Some("optimistic-2".into()),
            )
            .await;
        assert!(matches!(other, Err(AcpError::TurnInProgress)));
    }

    #[tokio::test]
    async fn client_prompt_receipt_outlives_a_restart() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let cid = seeded_conversation(&db, "/tmp/cp-restart").await;
        let before = ConnectionManager::new();
        let _rx = insert_live_connection(&before, "conn-a", AgentType::Codex, None).await;
        link_to_conversation(&before, "conn-a", cid).await;
        before
            .send_client_prompt(
                &db,
                "conn-a",
                text_blocks("hi"),
                None,
                None,
                Some("optimistic-r".into()),
            )
            .await
            .expect("send");

        // The server restarted before the client heard back; the client
        // reconnects (a new connection) and sends the message again.
        let after = ConnectionManager::new();
        let mut rx = insert_live_connection(&after, "conn-b", AgentType::Codex, None).await;
        link_to_conversation(&after, "conn-b", cid).await;
        // Sent first on the connection the old process had: reported gone,
        // so the client opens a fresh one, not answered as a duplicate.
        let stale = after
            .send_client_prompt(
                &db,
                "conn-a",
                text_blocks("hi"),
                None,
                Some(cid),
                Some("optimistic-r".into()),
            )
            .await;
        assert!(matches!(stale, Err(AcpError::ConnectionNotFound(_))));
        let retry = after
            .send_client_prompt(
                &db,
                "conn-b",
                text_blocks("hi"),
                None,
                None,
                Some("optimistic-r".into()),
            )
            .await
            .expect("retry");
        assert!(retry.duplicate);
        assert!(drain_prompt_user_messages(&mut rx).is_empty());
    }

    #[tokio::test]
    async fn client_prompt_that_failed_leaves_no_receipt() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let cid = seeded_conversation(&db, "/tmp/cp-fail").await;
        let mgr = ConnectionManager::new();
        // The agent's command channel is gone: the send fails.
        insert_fake_connection(
            &mgr,
            "conn-dead",
            AgentType::Codex,
            None,
            EventEmitter::Noop,
        )
        .await;
        link_to_conversation(&mgr, "conn-dead", cid).await;
        assert!(mgr
            .send_client_prompt(
                &db,
                "conn-dead",
                text_blocks("hi"),
                None,
                None,
                Some("optimistic-f".into())
            )
            .await
            .is_err());
        assert!(
            !mgr.message_receipts
                .contains(&db, cid, "optimistic-f")
                .await
        );

        // The retry on a working connection is sent.
        let mut rx = insert_live_connection(&mgr, "conn-ok", AgentType::Codex, None).await;
        link_to_conversation(&mgr, "conn-ok", cid).await;
        let retry = mgr
            .send_client_prompt(
                &db,
                "conn-ok",
                text_blocks("hi"),
                None,
                None,
                Some("optimistic-f".into()),
            )
            .await
            .expect("retry");
        assert!(!retry.duplicate);
        assert_eq!(drain_prompt_user_messages(&mut rx).len(), 1);
    }

    #[tokio::test]
    async fn client_prompts_racing_with_the_same_id_send_once() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let cid = seeded_conversation(&db, "/tmp/cp-race").await;
        let mgr = ConnectionManager::new();
        let mut rx = insert_live_connection(&mgr, "conn-race", AgentType::Codex, None).await;
        link_to_conversation(&mgr, "conn-race", cid).await;
        let (a, b) = tokio::join!(
            mgr.send_client_prompt(
                &db,
                "conn-race",
                text_blocks("hi"),
                None,
                None,
                Some("optimistic-x".into())
            ),
            mgr.send_client_prompt(
                &db,
                "conn-race",
                text_blocks("hi"),
                None,
                None,
                Some("optimistic-x".into())
            ),
        );
        let (a, b) = (a.expect("a"), b.expect("b"));
        assert!(
            a.duplicate != b.duplicate,
            "exactly one of the two was sent"
        );
        assert_eq!(drain_prompt_user_messages(&mut rx).len(), 1);
    }

    #[tokio::test]
    async fn client_feedback_retry_returns_the_recorded_note() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let cid = seeded_conversation(&db, "/tmp/cf-retry").await;
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        link_to_conversation(&mgr, "c1", cid).await;

        let first = mgr
            .submit_client_feedback(
                &db,
                "c1",
                "use the cache".into(),
                None,
                Some("optimistic-n".into()),
            )
            .await
            .expect("insert");
        assert_eq!(first.id, "optimistic-n", "the client's id names the note");
        let retry = mgr
            .submit_client_feedback(
                &db,
                "c1",
                "use the cache".into(),
                None,
                Some("optimistic-n".into()),
            )
            .await
            .expect("retry");
        assert_eq!(retry, first);
        let state = mgr.get_state("c1").await.unwrap();
        assert_eq!(state.read().await.feedback.len(), 1, "recorded once");

        // The same message sent as a prompt afterwards (the client's fallback
        // when it thought the insert failed) is a duplicate, not a new turn.
        let as_prompt = mgr
            .send_client_prompt(
                &db,
                "c1",
                text_blocks("use the cache"),
                None,
                None,
                Some("optimistic-n".into()),
            )
            .await
            .expect("prompt");
        assert!(as_prompt.duplicate);
    }

    #[tokio::test]
    async fn client_feedback_after_its_turn_ended_is_not_rerouted_as_a_prompt() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let cid = seeded_conversation(&db, "/tmp/cf-ended").await;
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        link_to_conversation(&mgr, "c1", cid).await;
        mgr.submit_client_feedback(&db, "c1", "note".into(), None, Some("optimistic-e".into()))
            .await
            .expect("insert");

        // The turn ends and the next one clears the notes; then the retry of
        // the insert arrives (after a restart, on a new connection).
        let after = ConnectionManager::new();
        after
            .insert_test_connection("c2", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        set_feedback_tool_available(&after, "c2").await;
        link_to_conversation(&after, "c2", cid).await;
        let retry = after
            .submit_client_feedback(&db, "c2", "note".into(), None, Some("optimistic-e".into()))
            .await
            .expect("answered as delivered, not NoActiveTurn");
        assert_eq!(retry.id, "optimistic-e");
        assert_eq!(retry.status, FeedbackStatus::Delivered);

        // Without an id nothing changes: no turn, so the usual rejection.
        let plain = after
            .submit_client_feedback(&db, "c2", "note".into(), None, None)
            .await;
        assert!(matches!(plain, Err(AcpError::NoActiveTurn)));
    }

    #[tokio::test]
    async fn send_prompt_linked_failed_reserve_leaves_gate_clear() {
        // A failed enqueue (dropped cmd receiver) fails at the channel
        // `reserve()` step — which is BEFORE the turn-in-flight gate is set — so
        // the gate is never set, not "rolled back". The connection must stay
        // usable (turn_in_flight false), and the row rolls back to Cancelled.
        // pending_user_message stays None (the loop, which never ran, owns it).
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-fail").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-fail";
        // insert_fake_connection drops the cmd receiver → send_prompt_inner fails.
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/um-fail")),
            EventEmitter::Noop,
        )
        .await;

        let result = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "never enqueued".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(result.is_err(), "a dropped receiver must fail the enqueue");

        let state = mgr.get_state(conn_id).await.unwrap();
        let snap = state.read().await;
        assert!(
            !snap.turn_in_flight,
            "a failed enqueue must roll back turn_in_flight so the connection isn't wedged"
        );
        let pending = snap.pending_user_message.clone();
        assert!(
            pending.is_none(),
            "a failed enqueue must not strand pending_user_message"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_skips_user_message_for_delegation_child() {
        // Delegation children surface their kickoff prompt via a separate path;
        // send_prompt_linked must NOT broadcast a user_message (or capture
        // pending) for them, so the sub-agent viewer doesn't double-render.
        use crate::acp::delegation::spawner::DelegationLink;
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/um-deleg").await;
        let parent =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .expect("parent");
        let mgr = ConnectionManager::new();
        let conn_id = "conn-um-deleg";
        let mut cmd_rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::Codex,
            Some(PathBuf::from("/tmp/um-deleg")),
        )
        .await;

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "child kickoff".into(),
            }],
            Some(folder_id),
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "tu-1".into(),
                delegation_call_id: "call-1".into(),
                assistant: None,
            }),
        )
        .await
        .expect("delegation kickoff enqueues");

        let prompts = drain_prompt_user_messages(&mut cmd_rx);
        assert_eq!(prompts.len(), 1, "the kickoff prompt is enqueued");
        assert!(
            prompts[0].is_none(),
            "delegation child Prompt must carry NO user_message (kickoff is surfaced separately)"
        );
        let pending = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .pending_user_message
            .clone();
        assert!(
            pending.is_none(),
            "delegation child must not capture pending_user_message"
        );
    }

    #[test]
    fn user_prompt_text_preview_joins_and_trims_text_blocks() {
        let blocks = vec![
            PromptInputBlock::Text {
                text: "  hello  ".into(),
            },
            PromptInputBlock::Text {
                text: "world".into(),
            },
        ];
        assert_eq!(
            user_prompt_text_preview(&blocks).as_deref(),
            Some("hello world")
        );
    }

    #[test]
    fn user_prompt_text_preview_is_none_for_empty_or_textless() {
        assert!(user_prompt_text_preview(&[]).is_none());
        assert!(
            user_prompt_text_preview(&[PromptInputBlock::Text { text: "   ".into() }]).is_none()
        );
        let img = vec![PromptInputBlock::Image {
            data: "x".into(),
            mime_type: "image/png".into(),
            uri: None,
        }];
        assert!(user_prompt_text_preview(&img).is_none());
    }

    #[test]
    fn user_prompt_text_preview_truncates_long_input() {
        let long = "a".repeat(USER_PROMPT_PREVIEW_MAX_CHARS + 50);
        let preview = user_prompt_text_preview(&[PromptInputBlock::Text { text: long }]).unwrap();
        // truncate_str keeps MAX chars then appends a 3-char "..." marker.
        assert_eq!(preview.chars().count(), USER_PROMPT_PREVIEW_MAX_CHARS + 3);
        assert!(preview.ends_with("..."));
    }

    /// The chat-channel handle is installed once at bootstrap on the ONE
    /// manager Tauri/axum owns, but every consumer (the web AppState at
    /// `web/mod.rs`, the lifecycle worker) holds a `clone_ref` of it. The
    /// handle therefore has to live behind the shared `Arc<OnceLock>` — if a
    /// clone ever got a fresh lock, live title writes would stop renaming
    /// bound Telegram topics on exactly the paths that do the writing, with
    /// no error anywhere.
    #[test]
    fn installed_chat_channel_survives_clone_ref() {
        let mgr = ConnectionManager::new();
        assert!(mgr.chat_channel().is_none(), "unset before bootstrap");

        // Install on a clone: the handle must become visible on the original
        // too (bootstrap order across `clone_ref` boundaries is not fixed).
        let clone = mgr.clone_ref();
        clone.install_chat_channel(crate::chat_channel::manager::ChatChannelManager::new());

        assert!(mgr.chat_channel().is_some());
        assert!(mgr.clone_ref().chat_channel().is_some());
    }

    #[test]
    fn delegation_child_title_seed_uses_parser_title_from_first_prompt() {
        // The delegating prompt is a single text block (the task) — the seed must
        // equal what the parser's `title_from_user_text` produces from it, so a
        // later `refresh_auto_title` over the same first turn is a no-op.
        let task = "Review the auth module for race conditions";
        let blocks = vec![PromptInputBlock::Text { text: task.into() }];
        assert_eq!(
            delegation_child_title_seed(&blocks),
            Some(crate::parsers::title_from_user_text(task))
        );
    }

    #[test]
    fn delegation_child_title_seed_is_none_for_textless_prompt() {
        // Empty / whitespace / image-only prompts seed no title (stays NULL,
        // backfilled on first detail load as before).
        assert!(delegation_child_title_seed(&[]).is_none());
        assert!(
            delegation_child_title_seed(&[PromptInputBlock::Text { text: "  \n ".into() }])
                .is_none()
        );
        let img = vec![PromptInputBlock::Image {
            data: "x".into(),
            mime_type: "image/png".into(),
            uri: None,
        }];
        assert!(delegation_child_title_seed(&img).is_none());
    }

    /// A message that is one dropped-in file and no prose. The row would read
    /// "Untitled" forever otherwise — for an agent with no store parser, ACP
    /// has no title channel and the history parse honestly reports none. The
    /// value is a SEED: it reaches `seed_auto_title_if_empty` / a fresh row's
    /// `title`, never `refresh_auto_title`, so a name the agent publishes over
    /// `session_info_update` still wins.
    #[test]
    fn delegation_child_title_seed_names_an_attachment_only_prompt() {
        let blocks = vec![
            PromptInputBlock::ResourceLink {
                uri: "file:///tmp/report.pdf".into(),
                name: "report.pdf".into(),
                mime_type: None,
                description: None,
            },
            PromptInputBlock::Resource {
                uri: "clipboard://my%20notes.txt-9f2".into(),
                mime_type: Some("text/plain".into()),
                text: Some("body".into()),
                blob: None,
            },
        ];
        assert_eq!(
            delegation_child_title_seed(&blocks).as_deref(),
            Some("report.pdf, my notes.txt-9f2")
        );

        // Prose still wins outright, attachments and all — and matches what
        // `refresh_auto_title` will later compute, so the row doesn't churn.
        let mut with_prose = blocks.clone();
        with_prose.insert(
            0,
            PromptInputBlock::Text {
                text: "Review these".into(),
            },
        );
        assert_eq!(
            delegation_child_title_seed(&with_prose),
            Some(crate::parsers::title_from_user_text("Review these"))
        );
    }

    #[test]
    fn delegation_child_title_seed_caps_long_task_text() {
        // Mirrors the parser cap (100 chars) so an over-long task doesn't store a
        // runaway title; `title_from_user_text` keeps 100 then appends "...".
        let long = "x".repeat(250);
        let seed = delegation_child_title_seed(&[PromptInputBlock::Text { text: long }]).unwrap();
        assert_eq!(seed.chars().count(), 103);
        assert!(seed.ends_with("..."));
    }

    /// A successful UI send (delegation = None, text present) emits
    /// `UserPromptSent` carrying the message preview, after the link + status
    /// events.
    #[tokio::test]
    async fn send_prompt_linked_emits_user_prompt_sent_on_success() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/ups").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-ups-1";
        let _rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/ups")),
        )
        .await;
        let mut stream = subscribe_conn_stream(&mgr, conn_id).await;

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "hello world".into(),
            }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .expect("send should succeed with a live receiver");

        let mut found = None;
        for _ in 0..5 {
            let env = recv_first_acp_event(&mut stream).await;
            if let AcpEvent::UserPromptSent { text_preview } = env.payload {
                found = Some(text_preview);
                break;
            }
        }
        assert_eq!(found.as_deref(), Some("hello world"));
    }

    #[tokio::test]
    async fn send_prompt_linked_seeds_first_prompt_title_when_untitled() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/title-seed").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-title-seed";
        let _rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/title-seed")),
        )
        .await;

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Text {
                text: "hello world".into(),
            }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .expect("send");

        let cid = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .conversation_id
            .expect("row linked");
        let row = conversation_service::get_by_id(&db.conn, cid)
            .await
            .expect("get");
        assert_eq!(row.title.as_deref(), Some("hello world"));
        assert!(
            !row.title_locked,
            "first-prompt seed must stay unlocked so a later ACP title can replace it"
        );
    }

    /// A textless prompt (image-only) succeeds but emits NO `UserPromptSent` —
    /// the notification fires for text messages only.
    #[tokio::test]
    async fn send_prompt_linked_skips_user_prompt_sent_for_textless_prompt() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/ups2").await;
        let mgr = ConnectionManager::new();
        let conn_id = "conn-ups-2";
        let _rx = insert_live_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/ups2")),
        )
        .await;
        let mut stream = subscribe_conn_stream(&mgr, conn_id).await;

        mgr.send_prompt_linked(
            &db,
            conn_id,
            vec![PromptInputBlock::Image {
                data: "deadbeef".into(),
                mime_type: "image/png".into(),
                uri: None,
            }],
            Some(folder_id),
            None,
            None,
        )
        .await
        .expect("send should succeed with a live receiver");

        let mut saw_user_prompt = false;
        for _ in 0..4 {
            match tokio::time::timeout(std::time::Duration::from_millis(100), stream.recv()).await {
                Ok(Ok(env)) => {
                    if matches!(env.payload, AcpEvent::UserPromptSent { .. }) {
                        saw_user_prompt = true;
                    }
                }
                _ => break,
            }
        }
        assert!(
            !saw_user_prompt,
            "a textless (image-only) prompt must not emit UserPromptSent"
        );
    }

    #[tokio::test]
    async fn get_state_returns_arc_for_known_connection() {
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".to_string(), fake_connection("c1", None));
        }
        let state = mgr.get_state("c1").await.expect("state should be found");
        assert_eq!(state.read().await.connection_id, "c1");
    }

    #[tokio::test]
    async fn get_state_returns_none_for_unknown_connection() {
        let mgr = ConnectionManager::new();
        assert!(mgr.get_state("does-not-exist").await.is_none());
    }

    #[tokio::test]
    async fn find_connection_by_conversation_id_matches_when_bound() {
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".to_string(), fake_connection("c1", Some(42)));
            map.insert("c2".to_string(), fake_connection("c2", None));
        }
        let found = mgr
            .find_connection_by_conversation_id(42)
            .await
            .expect("should find c1");
        assert_eq!(found, "c1");
        assert!(mgr.find_connection_by_conversation_id(999).await.is_none());
    }

    #[tokio::test]
    async fn send_prompt_linked_creates_conversation_on_first_call_only() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test").await;

        let mgr = ConnectionManager::new();
        let conn_id = "c1";
        {
            let mut map = mgr.connections.lock().await;
            // Note: cmd_tx receiver is dropped, so send_prompt's mpsc.send will fail
            // with ProcessExited. That's fine — we only verify the linkage side
            // effect, not the actual prompt forwarding.
            map.insert(conn_id.into(), fake_connection(conn_id, None));
        }

        // First call: creates conversation row, sets state.conversation_id.
        // The mpsc send error after linking is expected and ignored here.
        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;
        let snap = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .to_snapshot();
        assert!(
            snap.conversation_id.is_some(),
            "conversation_id should be set"
        );
        assert_eq!(snap.folder_id, Some(folder_id));
        let first_id = snap.conversation_id.unwrap();

        // Second call: ignores folder_id, does NOT create another row.
        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;
        let snap2 = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .to_snapshot();
        assert_eq!(snap2.conversation_id, Some(first_id));
    }

    #[tokio::test]
    async fn send_prompt_linked_errors_when_no_folder_id() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c1";
        {
            let mut map = mgr.connections.lock().await;
            map.insert(conn_id.into(), fake_connection(conn_id, None));
        }
        let result = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), None, None, None)
            .await;
        assert!(
            result.is_err(),
            "should error when folder_id is not provided for a new conversation row"
        );
        let err_str = result.unwrap_err().to_string();
        assert!(
            err_str.contains("folder_id"),
            "error should mention missing folder_id, got: {err_str}"
        );
    }

    /// Count of `conversation` rows (ignoring soft-delete) — used by the
    /// caller-supplied conversation_id tests to assert no new row was created.
    async fn count_conversation_rows(db: &crate::db::AppDatabase) -> usize {
        use crate::db::entities::conversation;
        use sea_orm::EntityTrait;
        conversation::Entity::find()
            .all(&db.conn)
            .await
            .unwrap()
            .len()
    }

    #[tokio::test]
    async fn send_prompt_linked_uses_caller_conversation_id_when_provided() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/caller-id").await;
        // Pre-create a conversation row the caller will reference.
        let pre_existing =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-caller-id";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/caller-id")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        let mut rx = subscribe_conn_stream(&mgr, conn_id).await;

        // Count rows before
        let before = count_conversation_rows(&db).await;

        // Send with caller-supplied conversation_id + folder_id.
        let _ = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                one_text_block(),
                Some(folder_id),
                Some(pre_existing.id),
                None,
            )
            .await;

        // No new conversation row was created.
        let after = count_conversation_rows(&db).await;
        assert_eq!(after, before, "no new row should be created");

        // State now has the caller-supplied conversation_id.
        let state = mgr.get_state(conn_id).await.unwrap();
        assert_eq!(state.read().await.conversation_id, Some(pre_existing.id));

        // ConversationLinked event was emitted with the caller's id.
        let env = recv_first_acp_event(&mut rx).await;
        match env.payload {
            AcpEvent::ConversationLinked {
                conversation_id,
                folder_id: emitted_folder,
                ..
            } => {
                assert_eq!(conversation_id, pre_existing.id);
                assert_eq!(emitted_folder, folder_id);
            }
            other => panic!("expected ConversationLinked, got {other:?}"),
        }
    }

    /// Drain the global broadcaster and report whether a `conversation://changed`
    /// upsert for `id` carrying `external_id` was emitted.
    fn drain_has_upsert_with_external_id(
        rx: &mut broadcast::Receiver<WebEvent>,
        id: i32,
        external_id: &str,
    ) -> bool {
        while let Ok(evt) = rx.try_recv() {
            if evt.channel != crate::web::event_bridge::CONVERSATION_CHANGED_EVENT {
                continue;
            }
            let p = &*evt.payload;
            if p["kind"] == "upsert"
                && p["summary"]["id"] == id
                && p["summary"]["external_id"] == external_id
            {
                return true;
            }
        }
        false
    }

    #[tokio::test]
    async fn send_prompt_linked_session_started_before_link_broadcasts_external_id_branch_b() {
        // SessionStarted-before-link: external_id is already on the live state
        // but no conversation_id yet, so the lifecycle subscriber skipped its
        // broadcast. The synchronous external_id persist inside
        // send_prompt_linked (backend-create Branch B) must itself emit a
        // corrective `conversation://changed` upsert so other clients converge.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/sess-pre-b").await;
        let mgr = ConnectionManager::new();
        let (broadcaster, mut rx) = make_test_broadcaster();
        let conn_id = "conn-sess-pre-b";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/sess-pre-b")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            state.write().await.external_id = Some("ext-pre".to_string());
        }

        // cmd_tx receiver is dropped → the prompt send fails after linking, but
        // the link + external_id persist + broadcast already happened.
        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;

        let cid = mgr
            .get_state(conn_id)
            .await
            .unwrap()
            .read()
            .await
            .conversation_id
            .expect("conversation should be linked");
        let row = conversation_service::get_by_id(&db.conn, cid)
            .await
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("ext-pre"));
        assert!(
            drain_has_upsert_with_external_id(&mut rx, cid, "ext-pre"),
            "Branch B must broadcast a conversation://changed upsert carrying external_id"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_session_started_before_link_broadcasts_external_id_branch_a() {
        // Same precondition, caller-supplied conversation_id (adopt Branch A).
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/sess-pre-a").await;
        let pre =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let mgr = ConnectionManager::new();
        let (broadcaster, mut rx) = make_test_broadcaster();
        let conn_id = "conn-sess-pre-a";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/sess-pre-a")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            state.write().await.external_id = Some("ext-pre-a".to_string());
        }

        let _ = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                one_text_block(),
                Some(folder_id),
                Some(pre.id),
                None,
            )
            .await;

        let row = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("ext-pre-a"));
        assert!(
            drain_has_upsert_with_external_id(&mut rx, pre.id, "ext-pre-a"),
            "Branch A must broadcast a conversation://changed upsert carrying external_id"
        );
    }

    #[tokio::test]
    async fn send_prompt_linked_rejects_conversation_id_without_folder_id() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-bad-args";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/x")),
            EventEmitter::test_web_only(broadcaster),
        )
        .await;

        let err = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), None, Some(42), None)
            .await
            .expect_err("should reject conversation_id without folder_id");
        assert!(matches!(err, AcpError::Protocol(_)));
    }

    #[tokio::test]
    async fn send_prompt_linked_caller_id_is_noop_when_already_linked() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/already").await;
        let pre =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-already";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/already")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        // Pre-link the connection state.
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            state.write().await.conversation_id = Some(pre.id);
        }
        let mut rx = subscribe_conn_stream(&mgr, conn_id).await;

        let before = count_conversation_rows(&db).await;
        let _ = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                one_text_block(),
                Some(folder_id),
                Some(pre.id),
                None,
            )
            .await;
        let after = count_conversation_rows(&db).await;
        assert_eq!(after, before);

        // No ConversationLinked event was emitted (already linked). The
        // centralized status transition fires InProgress; then because the
        // dropped cmd_tx receiver makes `send_prompt_inner` return
        // ProcessExited, the rollback path fires Cancelled. Two events,
        // strictly ordered.
        let env_in_progress = recv_first_acp_event(&mut rx).await;
        match env_in_progress.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, pre.id);
                assert_eq!(status, ConversationStatus::InProgress);
            }
            other => {
                panic!("first event must be ConversationStatusChanged(InProgress), got {other:?}")
            }
        }
        let env_cancelled = recv_first_acp_event(&mut rx).await;
        match env_cancelled.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, pre.id);
                assert_eq!(status, ConversationStatus::Cancelled);
            }
            other => panic!(
                "second event must be ConversationStatusChanged(Cancelled) after send failure, got {other:?}"
            ),
        }
    }

    // ---------- Phase: status centralization ----------

    #[tokio::test]
    async fn send_prompt_linked_writes_in_progress_and_emits_event() {
        use crate::db::entities::conversation;
        use crate::db::test_helpers;
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/status").await;

        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-status-1";
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/status")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        let mut rx = subscribe_conn_stream(&mgr, conn_id).await;

        // First call: backend creates the conversation row and links it.
        // The cmd_tx receiver in `insert_fake_connection` has been dropped,
        // so `send_prompt_inner` returns ProcessExited — exercising the new
        // Cancelled-rollback path. We expect THREE events in order:
        //   1. ConversationLinked
        //   2. ConversationStatusChanged(InProgress)  [pre-send write]
        //   3. ConversationStatusChanged(Cancelled)   [rollback after send failure]
        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;

        let env1 = recv_first_acp_event(&mut rx).await;
        let conv_id = match env1.payload {
            AcpEvent::ConversationLinked {
                conversation_id,
                folder_id: emitted_folder,
                ..
            } => {
                assert_eq!(emitted_folder, folder_id);
                conversation_id
            }
            other => panic!("first event must be ConversationLinked, got {other:?}"),
        };
        let env2 = recv_first_acp_event(&mut rx).await;
        match env2.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(status, ConversationStatus::InProgress);
            }
            other => {
                panic!("second event must be ConversationStatusChanged(InProgress), got {other:?}")
            }
        }
        let env3 = recv_first_acp_event(&mut rx).await;
        match env3.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(status, ConversationStatus::Cancelled);
            }
            other => panic!(
                "third event must be ConversationStatusChanged(Cancelled) on send failure, got {other:?}"
            ),
        }
        // Ordering invariant: ConversationLinked < InProgress < Cancelled.
        assert!(
            env2.seq > env1.seq && env3.seq > env2.seq,
            "event seqs must be strictly monotonic: linked={} in_progress={} cancelled={}",
            env1.seq,
            env2.seq,
            env3.seq
        );

        // DB row settles at Cancelled (the rollback after send failure). The
        // intermediate InProgress write is observable only via the event,
        // not by the time the test reads the row.
        let row = conversation::Entity::find_by_id(conv_id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("conversation row exists");
        assert_eq!(row.status, ConversationStatus::Cancelled);

        // Second send: already-linked path also writes + emits InProgress
        // and then Cancelled (same send-failure rollback). Pre-flip the row
        // to PendingReview to observe the transition flip forward — mirrors
        // the "follow-up turn after a TurnComplete" scenario.
        conversation_service::update_status(&db.conn, conv_id, ConversationStatus::PendingReview)
            .await
            .unwrap();

        let _ = mgr
            .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
            .await;

        let env4 = recv_first_acp_event(&mut rx).await;
        match env4.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(status, ConversationStatus::InProgress);
            }
            other => panic!(
                "second send must re-emit ConversationStatusChanged(InProgress) first, got {other:?}"
            ),
        }
        let env5 = recv_first_acp_event(&mut rx).await;
        match env5.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(status, ConversationStatus::Cancelled);
            }
            other => {
                panic!("second send must rollback to Cancelled after send failure, got {other:?}")
            }
        }
        let row2 = conversation::Entity::find_by_id(conv_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row2.status, ConversationStatus::Cancelled);
    }

    // ---------- Phase: connection dedup ----------

    #[tokio::test]
    async fn find_connection_for_reuse_returns_none_when_session_id_is_none() {
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        // Insert a connection that *would* match if session_id were Some.
        let id = "c1";
        insert_fake_connection(
            &mgr,
            id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/reuse")),
            EventEmitter::test_web_only(broadcaster),
        )
        .await;
        {
            let state = mgr.get_state(id).await.unwrap();
            state.write().await.external_id = Some("ext-1".into());
        }
        let found = mgr
            .find_connection_for_reuse(
                AgentType::ClaudeCode,
                Some(&PathBuf::from("/tmp/reuse")),
                None,
            )
            .await;
        assert!(
            found.is_none(),
            "no session_id means we never dedup speculative connects"
        );
    }

    #[tokio::test]
    async fn spawn_agent_reuses_existing_connection_when_session_id_matches() {
        // Direct unit test for the lookup helper that spawn_agent calls
        // before its (process-spawning) block. We test the helper directly so
        // the test never tries to launch an agent process.
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let existing_id = "preexisting-conn";
        let working_dir = PathBuf::from("/tmp/reuse-match");
        insert_fake_connection(
            &mgr,
            existing_id,
            AgentType::ClaudeCode,
            Some(working_dir.clone()),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        {
            let state = mgr.get_state(existing_id).await.unwrap();
            let mut s = state.write().await;
            s.external_id = Some("ext-1".into());
            s.status = ConnectionStatus::Connected;
        }

        // Same session_id + same agent + same working_dir -> reuse.
        let found = mgr
            .find_connection_for_reuse(AgentType::ClaudeCode, Some(&working_dir), Some("ext-1"))
            .await;
        assert_eq!(found.as_deref(), Some(existing_id));

        // Different session_id -> no reuse.
        assert!(mgr
            .find_connection_for_reuse(AgentType::ClaudeCode, Some(&working_dir), Some("other-ext"))
            .await
            .is_none());

        // Different working_dir -> no reuse.
        assert!(mgr
            .find_connection_for_reuse(
                AgentType::ClaudeCode,
                Some(&PathBuf::from("/tmp/different")),
                Some("ext-1")
            )
            .await
            .is_none());

        // Different agent_type -> no reuse.
        assert!(mgr
            .find_connection_for_reuse(AgentType::Codex, Some(&working_dir), Some("ext-1"))
            .await
            .is_none());
    }

    #[tokio::test]
    async fn find_connection_for_reuse_skips_disconnected_or_errored() {
        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let working_dir = PathBuf::from("/tmp/torn-down");
        insert_fake_connection(
            &mgr,
            "torn",
            AgentType::ClaudeCode,
            Some(working_dir.clone()),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        {
            let state = mgr.get_state("torn").await.unwrap();
            let mut s = state.write().await;
            s.external_id = Some("ext-1".into());
            s.status = ConnectionStatus::Disconnected;
        }
        assert!(
            mgr.find_connection_for_reuse(
                AgentType::ClaudeCode,
                Some(&working_dir),
                Some("ext-1"),
            )
            .await
            .is_none(),
            "Disconnected connection must not be reused"
        );

        // Flip to Error — also excluded.
        {
            let state = mgr.get_state("torn").await.unwrap();
            state.write().await.status = ConnectionStatus::Error;
        }
        assert!(
            mgr.find_connection_for_reuse(
                AgentType::ClaudeCode,
                Some(&working_dir),
                Some("ext-1"),
            )
            .await
            .is_none(),
            "Errored connection must not be reused"
        );
    }

    /// Helper that backdates a connection's `last_activity_at` so the
    /// idle sweep sees it as having crossed its threshold.
    async fn backdate_last_activity(mgr: &ConnectionManager, conn_id: &str, secs_ago: i64) {
        let state = mgr.get_state(conn_id).await.expect("connection exists");
        let mut s = state.write().await;
        s.last_activity_at = chrono::Utc::now() - chrono::Duration::seconds(secs_ago);
    }

    #[tokio::test]
    async fn sweep_idle_disconnects_idle_connected_connections() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "stale",
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/stale")),
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "stale", 600).await;

        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1);
        assert!(
            mgr.connections.lock().await.get("stale").is_none(),
            "Idle connection must be removed after sweep"
        );
    }

    #[tokio::test]
    async fn sweep_idle_skips_recently_active_connection() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "fresh",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        // last_activity_at defaults to "now" inside SessionState::new — no
        // backdating, so it should NOT be swept.
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0);
        assert!(mgr.connections.lock().await.contains_key("fresh"));
    }

    fn warm_policy(slots: usize, secs: u64) -> crate::acp::idle_sweep::WarmPolicy {
        crate::acp::idle_sweep::WarmPolicy {
            slots,
            idle_timeout: Duration::from_secs(secs),
            client_warm_timeout: Duration::from_secs(
                crate::acp::idle_sweep::DEFAULT_CLIENT_WARM_TIMEOUT_SECS,
            ),
        }
    }

    /// A Claude Code connection reopening `session`, viewed `viewed_secs_ago`
    /// (never, for `None`) and idle for `idle_secs`.
    async fn insert_viewed_connection(
        mgr: &ConnectionManager,
        id: &str,
        viewed_secs_ago: Option<i64>,
        idle_secs: i64,
    ) {
        insert_fake_connection(mgr, id, AgentType::ClaudeCode, None, EventEmitter::Noop).await;
        let state = mgr.get_state(id).await.expect("inserted");
        let mut s = state.write().await;
        let now = chrono::Utc::now();
        s.requested_session_id = Some(format!("session-{id}"));
        s.external_id = Some(format!("session-{id}"));
        s.last_viewed_at = viewed_secs_ago.map(|secs| now - chrono::Duration::seconds(secs));
        s.last_activity_at = now - chrono::Duration::seconds(idle_secs);
    }

    async fn live_ids(mgr: &ConnectionManager) -> Vec<String> {
        let mut ids: Vec<String> = mgr.connections.lock().await.keys().cloned().collect();
        ids.sort();
        ids
    }

    #[tokio::test]
    async fn sweep_gives_the_most_recently_viewed_connections_the_warm_allowance() {
        let mgr = ConnectionManager::new();
        // All idle for 10 minutes: past the 5-minute base, inside the
        // 20-minute warm allowance.
        insert_viewed_connection(&mgr, "viewed-1m", Some(60), 600).await;
        insert_viewed_connection(&mgr, "viewed-2m", Some(120), 600).await;
        insert_viewed_connection(&mgr, "viewed-9m", Some(540), 600).await;
        insert_viewed_connection(&mgr, "never-viewed", None, 600).await;

        let n = mgr
            .sweep_idle_with(Duration::from_secs(300), warm_policy(2, 1200))
            .await;
        assert_eq!(n, 2);
        assert_eq!(live_ids(&mgr).await, vec!["viewed-1m", "viewed-2m"]);

        // The warm allowance is an allowance, not immortality.
        backdate_last_activity(&mgr, "viewed-2m", 1300).await;
        let n = mgr
            .sweep_idle_with(Duration::from_secs(300), warm_policy(2, 1200))
            .await;
        assert_eq!(n, 1);
        assert_eq!(live_ids(&mgr).await, vec!["viewed-1m"]);
    }

    #[tokio::test]
    async fn sweep_keeps_client_touched_sessions_warm_for_30_min_without_overriding_release() {
        let mgr = ConnectionManager::new();
        // Outside the 1-slot warm_set, idle for 10 min (> 5 min base),
        // but touched by a phone/client 15 min ago (< 30 min client warm).
        insert_viewed_connection(&mgr, "top-desktop", Some(5), 600).await;
        insert_viewed_connection(&mgr, "phone-session", Some(900), 600).await;
        {
            let state = mgr.get_state("phone-session").await.unwrap();
            let mut s = state.write().await;
            s.last_client_interaction_at =
                Some(chrono::Utc::now() - chrono::Duration::seconds(15 * 60));
        }

        // Neither is swept while phone-session is inside the 30-min client-warm window.
        let n = mgr
            .sweep_idle_with(Duration::from_secs(300), warm_policy(1, 1200))
            .await;
        assert_eq!(n, 0);
        assert_eq!(live_ids(&mgr).await, vec!["phone-session", "top-desktop"]);

        // Once the client interaction ages past 30 min, the idle sweep reclaims it.
        {
            let state = mgr.get_state("phone-session").await.unwrap();
            let mut s = state.write().await;
            s.last_client_interaction_at =
                Some(chrono::Utc::now() - chrono::Duration::seconds(31 * 60));
            s.last_activity_at = chrono::Utc::now() - chrono::Duration::seconds(600);
        }
        let n = mgr
            .sweep_idle_with(Duration::from_secs(300), warm_policy(1, 1200))
            .await;
        assert_eq!(n, 1);
        assert_eq!(live_ids(&mgr).await, vec!["top-desktop"]);

        // Explicitly closing/releasing a session outside warm_set must NOT keep
        // it parked solely because of last_client_interaction_at.
        insert_viewed_connection(&mgr, "closed-tab", Some(900), 0).await;
        {
            let state = mgr.get_state("closed-tab").await.unwrap();
            let mut s = state.write().await;
            s.last_client_interaction_at = Some(chrono::Utc::now());
        }
        let outcome = mgr
            .release_with("closed-tab", warm_policy(1, 1200))
            .await
            .unwrap();
        assert_eq!(outcome, ReleaseOutcome::Disconnected);

        // Opening a session on desktop (claim_for_view) must NOT stamp
        // last_client_interaction_at.
        insert_viewed_connection(&mgr, "browsed", None, 30).await;
        mgr.claim_for_view("browsed").await;
        assert!(
            mgr.get_state("browsed")
                .await
                .unwrap()
                .read()
                .await
                .last_client_interaction_at
                .is_none(),
            "claim_for_view must not arm the 30-min client-warm window"
        );

        // Non-UI prompt owners (automation, cli-run, personal_agent, chat_channel)
        // must NOT stamp last_client_interaction_at even when user_message is Some.
        let _rx_auto =
            insert_live_connection(&mgr, "auto-conn", AgentType::ClaudeCode, None).await;
        {
            let state = mgr.get_state("auto-conn").await.unwrap();
            state.write().await.owner_window_label = "automation".to_string();
        }
        mgr.send_prompt_inner(
            "auto-conn",
            vec![PromptInputBlock::Text { text: "run".into() }],
            Some((
                "msg-1".into(),
                vec![crate::acp::UserMessageBlock::Text { text: "run".into() }],
            )),
            PromptTalk::default(),
            Vec::new(),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            mgr.get_state("auto-conn")
                .await
                .unwrap()
                .read()
                .await
                .last_client_interaction_at
                .is_none(),
            "automation prompts must not arm the 30-min client-warm window"
        );

        // A real user prompt on a composing window ("web") DOES stamp it.
        let _rx_web =
            insert_live_connection(&mgr, "web-conn", AgentType::ClaudeCode, None).await;
        {
            let state = mgr.get_state("web-conn").await.unwrap();
            state.write().await.owner_window_label = "web".to_string();
        }
        mgr.send_prompt_inner(
            "web-conn",
            vec![PromptInputBlock::Text { text: "hi".into() }],
            Some((
                "msg-2".into(),
                vec![crate::acp::UserMessageBlock::Text { text: "hi".into() }],
            )),
            PromptTalk::default(),
            Vec::new(),
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert!(
            mgr.get_state("web-conn")
                .await
                .unwrap()
                .read()
                .await
                .last_client_interaction_at
                .is_some(),
            "user prompts on a composing window must arm the 30-min client-warm window"
        );
    }

    #[tokio::test]
    async fn sweep_skips_session_with_active_schedule_wakeup_or_cron() {
        let mgr = ConnectionManager::new();
        insert_viewed_connection(&mgr, "cron-session", None, 900).await;
        {
            let state = mgr.get_state("cron-session").await.unwrap();
            let mut s = state.write().await;
            s.apply_event(&crate::acp::types::AcpEvent::ToolCall {
                tool_call_id: "tc-cron".into(),
                title: "CronCreate".into(),
                kind: "other".into(),
                status: "completed".into(),
                content: None,
                raw_input: Some(r#"{"cron":"*/5 * * * *"}"#.into()),
                raw_output: Some(r#"{"id":"cron-99"}"#.into()),
                locations: None,
                meta: Some(serde_json::json!({ "claudeCode": { "toolName": "CronCreate" } })),
                images: None,
            });
            s.last_activity_at = chrono::Utc::now() - chrono::Duration::seconds(900);
        }
        let n = mgr
            .sweep_idle_with(
                Duration::from_secs(300),
                crate::acp::idle_sweep::WarmPolicy::disabled(),
            )
            .await;
        assert_eq!(n, 0, "active CronCreate must exempt the connection from idle sweep");
        assert_eq!(live_ids(&mgr).await, vec!["cron-session"]);
    }

    #[tokio::test]
    async fn sweep_without_a_warm_set_keeps_the_base_threshold_for_everyone() {
        let mgr = ConnectionManager::new();
        insert_viewed_connection(&mgr, "viewed", Some(10), 600).await;
        let n = mgr
            .sweep_idle_with(
                Duration::from_secs(300),
                crate::acp::idle_sweep::WarmPolicy::disabled(),
            )
            .await;
        assert_eq!(n, 1);
        assert!(live_ids(&mgr).await.is_empty());
    }

    #[tokio::test]
    async fn release_keeps_a_recently_viewed_session_warm_and_parked() {
        let mgr = ConnectionManager::new();
        insert_viewed_connection(&mgr, "a", Some(5), 0).await;
        let outcome = mgr.release_with("a", warm_policy(3, 1200)).await.unwrap();
        assert_eq!(outcome, ReleaseOutcome::KeptWarm);
        let state = mgr.get_state("a").await.expect("still alive");
        assert!(state.read().await.parked);
    }

    #[tokio::test]
    async fn release_disconnects_a_session_outside_the_warm_set() {
        let mgr = ConnectionManager::new();
        insert_viewed_connection(&mgr, "older", Some(300), 0).await;
        insert_viewed_connection(&mgr, "newer", Some(5), 0).await;
        let outcome = mgr
            .release_with("older", warm_policy(1, 1200))
            .await
            .unwrap();
        assert_eq!(outcome, ReleaseOutcome::Disconnected);
        assert_eq!(live_ids(&mgr).await, vec!["newer"]);
        // Releasing what is already gone is not an error.
        assert_eq!(
            mgr.release_with("older", warm_policy(1, 1200)).await.unwrap(),
            ReleaseOutcome::Gone
        );
    }

    #[tokio::test]
    async fn release_never_keeps_a_session_that_cannot_be_reopened() {
        let mgr = ConnectionManager::new();
        // A private (Quick Ask) session keeps no transcript.
        insert_viewed_connection(&mgr, "private", Some(5), 0).await;
        mgr.get_state("private").await.unwrap().write().await.keeps_transcript = false;
        // A brand-new conversation that never took a prompt.
        insert_viewed_connection(&mgr, "blank", Some(6), 0).await;
        {
            let state = mgr.get_state("blank").await.unwrap();
            let mut s = state.write().await;
            s.requested_session_id = None;
            s.turns_completed = 0;
        }
        for id in ["private", "blank"] {
            assert_eq!(
                mgr.release_with(id, warm_policy(3, 1200)).await.unwrap(),
                ReleaseOutcome::Disconnected,
                "{id}"
            );
        }
        assert!(live_ids(&mgr).await.is_empty());
    }

    #[tokio::test]
    async fn release_never_kills_a_turn_in_flight() {
        let mgr = ConnectionManager::new();
        insert_viewed_connection(&mgr, "busy", None, 0).await;
        mgr.get_state("busy").await.unwrap().write().await.status = ConnectionStatus::Prompting;
        assert_eq!(
            mgr.release_with("busy", crate::acp::idle_sweep::WarmPolicy::disabled())
                .await
                .unwrap(),
            ReleaseOutcome::KeptWarm
        );
        assert_eq!(live_ids(&mgr).await, vec!["busy"]);
    }

    #[tokio::test]
    async fn a_ui_connect_claims_a_parked_or_speculative_connection() {
        let mgr = ConnectionManager::new();
        insert_viewed_connection(&mgr, "pre", None, 30).await;
        {
            let state = mgr.get_state("pre").await.unwrap();
            let mut s = state.write().await;
            s.parked = true;
            s.speculative = true;
        }
        mgr.claim_for_view("pre").await;
        let state = mgr.get_state("pre").await.unwrap();
        let s = state.read().await;
        assert!(!s.parked);
        assert!(!s.speculative);
        assert!(s.last_viewed_at.is_some());
        assert!(chrono::Utc::now().signed_duration_since(s.last_activity_at) < chrono::Duration::seconds(5));
    }

    #[test]
    fn the_speculative_cap_admits_at_most_max_opens() {
        assert!(speculative_slot_free(0, 1));
        assert!(!speculative_slot_free(1, 1));
        assert!(speculative_slot_free(1, 2));
        assert!(!speculative_slot_free(2, 2));
        // 0 turns pre-connecting off.
        assert!(!speculative_slot_free(0, 0));
    }

    #[tokio::test]
    async fn the_speculative_census_counts_only_unclaimed_pre_opens() {
        let mgr = ConnectionManager::new();
        insert_viewed_connection(&mgr, "opening", None, 0).await;
        insert_viewed_connection(&mgr, "opened", None, 0).await;
        insert_viewed_connection(&mgr, "real", Some(1), 0).await;
        for (id, speculative, phase) in [
            ("opening", true, AttachPhase::Resuming),
            ("opened", true, AttachPhase::Ready),
            ("real", false, AttachPhase::Resuming),
        ] {
            let state = mgr.get_state(id).await.unwrap();
            let mut s = state.write().await;
            s.speculative = speculative;
            s.attach_phase = phase;
        }
        let (opening, open) = mgr.speculative_census().await;
        assert_eq!(opening, 1);
        assert_eq!(
            open.into_iter().map(|(id, _)| id).collect::<Vec<_>>(),
            vec!["opened".to_string()]
        );
    }

    #[test]
    fn a_new_pre_open_replaces_the_oldest_unclaimed_one() {
        let t0 = std::time::Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        // Room left: nothing to drop.
        assert_eq!(plan_speculative_open(0, vec![], 1), Some(vec![]));
        assert_eq!(
            plan_speculative_open(0, vec![("a".into(), at(0))], 2),
            Some(vec![])
        );
        // Cap reached by an open, unclaimed pre-open: drop it for the new one.
        assert_eq!(
            plan_speculative_open(0, vec![("a".into(), at(0))], 1),
            Some(vec!["a".to_string()])
        );
        // Oldest first, and only as many as needed.
        assert_eq!(
            plan_speculative_open(
                0,
                vec![("new".into(), at(20)), ("old".into(), at(10))],
                2
            ),
            Some(vec!["old".to_string()])
        );
        // With one still opening under a cap of 2, one open pre-open has to go.
        assert_eq!(
            plan_speculative_open(1, vec![("a".into(), at(0))], 2),
            Some(vec!["a".to_string()])
        );
    }

    #[test]
    fn no_pre_open_starts_while_the_cap_is_taken_by_opens_in_flight() {
        assert_eq!(plan_speculative_open(1, vec![], 1), None);
        assert_eq!(plan_speculative_open(2, vec![], 2), None);
        // 0 turns pre-connecting off.
        assert_eq!(plan_speculative_open(0, vec![], 0), None);
    }

    #[tokio::test]
    async fn preconnect_starts_nothing_for_a_session_that_is_already_open() {
        let mgr = ConnectionManager::new();
        insert_viewed_connection(&mgr, "live", Some(1), 0).await;
        let outcome = mgr
            .preconnect(
                AgentType::ClaudeCode,
                None,
                "session-live".to_string(),
                BTreeMap::new(),
                "test-window".to_string(),
                EventEmitter::Noop,
                None,
                BTreeMap::new(),
            )
            .await
            .unwrap();
        assert_eq!(
            outcome,
            PreconnectOutcome::AlreadyOpen {
                connection_id: "live".to_string()
            }
        );
        assert_eq!(live_ids(&mgr).await, vec!["live"]);
    }

    #[tokio::test]
    async fn sweep_idle_skips_prompting_connection() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "prompting",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "prompting", 600).await;
        // Override status to Prompting — a turn is in flight; never sweep.
        {
            let state = mgr.get_state("prompting").await.unwrap();
            state.write().await.status = ConnectionStatus::Prompting;
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0);
        assert!(mgr.connections.lock().await.contains_key("prompting"));
    }

    #[tokio::test]
    async fn sweep_idle_skips_pending_permission() {
        use crate::acp::session_state::PendingPermissionState;
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "permission",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "permission", 600).await;
        {
            let state = mgr.get_state("permission").await.unwrap();
            state.write().await.pending_permission = Some(PendingPermissionState {
                request_id: "req-1".into(),
                tool_call_id: "tc-1".into(),
                tool_call: serde_json::json!({ "toolCallId": "tc-1", "title": "test" }),
                options: vec![],
                created_at: chrono::Utc::now(),
                queued: 0,
            });
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(
            n, 0,
            "Connection with pending permission must not be swept (user is mid-decision)"
        );
        assert!(mgr.connections.lock().await.contains_key("permission"));
    }

    #[tokio::test]
    async fn sweep_idle_skips_a_pending_question() {
        use crate::acp::question::PendingQuestionState;
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "asking",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "asking", 6 * 3600).await;
        {
            let state = mgr.get_state("asking").await.unwrap();
            state.write().await.pending_question = Some(PendingQuestionState {
                question_id: "q-1".into(),
                questions: vec![],
                created_at: chrono::Utc::now(),
            });
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0, "a question waiting for the user is never swept");
        assert!(mgr.connections.lock().await.contains_key("asking"));
    }

    #[tokio::test]
    async fn passive_release_rechecks_an_antigravity_task_while_explicit_disconnect_still_stops_it()
    {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "agy",
            AgentType::Antigravity,
            None,
            EventEmitter::Noop,
        )
        .await;
        let state = mgr.get_state("agy").await.unwrap();
        backdate_last_activity(&mgr, "agy", 600).await;
        state.write().await.antigravity_reconcile_at = Some(chrono::Utc::now());
        assert!(!mgr.release_idle("agy", chrono::Utc::now()).await.unwrap());
        assert_eq!(mgr.sweep_idle(Duration::from_secs(180)).await, 0);
        {
            let mut state = state.write().await;
            state.antigravity_reconcile_at = None;
            state.background_outstanding = 1;
            state.background_activity_at = Some(chrono::Utc::now());
        }
        assert!(!mgr.release_idle("agy", chrono::Utc::now()).await.unwrap());
        mgr.disconnect("agy").await.unwrap();
        assert!(mgr.get_state("agy").await.is_none());

        insert_fake_connection(
            &mgr, "opening", AgentType::Antigravity, None, EventEmitter::Noop,
        )
        .await;
        let opening = mgr.get_state("opening").await.unwrap();
        opening.write().await.status = ConnectionStatus::Connecting;
        assert!(mgr.release_idle("opening", chrono::Utc::now()).await.unwrap());
    }

    #[tokio::test]
    async fn sweep_idle_skips_active_background_work() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "background",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "background", 600).await;
        {
            let state = mgr.get_state("background").await.unwrap();
            let mut state = state.write().await;
            // Mirror what apply_event(BackgroundActivity) records: pending
            // work plus a recent watcher heartbeat.
            state.background_outstanding = 1;
            state.background_activity_at = Some(chrono::Utc::now());
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(
            n, 0,
            "Connection with unresolved background work must not be swept \
             (disconnecting kills the agent CLI and the background task with it)"
        );
        assert!(mgr.connections.lock().await.contains_key("background"));

        // Once the watcher settles the work (outstanding back to 0), the same
        // connection becomes sweepable again.
        {
            let state = mgr.get_state("background").await.unwrap();
            let mut state = state.write().await;
            state.background_outstanding = 0;
            state.last_activity_at = chrono::Utc::now() - chrono::Duration::seconds(600);
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1, "settled background work no longer exempts the sweep");
    }

    #[tokio::test]
    async fn sweep_idle_skips_remote_control() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "remote",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        {
            let state = mgr.get_state("remote").await.unwrap();
            state
                .write()
                .await
                .apply_event(&crate::acp::types::AcpEvent::RemoteControl {
                    remote_control: Some(crate::acp::types::RemoteControlInfo {
                        session_url: Some("https://claude.ai/code/session_01".into()),
                        at_startup: false,
                    }),
                });
        }
        // After the event, which counts as activity itself.
        backdate_last_activity(&mgr, "remote", 600).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(
            n, 0,
            "a connection with Remote Control on must not be swept \
             (disconnecting kills the CLI and ends the remote session)"
        );
        assert!(mgr.connections.lock().await.contains_key("remote"));

        // Turned off, the same connection is sweepable again.
        {
            let state = mgr.get_state("remote").await.unwrap();
            state
                .write()
                .await
                .apply_event(&crate::acp::types::AcpEvent::RemoteControl {
                    remote_control: None,
                });
        }
        backdate_last_activity(&mgr, "remote", 600).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1, "Remote Control off no longer exempts the sweep");
    }

    /// Remote Control that started with the session on its own
    /// (claude-agent-acp 0.113.0, `remoteControlAtStartup` or a rollout) was
    /// not handed over by the user, so it does not keep the connection up.
    #[tokio::test]
    async fn sweep_idle_reaps_remote_control_started_with_the_session() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "startup",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        {
            let state = mgr.get_state("startup").await.unwrap();
            let mut state = state.write().await;
            state.apply_event(&crate::acp::types::AcpEvent::RemoteControl {
                remote_control: Some(crate::acp::types::RemoteControlInfo {
                    session_url: Some("https://claude.ai/code/session_01".into()),
                    at_startup: true,
                }),
            });
            assert!(
                teardown_blocker(&state, chrono::Utc::now(), |_| false).is_none(),
                "nor does it block a move"
            );
        }
        backdate_last_activity(&mgr, "startup", 600).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1, "Remote Control started with the session is swept");
    }

    /// An async delegation outlives the turn that started it, so its parent
    /// sits idle while the child works — and ending the parent cancels every
    /// child it has in flight (`cancel_by_parent`). With its tab closed nothing
    /// touches the parent, so the sweep alone decides whether the child lives.
    /// The child here has a synthetic parent tool-use id: no card, so nothing
    /// in `active_delegations`, and the sweep must spare the parent anyway.
    #[tokio::test]
    async fn sweep_idle_skips_a_parent_while_its_delegated_child_runs() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "parent",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        insert_fake_connection(&mgr, "child", AgentType::Codex, None, EventEmitter::Noop).await;
        mgr.get_state("child").await.unwrap().write().await.status = ConnectionStatus::Prompting;
        mgr.get_state("parent")
            .await
            .unwrap()
            .write()
            .await
            .apply_event(&AcpEvent::DelegationChildRunning {
                child_connection_id: "child".into(),
                running: true,
            });
        backdate_last_activity(&mgr, "parent", 600).await;
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0, "the parent of a running delegation must not be swept");
        assert!(mgr.connections.lock().await.contains_key("parent"));

        // A child that is gone no longer counts, even if its completion never
        // reached the parent: a stranded entry must not pin the parent forever.
        mgr.connections.lock().await.remove("child");
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1, "with the child gone the idle parent is reclaimed");
    }

    #[tokio::test]
    async fn sweep_idle_picks_only_qualifying_subset() {
        let mgr = ConnectionManager::new();
        for id in ["a", "b", "c"] {
            insert_fake_connection(&mgr, id, AgentType::ClaudeCode, None, EventEmitter::Noop).await;
        }
        // a: idle (sweep target), b: fresh (not idle), c: idle but Prompting (skipped).
        backdate_last_activity(&mgr, "a", 600).await;
        backdate_last_activity(&mgr, "c", 600).await;
        {
            let state = mgr.get_state("c").await.unwrap();
            state.write().await.status = ConnectionStatus::Prompting;
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 1);
        let map = mgr.connections.lock().await;
        assert!(!map.contains_key("a"));
        assert!(map.contains_key("b"));
        assert!(map.contains_key("c"));
    }

    /// When two `spawn_agent` calls race for the same logical session id,
    /// the per-key dedup mutex makes the second one observe the first's
    /// freshly-spawned connection and reuse it. Without the mutex, both
    /// would have missed dedup during the connecting window.
    ///
    /// Simulates the race by pre-inserting a "first call's connection" with
    /// `external_id` set; what's tested is that two concurrent
    /// `find_connection_for_reuse` calls under the same lock see consistent
    /// state. The `spawn_locks` map being shared via `clone_ref` is the
    /// invariant we need.
    #[tokio::test]
    async fn spawn_locks_are_shared_across_clone_ref() {
        let mgr = ConnectionManager::new();
        let cloned = mgr.clone_ref();
        // Both clones must reference the same map. Insert via one,
        // observe via the other.
        let key = SpawnDedupKey {
            agent_type: AgentType::ClaudeCode,
            working_dir: Some(PathBuf::from("/tmp/dedup-test")),
            session_id: "ext-shared".into(),
        };
        {
            let mut locks = mgr.spawn_locks.lock().await;
            locks
                .entry(key.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())));
        }
        let cloned_locks = cloned.spawn_locks.lock().await;
        assert!(
            cloned_locks.contains_key(&key),
            "spawn_locks must be shared between original and clone_ref"
        );
    }

    /// Two concurrent `send_prompt_linked` calls on the SAME connection
    /// must serialize through the per-connection `prompt_lock` so the
    /// backend-creates branch can't fire twice and produce duplicate
    /// conversation rows. The second call observes `already_linked == true`
    /// (set by the first under the lock) and skips creation.
    #[tokio::test]
    async fn send_prompt_linked_serializes_concurrent_callers() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/race").await;

        let mgr = Arc::new(ConnectionManager::new());
        let conn_id = "race-conn";
        {
            let mut map = mgr.connections.lock().await;
            map.insert(conn_id.into(), fake_connection(conn_id, None));
        }

        let before = count_conversation_rows(&db).await;
        // tokio::join! polls the two futures concurrently in the SAME
        // task — they can borrow `&db` and `mgr` without the 'static
        // requirement that `tokio::spawn` would impose.
        let mgr_ref = mgr.as_ref();
        tokio::join!(
            async {
                let _ = mgr_ref
                    .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
                    .await;
            },
            async {
                let _ = mgr_ref
                    .send_prompt_linked(&db, conn_id, one_text_block(), Some(folder_id), None, None)
                    .await;
            },
        );

        let after = count_conversation_rows(&db).await;
        assert_eq!(
            after - before,
            1,
            "exactly one new conversation row across two concurrent send_prompt_linked"
        );
    }

    // ---------- Phase: spawn handshake wait helper ----------

    #[tokio::test]
    async fn wait_for_attach_returns_ready_when_the_session_opens() {
        let (tx, rx) = tokio::sync::watch::channel(AttachPhase::Resuming);
        // Advance on a separate task so the wait future actually registers.
        tokio::spawn(async move {
            tx.send_replace(AttachPhase::Configuring);
            tx.send_replace(AttachPhase::Ready);
            // Keep the sender alive past the send so the waiter sees Ready,
            // not a closed channel.
            tokio::time::sleep(Duration::from_millis(100)).await;
        });
        let (outcome, elapsed) = wait_for_attach(rx, Duration::from_millis(500)).await;
        assert_eq!(outcome, HandshakeWaitOutcome::Ready);
        assert!(
            elapsed < Duration::from_millis(500),
            "Ready outcome must resolve well before timeout, got {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn wait_for_attach_returns_aborted_on_failure_or_a_dropped_state() {
        let (tx, rx) = tokio::sync::watch::channel(AttachPhase::Resuming);
        tx.send_replace(AttachPhase::Failed);
        let (outcome, _) = wait_for_attach(rx, Duration::from_millis(500)).await;
        assert_eq!(outcome, HandshakeWaitOutcome::Aborted);

        // The connection's state went away before the session opened.
        let (tx, rx) = tokio::sync::watch::channel(AttachPhase::Starting);
        drop(tx);
        let (outcome, elapsed) = wait_for_attach(rx, Duration::from_millis(500)).await;
        assert_eq!(outcome, HandshakeWaitOutcome::Aborted);
        assert!(elapsed < Duration::from_millis(500));
    }

    #[tokio::test]
    async fn wait_for_attach_returns_timed_out_while_still_attaching() {
        let (_tx, rx) = tokio::sync::watch::channel(AttachPhase::Resuming);
        // Hold the sender alive but never advance. Tight timeout so the test
        // stays fast; production default is 180 s.
        let (outcome, elapsed) = wait_for_attach(rx, Duration::from_millis(40)).await;
        assert_eq!(outcome, HandshakeWaitOutcome::TimedOut);
        assert!(
            elapsed >= Duration::from_millis(40),
            "TimedOut must wait at least the full timeout, got {elapsed:?}"
        );
    }

    /// The incident this guards: client A starts resuming a session, the
    /// agent is slow, and client B connects to the same session before the
    /// agent has confirmed it. B must be handed A's connection — the one
    /// already opening the session — instead of a second agent process.
    #[tokio::test]
    async fn a_connect_during_an_in_flight_attach_shares_that_connection() {
        let mgr = ConnectionManager::new();
        let wd = PathBuf::from("/tmp/attach-share");
        insert_fake_connection(
            &mgr,
            "first",
            AgentType::ClaudeCode,
            Some(wd.clone()),
            EventEmitter::Noop,
        )
        .await;
        {
            let state = mgr.get_state("first").await.unwrap();
            let mut s = state.write().await;
            // Still resuming: no confirmed id yet, only the one it was
            // spawned to reopen.
            s.attach_phase = AttachPhase::Resuming;
            s.external_id = None;
            s.requested_session_id = Some("sess-1".into());
        }
        assert_eq!(
            mgr.find_connection_for_reuse(AgentType::ClaudeCode, Some(&wd), Some("sess-1"))
                .await
                .as_deref(),
            Some("first"),
            "an in-flight attach for the same session must be shared"
        );
        assert!(
            mgr.find_connection_for_reuse(AgentType::ClaudeCode, Some(&wd), Some("sess-2"))
                .await
                .is_none(),
            "a different session is never shared"
        );
        let other_wd = PathBuf::from("/tmp/elsewhere");
        assert!(
            mgr.find_connection_for_reuse(AgentType::ClaudeCode, Some(&other_wd), Some("sess-1"))
                .await
                .is_none(),
            "same session id in another folder is a different session"
        );
    }

    #[tokio::test]
    async fn sweep_idle_skips_a_connection_that_is_still_attaching() {
        let mgr = ConnectionManager::new();
        insert_fake_connection(
            &mgr,
            "attaching",
            AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        backdate_last_activity(&mgr, "attaching", 600).await;
        {
            let state = mgr.get_state("attaching").await.unwrap();
            state.write().await.attach_phase = AttachPhase::Resuming;
        }
        let n = mgr.sweep_idle(Duration::from_secs(300)).await;
        assert_eq!(n, 0, "a slow attach is busy, not idle");
        assert!(mgr.connections.lock().await.contains_key("attaching"));
    }

    /// Dropping a connection's map entry resolves its lifeline, which is what
    /// stops a driver stuck in `session/resume` and kills its agent.
    #[tokio::test]
    async fn disconnect_resolves_the_attach_lifeline() {
        let mgr = ConnectionManager::new();
        let (lifeline, mut lifeline_rx) = crate::acp::connection::AttachLifeline::new();
        let (tx, _rx) = tokio::sync::mpsc::channel(4);
        let state = crate::acp::session_state::SessionState::new(
            "hung".into(),
            AgentType::ClaudeCode,
            None,
            "test-window".into(),
            None,
        );
        mgr.connections.lock().await.insert(
            "hung".into(),
            AgentConnection {
                id: "hung".into(),
                agent_type: AgentType::ClaudeCode,
                owner_window_label: "test-window".into(),
                cmd_tx: tx,
                handshake: tokio_util::sync::CancellationToken::new(),
                state: Arc::new(tokio::sync::RwLock::new(state)),
                emitter: EventEmitter::Noop,
                prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
                config_fingerprint: String::new(),
                last_observed_fingerprint: String::new(),
                child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
                attach_lifeline: lifeline,
            },
        );
        assert!(
            matches!(
                lifeline_rx.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ),
            "the lifeline holds while the entry is in the map"
        );
        mgr.disconnect("hung").await.unwrap();
        let resolved = tokio::time::timeout(Duration::from_millis(200), &mut lifeline_rx).await;
        assert!(
            matches!(resolved, Ok(Err(_))),
            "disconnect must drop the lifeline so the driver stops; got {resolved:?}"
        );
    }

    #[test]
    fn spawn_handshake_timeout_from_env_uses_default_when_unset() {
        // Snapshot env, mutate, restore. Single test owns this var to avoid
        // cross-test contention.
        let prev = std::env::var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS").ok();
        std::env::remove_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS");
        let default = spawn_handshake_timeout_from_env();
        assert_eq!(default, Duration::from_secs(SPAWN_HANDSHAKE_TIMEOUT_SECS));

        std::env::set_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS", "5");
        assert_eq!(spawn_handshake_timeout_from_env(), Duration::from_secs(5));

        std::env::set_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS", "garbage");
        assert_eq!(
            spawn_handshake_timeout_from_env(),
            Duration::from_secs(SPAWN_HANDSHAKE_TIMEOUT_SECS),
            "invalid value falls back to default"
        );

        // Restore.
        match prev {
            Some(v) => std::env::set_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS", v),
            None => std::env::remove_var("CODEG_ACP_SPAWN_HANDSHAKE_TIMEOUT_SECS"),
        }
    }

    #[test]
    fn with_spawn_handshake_timeout_overrides_default_for_tests() {
        let mgr = ConnectionManager::with_spawn_handshake_timeout(Duration::from_secs(7));
        assert_eq!(mgr.spawn_handshake_timeout, Duration::from_secs(7));
    }

    /// When `send_prompt_inner` fails (process gone, channel closed) the row
    /// must end up `Cancelled`, NOT stuck on `in_progress`. Without this
    /// rollback the lifecycle subscriber's TurnComplete write never fires
    /// (no turn ever started), so the only thing that could later un-stick
    /// the row is a follow-up prompt happening to succeed — fragile, and on
    /// the server-side / chat-channel paths there may be no follow-up at all.
    #[tokio::test]
    async fn send_prompt_linked_rolls_back_to_cancelled_on_send_failure() {
        use crate::db::entities::conversation;
        use crate::db::test_helpers;
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/cancel-rollback").await;

        let mgr = ConnectionManager::new();
        let (broadcaster, _rx) = make_test_broadcaster();
        let conn_id = "conn-cancel";
        // insert_fake_connection drops the cmd_tx receiver, so send_prompt_inner
        // returns ProcessExited — exactly the failure mode this test targets.
        insert_fake_connection(
            &mgr,
            conn_id,
            AgentType::ClaudeCode,
            Some(PathBuf::from("/tmp/cancel-rollback")),
            EventEmitter::test_web_only(broadcaster.clone()),
        )
        .await;
        let mut rx = subscribe_conn_stream(&mgr, conn_id).await;

        // Non-empty blocks so the send reaches `reserve()` (which fails on the
        // dropped receiver → ProcessExited); an empty prompt would be rejected
        // earlier, before the gate, and never exercise this rollback path.
        let result = mgr
            .send_prompt_linked(
                &db,
                conn_id,
                vec![PromptInputBlock::Text {
                    text: "trigger send failure".into(),
                }],
                Some(folder_id),
                None,
                None,
            )
            .await;
        assert!(
            matches!(result, Err(AcpError::ProcessExited)),
            "send_prompt_inner must propagate ProcessExited up to the caller; got {result:?}"
        );

        // Drain events: ConversationLinked → InProgress → Cancelled, in order.
        let env_linked = recv_first_acp_event(&mut rx).await;
        let conv_id = match env_linked.payload {
            AcpEvent::ConversationLinked {
                conversation_id, ..
            } => conversation_id,
            other => panic!("expected ConversationLinked first, got {other:?}"),
        };
        let env_in_progress = recv_first_acp_event(&mut rx).await;
        match env_in_progress.payload {
            AcpEvent::ConversationStatusChanged { status, .. } => {
                assert_eq!(status, ConversationStatus::InProgress);
            }
            other => {
                panic!("expected ConversationStatusChanged(InProgress) before send, got {other:?}")
            }
        }
        let env_cancelled = recv_first_acp_event(&mut rx).await;
        match env_cancelled.payload {
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status,
            } => {
                assert_eq!(conversation_id, conv_id);
                assert_eq!(
                    status,
                    ConversationStatus::Cancelled,
                    "send_prompt failure must roll the row forward to Cancelled, not leave InProgress"
                );
            }
            other => panic!(
                "expected ConversationStatusChanged(Cancelled) on send failure, got {other:?}"
            ),
        }

        // Strict ordering: linked < in_progress < cancelled. The lifecycle
        // contract says the Cancelled emit cannot precede the InProgress one
        // — UIs that animate based on "previous → current" depend on this.
        assert!(
            env_in_progress.seq > env_linked.seq && env_cancelled.seq > env_in_progress.seq,
            "event seq must be strictly monotonic: linked={} in_progress={} cancelled={}",
            env_linked.seq,
            env_in_progress.seq,
            env_cancelled.seq,
        );

        // DB row settles at Cancelled — final ground truth read.
        let row = conversation::Entity::find_by_id(conv_id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("conversation row exists");
        assert_eq!(row.status, ConversationStatus::Cancelled);
    }

    // ---------- fork_session ----------

    /// Build a connection whose cmd_rx is drained by a spawned task that
    /// fakes the protocol-level fork reply. Returns the manager so the test
    /// can call `fork_session`. The fake reply task lives until it processes
    /// one Fork command, then exits with the fork point that command carried
    /// (`None` = a tail fork, or no Fork command at all).
    async fn manager_with_fake_fork(
        conn_id: &str,
        conversation_id: i32,
        forked_session_id: &str,
        original_session_id: &str,
    ) -> (Arc<ConnectionManager>, tokio::task::JoinHandle<Option<crate::acp::fork::ForkPoint>>) {
        use crate::acp::connection::ConnectionCommand;
        let (tx, mut rx) = mpsc::channel::<ConnectionCommand>(4);
        let mut state = SessionState::new(
            conn_id.to_string(),
            crate::models::agent::AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = Some(conversation_id);
        state.status = ConnectionStatus::Connected;
        // A synthetic connection stands for one whose session is open.
        state.attach_phase = AttachPhase::Ready;
        let conn = AgentConnection {
            id: conn_id.to_string(),
            agent_type: crate::models::agent::AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
            attach_lifeline: crate::acp::connection::AttachLifeline::detached(),
        };
        let mgr = Arc::new(ConnectionManager::new());
        {
            let mut map = mgr.connections.lock().await;
            map.insert(conn_id.to_string(), conn);
        }

        let forked = forked_session_id.to_string();
        let original = original_session_id.to_string();
        let join = tokio::spawn(async move {
            while let Some(cmd) = rx.recv().await {
                if let ConnectionCommand::Fork { fork_point, reply } = cmd {
                    let _ = reply.send(Ok(crate::acp::types::ForkProtocolResult {
                        forked_session_id: forked.clone(),
                        original_session_id: original.clone(),
                        inherited_selection: Default::default(),
                    }));
                    return fork_point;
                }
            }
            None
        });
        (mgr, join)
    }

    #[tokio::test]
    async fn fork_session_writes_atomic_two_row_layout() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-happy").await;

        // Pre-existing row: stands in for the conversation about to be forked.
        // Title gets a `[Fork] ` prefix; sibling row inherits the clean title.
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Original Topic".into()),
            Some("feature/x".into()),
        )
        .await
        .unwrap();
        // External_id starts as S1 — manager.fork_session will swap to S2.
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        // Marked critical, with stall detection off: both stay with the
        // original.
        conversation_service::update_critical(&db.conn, pre.id, true, Some(false))
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork", None, None, None, ForkMode::Branch)
            .await
            .expect("fork_session should succeed");
        let _ = join.await;

        assert_eq!(result.forked_session_id, "session-S2");
        assert_eq!(result.original_session_id, "session-S1");
        let sibling_id = result.sibling_conversation_id;
        assert_ne!(sibling_id, pre.id, "sibling row must be a fresh row");

        // Current row: external_id=S2, title prefixed.
        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.external_id.as_deref(), Some("session-S2"));
        assert_eq!(current.title.as_deref(), Some("[Fork] Original Topic"));
        assert!(
            !current.critical && current.critical_stall,
            "the fork starts unmarked, with the default stall switch"
        );

        // Sibling row: external_id=S1, clean title, PendingReview, same folder/git_branch.
        let sibling = conversation_service::get_by_id(&db.conn, sibling_id)
            .await
            .unwrap();
        assert_eq!(sibling.external_id.as_deref(), Some("session-S1"));
        assert_eq!(sibling.title.as_deref(), Some("Original Topic"));
        assert_eq!(sibling.status, "pending_review");
        assert_eq!(sibling.folder_id, folder_id);
        assert_eq!(sibling.git_branch.as_deref(), Some("feature/x"));
        assert!(
            sibling.critical && !sibling.critical_stall,
            "the original keeps its critical mark and stall switch"
        );
    }

    /// `(critical, critical_stall)` of a row, deleted or not.
    async fn critical_of(db: &AppDatabase, id: i32) -> (bool, bool) {
        let row = conversation::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("row exists");
        (row.critical, row.critical_stall)
    }

    #[tokio::test]
    async fn fork_session_leaves_the_critical_mark_with_the_original_only_on_a_branch() {
        // A branch is an exploration: the critical mark — stall switch and
        // all — stays with the original, which the sibling now holds, and the
        // fork starts unmarked. An edit continues the very conversation the
        // user marked: the mark stays on that row and the branch it leaves
        // behind is born unmarked. The same whether the fork inserts the
        // sibling or adopts the one the lifecycle subscriber made first; and
        // an unmarked conversation leaves both rows unmarked.
        use crate::db::test_helpers;
        const MARKED: (bool, bool) = (true, false);
        const UNMARKED: (bool, bool) = (false, true);
        for mode in [ForkMode::Branch, ForkMode::Edit, ForkMode::EditInPlace] {
            for (critical, raced) in [(true, false), (true, true), (false, false)] {
                let db = test_helpers::fresh_in_memory_db().await;
                let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-critical").await;
                let pre = conversation_service::create(
                    &db.conn,
                    folder_id,
                    AgentType::ClaudeCode,
                    Some("Topic".into()),
                    None,
                )
                .await
                .unwrap();
                conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
                    .await
                    .unwrap();
                if critical {
                    conversation_service::update_critical(&db.conn, pre.id, true, Some(false))
                        .await
                        .unwrap();
                }
                if raced {
                    conversation_service::bind_external_id(&db.conn, pre.id, "session-S2", &[])
                        .await
                        .unwrap()
                        .expect("the lifecycle bind preserves S1");
                }

                let sibling_id = ConnectionManager::persist_fork_outcome(
                    &db.conn,
                    pre.id,
                    "session-S2".into(),
                    "session-S1".into(),
                    mode,
                    None,
                    false,
                )
                .await
                .expect("the fork persists");

                let expected = match (critical, mode) {
                    (false, _) => (UNMARKED, UNMARKED),
                    (true, ForkMode::Branch) => (UNMARKED, MARKED),
                    (true, ForkMode::Edit | ForkMode::EditInPlace) => (MARKED, UNMARKED),
                };
                assert_eq!(
                    (
                        critical_of(&db, pre.id).await,
                        critical_of(&db, sibling_id).await
                    ),
                    expected,
                    "(forked row, sibling) under {mode:?}, critical: {critical}, raced: {raced}"
                );
            }
        }
    }

    #[tokio::test]
    async fn fork_session_sibling_keeps_the_conversations_tags() {
        use crate::db::service::conversation_tag_service;
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-tags").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Tagged".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        let global = conversation_tag_service::create_tag(&db.conn, None, "bug", "#d73a4a")
            .await
            .unwrap();
        let owned = conversation_tag_service::create_tag(&db.conn, Some(folder_id), "ui", "#0e8a16")
            .await
            .unwrap();
        conversation_tag_service::update_conversation_tags(
            &db.conn,
            pre.id,
            &[global.id, owned.id],
            &[],
        )
        .await
        .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork-tags", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-tags", None, None, None, ForkMode::Branch)
            .await
            .expect("fork_session should succeed");
        let _ = join.await;

        let mut expected = vec![global.id, owned.id];
        expected.sort_unstable();
        let sibling = conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
            .await
            .unwrap();
        assert_eq!(sibling.tag_ids, expected, "the pre-fork history keeps its tags");
        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.tag_ids, expected, "the forked row keeps them too");
    }

    /// The sibling holds the pre-fork history, which was recorded where the
    /// original remembers: a chat moved into a project, forked, and then the
    /// moved row deleted must still leave the sibling's history (and the chat's
    /// scratch dir, which the GC keeps for any row remembering it) intact.
    #[tokio::test]
    async fn fork_session_sibling_remembers_where_the_history_was_recorded() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let data_dir = tempfile::tempdir().expect("tempdir");
        let project = test_helpers::seed_folder(&db, "/tmp/fork-origin-project").await;
        let chat = crate::commands::conversations::create_chat_conversation_core(
            &db.conn,
            data_dir.path(),
            AgentType::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, chat.conversation_id, "session-S1", &[])
            .await
            .unwrap();
        crate::commands::conversations::move_conversations_core(
            &EventEmitter::Noop,
            &db.conn,
            &ConnectionManager::new(),
            vec![chat.conversation_id],
            project,
        )
        .await
        .unwrap();

        let (mgr, join) = manager_with_fake_fork(
            "c-fork-origin",
            chat.conversation_id,
            "session-S2",
            "session-S1",
        )
        .await;
        let result = mgr
            .fork_session(&db, "c-fork-origin", None, None, None, ForkMode::Branch)
            .await
            .expect("fork_session should succeed");
        let _ = join.await;

        let sibling = conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
            .await
            .unwrap();
        assert_eq!(
            sibling.origin_cwd.as_deref(),
            Some(chat.folder.path.as_str())
        );
        assert_eq!(sibling.folder_id, project);

        conversation_service::soft_delete(&db.conn, chat.conversation_id)
            .await
            .unwrap();
        let removed = crate::commands::conversations::gc_orphan_chat_dirs_core_with_threshold(
            &db.conn,
            data_dir.path(),
            Duration::ZERO,
        )
        .await
        .unwrap();
        assert_eq!(removed, 0);
        assert!(std::path::Path::new(&chat.folder.path).is_dir());
    }

    #[tokio::test]
    async fn fork_session_strips_existing_fork_prefix_without_stacking() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-restack").await;

        // Title already has `[Fork] ` — re-fork must not produce `[Fork] [Fork] ...`.
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("[Fork] Topic".into()),
            None,
        )
        .await
        .unwrap();
        let (mgr, join) =
            manager_with_fake_fork("c-restack", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-restack", None, None, None, ForkMode::Branch)
            .await
            .unwrap();
        let _ = join.await;

        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(
            current.title.as_deref(),
            Some("[Fork-2] Topic"),
            "a fork of a fork is numbered on the base, not [Fork] [Fork] ..."
        );
        let sibling = conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
            .await
            .unwrap();
        assert_eq!(
            sibling.title.as_deref(),
            Some("[Fork] Topic"),
            "the sibling keeps the name the row had"
        );
    }

    #[tokio::test]
    async fn fork_session_numbers_past_live_forks_in_the_same_folder() {
        use crate::db::entities::folder;
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-numbered").await;
        let other_folder = test_helpers::seed_folder(&db, "/tmp/fork-numbered-other").await;
        let create = |folder: i32, title: &'static str| {
            let conn = db.conn.clone();
            async move {
                conversation_service::create(
                    &conn,
                    folder,
                    AgentType::ClaudeCode,
                    Some(title.into()),
                    None,
                )
                .await
                .unwrap()
            }
        };
        let pre = create(folder_id, "Topic").await;
        // Live, in an archived folder: still counts.
        create(folder_id, "[Fork] Topic").await;
        let mut archived: folder::ActiveModel = folder::Entity::find_by_id(folder_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap()
            .into();
        archived.archived = Set(true);
        archived.update(&db.conn).await.unwrap();
        // Deleted: its number is free again.
        let deleted = create(folder_id, "[Fork-2] Topic").await;
        conversation_service::soft_delete(&db.conn, deleted.id)
            .await
            .unwrap();
        // Another folder's forks do not count.
        create(other_folder, "[Fork-2] Topic").await;

        let (mgr, join) =
            manager_with_fake_fork("c-numbered", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-numbered", None, None, None, ForkMode::Branch)
            .await
            .unwrap();
        let _ = join.await;

        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.title.as_deref(), Some("[Fork-2] Topic"));
        let sibling = conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
            .await
            .unwrap();
        assert_eq!(sibling.title.as_deref(), Some("Topic"));

        // Forking the original into a new conversation takes the next number.
        let third =
            ConnectionManager::record_fork_to_new_conversation(&db.conn, sibling.id, "session-S3")
                .await
                .unwrap();
        assert_eq!(third.title.as_deref(), Some("[Fork-3] Topic"));
    }

    #[tokio::test]
    async fn fork_session_adopts_a_sibling_the_lifecycle_subscriber_already_made() {
        // Fork's reply reaches us BEFORE `handle_fork_or_exit` emits
        // `SessionStarted{S2}`, so this persistence and the lifecycle worker
        // (which retries with backoff) run concurrently. If the lifecycle side
        // lands first, its guarded `bind_external_id` has already preserved S1
        // on a row of its own.
        //
        // Inserting a second S1 row then is not a cosmetic duplicate:
        // `(external_id, agent_type)` is UNIQUE, so the INSERT fails and rolls
        // back the entire fork — the user's fork just breaks. Adopt the
        // existing row instead, and return ITS id, because the caller puts that
        // id straight into the fork result and the sidebar upsert.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-raced").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        // Lifecycle got there first: S2 landed on the row and S1 was preserved.
        let preserved_id = conversation_service::bind_external_id(&db.conn, pre.id, "session-S2", &[])
            .await
            .unwrap()
            .expect("the lifecycle bind preserves S1");

        let (mgr, join) =
            manager_with_fake_fork("c-raced", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-raced", None, None, None, ForkMode::Branch)
            .await
            .expect("fork must survive the lifecycle subscriber winning the race");
        let _ = join.await;

        assert_eq!(
            result.sibling_conversation_id, preserved_id,
            "fork must report the row that actually holds S1"
        );
        let listed = crate::commands::conversations::list_all_conversations_core(
            &db.conn,
            &EventEmitter::Noop,
            &crate::chat_channel::manager::ChatChannelManager::new(),
            crate::commands::conversations::ListAllConversationsOptions::default(),
        )
        .await
        .unwrap();
        assert_eq!(
            listed.len(),
            2,
            "exactly two rows regardless of who won the race, got {listed:?}"
        );
        assert_eq!(
            listed
                .iter()
                .filter(|c| c.external_id.as_deref() == Some("session-S1"))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn fork_session_strips_no_space_fork_prefix() {
        // Defensive: a title produced outside the normal flow could lack the
        // space (e.g. external import). The frontend regex `/^\[Fork]\s*/g`
        // tolerated this; the backend strip must too, otherwise re-fork would
        // produce `[Fork] [Fork]xxx`.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-no-space").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("[Fork]NoSpaceTitle".into()),
            None,
        )
        .await
        .unwrap();
        let (mgr, join) =
            manager_with_fake_fork("c-nosp", pre.id, "session-S2", "session-S1").await;
        mgr.fork_session(&db, "c-nosp", None, None, None, ForkMode::Branch)
            .await
            .unwrap();
        let _ = join.await;

        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(
            current.title.as_deref(),
            Some("[Fork-2] NoSpaceTitle"),
            "no-space prefix must be tolerantly stripped before numbering"
        );
    }

    #[tokio::test]
    async fn fork_session_reads_latest_committed_row_not_a_cached_snapshot() {
        // Regression guard for the write-first ordering in `persist_fork_outcome`.
        // The fork must derive its `[Fork] …` title and the sibling's preserved
        // title from the row's LATEST committed state, read under the write lock
        // the transaction takes with its opening statement — not from a value
        // captured earlier. If a future change reintroduces an early/cached read
        // (e.g. reading before the transaction, or threading a stale title in as
        // a param), a rename committed just before the fork would be clobbered.
        // Here we commit the rename first, then fork, and assert the fork
        // reflects the renamed title on both rows.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-latest").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Stale Original".into()),
            None,
        )
        .await
        .unwrap();
        // Commit a manual rename AFTER creation but BEFORE the fork runs. A
        // correct fork observes this; a stale-snapshot fork would emit
        // "[Fork] Stale Original" / "Stale Original" instead.
        conversation_service::update_title(&db.conn, pre.id, "Renamed By User".into())
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-latest", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-latest", None, None, None, ForkMode::Branch)
            .await
            .unwrap();
        let _ = join.await;

        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(
            current.title.as_deref(),
            Some("[Fork] Renamed By User"),
            "fork must prefix the LATEST committed title, not a stale snapshot"
        );
        let sibling = conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
            .await
            .unwrap();
        assert_eq!(
            sibling.title.as_deref(),
            Some("Renamed By User"),
            "sibling must preserve the LATEST committed title, not a stale snapshot"
        );
    }

    #[tokio::test]
    async fn fork_session_sibling_inherits_the_manual_title_lock() {
        // A rename locks the row (`update_title` sets `title_locked`) precisely
        // so the per-turn auto-title backfill can never overwrite the user's
        // name. The sibling the fork inserts IS that conversation's pre-fork
        // history, so it must inherit the lock: without it the user's name
        // survives only until the sibling's first detail load, which re-parses
        // S1 and adopts the session-file title (rename → fork → the original
        // conversation silently reverts to its pre-rename name).
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-lock").await;

        // "XXX" stands in for the session-file (parser-derived) title.
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("XXX".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::update_title(&db.conn, pre.id, "YYY".into())
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork-lock", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-lock", None, None, None, ForkMode::Branch)
            .await
            .unwrap();
        let _ = join.await;

        let sibling_id = result.sibling_conversation_id;
        let sibling = conversation_service::get_by_id(&db.conn, sibling_id)
            .await
            .unwrap();
        assert_eq!(sibling.title.as_deref(), Some("YYY"));
        assert!(
            sibling.title_locked,
            "the sibling carries the renamed conversation's history, so it must \
             inherit the manual title lock"
        );
        // The forked row keeps the lock it already had (it is the same row).
        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.title.as_deref(), Some("[Fork] YYY"));
        assert!(current.title_locked);

        // End-to-end guard: this is exactly what the next detail load does
        // (`get_folder_conversation_with_live_core` → `refresh_auto_title` with
        // the title parsed out of the S1 transcript). It must be a no-op on
        // both rows.
        assert!(
            !conversation_service::refresh_auto_title(&db.conn, sibling_id, "XXX".into())
                .await
                .unwrap(),
            "the auto-title backfill must not revert the sibling's user-set name"
        );
        assert!(
            !conversation_service::refresh_auto_title(&db.conn, pre.id, "XXX".into())
                .await
                .unwrap()
        );
        assert_eq!(
            conversation_service::get_by_id(&db.conn, sibling_id)
                .await
                .unwrap()
                .title
                .as_deref(),
            Some("YYY")
        );
    }

    #[tokio::test]
    async fn fork_session_locks_the_prefixed_title_it_writes() {
        // The `[Fork] ` marker exists nowhere in the transcript, so on an
        // unlocked row the very next detail load erases it: the auto-title
        // backfill adopts the parsed session-file title, leaving the forked row
        // and its sibling wearing the same name with nothing to tell them
        // apart. The fork therefore locks the title it writes.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-prefix-lock").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Auto Title".into()),
            None,
        )
        .await
        .unwrap();
        assert!(!pre.title_locked, "an auto-titled row starts unlocked");

        let (mgr, join) =
            manager_with_fake_fork("c-fork-prefix", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-prefix", None, None, None, ForkMode::Branch)
            .await
            .unwrap();
        let _ = join.await;

        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.title.as_deref(), Some("[Fork] Auto Title"));
        assert!(
            current.title_locked,
            "the fork's own title must be protected from the auto-title backfill"
        );
        // The backfill the next detail load runs, with the title parsed out of
        // the forked transcript (a copy of S1, so the pre-fork title).
        assert!(
            !conversation_service::refresh_auto_title(&db.conn, pre.id, "Auto Title".into())
                .await
                .unwrap(),
            "the backfill must not strip the `[Fork] ` marker"
        );
        assert_eq!(
            conversation_service::get_by_id(&db.conn, pre.id)
                .await
                .unwrap()
                .title
                .as_deref(),
            Some("[Fork] Auto Title")
        );
        // The sibling wears the parsed title itself, so it needs no such
        // protection — see `fork_session_sibling_stays_unlocked_for_an_auto_title`.
        assert!(
            !conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
                .await
                .unwrap()
                .title_locked
        );
    }

    #[tokio::test]
    async fn fork_session_leaves_a_titleless_row_unlocked() {
        // Nothing to prefix means nothing to protect: a row forked before it
        // ever got a title must stay unlocked, or the auto-title backfill could
        // never give it its first name and it would read "Untitled" forever.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-untitled").await;

        let pre =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-fork-untitled", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-untitled", None, None, None, ForkMode::Branch)
            .await
            .unwrap();
        let _ = join.await;

        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.title, None, "no title to prefix");
        assert!(!current.title_locked, "an unwritten title must stay unlocked");
        let sibling = conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
            .await
            .unwrap();
        assert_eq!(sibling.title, None);
        assert!(!sibling.title_locked);
        // Both rows can still be named by the backfill.
        assert!(
            conversation_service::refresh_auto_title(&db.conn, pre.id, "First Name".into())
                .await
                .unwrap()
        );
        assert!(
            conversation_service::refresh_auto_title(&db.conn, sibling.id, "First Name".into())
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn fork_session_sibling_stays_unlocked_for_an_auto_title() {
        // Inheriting the lock must mean INHERITING it, not always setting it:
        // an auto-titled conversation's sibling stays eligible for the
        // auto-title backfill, so a title the agent regenerates later still
        // lands on the preserved history.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-unlocked").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Auto Title".into()),
            None,
        )
        .await
        .unwrap();
        assert!(!pre.title_locked, "a fresh row starts unlocked");

        let (mgr, join) =
            manager_with_fake_fork("c-fork-unlocked", pre.id, "session-S2", "session-S1").await;
        let result = mgr
            .fork_session(&db, "c-fork-unlocked", None, None, None, ForkMode::Branch)
            .await
            .unwrap();
        let _ = join.await;

        let sibling_id = result.sibling_conversation_id;
        assert!(
            !conversation_service::get_by_id(&db.conn, sibling_id)
                .await
                .unwrap()
                .title_locked,
            "an auto-derived title must not become locked by forking"
        );
        assert!(
            conversation_service::refresh_auto_title(&db.conn, sibling_id, "Newer Title".into())
                .await
                .unwrap(),
            "the backfill must still be able to update an unlocked sibling"
        );
    }

    #[tokio::test]
    async fn fork_session_errors_without_orphan_when_row_missing() {
        // The current-row write is the transaction's first statement and its
        // `rows_affected == 0` is the not-found signal. If the linked row has
        // vanished (hard-deleted out from under a live connection), the fork
        // must error and, because the sibling INSERT shares the transaction,
        // leave NO orphan sibling behind.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        // Seed a folder but NO conversation row; the connection points at an id
        // that does not exist in the DB.
        let _folder_id = test_helpers::seed_folder(&db, "/tmp/fork-missing").await;
        let missing_conversation_id = 99_999;

        let (mgr, join) = manager_with_fake_fork(
            "c-missing",
            missing_conversation_id,
            "session-S2",
            "session-S1",
        )
        .await;
        let err = mgr
            .fork_session(&db, "c-missing", None, None, None, ForkMode::Branch)
            .await
            .expect_err("fork against a missing row must error");
        let _ = join.await;
        assert!(
            err.to_string().contains("not found"),
            "error should mention the missing row, got: {err}"
        );

        // No orphan: the failed transaction rolled back, so the DB holds zero
        // conversation rows (the sibling INSERT must not have committed).
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert!(
            all.is_empty(),
            "a failed fork must not leave an orphan sibling row, found: {}",
            all.len()
        );
    }

    #[tokio::test]
    async fn fork_session_errors_without_orphan_when_row_soft_deleted() {
        // Forking a soft-deleted conversation must NOT resurrect it: the sibling
        // insert would set `deleted_at = None`, creating a fresh visible row from
        // deleted data. The write-first claim filters `deleted_at IS NULL`, so a
        // deleted row matches nothing → the fork aborts with a not-found error,
        // writes nothing, and leaves the original row soft-deleted and unchanged.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-deleted").await;

        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Doomed Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        conversation_service::soft_delete(&db.conn, pre.id)
            .await
            .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-deleted", pre.id, "session-S2", "session-S1").await;
        let err = mgr
            .fork_session(&db, "c-deleted", None, None, None, ForkMode::Branch)
            .await
            .expect_err("fork against a soft-deleted row must error");
        let _ = join.await;
        assert!(
            err.to_string().contains("not found") || err.to_string().contains("deleted"),
            "error should mention the missing/deleted row, got: {err}"
        );

        // No resurrection: exactly the original row remains, still soft-deleted,
        // still bound to S1 — no visible sibling was inserted, and the current
        // row was neither re-pointed at S2 nor `[Fork]`-prefixed.
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all.len(), 1, "no sibling row should have been inserted");
        let only = &all[0];
        assert_eq!(only.id, pre.id);
        assert!(
            only.deleted_at.is_some(),
            "the original row must stay soft-deleted"
        );
        assert_eq!(
            only.external_id.as_deref(),
            Some("session-S1"),
            "the deleted row must not be re-pointed at the forked session"
        );
        assert_eq!(
            only.title.as_deref(),
            Some("Doomed Topic"),
            "the deleted row must not gain a [Fork] prefix"
        );
    }

    #[tokio::test]
    async fn fork_session_rejects_unbound_connection() {
        // Without a linked conversation_id the sibling row would orphan S1
        // history (no row to point at it). fork_session must refuse early —
        // BEFORE sending the Fork command to the agent, so we don't burn an
        // ACP round-trip on a request we can't persist.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c-unbound".into(), fake_connection("c-unbound", None));
        }
        let err = mgr
            .fork_session(&db, "c-unbound", None, None, None, ForkMode::Branch)
            .await
            .expect_err("unbound fork must error");
        assert!(
            err.to_string().contains("linked conversation row"),
            "error should mention missing linkage, got: {err}"
        );
    }

    #[tokio::test]
    async fn fork_session_links_unbound_row_from_caller_ids() {
        // Bug #2: a conversation opened from history resumes via `session_id`
        // but its row isn't bound to the connection until the first prompt
        // fires `ConversationLinked`. A fork-send forks BEFORE that prompt, so
        // fork_session must adopt the caller-supplied (conversation_id,
        // folder_id) and succeed — instead of rejecting as unlinked (which is
        // exactly what the user hit forking a conversation opened from history).
        use crate::acp::connection::ConnectionCommand;
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-relink").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("History".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();

        // A connection with NO linked conversation_id — mirrors a fresh resume
        // of a historical conversation that hasn't sent a prompt yet.
        let (tx, mut rx) = mpsc::channel::<ConnectionCommand>(4);
        let mut state = SessionState::new(
            "c-relink".to_string(),
            AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = None;
        state.status = ConnectionStatus::Connected;
        // A synthetic connection stands for one whose session is open — the
        // row's own, which it resumed.
        state.attach_phase = AttachPhase::Ready;
        state.external_id = Some("session-S1".to_string());
        let conn = AgentConnection {
            id: "c-relink".to_string(),
            agent_type: AgentType::ClaudeCode,
            owner_window_label: "test-window".to_string(),
            cmd_tx: tx,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            config_fingerprint: String::new(),
            last_observed_fingerprint: String::new(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
            attach_lifeline: crate::acp::connection::AttachLifeline::detached(),
        };
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c-relink".to_string(), conn);
        }
        let join = tokio::spawn(async move {
            while let Some(cmd) = rx.recv().await {
                if let ConnectionCommand::Fork { reply, .. } = cmd {
                    let _ = reply.send(Ok(crate::acp::types::ForkProtocolResult {
                        forked_session_id: "session-S2".to_string(),
                        original_session_id: "session-S1".to_string(),
                        inherited_selection: Default::default(),
                    }));
                    return;
                }
            }
        });

        let result = mgr
            .fork_session(
                &db,
                "c-relink",
                Some(pre.id),
                Some(folder_id),
                None,
                ForkMode::Branch,
            )
            .await
            .expect("fork must link the unbound row from caller ids and succeed");
        let _ = join.await;

        assert_eq!(result.forked_session_id, "session-S2");
        // The connection is now linked to the row...
        let linked = mgr.get_state("c-relink").await.expect("connection exists");
        assert_eq!(linked.read().await.conversation_id, Some(pre.id));
        // ...the current row is re-pointed to S2 with a `[Fork]` title...
        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.external_id.as_deref(), Some("session-S2"));
        assert_eq!(current.title.as_deref(), Some("[Fork] History"));
        // ...and a sibling preserves the pre-fork S1 history.
        let sibling = conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
            .await
            .unwrap();
        assert_eq!(sibling.external_id.as_deref(), Some("session-S1"));
    }

    /// A conversation row in `folder_id`, bound to `session`.
    async fn seed_forkable_row(
        db: &AppDatabase,
        folder_id: i32,
        title: &str,
        session: &str,
    ) -> i32 {
        let row = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some(title.into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, row.id, session, &[])
            .await
            .unwrap();
        row.id
    }

    #[tokio::test]
    async fn fork_session_refuses_a_connection_running_another_session() {
        // The reported failure. A tab opened a conversation before it knew the
        // row's session id, so its connection opened a brand-new session of
        // its own. "Fork from here" on one of the conversation's replies then
        // reached that connection with the conversation's ids: the row was
        // linked to it, and the agent was asked to fork the new, empty session
        // at a reply only the row's session has — "Session … not found". It
        // must be refused before anything happens: no link, no fork, the row
        // as it was.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-new-session").await;
        let row_id = seed_forkable_row(
            &db,
            folder_id,
            "alphabeita-shipping-economics",
            "session-of-the-row",
        )
        .await;
        let mgr = ConnectionManager::new();
        let mut rx =
            insert_live_connection(&mgr, "c-new-session", AgentType::ClaudeCode, None).await;
        mgr.get_state("c-new-session")
            .await
            .unwrap()
            .write()
            .await
            .external_id = Some("brand-new-session".to_string());

        let err = mgr
            .fork_session(
                &db,
                "c-new-session",
                Some(row_id),
                Some(folder_id),
                Some("msg_011Cg5dffugAmnK7g4Jii64j".to_string()),
                ForkMode::Branch,
            )
            .await
            .expect_err("a fork on a connection running another session must be refused");
        assert!(
            matches!(err, AcpError::ForkSessionMismatch(_)),
            "got {err:?}"
        );
        assert_eq!(err.code(), Some("fork_session_mismatch"));
        let message = err.to_string();
        assert!(
            message.contains("brand-new-session") && message.contains("session-of-the-row"),
            "the refusal names both sessions: {message}"
        );

        assert!(
            rx.try_recv().is_err(),
            "the agent must not be asked to fork"
        );
        let state = mgr.get_state("c-new-session").await.unwrap();
        assert_eq!(
            state.read().await.conversation_id,
            None,
            "the connection must not be linked to the row"
        );
        let row = conversation_service::get_by_id(&db.conn, row_id)
            .await
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("session-of-the-row"));
        assert_eq!(row.title.as_deref(), Some("alphabeita-shipping-economics"));
        let rows = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(rows.len(), 1, "no sibling row");
    }

    #[tokio::test]
    async fn fork_session_refuses_a_linked_connection_running_another_session() {
        // The second click of the same report: the first attempt had linked
        // the row to that connection, so this one came in linked. A link does
        // not make the connection's session the row's.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-linked-new").await;
        let row_id = seed_forkable_row(&db, folder_id, "Linked", "session-of-the-row").await;
        let mgr = ConnectionManager::new();
        let mut rx = insert_live_connection(&mgr, "c-linked", AgentType::ClaudeCode, None).await;
        {
            let state = mgr.get_state("c-linked").await.unwrap();
            let mut s = state.write().await;
            s.conversation_id = Some(row_id);
            s.external_id = Some("brand-new-session".to_string());
        }

        for (conversation_id, folder) in [(None, None), (Some(row_id), Some(folder_id))] {
            let err = mgr
                .fork_session(
                    &db,
                    "c-linked",
                    conversation_id,
                    folder,
                    None,
                    ForkMode::Branch,
                )
                .await
                .expect_err("a linked connection on another session must be refused");
            assert!(
                matches!(err, AcpError::ForkSessionMismatch(_)),
                "got {err:?}"
            );
        }
        assert!(
            rx.try_recv().is_err(),
            "the agent must not be asked to fork"
        );
        let row = conversation_service::get_by_id(&db.conn, row_id)
            .await
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("session-of-the-row"));
        assert_eq!(row.title.as_deref(), Some("Linked"));
        let rows = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(rows.len(), 1, "no sibling row");
    }

    #[tokio::test]
    async fn fork_session_refuses_a_connection_linked_to_another_conversation() {
        // Linked to one conversation, asked to fork another: the fork point is
        // named in the other's transcript, and the row moved to the fork would
        // be the wrong one.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-other-row").await;
        let linked_id = seed_forkable_row(&db, folder_id, "Linked", "session-linked").await;
        let asked_id = seed_forkable_row(&db, folder_id, "Asked", "session-asked").await;
        let mgr = ConnectionManager::new();
        let mut rx = insert_live_connection(&mgr, "c-other-row", AgentType::ClaudeCode, None).await;
        {
            let state = mgr.get_state("c-other-row").await.unwrap();
            let mut s = state.write().await;
            s.conversation_id = Some(linked_id);
            s.external_id = Some("session-linked".to_string());
        }

        let err = mgr
            .fork_session(
                &db,
                "c-other-row",
                Some(asked_id),
                Some(folder_id),
                Some("msg_in_the_asked_row".to_string()),
                ForkMode::Branch,
            )
            .await
            .expect_err("a connection linked to another conversation must be refused");
        assert!(
            matches!(err, AcpError::ForkSessionMismatch(_)),
            "got {err:?}"
        );
        assert!(
            rx.try_recv().is_err(),
            "the agent must not be asked to fork"
        );
        for (id, session) in [(linked_id, "session-linked"), (asked_id, "session-asked")] {
            let row = conversation_service::get_by_id(&db.conn, id).await.unwrap();
            assert_eq!(row.external_id.as_deref(), Some(session));
        }
    }

    #[tokio::test]
    async fn fork_session_still_forks_a_row_that_follows_a_cleared_transcript() {
        // After a Claude `/clear` the row names the new transcript while the
        // live ACP session keeps its id. That connection still runs the row's
        // session, and the fork goes ahead as before.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-cleared").await;
        let row_id = seed_forkable_row(&db, folder_id, "Cleared", "transcript-after-clear").await;
        let (mgr, join) =
            manager_with_fake_fork("c-cleared", row_id, "session-S2", "acp-session").await;
        {
            let state = mgr.get_state("c-cleared").await.unwrap();
            let mut s = state.write().await;
            s.external_id = Some("acp-session".to_string());
            s.transcript_aliases = vec!["transcript-after-clear".to_string()];
        }

        let result = mgr
            .fork_session(&db, "c-cleared", None, None, None, ForkMode::Branch)
            .await
            .expect("the live session is the row's: the fork goes ahead");
        let _ = join.await;
        assert_eq!(result.forked_session_id, "session-S2");
        let row = conversation_service::get_by_id(&db.conn, row_id)
            .await
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("session-S2"));
        let sibling = conversation_service::get_by_id(&db.conn, result.sibling_conversation_id)
            .await
            .unwrap();
        assert_eq!(
            sibling.external_id.as_deref(),
            Some("transcript-after-clear")
        );
    }

    // ---------- fork_session in edit mode (`ForkMode::Edit`) ----------
    //
    // Editing a past message forks at the reply just before it and sends the
    // edit there, so the fork has to end EXACTLY at that reply. Naming a reply
    // needs a readable transcript, which these tests don't have — so they pin
    // the refusal through `fork_session` and the row layout on
    // `persist_fork_outcome`, the one place that decides it.

    #[tokio::test]
    async fn fork_session_edit_refuses_an_unnameable_point_before_forking() {
        // A plain fork aimed at a turn it cannot name forks at the tail — but
        // the tail still holds the message being edited, so an edit sent there
        // would continue the ORIGINAL conversation. It must refuse instead, and
        // before the agent is asked to fork at all: nothing enqueued, nothing
        // written, and the connection left usable.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-strict").await;
        // No session bound, so the conversation reads back with no turns and
        // the named reply is nowhere in it.
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();

        let mgr = ConnectionManager::new();
        let conn_id = "c-edit-strict";
        let mut cmd_rx = insert_live_connection(&mgr, conn_id, AgentType::ClaudeCode, None).await;
        mgr.get_state(conn_id)
            .await
            .unwrap()
            .write()
            .await
            .conversation_id = Some(pre.id);

        // An unknown reply, and no reply named at all — under both kinds of
        // edit.
        for mode in [ForkMode::Edit, ForkMode::EditInPlace] {
            for turn_id in [Some("turn-1".to_string()), None] {
                let err = mgr
                    .fork_session(&db, conn_id, None, None, turn_id.clone(), mode)
                    .await
                    .expect_err("an edit must never fall back to a tail fork");
                assert!(
                    matches!(err, AcpError::ForkPointUnresolved(_)),
                    "{mode:?} {turn_id:?}: expected ForkPointUnresolved, got {err:?}"
                );
            }
        }

        assert!(
            cmd_rx.try_recv().is_err(),
            "a refused edit must NOT enqueue a Fork command"
        );
        let lock = mgr.clone_prompt_lock(conn_id).await.unwrap();
        assert!(
            lock.try_lock().is_ok(),
            "a refused edit must release prompt_lock so the connection stays usable"
        );
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all.len(), 1, "a refused edit inserts no sibling");
        assert_eq!(all[0].title.as_deref(), Some("Topic"));
    }

    #[tokio::test]
    async fn fork_session_branch_still_forks_an_unnameable_point_at_the_tail() {
        // The same unnameable turn under a plain "fork from here" keeps the old
        // contract: never refuse the click, fork at the tail.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-branch-tail").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();

        let (mgr, join) =
            manager_with_fake_fork("c-branch-tail", pre.id, "session-S2", "session-S1").await;
        mgr.fork_session(
            &db,
            "c-branch-tail",
            None,
            None,
            Some("turn-1".into()),
            ForkMode::Branch,
        )
        .await
        .expect("a plain fork never refuses the click");
        let sent = join.await.unwrap();
        assert!(sent.is_none(), "the Fork command must carry no fork point (tail)");
    }

    #[tokio::test]
    async fn fork_session_edit_keeps_the_title_and_marks_the_original_branch() {
        // The row the user is editing stays THE conversation: same name, no
        // `[Fork]` marker — only its session moves to S2. The name is locked,
        // because the forked transcript can carry a title of its own (the
        // `ClaudeCode` adapter's fork writes `<title> (fork)` into it as a
        // custom title) that the auto-title backfill would otherwise adopt. The
        // original branch moves to the sibling, named so the two can be told
        // apart, and locked because no transcript carries that name: unlocked,
        // the auto-title backfill would hand it the edited row's name again.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-titles").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            Some("feature/x".into()),
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        assert!(!pre.title_locked, "an auto-titled row starts unlocked");

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre.id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::Edit,
            None,
            false,
        )
        .await
        .expect("the edit layout persists");
        assert_ne!(sibling_id, pre.id, "sibling row must be a fresh row");

        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.external_id.as_deref(), Some("session-S2"));
        assert_eq!(current.title.as_deref(), Some("Topic"), "no [Fork] prefix");
        assert!(current.title_locked, "the kept name must outlive the backfill");
        // What the edited row's next detail load does with the title the
        // forked transcript carries: nothing.
        assert!(
            !conversation_service::refresh_auto_title(&db.conn, pre.id, "Topic (fork)".into())
                .await
                .unwrap(),
            "the forked transcript's own title must not rename the edited conversation"
        );
        assert_eq!(
            conversation_service::get_by_id(&db.conn, pre.id)
                .await
                .unwrap()
                .title
                .as_deref(),
            Some("Topic")
        );

        let sibling = conversation_service::get_by_id(&db.conn, sibling_id)
            .await
            .unwrap();
        assert_eq!(sibling.external_id.as_deref(), Some("session-S1"));
        assert_eq!(sibling.title.as_deref(), Some("Topic (before edit)"));
        assert!(sibling.title_locked, "the marker must outlive the backfill");
        assert_eq!(sibling.status, "pending_review");
        assert_eq!(sibling.folder_id, folder_id);
        assert_eq!(sibling.git_branch.as_deref(), Some("feature/x"));
        // What the sibling's first detail load does with the S1 transcript's
        // own title: nothing.
        assert!(
            !conversation_service::refresh_auto_title(&db.conn, sibling_id, "Topic".into())
                .await
                .unwrap(),
            "the auto-title backfill must not strip `(before edit)`"
        );
    }

    #[tokio::test]
    async fn fork_session_edit_keeps_a_renamed_title_and_does_not_stack_the_marker() {
        // A hand-picked name survives on the edited row with its lock, and a
        // second edit inside a branch that already says `(before edit)` must
        // not produce `(before edit) (before edit)`.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-rename").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("XXX".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::update_title(&db.conn, pre.id, "Plan (before edit)".into())
            .await
            .unwrap();

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre.id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::Edit,
            None,
            false,
        )
        .await
        .unwrap();

        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.title.as_deref(), Some("Plan (before edit)"));
        assert!(current.title_locked, "the rename's lock stays with the row");
        let sibling = conversation_service::get_by_id(&db.conn, sibling_id)
            .await
            .unwrap();
        assert_eq!(sibling.title.as_deref(), Some("Plan (before edit)"));
        assert!(sibling.title_locked);
    }

    #[tokio::test]
    async fn fork_session_edit_leaves_a_titleless_row_unlocked() {
        // Nothing to mark means nothing to protect: both rows stay open to the
        // auto-title backfill, so neither reads "Untitled" forever.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-untitled").await;
        let pre =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre.id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::Edit,
            None,
            false,
        )
        .await
        .unwrap();

        for id in [pre.id, sibling_id] {
            let row = conversation_service::get_by_id(&db.conn, id).await.unwrap();
            assert_eq!(row.title, None);
            assert!(!row.title_locked, "row {id} must stay open to the backfill");
        }
    }

    #[tokio::test]
    async fn fork_session_edit_marks_a_sibling_the_lifecycle_subscriber_already_made() {
        // The race `fork_session_adopts_a_sibling_the_lifecycle_subscriber_…`
        // covers, under an edit: the lifecycle side preserved S1 first, on a
        // row carrying the ORIGINAL title — the edited conversation's own name.
        // The edit must still mark the row it adopts, or the sidebar would show
        // two conversations with the same name and no way to tell them apart.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-raced").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        let preserved_id = conversation_service::bind_external_id(&db.conn, pre.id, "session-S2", &[])
            .await
            .unwrap()
            .expect("the lifecycle bind preserves S1");

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre.id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::Edit,
            None,
            false,
        )
        .await
        .expect("an edit must survive the lifecycle subscriber winning the race");

        assert_eq!(sibling_id, preserved_id, "the edit adopts the row holding S1");
        let adopted = conversation_service::get_by_id(&db.conn, preserved_id)
            .await
            .unwrap();
        assert_eq!(adopted.title.as_deref(), Some("Topic (before edit)"));
        assert!(adopted.title_locked);
        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.title.as_deref(), Some("Topic"));
        assert!(current.title_locked, "the edited row's name is locked here too");
        assert_eq!(
            conversation::Entity::find().all(&db.conn).await.unwrap().len(),
            2,
            "exactly two rows regardless of who won the race"
        );
    }

    /// What Codex is told after each kind of in-place fork of a Codex
    /// conversation (`acp::codex_threads`): both threads named after the rows
    /// the fork laid out, and the original archived when the edit hides it.
    #[tokio::test]
    async fn codex_threads_are_named_after_the_fork_layout() {
        use crate::acp::codex_threads::{after_in_place_fork, tests::take_recorded, ThreadChange};
        use crate::db::test_helpers;
        for (mode, forked_title, original_title, archived) in [
            (ForkMode::Branch, "[Fork] Topic", "Topic", false),
            (ForkMode::Edit, "Topic", "Topic (before edit)", false),
            (ForkMode::EditInPlace, "Topic", "Topic (before edit)", true),
        ] {
            let db = test_helpers::fresh_in_memory_db().await;
            let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-codex-threads").await;
            let pre = conversation_service::create(
                &db.conn,
                folder_id,
                AgentType::Codex,
                Some("Topic".into()),
                None,
            )
            .await
            .unwrap();
            conversation_service::bind_external_id(&db.conn, pre.id, "thread-S1", &[])
                .await
                .unwrap();
            let sibling_id = ConnectionManager::persist_fork_outcome(
                &db.conn,
                pre.id,
                "thread-S2".into(),
                "thread-S1".into(),
                mode,
                None,
                false,
            )
            .await
            .expect("the fork layout persists");
            take_recorded();

            after_in_place_fork(&db.conn, pre.id, sibling_id, mode == ForkMode::EditInPlace)
                .await;

            let mut expected = vec![
                (
                    "thread-S2".to_string(),
                    ThreadChange::Name(forked_title.into()),
                ),
                (
                    "thread-S1".to_string(),
                    ThreadChange::Name(original_title.into()),
                ),
            ];
            if archived {
                expected.push(("thread-S1".to_string(), ThreadChange::Archive));
            }
            assert_eq!(take_recorded(), expected, "{mode:?}");
        }
    }

    // ---------- fork_session in edit-in-place mode (`ForkMode::EditInPlace`) ----------
    //
    // The default edit: the same layout as `ForkMode::Edit`, with the row that
    // keeps the original branch born soft-deleted, so the user is left with the
    // one conversation they edited.

    /// Every conversation the sidebar would list, by id.
    async fn sidebar_ids(db: &AppDatabase) -> Vec<i32> {
        conversation_service::list_all(&db.conn, None, None, None, None, None, false)
            .await
            .unwrap()
            .into_iter()
            .map(|summary| summary.id)
            .collect()
    }

    /// A titled conversation on S1, pinned and with selectors recorded — the
    /// state an edit in place has to leave on the row untouched.
    async fn seed_edited_conversation(db: &AppDatabase, folder_id: i32) -> i32 {
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            Some("feature/x".into()),
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        conversation_service::update_pin(&db.conn, pre.id, true)
            .await
            .unwrap();
        let selectors = crate::models::ConversationSelection {
            mode_id: Some("plan".into()),
            composer_mode_id: None,
            config_values: [("model".to_string(), "haiku".to_string())]
                .into_iter()
                .collect(),
        };
        conversation_service::set_selector_state(&db.conn, pre.id, &selectors)
            .await
            .unwrap();
        pre.id
    }

    #[tokio::test]
    async fn fork_session_edit_in_place_continues_the_same_row_and_hides_the_original() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-in-place").await;
        let pre_id = seed_edited_conversation(&db, folder_id).await;
        let before = conversation_service::get_by_id(&db.conn, pre_id)
            .await
            .unwrap();

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre_id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::EditInPlace,
            None,
            false,
        )
        .await
        .expect("the in-place layout persists");
        assert_ne!(sibling_id, pre_id);

        // ONE conversation in the sidebar: the row being edited, same id.
        assert_eq!(sidebar_ids(&db).await, [pre_id]);

        // The same row, now on the forked session, with everything that hangs
        // off the row as it was: title, folder, branch, pin, selectors.
        let current = conversation_service::get_by_id(&db.conn, pre_id)
            .await
            .unwrap();
        assert_eq!(current.external_id.as_deref(), Some("session-S2"));
        assert_eq!(current.title.as_deref(), Some("Topic"));
        assert!(current.title_locked);
        assert_eq!(current.folder_id, folder_id);
        assert_eq!(current.git_branch.as_deref(), Some("feature/x"));
        assert_eq!(current.pinned_at, before.pinned_at, "the pin stays");
        let selectors = conversation_service::get_selector_state(&db.conn, pre_id)
            .await
            .unwrap()
            .expect("selectors kept");
        assert_eq!(selectors.mode_id.as_deref(), Some("plan"));
        assert_eq!(
            selectors.config_values.get("model").map(String::as_str),
            Some("haiku")
        );

        // A resume of the forked session finds this row; nothing live claims
        // the original any more.
        assert_eq!(
            conversation_service::find_live_id_for_session(
                &db.conn,
                "session-S2",
                AgentType::ClaudeCode
            )
            .await
            .unwrap(),
            Some(pre_id)
        );
        assert_eq!(
            conversation_service::find_live_id_for_session(
                &db.conn,
                "session-S1",
                AgentType::ClaudeCode
            )
            .await
            .unwrap(),
            None
        );

        // The original is kept, not destroyed: a soft-deleted row still holds
        // S1 under the `(before edit)` marker, unpinned.
        let hidden = conversation::Entity::find_by_id(sibling_id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("the original branch keeps its row");
        assert_eq!(hidden.external_id.as_deref(), Some("session-S1"));
        assert_eq!(hidden.title.as_deref(), Some("Topic (before edit)"));
        assert!(hidden.deleted_at.is_some(), "hidden from every live read");
        assert!(hidden.pinned_at.is_none());
        assert!(conversation_service::get_by_id(&db.conn, sibling_id)
            .await
            .is_err());

        // ...and restorable the way any deleted conversation is.
        assert!(
            conversation_service::restore_soft_deleted(&db.conn, sibling_id, folder_id)
                .await
                .unwrap()
        );
        let mut listed = sidebar_ids(&db).await;
        listed.sort_unstable();
        assert_eq!(listed, [pre_id, sibling_id]);
    }

    #[tokio::test]
    async fn fork_session_edit_keeping_the_original_leaves_it_in_the_sidebar() {
        // The setting that keeps the original: today's two-conversation layout.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-keep").await;
        let pre_id = seed_edited_conversation(&db, folder_id).await;

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre_id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::Edit,
            None,
            false,
        )
        .await
        .unwrap();

        let mut listed = sidebar_ids(&db).await;
        listed.sort_unstable();
        let mut expected = [pre_id, sibling_id];
        expected.sort_unstable();
        assert_eq!(listed, expected, "the original stays a visible conversation");
        let sibling = conversation_service::get_by_id(&db.conn, sibling_id)
            .await
            .unwrap();
        assert_eq!(sibling.title.as_deref(), Some("Topic (before edit)"));
        assert_eq!(sibling.external_id.as_deref(), Some("session-S1"));
    }

    #[tokio::test]
    async fn fork_session_edit_in_place_hides_a_sibling_the_lifecycle_subscriber_already_made() {
        // The lifecycle side preserved S1 first, as a LIVE row wearing the
        // edited conversation's own name. An in-place edit still ends with one
        // visible conversation: it marks that row and hides it.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-in-place-raced").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        let preserved_id =
            conversation_service::bind_external_id(&db.conn, pre.id, "session-S2", &[])
                .await
                .unwrap()
                .expect("the lifecycle bind preserves S1");
        assert_eq!(sidebar_ids(&db).await.len(), 2, "briefly two, before the edit lands");

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre.id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::EditInPlace,
            None,
            false,
        )
        .await
        .expect("an in-place edit survives the lifecycle subscriber winning the race");

        assert_eq!(sibling_id, preserved_id, "it adopts the row holding S1");
        assert_eq!(sidebar_ids(&db).await, [pre.id]);
        let hidden = conversation::Entity::find_by_id(preserved_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert!(hidden.deleted_at.is_some());
        assert_eq!(hidden.title.as_deref(), Some("Topic (before edit)"));
        assert_eq!(hidden.external_id.as_deref(), Some("session-S1"));
    }

    #[tokio::test]
    async fn fork_session_edit_in_place_moves_search_and_token_usage_to_the_forked_session() {
        // Both keep per-row copies of what the transcript said. After the swap
        // the row reads S2, so what it indexed from S1 — the replaced message
        // included — has to stop matching at once, and both have to read the
        // row again, from S2. The hidden original is read by neither.
        use crate::db::service::{message_search_service, token_usage_service};
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-in-place-index").await;
        let pre_id = seed_edited_conversation(&db, folder_id).await;
        let before = conversation::Entity::find_by_id(pre_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let replaced: crate::models::message::MessageTurn =
            serde_json::from_value(serde_json::json!({
                "id": "turn-2",
                "role": "user",
                "blocks": [{ "type": "text", "text": "the replaced wording" }],
                "timestamp": "2026-09-29T10:00:00Z",
            }))
            .unwrap();
        message_search_service::index_conversation(&db.conn, pre_id, before.updated_at, &[replaced])
            .await
            .unwrap();
        token_usage_service::replace_conversation_facts(&db.conn, pre_id, before.updated_at, &[])
            .await
            .unwrap();
        assert_eq!(
            message_search_service::search_messages(&db.conn, "replaced wording", 10)
                .await
                .unwrap()
                .len(),
            1
        );

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre_id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::EditInPlace,
            None,
            false,
        )
        .await
        .unwrap();

        // Search: the replaced text is gone straight away, and the row is due
        // to be indexed again — from the session it now holds.
        assert!(
            message_search_service::search_messages(&db.conn, "replaced wording", 10)
                .await
                .unwrap()
                .is_empty(),
            "the replaced message must not be found under the edited conversation"
        );
        let due: Vec<i32> = message_search_service::list_stale_conversations(
            &db.conn,
            chrono::Utc::now() + chrono::Duration::seconds(60),
            10,
        )
        .await
        .unwrap()
        .into_iter()
        .map(|c| c.id)
        .collect();
        assert_eq!(due, [pre_id], "re-indexed from S2; the hidden original never");

        // Token usage: the row's recorded usage is stale, so the next sync
        // re-reads it through its current external_id (S2); the hidden
        // original is not a candidate at all.
        let candidates = token_usage_service::list_sync_candidates(&db.conn)
            .await
            .unwrap();
        assert_eq!(
            candidates.iter().map(|c| c.id).collect::<Vec<_>>(),
            [pre_id]
        );
        let row = &candidates[0];
        assert_ne!(
            row.synced_source_updated_at,
            Some(row.updated_at),
            "the swap must leave the row's usage due for a re-read"
        );
        assert!(!candidates.iter().any(|c| c.id == sibling_id));
    }

    #[tokio::test]
    async fn fork_session_keeps_the_transcript_the_row_showed_after_a_clear() {
        // After a Claude `/clear` the row follows the new transcript T while
        // the ACP session — the id the fork reports as the original — stays
        // S1. The history the edit leaves behind is T's, so T is what the
        // (hidden) original must hold; S1 would be the pre-`/clear` history,
        // and T would end up held by no row at all.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-edit-after-clear").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Topic".into()),
            None,
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        // The rollover: same conversation, carried forward in place.
        conversation_service::bind_external_id(
            &db.conn,
            pre.id,
            "transcript-T",
            &["session-S1".to_string()],
        )
        .await
        .unwrap();

        let sibling_id = ConnectionManager::persist_fork_outcome(
            &db.conn,
            pre.id,
            "session-S2".into(),
            "session-S1".into(),
            ForkMode::EditInPlace,
            None,
            false,
        )
        .await
        .unwrap();

        let hidden = conversation::Entity::find_by_id(sibling_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(hidden.external_id.as_deref(), Some("transcript-T"));
        let current = conversation_service::get_by_id(&db.conn, pre.id)
            .await
            .unwrap();
        assert_eq!(current.external_id.as_deref(), Some("session-S2"));
    }

    #[tokio::test]
    async fn fork_session_edit_drops_the_interruption_of_the_branch_it_leaves() {
        // A turn cut off at the tail sits past every point an edit forks at:
        // the edited conversation never had it, so it must not be offered a
        // "Continue". A branch keeps the mark — it may fork at the tail.
        use crate::db::test_helpers;
        for (mode, kept) in [
            (ForkMode::EditInPlace, None),
            (ForkMode::Edit, None),
            (ForkMode::Branch, Some(ConversationTurnState::Interrupted)),
        ] {
            let db = test_helpers::fresh_in_memory_db().await;
            let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-interrupted").await;
            let pre_id = seed_edited_conversation(&db, folder_id).await;
            assert!(conversation_service::mark_turn_running(&db.conn, pre_id)
                .await
                .unwrap());
            assert!(conversation_service::mark_turn_interrupted(&db.conn, pre_id)
                .await
                .unwrap());

            ConnectionManager::persist_fork_outcome(
                &db.conn,
                pre_id,
                "session-S2".into(),
                "session-S1".into(),
                mode,
                None,
                false,
            )
            .await
            .unwrap();

            let row = conversation::Entity::find_by_id(pre_id)
                .one(&db.conn)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(row.turn_state, kept, "{mode:?}");
        }
    }

    #[tokio::test]
    async fn fork_broadcast_drops_the_hidden_original_from_every_sidebar() {
        // An in-place edit tells clients to DROP the original's row (the
        // lifecycle side may have announced it already); keeping it announces
        // it, as every fork always has.
        use crate::db::test_helpers;
        for (mode, sibling_kind) in [
            (ForkMode::EditInPlace, "deleted"),
            (ForkMode::Edit, "upsert"),
            (ForkMode::Branch, "upsert"),
        ] {
            let db = test_helpers::fresh_in_memory_db().await;
            let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-broadcast").await;
            let pre_id = seed_edited_conversation(&db, folder_id).await;
            let sibling_id = ConnectionManager::persist_fork_outcome(
                &db.conn,
                pre_id,
                "session-S2".into(),
                "session-S1".into(),
                mode,
                None,
                false,
            )
            .await
            .unwrap();

            let broadcaster = Arc::new(WebEventBroadcaster::new());
            let emitter = EventEmitter::test_web_only(broadcaster.clone());
            let mut rx = broadcaster.subscribe();
            ConnectionManager::broadcast_fork_rows(&emitter, &db.conn, pre_id, sibling_id, mode)
                .await;

            let first = rx.try_recv().expect("the edited row is announced");
            assert_eq!(first.payload["kind"], "upsert", "{mode:?}");
            assert_eq!(first.payload["summary"]["id"], pre_id, "{mode:?}");
            assert_eq!(
                first.payload["summary"]["external_id"], "session-S2",
                "{mode:?}"
            );
            let second = rx.try_recv().expect("the sibling is announced");
            assert_eq!(second.payload["kind"], sibling_kind, "{mode:?}");
            let sibling_ref = if sibling_kind == "deleted" {
                &second.payload["id"]
            } else {
                &second.payload["summary"]["id"]
            };
            assert_eq!(sibling_ref, sibling_id, "{mode:?}");
            assert!(rx.try_recv().is_err(), "{mode:?}: nothing else");
        }
    }

    // --- Fork from here while a turn is running ------------------------------
    //
    // `fork_to_new_conversation_with` is the whole mid-run path minus its two
    // outside effects — parsing the transcript, and forking in a new agent
    // process — which these tests hand in. What they pin is everything else:
    // which connection state it reads and never touches, the fork point it
    // settles, and the row it writes.

    fn mid_run_turn(
        id: &str,
        role: crate::models::message::TurnRole,
        text: &str,
        agent_message_id: Option<&str>,
    ) -> crate::models::message::MessageTurn {
        crate::models::message::MessageTurn {
            id: id.into(),
            role,
            blocks: vec![crate::models::message::ContentBlock::Text { text: text.into() }],
            timestamp: chrono::Utc::now(),
            usage: None,
            duration_ms: None,
            model: None,
            completed_at: None,
            agent_message_id: agent_message_id.map(str::to_string),
            spoken: false,
            rewind_block: None,
        }
    }

    /// A finished exchange, then the running turn's prompt and the first half
    /// of its reply — what the transcript holds mid-turn.
    fn mid_run_transcript() -> Vec<crate::models::message::MessageTurn> {
        use crate::models::message::TurnRole;
        vec![
            mid_run_turn("turn-0", TurnRole::User, "hi", None),
            mid_run_turn("turn-1", TurnRole::Assistant, "hello", Some("msg_01")),
            mid_run_turn("turn-2", TurnRole::User, "count slowly to 30", None),
            mid_run_turn("turn-3", TurnRole::Assistant, "1, 2, 3", Some("msg_02")),
        ]
    }

    /// A Claude Code conversation on session S1 with a live connection whose
    /// turn is still running. Returns the row and the connection's command
    /// receiver (kept so the test can see that nothing was sent on it).
    async fn seed_running_conversation(
        db: &AppDatabase,
        mgr: &ConnectionManager,
        conn_id: &str,
        agent_type: AgentType,
    ) -> (
        conversation::Model,
        tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand>,
    ) {
        use crate::db::test_helpers;
        let folder_id = test_helpers::seed_folder(db, "/tmp/fork-mid-run").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            agent_type,
            Some("Topic".into()),
            Some("main".into()),
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        let mut active: conversation::ActiveModel = conversation::Entity::find_by_id(pre.id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap()
            .into();
        active.kind = Set(ConversationKind::Chat);
        active.model = Set(Some("opus".into()));
        active.selector_state = Set(Some(r#"{"mode":"plan"}"#.into()));
        active.turn_state = Set(Some(ConversationTurnState::Running));
        active.critical = Set(true);
        active.update(&db.conn).await.unwrap();
        let pre = conversation::Entity::find_by_id(pre.id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();

        let cmd_rx = insert_live_connection(
            mgr,
            conn_id,
            agent_type,
            Some(PathBuf::from("/tmp/fork-mid-run")),
        )
        .await;
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            let mut s = state.write().await;
            s.conversation_id = Some(pre.id);
            s.external_id = Some("session-S1".into());
            s.turn_in_flight = true;
            s.status = ConnectionStatus::Prompting;
        }
        (pre, cmd_rx)
    }

    /// Stand-ins for the transcript parse and the forking agent process. The
    /// job the fork was handed lands in the returned cell.
    #[allow(clippy::type_complexity)]
    fn mid_run_io(
        turns: Vec<crate::models::message::MessageTurn>,
        fork_answer: Result<&'static str, &'static str>,
    ) -> (
        impl FnOnce(
            i32,
        ) -> std::future::Ready<
            Result<(Vec<crate::models::message::MessageTurn>, Option<String>), String>,
        >,
        impl FnOnce(MidRunForkJob) -> std::future::Ready<Result<String, AcpError>> + Send + 'static,
        Arc<std::sync::Mutex<Option<MidRunForkJob>>>,
    ) {
        let seen = Arc::new(std::sync::Mutex::new(None));
        let cell = seen.clone();
        let read = move |_conversation_id: i32| {
            std::future::ready(Ok((turns, Some("session-S1".to_string()))))
        };
        let fork = move |job: MidRunForkJob| {
            *cell.lock().unwrap() = Some(job);
            std::future::ready(
                fork_answer
                    .map(str::to_string)
                    .map_err(|e| AcpError::protocol(e.to_string())),
            )
        };
        (read, fork, seen)
    }

    #[tokio::test]
    async fn mid_run_fork_leaves_the_running_turn_and_its_prompt_lock_alone() {
        // The heart of it: the running turn's connection holds its prompt lock
        // (a send is being enqueued) and has a turn in flight. The in-place
        // fork would wait for the lock and then refuse; this one must finish
        // without ever waiting on it, send nothing on the connection, and
        // leave its row exactly as it was.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-mid-run";
        let (pre, mut cmd_rx) =
            seed_running_conversation(&db, &mgr, conn_id, AgentType::ClaudeCode).await;
        let lock = mgr.clone_prompt_lock(conn_id).await.unwrap();
        let _held = lock.clone().lock_owned().await;

        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok("session-S2"));
        let info = tokio::time::timeout(
            Duration::from_secs(5),
            mgr.fork_to_new_conversation_with(&db, conn_id, None, "turn-1", read, fork),
        )
        .await
        .expect("must not wait on the running connection's prompt lock")
        .expect("a finished reply forks mid-run");

        // The fork the agent process was asked for.
        let job = seen.lock().unwrap().take().expect("forked");
        assert_eq!(job.source_session_id, "session-S1");
        let point = job.fork_point.as_ref().expect("a named reply");
        assert_eq!(point.message_id, "msg_01");
        assert_eq!(
            point.message_fingerprint.as_deref(),
            Some(crate::acp::fork::fingerprint_agent_message("hello").as_str())
        );
        assert_eq!(job.working_dir.as_deref(), Some("/tmp/fork-mid-run"));
        assert_eq!(job.owner_window_label, "test-window");
        assert_eq!(job.agent_type, AgentType::ClaudeCode);

        // The running connection: nothing sent, still mid-turn.
        assert!(cmd_rx.try_recv().is_err(), "nothing is sent to the running turn");
        let state = mgr.get_state(conn_id).await.unwrap();
        {
            let s = state.read().await;
            assert!(s.turn_in_flight);
            assert_eq!(s.conversation_id, Some(pre.id));
            assert_eq!(s.external_id.as_deref(), Some("session-S1"));
        }

        // The original row, to the byte.
        let after = conversation::Entity::find_by_id(pre.id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after, pre, "the running conversation's row is not touched");

        // The new row.
        assert_eq!(info.forked_session_id, "session-S2");
        assert_eq!(info.original_session_id, "session-S1");
        assert_ne!(info.conversation_id, pre.id);
        assert_eq!(info.folder_id, pre.folder_id);
        assert_eq!(info.title.as_deref(), Some("[Fork] Topic"));
        let row = conversation::Entity::find_by_id(info.conversation_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("session-S2"));
        assert_eq!(row.title.as_deref(), Some("[Fork] Topic"));
        assert!(row.title_locked, "the `[Fork]` marker is no transcript's");
        assert_eq!(row.status, ConversationStatus::PendingReview);
        assert_eq!(row.turn_state, None, "nothing runs on the fork yet");
        assert_eq!(row.kind, ConversationKind::Chat, "same sidebar group");
        assert_eq!(row.agent_type, pre.agent_type);
        assert_eq!(row.git_branch.as_deref(), Some("main"));
        assert_eq!(row.model.as_deref(), Some("opus"));
        assert_eq!(
            row.selector_state, pre.selector_state,
            "the fork opens with the selectors the original had"
        );
        assert!(!row.critical, "critical tracking stays with the original");
        assert_eq!(row.auto_resume, None);
        assert_eq!(row.deleted_at, None);
    }

    #[tokio::test]
    async fn mid_run_fork_refuses_the_reply_still_being_written() {
        // The reply after the running turn's prompt is unfinished: it is
        // refused before any agent process is launched, and nothing is
        // written.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-mid-run-tail";
        let (pre, _cmd_rx) =
            seed_running_conversation(&db, &mgr, conn_id, AgentType::ClaudeCode).await;

        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok("session-S2"));
        let err = mgr
            .fork_to_new_conversation_with(&db, conn_id, None, "turn-3", read, fork)
            .await
            .expect_err("the running reply is not a fork point");
        assert!(matches!(err, AcpError::ForkPointUnresolved(_)), "got {err:?}");
        assert!(seen.lock().unwrap().is_none(), "no agent process was asked to fork");
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all, vec![pre], "nothing written");
    }

    #[tokio::test]
    async fn mid_run_fork_is_refused_for_an_agent_that_forks_only_between_turns() {
        // Codex's fork is not shown safe against a rollout another process is
        // still writing (see `forks_while_running`): refused up front, with
        // the error that tells the user to wait for the turn.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-mid-run-codex";
        let (pre, _cmd_rx) = seed_running_conversation(&db, &mgr, conn_id, AgentType::Codex).await;

        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok("session-S2"));
        let err = mgr
            .fork_to_new_conversation_with(&db, conn_id, None, "turn-1", read, fork)
            .await
            .expect_err("codex waits for the turn to end");
        assert!(matches!(err, AcpError::ForkNeedsIdle), "got {err:?}");
        assert!(seen.lock().unwrap().is_none());
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all, vec![pre]);
    }

    #[tokio::test]
    async fn mid_run_fork_that_fails_writes_no_row() {
        // The agent process could not fork (here: it answered an error). No
        // row may point at a session that does not exist.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-mid-run-fail";
        let (pre, _cmd_rx) =
            seed_running_conversation(&db, &mgr, conn_id, AgentType::ClaudeCode).await;

        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Err("invalid params"));
        let err = mgr
            .fork_to_new_conversation_with(&db, conn_id, None, "turn-1", read, fork)
            .await
            .expect_err("the fork failed");
        assert!(err.to_string().contains("invalid params"), "{err}");
        assert!(seen.lock().unwrap().is_some(), "the fork was attempted");
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all, vec![pre]);
    }

    #[tokio::test]
    async fn mid_run_fork_after_the_turn_ended_forks_the_newest_reply() {
        // A click that raced the end of the turn: nothing runs any more, so
        // every reply is finished — the newest one included — and it still
        // lands in a new conversation.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-mid-run-ended";
        let (pre, _cmd_rx) =
            seed_running_conversation(&db, &mgr, conn_id, AgentType::ClaudeCode).await;
        mgr.get_state(conn_id).await.unwrap().write().await.turn_in_flight = false;

        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok("session-S2"));
        let info = mgr
            .fork_to_new_conversation_with(&db, conn_id, None, "turn-3", read, fork)
            .await
            .expect("an ended turn's reply is finished");
        assert_eq!(
            seen.lock().unwrap().take().unwrap().fork_point.unwrap().message_id,
            "msg_02"
        );
        assert_ne!(info.conversation_id, pre.id);
    }

    #[tokio::test]
    async fn mid_run_fork_names_an_untitled_original_nothing_and_broadcasts_it() {
        // No `[Fork]` marker without a title to mark, and the row stays open
        // to the auto-title backfill. Either way every sidebar hears of it.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/fork-mid-run-untitled").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap();
        let row =
            ConnectionManager::record_fork_to_new_conversation(&db.conn, pre.id, "session-S2")
                .await
                .unwrap();
        assert_eq!(row.title, None);
        assert!(!row.title_locked);

        // A `[Fork]` original is forked again without stacking the marker,
        // numbered past the `[Fork] Topic` that already exists.
        let mut active: conversation::ActiveModel = row.clone().into();
        active.title = Set(Some("[Fork] Topic".into()));
        let forked_once = active.update(&db.conn).await.unwrap();
        let twice = ConnectionManager::record_fork_to_new_conversation(
            &db.conn,
            forked_once.id,
            "session-S3",
        )
        .await
        .unwrap();
        assert_eq!(twice.title.as_deref(), Some("[Fork-2] Topic"));

        // Through the full path, the new row is announced on the source
        // connection's emitter.
        let mgr = ConnectionManager::new();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let conn_id = "c-mid-run-broadcast";
        let (_pre, _cmd_rx) =
            seed_running_conversation(&db, &mgr, conn_id, AgentType::ClaudeCode).await;
        mgr.connections.lock().await.get_mut(conn_id).unwrap().emitter =
            EventEmitter::test_web_only(broadcaster.clone());
        let (read, fork, _seen) = mid_run_io(mid_run_transcript(), Ok("session-S4"));
        let info = mgr
            .fork_to_new_conversation_with(&db, conn_id, None, "turn-1", read, fork)
            .await
            .unwrap();
        let event = rx.try_recv().expect("the new row is announced");
        assert_eq!(event.payload["kind"], "upsert");
        assert_eq!(event.payload["summary"]["id"], info.conversation_id);
        assert_eq!(event.payload["summary"]["external_id"], "session-S4");
    }

    // --- Fork on a whole conversation ----------------------------------------
    //
    // `fork_conversation_to_new_conversation_with` takes a conversation id
    // alone. With no connection open on it, everything comes off its row.

    /// A Claude Code conversation on session S1 that nothing has open: pinned,
    /// critical, with a model and a mode.
    async fn seed_closed_conversation(db: &AppDatabase, agent_type: AgentType) -> conversation::Model {
        use crate::db::test_helpers;
        let folder_id = test_helpers::seed_folder(db, "/tmp/fork-conversation").await;
        let pre = conversation_service::create(
            &db.conn,
            folder_id,
            agent_type,
            Some("Topic".into()),
            Some("main".into()),
        )
        .await
        .unwrap();
        conversation_service::bind_external_id(&db.conn, pre.id, "session-S1", &[])
            .await
            .unwrap();
        let mut active: conversation::ActiveModel = conversation::Entity::find_by_id(pre.id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap()
            .into();
        active.model = Set(Some("opus".into()));
        active.selector_state = Set(Some(r#"{"mode":"plan"}"#.into()));
        active.critical = Set(true);
        active.pinned_at = Set(Some(chrono::Utc::now()));
        active.pin_order = Set(Some(0));
        active.update(&db.conn).await.unwrap();
        conversation::Entity::find_by_id(pre.id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap()
    }

    /// A session moved to another project without its files forks where it
    /// still runs (`working_dir`); a worktree it once ran in that is gone
    /// falls back to its folder, where the agent would look for it anyway —
    /// not the missing directory the fork used to be sent to.
    #[tokio::test]
    async fn conversation_fork_with_nothing_open_runs_where_the_session_runs() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let pre = seed_closed_conversation(&db, AgentType::ClaudeCode).await;
        let runs_in = tempfile::tempdir().unwrap();
        let runs_in = runs_in.path().to_string_lossy().to_string();
        for (origin, expected, forked) in [
            (runs_in.clone(), runs_in.as_str(), "session-S2"),
            (
                "/tmp/fork-conversation-removed-worktree".to_string(),
                "/tmp/fork-conversation",
                "session-S3",
            ),
        ] {
            let mut active: conversation::ActiveModel = conversation::Entity::find_by_id(pre.id)
                .one(&db.conn)
                .await
                .unwrap()
                .unwrap()
                .into();
            active.origin_cwd = Set(Some(origin));
            active.update(&db.conn).await.unwrap();
            // Each fork answers a session of its own: a row holds one.
            let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok(forked));
            mgr.fork_conversation_to_new_conversation_with(
                &db,
                pre.id,
                "window-a".into(),
                EventEmitter::Noop,
                read,
                fork,
            )
            .await
            .expect("forks");
            let job = seen.lock().unwrap().take().expect("forked");
            assert_eq!(job.working_dir.as_deref(), Some(expected));
        }
    }

    #[tokio::test]
    async fn conversation_fork_with_nothing_open_copies_it_into_a_new_row() {
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let pre = seed_closed_conversation(&db, AgentType::ClaudeCode).await;
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();

        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok("session-S2"));
        let info = mgr
            .fork_conversation_to_new_conversation_with(
                &db,
                pre.id,
                "window-a".into(),
                EventEmitter::test_web_only(broadcaster.clone()),
                read,
                fork,
            )
            .await
            .expect("an idle conversation forks");

        // Its latest reply, from its own session, in its folder's directory,
        // under the caller's window — and no connection was opened for it.
        let job = seen.lock().unwrap().take().expect("forked");
        assert_eq!(job.agent_type, AgentType::ClaudeCode);
        assert_eq!(job.source_session_id, "session-S1");
        assert_eq!(job.fork_point.expect("a named reply").message_id, "msg_02");
        assert_eq!(job.working_dir.as_deref(), Some("/tmp/fork-conversation"));
        assert_eq!(job.owner_window_label, "window-a");
        assert!(mgr.connections.lock().await.is_empty());

        let after = conversation::Entity::find_by_id(pre.id).one(&db.conn).await.unwrap();
        assert_eq!(after, Some(pre.clone()), "the original is not touched");

        assert_eq!(info.forked_session_id, "session-S2");
        assert_eq!(info.original_session_id, "session-S1");
        assert_eq!(info.folder_id, pre.folder_id);
        assert_eq!(info.title.as_deref(), Some("[Fork] Topic"));
        let row = conversation::Entity::find_by_id(info.conversation_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.folder_id, pre.folder_id);
        assert_eq!(row.external_id.as_deref(), Some("session-S2"));
        assert_eq!(row.title.as_deref(), Some("[Fork] Topic"));
        assert_eq!(row.selector_state, pre.selector_state, "same mode and model");
        assert_eq!(row.model, pre.model);
        assert!(!row.critical, "the fork starts unwatched");
        assert_eq!(row.pinned_at, None, "and unpinned");
        assert_eq!(row.pin_order, None);
        let event = rx.try_recv().expect("the new row is announced");
        assert_eq!(event.payload["summary"]["id"], info.conversation_id);

        // Forked again, it is numbered past the first fork.
        let (read, fork, _) = mid_run_io(mid_run_transcript(), Ok("session-S3"));
        let again = mgr
            .fork_conversation_to_new_conversation_with(
                &db,
                pre.id,
                "window-a".into(),
                EventEmitter::Noop,
                read,
                fork,
            )
            .await
            .unwrap();
        assert_eq!(again.title.as_deref(), Some("[Fork-2] Topic"));
    }

    #[tokio::test]
    async fn conversation_fork_refuses_a_conversation_with_no_finished_reply() {
        use crate::db::test_helpers;
        use crate::models::message::TurnRole;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let pre = seed_closed_conversation(&db, AgentType::ClaudeCode).await;

        let only_a_prompt = vec![mid_run_turn("turn-0", TurnRole::User, "hi", None)];
        let (read, fork, seen) = mid_run_io(only_a_prompt, Ok("session-S2"));
        let err = mgr
            .fork_conversation_to_new_conversation_with(
                &db,
                pre.id,
                "w".into(),
                EventEmitter::Noop,
                read,
                fork,
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains(crate::acp::fork::NO_FINISHED_REPLY), "{err}");
        assert!(seen.lock().unwrap().is_none(), "no agent process was asked to fork");

        // A row that never reached an agent session has no reply either.
        let draft = conversation_service::create(
            &db.conn,
            pre.folder_id,
            AgentType::ClaudeCode,
            None,
            None,
        )
        .await
        .unwrap();
        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok("session-S2"));
        let err = mgr
            .fork_conversation_to_new_conversation_with(
                &db,
                draft.id,
                "w".into(),
                EventEmitter::Noop,
                read,
                fork,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::ForkPointUnresolved(_)), "got {err:?}");
        assert!(seen.lock().unwrap().is_none());
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all.len(), 2, "nothing written");
    }

    #[tokio::test]
    async fn conversation_fork_of_an_agent_that_cannot_fork_writes_nothing() {
        // An agent codeg cannot name a reply for forks at the tail between
        // turns; one whose adapter has no `session/fork` says so, and nothing
        // is left behind.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let pre = seed_closed_conversation(&db, AgentType::Gemini).await;
        let seen = Arc::new(std::sync::Mutex::new(None));
        let cell = seen.clone();
        let (read, _, _) = mid_run_io(mid_run_transcript(), Ok("unused"));
        let fork = move |job: MidRunForkJob| {
            *cell.lock().unwrap() = Some(job);
            std::future::ready(Err::<String, _>(AcpError::ForkUnsupported))
        };
        let err = mgr
            .fork_conversation_to_new_conversation_with(
                &db,
                pre.id,
                "w".into(),
                EventEmitter::Noop,
                read,
                fork,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::ForkUnsupported), "got {err:?}");
        let job = seen.lock().unwrap().take().expect("the agent was asked");
        assert!(job.fork_point.is_none(), "a tail fork");
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all, vec![pre], "nothing written");
    }

    #[tokio::test]
    async fn conversation_fork_of_a_running_turn_follows_the_live_adapter() {
        use crate::db::test_helpers;
        // Claude Code forks at the last reply before the running turn's
        // prompt, without waiting on the running connection's prompt lock.
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-conversation-fork";
        let (pre, mut cmd_rx) =
            seed_running_conversation(&db, &mgr, conn_id, AgentType::ClaudeCode).await;
        let lock = mgr.clone_prompt_lock(conn_id).await.unwrap();
        let held = lock.clone().lock_owned().await;
        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok("session-S2"));
        let info = tokio::time::timeout(
            Duration::from_secs(5),
            mgr.fork_conversation_to_new_conversation_with(
                &db,
                pre.id,
                "window-b".into(),
                EventEmitter::Noop,
                read,
                fork,
            ),
        )
        .await
        .expect("must not wait on the running connection's prompt lock")
        .unwrap();
        drop(held);
        let job = seen.lock().unwrap().take().unwrap();
        assert_eq!(job.fork_point.unwrap().message_id, "msg_01");
        assert_eq!(job.owner_window_label, "test-window", "the connection's window");
        assert!(cmd_rx.try_recv().is_err(), "nothing is sent to the running turn");
        assert!(mgr.get_state(conn_id).await.unwrap().read().await.turn_in_flight);
        assert_ne!(info.conversation_id, pre.id);
        let after = conversation::Entity::find_by_id(pre.id).one(&db.conn).await.unwrap();
        assert_eq!(after, Some(pre), "the running conversation's row is not touched");

        // Codex forks only between turns.
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (pre, _cmd_rx) = seed_running_conversation(&db, &mgr, conn_id, AgentType::Codex).await;
        let (read, fork, seen) = mid_run_io(mid_run_transcript(), Ok("session-S2"));
        let err = mgr
            .fork_conversation_to_new_conversation_with(
                &db,
                pre.id,
                "w".into(),
                EventEmitter::Noop,
                read,
                fork,
            )
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::ForkNeedsIdle), "got {err:?}");
        assert!(seen.lock().unwrap().is_none());
        let all = conversation::Entity::find().all(&db.conn).await.unwrap();
        assert_eq!(all, vec![pre], "nothing written");
    }

    #[tokio::test]
    async fn conversation_fork_between_turns_keeps_a_turn_from_starting_under_it() {
        // Codex open in a tab, idle: it forks, with the connection's prompt
        // lock held until the fork is recorded, and the turn gate free after.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-idle-codex";
        let (pre, mut cmd_rx) = seed_running_conversation(&db, &mgr, conn_id, AgentType::Codex).await;
        {
            let state = mgr.get_state(conn_id).await.unwrap();
            let mut s = state.write().await;
            s.turn_in_flight = false;
            s.status = ConnectionStatus::Connected;
        }
        let lock = mgr.clone_prompt_lock(conn_id).await.unwrap();
        let gate = lock.clone();
        let seen = Arc::new(std::sync::Mutex::new(None));
        let cell = seen.clone();
        let (read, _, _) = mid_run_io(mid_run_transcript(), Ok("unused"));
        let fork = move |job: MidRunForkJob| {
            *cell.lock().unwrap() = Some((job, gate.try_lock().is_err()));
            std::future::ready(Ok::<_, AcpError>("session-S2".to_string()))
        };
        let info = mgr
            .fork_conversation_to_new_conversation_with(
                &db,
                pre.id,
                "w".into(),
                EventEmitter::Noop,
                read,
                fork,
            )
            .await
            .expect("an idle Codex conversation forks");
        let (job, gated) = seen.lock().unwrap().take().unwrap();
        assert!(gated, "no prompt could start while the agent forked");
        assert!(lock.try_lock().is_ok(), "and the lock is free again");
        let point = job.fork_point.expect("a named reply");
        // Codex's item id for the reply, as the parser names it.
        assert_eq!(point.message_id, "msg_02");
        assert!(point.message_fingerprint.is_some());
        assert!(cmd_rx.try_recv().is_err());
        assert_eq!(info.title.as_deref(), Some("[Fork] Topic"));
        let after = conversation::Entity::find_by_id(pre.id).one(&db.conn).await.unwrap();
        assert_eq!(after, Some(pre));
    }

    // --- Fork while Pi runs a turn it started by itself -----------------------
    //
    // A sub-agent finishing or a job exiting wakes Pi with no prompt
    // (`acp::pi_meta`). The connection shows that run as its turn, so a fork
    // now is a mid-run fork, and the run starts where the detail endpoint
    // says it does (`pi_agent_turn_anchor`), not at the user's last message.

    /// The captured async sub-agent session (`tests/fixtures/pi_live`): Pi
    /// replied "LAUNCHED" (entry `e8e63c45`), then the sub-agent's completion
    /// woke it into a run whose reply is `caad67a7`.
    const PI_WOKEN_SESSION: &str = "01a1d126-9ac9-7728-9fa5-401873fae038";
    /// pi-acp's `startedAt` for that run (`async_run.jsonl`).
    const PI_WOKEN_STARTED_AT_MS: i64 = 1_794_510_341_024;

    /// A Pi conversation whose connection is running the run Pi started by
    /// itself, on a pi-acp that forks while a turn runs.
    async fn seed_woken_pi_run(
        db: &AppDatabase,
        mgr: &ConnectionManager,
        conn_id: &str,
    ) -> (
        conversation::Model,
        tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand>,
    ) {
        let (pre, cmd_rx) = seed_running_conversation(db, mgr, conn_id, AgentType::Pi).await;
        let state = mgr.get_state(conn_id).await.unwrap();
        let mut s = state.write().await;
        s.fork_strict_point = true;
        s.fork_while_running = true;
        s.pi_agent_turn_started_at =
            chrono::DateTime::from_timestamp_millis(PI_WOKEN_STARTED_AT_MS);
        assert!(s.pending_user_message.is_none(), "no prompt started it");
        drop(s);
        (pre, cmd_rx)
    }

    #[tokio::test]
    async fn fork_during_a_run_pi_started_by_itself_lands_before_its_wake() {
        use crate::db::test_helpers;
        use crate::models::message::TurnRole;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-pi-woken";
        let (pre, mut cmd_rx) = seed_woken_pi_run(&db, &mgr, conn_id).await;
        // The run has written its reply and not ended.
        let turns = crate::acp::connection::pi_live_tests::history(PI_WOKEN_SESSION).turns;
        let wake = turns
            .iter()
            .position(|t| matches!(t.role, TurnRole::System))
            .expect("the run's divider");
        let named = |entry: &str| {
            turns
                .iter()
                .find(|t| t.agent_message_id.as_deref() == Some(entry))
                .map(|t| t.id.clone())
                .unwrap()
        };
        let (before_wake, woken_reply) = (named("e8e63c45"), named("caad67a7"));
        assert_eq!(turns[wake - 1].id, before_wake);

        // "Fork from here" on the reply before the wake: what the phone's
        // Fork Session picks too.
        let (read, fork, seen) = mid_run_io(turns.clone(), Ok("session-S2"));
        mgr.fork_to_new_conversation_with(&db, conn_id, None, &before_wake, read, fork)
            .await
            .expect("the reply before the wake finished");
        let job = seen.lock().unwrap().take().expect("forked");
        assert_eq!(job.agent_type, AgentType::Pi);
        let point = job.fork_point.expect("a named reply");
        assert_eq!(point.message_id, "e8e63c45");

        // The run's own reply is still being written.
        let (read, fork, seen) = mid_run_io(turns.clone(), Ok("session-S3"));
        let err = mgr
            .fork_to_new_conversation_with(&db, conn_id, None, &woken_reply, read, fork)
            .await
            .expect_err("the woken run's reply is not a fork point");
        assert!(
            matches!(err, AcpError::ForkPointUnresolved(_)),
            "got {err:?}"
        );
        assert!(
            seen.lock().unwrap().is_none(),
            "no agent process was asked to fork"
        );

        // "Fork" on the whole conversation lands on the same reply.
        let (read, fork, seen) = mid_run_io(turns, Ok("session-S4"));
        mgr.fork_conversation_to_new_conversation_with(
            &db,
            pre.id,
            "w".into(),
            EventEmitter::Noop,
            read,
            fork,
        )
        .await
        .expect("Fork forks while Pi runs");
        let job = seen.lock().unwrap().take().expect("forked");
        let point = job.fork_point.expect("a named reply");
        assert_eq!(point.message_id, "e8e63c45");

        // The run goes on, untouched.
        assert!(
            cmd_rx.try_recv().is_err(),
            "nothing is sent to the running turn"
        );
        let state = mgr.get_state(conn_id).await.unwrap();
        let s = state.read().await;
        assert!(s.turn_in_flight);
        assert!(s.pi_agent_turn_started_at.is_some());
        let after = conversation::Entity::find_by_id(pre.id)
            .one(&db.conn)
            .await
            .unwrap();
        assert_eq!(
            after,
            Some(pre),
            "the running conversation's row is not touched"
        );
    }

    #[tokio::test]
    async fn fork_before_a_woken_pi_run_wrote_anything_takes_the_last_reply() {
        // No divider yet: none of the run is in the transcript, so every
        // reply there finished before it.
        use crate::db::test_helpers;
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let conn_id = "c-pi-woken-early";
        let (pre, _cmd_rx) = seed_woken_pi_run(&db, &mgr, conn_id).await;
        let turns =
            crate::acp::connection::pi_live_tests::history_before(PI_WOKEN_SESSION, "caad67a7")
                .turns;
        let last_reply = turns
            .iter()
            .rfind(|t| t.agent_message_id.is_some())
            .map(|t| t.id.clone())
            .unwrap();

        let (read, fork, seen) = mid_run_io(turns.clone(), Ok("session-S2"));
        mgr.fork_conversation_to_new_conversation_with(
            &db,
            pre.id,
            "w".into(),
            EventEmitter::Noop,
            read,
            fork,
        )
        .await
        .expect("Fork forks while Pi runs");
        let job = seen.lock().unwrap().take().expect("forked");
        let point = job.fork_point.expect("a named reply");
        assert_eq!(point.message_id, "e8e63c45");

        let (read, fork, seen) = mid_run_io(turns, Ok("session-S3"));
        mgr.fork_to_new_conversation_with(&db, conn_id, None, &last_reply, read, fork)
            .await
            .expect("the last reply finished before the run");
        let job = seen.lock().unwrap().take().expect("forked");
        let point = job.fork_point.expect("a named reply");
        assert_eq!(point.message_id, "e8e63c45");
    }

    // --- wait_for_session_options polling ----------------------------------
    //
    // These tests exercise the probe's wait loop directly by hand-seeding
    // `SessionState` on an injected connection. They avoid spawning a real
    // agent (which is what `probe_agent_options` itself would do) — the goal
    // is to lock in the three behaviors the public API depends on:
    //   1. ready+grace → Ok(snapshot) reflecting current state
    //   2. never-ready within timeout → Err(ProbeTimedOut), not Ok(empty)
    //   3. selectors_ready=true with empty options → Ok(empty snapshot)

    use crate::acp::types::{
        SessionConfigKindInfo, SessionConfigOptionInfo, SessionConfigSelectInfo, SessionModeInfo,
        SessionModeStateInfo,
    };

    fn sample_modes() -> SessionModeStateInfo {
        SessionModeStateInfo {
            current_mode_id: "default".into(),
            available_modes: vec![
                SessionModeInfo {
                    id: "default".into(),
                    name: "Default".into(),
                    description: None,
                },
                SessionModeInfo {
                    id: "yolo".into(),
                    name: "YOLO".into(),
                    description: None,
                },
            ],
        }
    }

    fn sample_config_options() -> Vec<SessionConfigOptionInfo> {
        vec![SessionConfigOptionInfo {
            id: "model".into(),
            name: "Model".into(),
            description: None,
            category: None,
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: "sonnet".into(),
                options: vec![],
                groups: vec![],
            }),
            recommended_value: None,
        }]
    }

    #[tokio::test]
    async fn wait_for_session_options_returns_snapshot_after_ready_plus_grace() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection(
            "probe-1",
            crate::models::agent::AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        // Seed the state the probe is waiting on. Done BEFORE the wait
        // starts so the very first poll already sees ready=true and only
        // the 500 ms grace period gates the return.
        {
            let state = mgr.get_state("probe-1").await.expect("state");
            let mut s = state.write().await;
            s.modes = Some(sample_modes());
            s.config_options = Some(sample_config_options());
            s.selectors_ready = true;
        }

        let start = std::time::Instant::now();
        let snapshot = mgr
            .wait_for_session_options("probe-1", Duration::from_secs(2))
            .await
            .expect("ready+grace path must return Ok");
        let elapsed = start.elapsed();

        assert!(
            elapsed >= Duration::from_millis(450),
            "expected ~500ms grace, observed {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_millis(1500),
            "should NOT wait the full 2s timeout, observed {elapsed:?}"
        );
        assert_eq!(snapshot.config_options.len(), 1);
        assert!(snapshot.modes.is_some());
    }

    #[tokio::test]
    async fn wait_for_session_options_times_out_when_selectors_never_ready() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection(
            "probe-2",
            crate::models::agent::AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        // Critical guarantee: even though `config_options` is `Some(...)`,
        // because `selectors_ready` is still false, the wait MUST timeout
        // and return Err — never Ok(empty) which would mislead the UI.
        {
            let state = mgr.get_state("probe-2").await.expect("state");
            let mut s = state.write().await;
            s.config_options = Some(vec![]);
            s.selectors_ready = false;
        }

        let err = mgr
            .wait_for_session_options("probe-2", Duration::from_millis(300))
            .await
            .expect_err("timeout path must return Err");
        assert!(
            matches!(err, AcpError::ProbeTimedOut),
            "expected ProbeTimedOut, got {err:?}"
        );
        assert_eq!(err.code(), Some("probe_timed_out"));
    }

    #[tokio::test]
    async fn wait_for_session_options_returns_empty_when_ready_with_no_options() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection(
            "probe-3",
            crate::models::agent::AgentType::ClaudeCode,
            None,
            EventEmitter::Noop,
        )
        .await;
        // Real outcome the UI renders as "agent has nothing to configure":
        // selectors_ready=true, modes=None, config_options=None. Must
        // succeed, not error — this is the path that distinguishes a
        // legitimately empty agent from an unresponsive one.
        {
            let state = mgr.get_state("probe-3").await.expect("state");
            let mut s = state.write().await;
            s.modes = None;
            s.config_options = None;
            s.selectors_ready = true;
        }

        let snapshot = mgr
            .wait_for_session_options("probe-3", Duration::from_secs(2))
            .await
            .expect("ready-empty path must return Ok, not Err");
        assert!(snapshot.modes.is_none());
        assert!(snapshot.config_options.is_empty());
    }

    #[tokio::test]
    async fn wait_for_session_options_unknown_connection_errors_immediately() {
        let mgr = ConnectionManager::new();
        let err = mgr
            .wait_for_session_options("does-not-exist", Duration::from_secs(5))
            .await
            .expect_err("missing connection must error");
        assert!(
            matches!(err, AcpError::ConnectionNotFound(_)),
            "expected ConnectionNotFound, got {err:?}"
        );
    }

    #[tokio::test]
    async fn apply_event_error_populates_last_error_snapshot() {
        // Directly drives SessionState::apply_event to assert the Error
        // arm now writes `last_error` (rather than being a no-op as it
        // was before). The probe path reads this to surface the
        // agent's own error message after cleanup runs.
        use crate::acp::session_state::SessionState;
        let mut s = SessionState::new(
            "c1".into(),
            crate::models::agent::AgentType::ClaudeCode,
            None,
            "test-window".into(),
            None,
        );
        assert!(s.last_error.is_none(), "fresh state has no error");

        s.apply_event(&AcpEvent::Error {
            message: "agent exploded".into(),
            agent_type: "claude_code".into(),
            code: Some("sdk_not_installed".into()),
            details: None,
            terminal: true,
        });
        let captured = s.last_error.as_ref().expect("error must be captured");
        assert_eq!(captured.message, "agent exploded");
        assert_eq!(captured.code.as_deref(), Some("sdk_not_installed"));

        // A second Error event overwrites — `last_error` is "latest",
        // not "first". Keeps post-mortem reads aligned with what the
        // user most recently observed on the event channel.
        s.apply_event(&AcpEvent::Error {
            message: "second failure".into(),
            agent_type: "claude_code".into(),
            code: None,
            details: None,
            terminal: true,
        });
        let captured = s.last_error.as_ref().unwrap();
        assert_eq!(captured.message, "second failure");
        assert!(captured.code.is_none());
    }

    // --- live feedback: submit gate + consume drain --------------------

    /// Make a test connection feedback-capable AND mid-turn (the happy state).
    async fn mark_feedback_ready(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.unwrap();
        let mut s = state.write().await;
        s.feedback_tool_available = true;
        s.turn_in_flight = true;
    }

    async fn set_feedback_tool_available(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.unwrap();
        state.write().await.feedback_tool_available = true;
    }

    #[tokio::test]
    async fn submit_feedback_rejected_when_tool_unavailable() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        // feedback_tool_available defaults false: the agent never got the tool
        // (e.g. its session started before the feature was enabled), even mid-turn.
        let state = mgr.get_state("c1").await.unwrap();
        state.write().await.turn_in_flight = true;
        let err = mgr.submit_feedback("c1", "note".into(), None).await.unwrap_err();
        assert!(matches!(err, AcpError::FeedbackDisabled));
        assert!(state.read().await.feedback.is_empty());
    }

    #[tokio::test]
    async fn submit_feedback_rejected_when_no_turn_in_flight() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        // Tool available but no turn in flight → nothing to steer.
        set_feedback_tool_available(&mgr, "c1").await;
        let err = mgr.submit_feedback("c1", "note".into(), None).await.unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn));
        // And nothing was appended.
        let state = mgr.get_state("c1").await.unwrap();
        assert!(state.read().await.feedback.is_empty());
    }

    #[tokio::test]
    async fn submit_feedback_missing_connection_errors() {
        let mgr = ConnectionManager::new();
        let err = mgr
            .submit_feedback("nope", "note".into(), None)
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::ConnectionNotFound(_)));
    }

    #[tokio::test]
    async fn submit_feedback_appends_when_turn_in_flight() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        let item = mgr
            .submit_feedback("c1", "  use UserService  ".into(), None)
            .await
            .unwrap();
        assert_eq!(item.status, FeedbackStatus::Pending);
        // Stored text is trimmed.
        assert_eq!(item.text, "use UserService");
        let state = mgr.get_state("c1").await.unwrap();
        let s = state.read().await;
        assert_eq!(s.feedback.len(), 1);
        assert_eq!(s.feedback[0].text, "use UserService");
    }

    #[tokio::test]
    async fn submit_feedback_rejects_empty_and_oversized() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        // Empty / whitespace-only → rejected, nothing appended.
        for empty in ["", "   ", "\n\t "] {
            let err = mgr.submit_feedback("c1", empty.into(), None).await.unwrap_err();
            assert!(matches!(err, AcpError::InvalidFeedback(_)));
        }
        // Oversized → rejected.
        let huge = "x".repeat(MAX_FEEDBACK_CHARS + 1);
        let err = mgr.submit_feedback("c1", huge, None).await.unwrap_err();
        assert!(matches!(err, AcpError::InvalidFeedback(_)));
        // Exactly at the bound is accepted.
        let at_bound = "y".repeat(MAX_FEEDBACK_CHARS);
        assert!(mgr.submit_feedback("c1", at_bound, None).await.is_ok());
        let state = mgr.get_state("c1").await.unwrap();
        assert_eq!(state.read().await.feedback.len(), 1, "only the valid note stuck");
    }

    // --- native steering (push channel) ----------------------------------

    async fn mark_native_steering_ready(mgr: &ConnectionManager, conn_id: &str) {
        let state = mgr.get_state(conn_id).await.unwrap();
        let mut s = state.write().await;
        s.native_steering_available = true;
        s.turn_in_flight = true;
    }

    /// Play the connection loop's role: receive one `Steer` command and reply
    /// the given outcome. Returns the blocks the command carried.
    fn answer_steer(
        mut rx: tokio::sync::mpsc::Receiver<ConnectionCommand>,
        outcome: Result<SteerOutcome, AcpError>,
    ) -> tokio::task::JoinHandle<Vec<PromptInputBlock>> {
        tokio::spawn(async move {
            match rx.recv().await {
                Some(ConnectionCommand::Steer { blocks, reply, .. }) => {
                    let _ = reply.send(outcome);
                    blocks
                }
                _ => panic!("expected a Steer command"),
            }
        })
    }

    /// A steer aimed at a turn that is over by the time it is admitted —
    /// the next is running — is refused before anything goes to the loop,
    /// and carries the turn it is aimed at to the loop when admitted.
    #[tokio::test]
    async fn a_steer_for_a_turn_that_ended_is_refused_at_admission() {
        let mgr = ConnectionManager::new();
        let mut rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        mgr.get_state("c1").await.unwrap().write().await.turns_completed = 4;
        let err = mgr
            .submit_feedback_for_turn("c1", "for the turn before".into(), None, Some(3))
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn));
        assert!(rx.try_recv().is_err(), "nothing went to the loop");
        let taken = tokio::spawn(async move {
            match rx.recv().await {
                Some(ConnectionCommand::Steer {
                    expect_turns_completed,
                    reply,
                    ..
                }) => {
                    let _ = reply.send(Ok(SteerOutcome::Injected));
                    expect_turns_completed
                }
                _ => panic!("expected a Steer command"),
            }
        });
        mgr.submit_feedback_for_turn("c1", "for this turn".into(), None, Some(4))
            .await
            .unwrap();
        assert_eq!(taken.await.unwrap(), Some(4), "the loop checks it again");
    }

    /// [`answer_steer`] for a test that submits more than once: answers `n`
    /// Steer commands with the same outcome. The loop is what makes concurrent
    /// submits resolvable — each waits on its own reply channel, so a
    /// single-shot answerer would leave the second one hanging.
    /// Takes a bare [`SteerOutcome`] (which is `Copy`) rather than the
    /// `Result` [`answer_steer`] accepts, because `AcpError` is not `Clone` and
    /// a repeated answerer has to hand out the same value more than once. No
    /// caller needs a repeated FAILURE.
    fn answer_steer_n(
        mut rx: tokio::sync::mpsc::Receiver<ConnectionCommand>,
        outcome: SteerOutcome,
        n: usize,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            for _ in 0..n {
                match rx.recv().await {
                    Some(ConnectionCommand::Steer { reply, .. }) => {
                        let _ = reply.send(Ok(outcome));
                    }
                    _ => panic!("expected a Steer command"),
                }
            }
        })
    }

    /// The note's instant must precede the injection reaching the agent. The
    /// adapter hands the text to the agent BEFORE it answers `injected`, so the
    /// agent can write its own transcript copy of the message while this call
    /// is still awaiting that answer. A note stamped on the way back would
    /// postdate the copy it caused, and the frontend — which folds a persisted
    /// copy away only when it postdates the injection, so that the same words
    /// sent in an earlier round are never hidden — would show the message both
    /// as a transcript turn and as a live one.
    #[tokio::test]
    async fn native_submit_stamps_the_note_before_the_agent_can_see_it() {
        let mgr = ConnectionManager::new();
        let mut rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        // Stand in for the adapter: note when the injection reached it (the
        // earliest instant the agent could record the message), then dawdle
        // before answering, as a real round-trip does.
        let fake_loop = tokio::spawn(async move {
            match rx.recv().await {
                Some(ConnectionCommand::Steer { reply, .. }) => {
                    let seen_by_agent = chrono::Utc::now();
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    let _ = reply.send(Ok(SteerOutcome::Injected));
                    seen_by_agent
                }
                _ => panic!("expected a Steer command"),
            }
        });

        let item = mgr
            .submit_feedback("c1", "use the other API".into(), None)
            .await
            .unwrap();
        let seen_by_agent = fake_loop.await.unwrap();
        assert!(
            item.created_at <= seen_by_agent,
            "created_at ({}) must precede the injection reaching the agent ({})",
            item.created_at,
            seen_by_agent
        );
    }

    #[tokio::test]
    async fn native_submit_injected_records_delivered_and_pull_stays_empty() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        // The pull tool coexists by design — and must see NOTHING (the
        // no-double-delivery invariant: native notes are Delivered from birth,
        // `read_pending_feedback` only returns Pending).
        set_feedback_tool_available(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let item = mgr.submit_feedback("c1", "  ship it  ".into(), None).await.unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        assert!(item.delivered_at.is_some());
        assert_eq!(item.text, "ship it");
        // The wire carried the trimmed text as a single block (a blocks-less
        // submit stays byte-identical to the historical text-only steer).
        assert_eq!(
            fake_loop.await.unwrap(),
            vec![PromptInputBlock::Text {
                text: "ship it".into()
            }]
        );
        // ...and so does the NOTE: a text-only steer records no block list, so
        // every consumer keeps rendering it from `text` alone. This is the
        // half that keeps the attachment support below from changing the
        // historical path.
        assert_eq!(item.blocks, None);

        let state = mgr.get_state("c1").await.unwrap();
        {
            let s = state.read().await;
            assert_eq!(s.feedback.len(), 1);
            assert_eq!(s.feedback[0].status, FeedbackStatus::Delivered);
            assert!(s.native_steering_available, "injected must not downgrade");
        }
        assert!(
            mgr.read_pending_feedback("c1").await.is_empty(),
            "a check_user_feedback pull must never re-deliver a natively-injected note"
        );
    }

    #[tokio::test]
    async fn native_submit_with_blocks_carries_the_draft_and_records_the_text() {
        // A draft with an image attachment steers as its full block list (the
        // wire payload) while the recorded note's `text` stays the display
        // form. The note ALSO carries the projected blocks, because `text` is
        // what the composer collapsed the attachment into: without them the
        // live transcript renders a sentence about an image where the image
        // should be, and only a reload (which reads the agent's own copy) puts
        // it back. Projection matches an ordinary prompt's `user_message`.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let draft = vec![
            PromptInputBlock::Text {
                text: "make it match this mock".into(),
            },
            PromptInputBlock::Image {
                data: "aGk=".into(),
                mime_type: "image/png".into(),
                uri: None,
            },
        ];
        let item = mgr
            .submit_feedback("c1", "make it match this mock".into(), Some(draft.clone()))
            .await
            .unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        assert_eq!(item.text, "make it match this mock");
        // The note carries the image, so the live transcript can render it at
        // the point the user sent it rather than waiting for a reload.
        assert_eq!(
            item.blocks,
            Some(vec![
                crate::acp::types::UserMessageBlock::Text {
                    text: "make it match this mock".into()
                },
                crate::acp::types::UserMessageBlock::Image {
                    data: "aGk=".into(),
                    mime_type: "image/png".into(),
                },
            ])
        );
        // The wire carried the caller's blocks verbatim, attachment included.
        assert_eq!(fake_loop.await.unwrap(), draft);
    }

    #[tokio::test]
    async fn a_draft_that_projects_to_text_alone_records_no_block_list() {
        // `blocks` means "this note carried more than its text". A draft whose
        // projection is text-only says nothing `text` does not, so recording a
        // list for it would put one on a note the field's contract calls
        // text-only — and the frontend would key its dedup on that list.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let item = mgr
            .submit_feedback(
                "c1",
                "just words".into(),
                Some(vec![PromptInputBlock::Text {
                    text: "just words".into(),
                }]),
            )
            .await
            .unwrap();

        assert_eq!(item.blocks, None);
        // The wire still carried what the caller sent — only the RECORD is
        // trimmed, so the agent's input is untouched.
        assert_eq!(
            fake_loop.await.unwrap(),
            vec![PromptInputBlock::Text {
                text: "just words".into()
            }]
        );
    }

    #[tokio::test]
    async fn steer_attachments_past_the_per_turn_budget_are_not_retained() {
        // The budget guards what OUTLIVES the event: `SessionState.feedback`,
        // which every snapshot is rebuilt from. So it is enforced at the append
        // — the single authorized writer, where the check and the push share
        // one critical section — not at the submit site, where a read, an agent
        // round-trip and a write would let two concurrent steers both pass it.
        //
        // Past the budget the note still DELIVERS and the event still carries
        // its blocks to whoever is attached right now; only the retained copy
        // drops them, so a reconnect renders it from `text` like any text-only
        // steer.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let huge = "A".repeat(MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN + 1);
        let item = mgr
            .submit_feedback(
                "c1",
                "one enormous screenshot".into(),
                Some(vec![PromptInputBlock::Image {
                    data: huge,
                    mime_type: "image/png".into(),
                    uri: None,
                }]),
            )
            .await
            .unwrap();

        assert_eq!(
            item.status,
            FeedbackStatus::Delivered,
            "over budget is not a rejection — the agent already has the content"
        );

        // The RETAINED note is the one that had to shed the attachment.
        let state = mgr.get_state("c1").await.unwrap();
        {
            let s = state.read().await;
            assert_eq!(s.feedback.len(), 1);
            assert_eq!(
                s.feedback[0].blocks, None,
                "an over-budget attachment must not be kept for the turn"
            );
            assert_eq!(s.feedback[0].text, "one enormous screenshot");
        }

        // And the wire was never trimmed: the budget governs what codeg KEEPS,
        // not what the agent receives.
        let sent = fake_loop.await.unwrap();
        assert!(matches!(
            sent.as_slice(),
            [PromptInputBlock::Image { data, .. }]
                if data.len() == MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN + 1
        ));
    }

    #[tokio::test]
    async fn concurrent_over_budget_steers_cannot_both_be_retained() {
        // The interleaving a submit-site check could not stop: two steers whose
        // attachments each fit the budget alone but not together. The append is
        // serialized by the state write lock, so the second one sees the first
        // already retained and sheds its own blocks.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer_n(rx, SteerOutcome::Injected, 2);

        // Two thirds of the budget each: either alone is admissible, the pair
        // is not.
        let half = "A".repeat((MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN / 3) * 2);
        let shot = |text: &str| {
            let data = half.clone();
            let text = text.to_string();
            let mgr = &mgr;
            async move {
                mgr.submit_feedback(
                    "c1",
                    text,
                    Some(vec![PromptInputBlock::Image {
                        data,
                        mime_type: "image/png".into(),
                        uri: None,
                    }]),
                )
                .await
                .unwrap()
            }
        };
        let (a, b) = tokio::join!(shot("first"), shot("second"));
        assert_eq!(a.status, FeedbackStatus::Delivered);
        assert_eq!(b.status, FeedbackStatus::Delivered);
        fake_loop.await.unwrap();

        let state = mgr.get_state("c1").await.unwrap();
        let s = state.read().await;
        assert_eq!(s.feedback.len(), 2, "both notes are still recorded");
        let retained: usize = s
            .feedback
            .iter()
            .filter_map(|f| f.blocks.as_deref())
            .map(crate::acp::feedback::attachment_bytes)
            .sum();
        assert!(
            retained <= MAX_FEEDBACK_ATTACHMENT_BYTES_PER_TURN,
            "the aggregate bound holds across concurrent steers: retained={retained}"
        );
        assert_eq!(
            s.feedback.iter().filter(|f| f.blocks.is_some()).count(),
            1,
            "exactly one of the pair keeps its attachment"
        );
    }

    #[test]
    fn a_steer_admitted_against_one_turn_does_not_ride_the_next_one() {
        // The guard `submit_feedback_native` applies across attachment
        // hydration — the one await between admission and the enqueue. The
        // loop's idle arm covers "the turn ended"; only this covers "the next
        // turn started", which would otherwise have the loop inject the note
        // into a turn the user never aimed at.
        //
        // Same turn throughout — the overwhelmingly common case.
        assert!(!steered_turn_changed(3, true, 3));
        // The turn ended and a NEW one started: still in flight, so the flag
        // alone says nothing. This is the case nothing else catches.
        assert!(steered_turn_changed(3, true, 4));
        // The turn simply ended (the loop's idle arm would also catch this).
        assert!(steered_turn_changed(3, false, 4));
        // A repeat `TurnComplete` double-counts; only inequality is read, so
        // the verdict is the same.
        assert!(steered_turn_changed(3, true, 5));
        // First turn of a connection: the counter starts at zero and carries
        // identity from the very first turn, with no "unknown" window.
        assert!(!steered_turn_changed(0, true, 0));
        assert!(steered_turn_changed(0, true, 1));
    }

    #[tokio::test]
    async fn turn_complete_moves_the_turn_identity_the_steer_guard_reads() {
        // The guard above is only as good as the counter under it: prove
        // `TurnComplete` — the single production clear of `turn_in_flight` —
        // is what moves it, so "the turn I was admitted against is over" is
        // observable even once a NEXT turn has set the flag again.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let state = mgr.get_state("c1").await.unwrap();
        let admitted = {
            let mut s = state.write().await;
            s.turn_in_flight = true;
            s.turns_completed
        };
        state.write().await.apply_event(&AcpEvent::TurnComplete {
            origin: Default::default(),
            session_id: "ext".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
        });
        // A next turn re-sets the flag, exactly as `send_prompt_inner` does.
        state.write().await.turn_in_flight = true;

        let s = state.read().await;
        assert!(
            steered_turn_changed(admitted, s.turn_in_flight, s.turns_completed),
            "an in-flight flag that belongs to the NEXT turn must not read as the admitted one"
        );
    }

    #[tokio::test]
    async fn pull_submit_with_blocks_rejects_instead_of_dropping_attachments() {
        // The pull tool delivers plain text, so a blocks-bearing note on a
        // pull-only session (native downgraded mid-race) must reject with
        // NoActiveTurn — the caller's queue fallback re-routes the whole
        // draft — rather than deliver the text and silently drop the image.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        let draft = vec![PromptInputBlock::Image {
            data: "aGk=".into(),
            mime_type: "image/png".into(),
            uri: None,
        }];
        let err = mgr
            .submit_feedback("c1", "1 attachment".into(), Some(draft))
            .await
            .unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn));
        // Nothing recorded: the content is still draft-owned.
        let state = mgr.get_state("c1").await.unwrap();
        assert!(state.read().await.feedback.is_empty());
        assert!(mgr.read_pending_feedback("c1").await.is_empty());
    }

    #[tokio::test]
    async fn native_submit_prompt_required_maps_to_no_active_turn_and_records_nothing() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::PromptRequired));

        let err = mgr.submit_feedback("c1", "note".into(), None).await.unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn));
        let _ = fake_loop.await;

        let state = mgr.get_state("c1").await.unwrap();
        let s = state.read().await;
        // Content was NOT consumed (honored opt-in): nothing recorded, and the
        // channel stays native — the caller resubmits as a normal prompt.
        assert!(s.feedback.is_empty());
        assert!(s.native_steering_available);
    }

    async fn open_permission_card(mgr: &ConnectionManager, conn_id: &str) {
        use crate::acp::session_state::PendingPermissionState;
        let state = mgr.get_state(conn_id).await.unwrap();
        state.write().await.pending_permission = Some(PendingPermissionState {
            request_id: "req-1".into(),
            tool_call_id: "tc-1".into(),
            tool_call: serde_json::json!({ "toolCallId": "tc-1", "title": "touch x" }),
            options: vec![],
            created_at: chrono::Utc::now(),
            queued: 0,
        });
    }

    /// codex aborts the turn on an approval's `cancel` answer and drops a note
    /// injected while the card was open, so the note is not steered: it gets
    /// the reroute an ended turn gets, and nothing reaches the loop.
    #[tokio::test]
    async fn native_codex_submit_under_an_open_permission_card_takes_the_queue() {
        let mgr = ConnectionManager::new();
        let mut rx = mgr
            .insert_test_connection_live("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        open_permission_card(&mgr, "c1").await;

        // Bounded: without the rule the submit would wait forever on a steer
        // reply nobody sends, and the test should fail rather than hang.
        let err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            mgr.submit_feedback("c1", "do it the other way".into(), None),
        )
        .await
        .expect("the submit must not wait on a steer")
        .unwrap_err();
        assert!(matches!(err, AcpError::NoActiveTurn), "{err:?}");
        assert!(
            matches!(
                rx.try_recv(),
                Err(tokio::sync::mpsc::error::TryRecvError::Empty)
            ),
            "no steer may go out while the card is open"
        );
        let state = mgr.get_state("c1").await.unwrap();
        let s = state.read().await;
        assert!(s.feedback.is_empty());
        assert!(s.native_steering_available, "the channel stays native");
    }

    /// Once the card is answered, codex steers again.
    #[tokio::test]
    async fn native_codex_submit_steers_once_no_card_is_open() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        open_permission_card(&mgr, "c1").await;
        mgr.get_state("c1")
            .await
            .unwrap()
            .write()
            .await
            .pending_permission = None;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let item = mgr
            .submit_feedback("c1", "ship it".into(), None)
            .await
            .unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        assert_eq!(
            fake_loop.await.unwrap(),
            vec![PromptInputBlock::Text {
                text: "ship it".into()
            }]
        );
    }

    /// The rule is codex's: Claude Code keeps steering through an open card.
    #[tokio::test]
    async fn native_claude_submit_still_steers_under_an_open_permission_card() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        open_permission_card(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));

        let item = mgr
            .submit_feedback("c1", "note".into(), None)
            .await
            .unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        let _ = fake_loop.await;
    }

    #[tokio::test]
    async fn native_submit_started_new_turn_records_delivered_and_downgrades_to_pull() {
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        set_feedback_tool_available(&mgr, "c1").await;
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::StartedNewTurn));

        // The adapter ignored the opt-in: content consumed → recorded
        // Delivered (never resent), and the session downgrades to pull.
        let item = mgr.submit_feedback("c1", "note one".into(), None).await.unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        let _ = fake_loop.await;
        let state = mgr.get_state("c1").await.unwrap();
        assert!(
            !state.read().await.native_steering_available,
            "startedNewTurn must downgrade native steering for the session"
        );

        // The NEXT note rides the pull path: lands Pending, no Steer command
        // (the loop receiver was consumed above — a native attempt would fail
        // on the dead channel, so an Ok(Pending) proves the pull branch ran).
        let second = mgr.submit_feedback("c1", "note two".into(), None).await.unwrap();
        assert_eq!(second.status, FeedbackStatus::Pending);
        let pending = mgr.read_pending_feedback("c1").await;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].text, "note two");
    }

    #[tokio::test]
    async fn native_submit_records_even_when_turn_settles_before_the_reply() {
        // The ungated-emit invariant: the adapter's `injected` reply is
        // authoritative even if `TurnComplete` lands first. A gated emit here
        // would misreport NoActiveTurn → the frontend would resend the same
        // text as a prompt → duplicate.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        let state = mgr.get_state("c1").await.unwrap();

        let state_for_loop = state.clone();
        let mut rx = rx;
        let fake_loop = tokio::spawn(async move {
            match rx.recv().await {
                Some(ConnectionCommand::Steer { reply, .. }) => {
                    // The turn settles BETWEEN the injection and the reply.
                    state_for_loop.write().await.turn_in_flight = false;
                    let _ = reply.send(Ok(SteerOutcome::Injected));
                }
                _ => panic!("expected a Steer command"),
            }
        });

        let item = mgr.submit_feedback("c1", "late note".into(), None).await.unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        let _ = fake_loop.await;
        assert_eq!(state.read().await.feedback.len(), 1);

        // The next turn's UserMessage clears the (turn-scoped) note — the
        // post-turn residue is bounded and harmless.
        state.write().await.apply_event(&AcpEvent::UserMessage {
            message_id: "m-next".into(),
            blocks: Vec::new(),
            spoken: false,
        });
        assert!(state.read().await.feedback.is_empty());
    }

    #[tokio::test]
    async fn native_submit_records_despite_caller_cancellation() {
        // Cancellation-shield regression, mirroring
        // `fork_persists_despite_caller_cancellation`: once `Steer` is
        // enqueued the adapter may consume the text regardless of caller
        // liveness, so the Delivered record + broadcast must not be tied to
        // the caller's future.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;

        let (go_tx, go_rx) = tokio::sync::oneshot::channel::<()>();
        let mut rx = rx;
        let fake_loop = tokio::spawn(async move {
            if let Some(ConnectionCommand::Steer { reply, .. }) = rx.recv().await {
                go_rx.await.ok(); // withhold the outcome until the caller is gone
                let _ = reply.send(Ok(SteerOutcome::Injected));
            }
            rx // keep the receiver alive
        });

        // Drive the submit under a short timeout: the shielded task enqueues
        // `Steer` and blocks on the withheld reply; the timeout DROPS this
        // caller future.
        let timed = tokio::time::timeout(
            std::time::Duration::from_millis(100),
            mgr.submit_feedback("c1", "shielded note".into(), None),
        )
        .await;
        assert!(
            timed.is_err(),
            "caller must be dropped before the withheld outcome is delivered"
        );

        // Release the outcome: the DETACHED task records the note anyway.
        go_tx.send(()).ok();
        let _ = fake_loop.await;
        let state = mgr.get_state("c1").await.unwrap();
        let mut recorded = false;
        for _ in 0..200 {
            {
                let s = state.read().await;
                if s.feedback.len() == 1 && s.feedback[0].status == FeedbackStatus::Delivered {
                    recorded = true;
                    break;
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(
            recorded,
            "native delivery must be recorded despite caller cancellation"
        );
    }

    #[tokio::test]
    async fn native_only_session_accepts_notes_without_the_pull_tool() {
        // The native channel needs no MCP companion (that's the point):
        // eligibility is channel-aware, not tool-only.
        let mgr = ConnectionManager::new();
        let rx = mgr
            .insert_test_connection_live("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_native_steering_ready(&mgr, "c1").await;
        // feedback_tool_available stays false.
        let fake_loop = answer_steer(rx, Ok(SteerOutcome::Injected));
        let item = mgr.submit_feedback("c1", "no tool needed".into(), None).await.unwrap();
        assert_eq!(item.status, FeedbackStatus::Delivered);
        let _ = fake_loop.await;
    }

    // --- ask_user_question: register / answer / cancel -------------------

    fn q_spec() -> Vec<QuestionSpec> {
        vec![crate::acp::question::QuestionSpec {
            id: "qa".into(),
            question: "Which approach?".into(),
            header: "Approach".into(),
            multi_select: false,
            options: vec![
                crate::acp::question::QuestionOption {
                    label: "A".into(),
                    description: String::new(),
                },
                crate::acp::question::QuestionOption {
                    label: "B".into(),
                    description: String::new(),
                },
            ],
            is_secret: false,
            allow_other: true,
        }]
    }

    #[tokio::test]
    async fn register_then_answer_question_resolves_and_clears() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cq", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let reg = mgr
            .register_question("cq", q_spec())
            .await
            .expect("registered");
        // SessionState reflects the pending question for snapshot recovery.
        assert!(mgr
            .get_state("cq")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_some());

        let answer = crate::acp::question::QuestionAnswer {
            answers: vec![crate::acp::question::QuestionAnswerItem {
                question_id: "qa".into(),
                labels: vec!["A".into()],
            }],
            declined: false,
        };
        mgr.answer_question("cq", &reg.question_id, answer)
            .await
            .unwrap();

        // The blocked listener's receiver resolves with the self-describing
        // outcome (question text joined in).
        let outcome = reg.answer_rx.await.expect("answer delivered");
        assert!(!outcome.declined);
        assert_eq!(outcome.answers.len(), 1);
        assert_eq!(outcome.answers[0].question, "Which approach?");
        assert_eq!(outcome.answers[0].selected, vec!["A".to_string()]);
        // pending_question cleared after resolve.
        assert!(mgr
            .get_state("cq")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_none());

        // Idempotent: answering an already-resolved id is a no-op success.
        mgr.answer_question("cq", &reg.question_id, Default::default())
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn cancel_question_clears_and_drops_sender() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cqx", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let reg = mgr.register_question("cqx", q_spec()).await.unwrap();
        mgr.cancel_question("cqx", &reg.question_id).await;
        // Dropping the sender surfaces to the parked listener as a recv error
        // (which it renders as a declined outcome).
        assert!(reg.answer_rx.await.is_err());
        assert!(mgr
            .get_state("cqx")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_none());
    }

    #[tokio::test]
    async fn cancel_questions_by_parent_drops_only_matching_connection() {
        // The run_connection teardown guard sweeps a tearing-down connection's
        // parked ask without touching other connections' pending questions.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("ca", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mgr.insert_test_connection("cb", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let reg_a = mgr.register_question("ca", q_spec()).await.unwrap();
        let reg_b = mgr.register_question("cb", q_spec()).await.unwrap();

        // Tear down only connection "ca".
        mgr.cancel_questions_by_parent("ca").await;

        // ca's parked listener is unblocked (sender dropped → recv error) and its
        // card cleared; cb is untouched.
        assert!(reg_a.answer_rx.await.is_err());
        assert!(mgr
            .get_state("ca")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_none());
        assert!(mgr
            .get_state("cb")
            .await
            .unwrap()
            .read()
            .await
            .pending_question
            .is_some());

        // cb still resolves normally afterwards.
        mgr.answer_question("cb", &reg_b.question_id, Default::default())
            .await
            .unwrap();
        assert!(reg_b.answer_rx.await.is_ok());
    }

    #[tokio::test]
    async fn register_then_answer_plan_approval_resolves_and_clears() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("pa", AgentType::Grok, None, EventEmitter::Noop)
            .await;
        let reg = mgr
            .register_plan_approval("pa", "call-1".into(), "# Plan\n- step".into())
            .await
            .expect("registered");
        // SessionState reflects the pending approval for snapshot recovery.
        {
            let state = mgr.get_state("pa").await.unwrap();
            let guard = state.read().await;
            let pending = guard.pending_plan_approval.as_ref().expect("pending set");
            assert_eq!(pending.plan_markdown, "# Plan\n- step");
            assert_eq!(pending.tool_call_id, "call-1");
        }

        mgr.answer_plan_approval(
            "pa",
            &reg.approval_id,
            crate::acp::plan_approval::PlanApprovalAnswer {
                decision: crate::acp::plan_approval::PlanApprovalDecision::RequestChanges,
                feedback: Some("use SSE".into()),
            },
        )
        .await
        .unwrap();

        // The blocked ext handler's receiver resolves with the user's decision.
        let got = reg.answer_rx.await.expect("answer delivered");
        assert_eq!(
            got.decision,
            crate::acp::plan_approval::PlanApprovalDecision::RequestChanges
        );
        assert_eq!(got.feedback.as_deref(), Some("use SSE"));
        // pending_plan_approval cleared after resolve.
        assert!(mgr
            .get_state("pa")
            .await
            .unwrap()
            .read()
            .await
            .pending_plan_approval
            .is_none());

        // Idempotent: answering an already-resolved id is a no-op success.
        mgr.answer_plan_approval(
            "pa",
            &reg.approval_id,
            crate::acp::plan_approval::PlanApprovalAnswer {
                decision: crate::acp::plan_approval::PlanApprovalDecision::Approve,
                feedback: None,
            },
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn register_plan_approval_refuses_second_pending_on_same_connection() {
        // At most one approval per connection (the agent is blocked in exit_plan_mode).
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("pa2", AgentType::Grok, None, EventEmitter::Noop)
            .await;
        let _reg = mgr
            .register_plan_approval("pa2", "c1".into(), "plan".into())
            .await
            .expect("first registers");
        assert!(mgr
            .register_plan_approval("pa2", "c2".into(), "plan2".into())
            .await
            .is_none());
    }

    #[tokio::test]
    async fn cancel_plan_approvals_by_parent_drops_sender_and_clears() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("pax", AgentType::Grok, None, EventEmitter::Noop)
            .await;
        let reg = mgr
            .register_plan_approval("pax", "c".into(), "plan".into())
            .await
            .unwrap();
        mgr.cancel_plan_approvals_by_parent("pax").await;
        // Dropping the sender surfaces to the parked handler as a recv error
        // (which it renders as a disconnect reply — plan mode stays active).
        assert!(reg.answer_rx.await.is_err());
        assert!(mgr
            .get_state("pax")
            .await
            .unwrap()
            .read()
            .await
            .pending_plan_approval
            .is_none());
    }

    #[tokio::test]
    async fn compensate_clears_card_when_entry_drained_before_request_emit() {
        // Regression for the teardown event-ordering race: register inserts, the
        // sweep drains the entry, THEN register's QuestionRequest emit lands. The
        // post-emit presence check must emit a compensating QuestionResolved so no
        // client keeps a card with no live backend waiter, and signal decline.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cc", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let (state, emitter) = mgr.get_state_and_emitter("cc").await.unwrap();

        // Simulate register's QuestionRequest emit for an entry that has already
        // been drained (never inserted here): the card shows, nothing is parked.
        emit_with_state(
            &state,
            &emitter,
            AcpEvent::QuestionRequest {
                question_id: "q1".into(),
                questions: q_spec(),
            },
        )
        .await;
        assert!(state.read().await.pending_question.is_some(), "card shown");

        // Missing entry → compensate clears the card and reports decline.
        assert!(
            mgr.compensate_if_question_drained("q1", &state, &emitter)
                .await,
            "missing entry is compensated"
        );
        assert!(
            state.read().await.pending_question.is_none(),
            "compensating QuestionResolved cleared the card"
        );

        // A genuinely-parked entry is left alone (no false compensation).
        let reg = mgr.register_question("cc", q_spec()).await.unwrap();
        assert!(
            !mgr.compensate_if_question_drained(&reg.question_id, &state, &emitter)
                .await,
            "present entry is not compensated"
        );
        assert!(state.read().await.pending_question.is_some());
    }

    #[tokio::test]
    async fn register_question_unknown_connection_is_none() {
        let mgr = ConnectionManager::new();
        assert!(mgr.register_question("nope", q_spec()).await.is_none());
    }

    /// codex's async question (codex-acp 2.6.0) leaves the turn running, so a
    /// question the agent asks while it is open replaces it instead of being
    /// refused unseen. It never displaces a question the agent waits on.
    #[tokio::test]
    async fn an_async_question_gives_way_to_the_next_one() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cx", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        async fn pending(mgr: &ConnectionManager) -> Option<String> {
            let state = mgr.get_state("cx").await.unwrap();
            let id = state
                .read()
                .await
                .pending_question
                .as_ref()
                .map(|p| p.question_id.clone());
            id
        }

        let first = mgr
            .register_yielding_question("cx", q_spec())
            .await
            .expect("the async question registers");
        // Another async question replaces it, and so does a blocking one.
        let second = mgr
            .register_yielding_question("cx", q_spec())
            .await
            .expect("a newer async question takes its place");
        assert!(first.answer_rx.await.is_err(), "the first was withdrawn");
        let blocking = mgr
            .register_question("cx", q_spec())
            .await
            .expect("a blocking question takes its place");
        assert!(second.answer_rx.await.is_err(), "the second was withdrawn");
        assert_eq!(pending(&mgr).await, Some(blocking.question_id.clone()));

        // While the blocking one is open, an async question is the one refused.
        assert!(mgr
            .register_yielding_question("cx", q_spec())
            .await
            .is_none());
        assert_eq!(pending(&mgr).await, Some(blocking.question_id));
    }

    /// A blocking question that withdraws an async one while the async one is
    /// still being published must not have its card overwritten by the older
    /// one (and then cleared by its compensation). The async registration is
    /// stopped between registering and publishing; the blocking one cannot
    /// finish until it is let go, and the card ends up on the blocking one.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_question_registering_meanwhile_keeps_its_card() {
        use std::sync::Arc;
        let mgr = Arc::new(ConnectionManager::new());
        mgr.insert_test_connection("race", AgentType::Codex, None, EventEmitter::Noop)
            .await;
        let (reached, resume) = question_registration_test_gate::install("race");
        let async_q = tokio::spawn({
            let mgr = mgr.clone();
            async move { mgr.register_yielding_question("race", q_spec()).await }
        });
        reached.notified().await;
        let mut blocking = tokio::spawn({
            let mgr = mgr.clone();
            async move { mgr.register_question("race", q_spec()).await }
        });
        // Registration is one step with publication: the blocking question
        // waits for the async one to be published.
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(200), &mut blocking)
                .await
                .is_err(),
            "the blocking question registered while the async one was mid-publication"
        );
        resume.notify_one();
        let async_q = async_q
            .await
            .unwrap()
            .expect("the async question registered");
        let blocking = blocking
            .await
            .unwrap()
            .expect("the blocking question registers");
        assert!(
            async_q.answer_rx.await.is_err(),
            "the async question was withdrawn"
        );

        let state = mgr.get_state("race").await.unwrap();
        assert_eq!(
            state
                .read()
                .await
                .pending_question
                .as_ref()
                .map(|p| p.question_id.clone()),
            Some(blocking.question_id.clone()),
            "the card shows the question that is pending"
        );
        mgr.answer_question(
            "race",
            &blocking.question_id,
            crate::acp::question::QuestionAnswer {
                answers: vec![crate::acp::question::QuestionAnswerItem {
                    question_id: "qa".into(),
                    labels: vec!["A".into()],
                }],
                declined: false,
            },
        )
        .await
        .expect("answerable");
        assert!(blocking.answer_rx.await.is_ok());
    }

    #[tokio::test]
    async fn second_concurrent_ask_is_refused_and_first_stays_answerable() {
        // A parallel/misbehaving client could fire two asks on one connection
        // before the first resolves. The single-slot card/snapshot can't hold
        // two, so the second is refused (None → declined) and the FIRST stays
        // intact and answerable — never orphaned.
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("cc2", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let first = mgr
            .register_question("cc2", q_spec())
            .await
            .expect("first registers");
        // Second concurrent ask on the same connection is refused.
        assert!(
            mgr.register_question("cc2", q_spec()).await.is_none(),
            "second concurrent ask must be refused"
        );
        // The first is still the pending one and still answerable.
        let state = mgr.get_state("cc2").await.unwrap();
        assert_eq!(
            state.read().await.pending_question.as_ref().map(|p| p.question_id.clone()),
            Some(first.question_id.clone())
        );
        mgr.answer_question(
            "cc2",
            &first.question_id,
            crate::acp::question::QuestionAnswer {
                answers: vec![crate::acp::question::QuestionAnswerItem {
                    question_id: "qa".into(),
                    labels: vec!["A".into()],
                }],
                declined: false,
            },
        )
        .await
        .unwrap();
        assert!(first.answer_rx.await.is_ok(), "first ask resolves");
        // After resolve, a new ask is accepted again.
        assert!(mgr.register_question("cc2", q_spec()).await.is_some());
    }

    #[tokio::test]
    async fn read_pending_is_readonly_commit_marks_delivered() {
        let mgr = ConnectionManager::new();
        mgr.insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        mark_feedback_ready(&mgr, "c1").await;
        let a = mgr.submit_feedback("c1", "a".into(), None).await.unwrap();
        let b = mgr.submit_feedback("c1", "b".into(), None).await.unwrap();

        // READ returns both pending notes (insert order) WITHOUT mutating state.
        let pending = mgr.read_pending_feedback("c1").await;
        let texts: Vec<&str> = pending.iter().map(|p| p.text.as_str()).collect();
        assert_eq!(texts, vec!["a", "b"]);
        // A second read still returns them — read is non-destructive, so an
        // abandoned (peer-closed) call leaves the notes retryable.
        assert_eq!(
            mgr.read_pending_feedback("c1")
                .await
                .len(),
            2
        );
        {
            let state = mgr.get_state("c1").await.unwrap();
            assert!(state
                .read()
                .await
                .feedback
                .iter()
                .all(|f| f.status == FeedbackStatus::Pending));
        }

        // COMMIT marks the named notes delivered.
        mgr.commit_feedback_delivered("c1", vec![a.id.clone(), b.id.clone()])
            .await;
        // Now READ returns nothing (delivered notes are filtered out).
        assert!(mgr
            .read_pending_feedback("c1")
            .await
            .is_empty());
        let state = mgr.get_state("c1").await.unwrap();
        assert!(state
            .read()
            .await
            .feedback
            .iter()
            .all(|f| f.status == FeedbackStatus::Delivered));

        // COMMIT is idempotent — re-committing already-delivered ids is a no-op.
        mgr.commit_feedback_delivered("c1", vec![a.id, b.id]).await;
    }

    #[tokio::test]
    async fn read_pending_missing_connection_returns_empty() {
        let mgr = ConnectionManager::new();
        assert!(mgr
            .read_pending_feedback("nope")
            .await
            .is_empty());
        // Commit on a missing connection is a safe no-op.
        mgr.commit_feedback_delivered("nope", vec!["x".into()]).await;
    }

}
