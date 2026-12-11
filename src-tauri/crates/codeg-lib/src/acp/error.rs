use serde::Serialize;

#[derive(Debug, thiserror::Error)]
pub enum AcpError {
    #[error("agent process failed to spawn: {0}")]
    SpawnFailed(String),
    #[error("connection not found: {0}")]
    ConnectionNotFound(String),
    #[error("ACP protocol error: {0}")]
    Protocol(String),
    #[error("agent process exited unexpectedly")]
    ProcessExited,
    /// A prompt arrived while this connection already had a turn in flight.
    /// The connection loop processes one turn at a time; a second concurrent
    /// prompt (e.g. two co-controlling clients sending near-simultaneously)
    /// is rejected here rather than silently dropped after a false success.
    /// The frontend recognizes this (via the stable Display text, carried as
    /// the error message on both transports) and re-queues the draft in the
    /// message queue above the input box instead of surfacing an error.
    #[error("turn already in progress for this connection")]
    TurnInProgress,
    /// Live feedback was submitted while no turn was in flight. Feedback only
    /// makes sense while the agent is working (it is pulled mid-turn via the
    /// `check_user_feedback` MCP tool); with no active turn there is nothing to
    /// steer. The frontend recognizes this (stable Display text) and falls back
    /// to sending the text as an ordinary prompt instead.
    #[error("no active turn to send feedback to")]
    NoActiveTurn,
    /// Live feedback was submitted while the feature is disabled. The settings
    /// toggle gates both MCP tool injection and the UI affordance; this is the
    /// backend's defense-in-depth for a direct/stale call.
    #[error("live feedback is disabled")]
    FeedbackDisabled,
    /// The submitted feedback note is empty or exceeds the per-note size bound.
    /// The full text rides in the broadcast event + snapshot + MCP response, so
    /// a sanity bound keeps a single pathological note from bloating them.
    #[error("invalid feedback: {0}")]
    InvalidFeedback(String),
    /// pi was asked to start in a folder that pi's own trust store already marks
    /// trusted, without anyone in codeg having confirmed that grant. Trusting a
    /// folder lets the repository execute its `.pi/extensions` at pi startup, and
    /// older codeg builds wrote those grants automatically for every folder they
    /// opened — so the launch fails closed until the user answers for it. Carries
    /// the explanation shown to the user; the project-trust notice resolves it.
    #[error("{0}")]
    PiProjectTrustRequired(String),
    #[error("binary download failed: {0}")]
    DownloadFailed(String),
    #[error("platform not supported: {0}")]
    PlatformNotSupported(String),
    #[error("{0}")]
    SdkNotInstalled(String),
    #[error("Agent did not respond to Initialize within 60 seconds. The cached binary may be outdated or incompatible. Try upgrading it from Agent Settings.")]
    InitializeTimeout,
    #[error("Agent did not publish its configurable options within 60 seconds. The probe was aborted; the agent may be slow, idle, or not ACP-compliant — try again or check the agent binary.")]
    ProbeTimedOut,
    /// The agent started but did not finish opening the session within the
    /// attach ceiling (`CODEG_ACP_ATTACH_TIMEOUT_SECS`). The connection was
    /// stopped and its process tree with it. `phase` is the step it was stuck
    /// in (`AttachPhase::as_str`), so the message can say what never answered.
    #[error("{agent} did not finish opening the session after {secs} seconds (stuck while {}). The agent was stopped. A SessionStart hook or startup setting that never returns is the usual cause; retry, or check your {agent} hooks.", attach_phase_description(.phase))]
    AttachTimeout {
        agent: String,
        phase: String,
        secs: u64,
    },
    /// `session/new` failed on a **custom** agent that codeg had just handed
    /// MCP servers on the wire. That is the exact failure
    /// `CustomAgentDef::supports_mcp` exists to let the user avoid: an
    /// arbitrary third-party ACP binary may reject a non-empty `mcpServers`
    /// outright and never open a session.
    ///
    /// codeg cannot distinguish this from an unrelated `session/new` failure,
    /// so it is a *hint*, not a diagnosis — the payload stays the agent's own
    /// message and the frontend renders the suggestion alongside it.
    #[error("{0}")]
    McpRejectedByAgent(String),
    /// The agent refused to OPEN a session with ACP's `authRequired` (-32000):
    /// it launched fine and simply has no credential it can use. Distinct from
    /// the same rejection on `session/prompt`, which is turn-scoped and leaves
    /// the connection alive (`turn_failed_auth_required`).
    ///
    /// It earns a code of its own because the agent's own wording is the part
    /// the user cannot act on. cursor-agent, for one, answers `Please run
    /// 'agent login' first` — and `agent` is not a command that exists: the
    /// binary is `cursor-agent`, and codeg's managed copy is not on `$PATH`
    /// either. The frontend renders codeg's instruction from the code instead
    /// and points at the agent's own settings panel, which knows the path.
    #[error("{0}")]
    AgentAuthRequired(String),
    /// A fork that has to land EXACTLY on the chosen message could not be aimed
    /// there — editing a past message, which continues from the history just
    /// before it. A plain "fork from here" degrades to a tail fork instead, but
    /// for an edit the tail still holds the message being replaced, so the fork
    /// is refused rather than sending the edit into the wrong context. Carries
    /// the reason shown to the user.
    #[error("{0}")]
    ForkPointUnresolved(String),
    /// "Fork from here" while a turn is running, on an agent that can only
    /// fork between turns: its fork has to take over the live connection (see
    /// `acp::fork::forks_while_running` for which agents can fork from a
    /// separate process instead, and why the rest can't). Transient — the
    /// same click works once the turn ends.
    #[error("this agent can only fork between turns")]
    ForkNeedsIdle,
    /// The agent's adapter answered `initialize` without `session/fork`, so
    /// none of its conversations can be forked.
    #[error("this agent cannot fork a conversation")]
    ForkUnsupported,
    /// An in-place fork was asked of a connection that does not run the
    /// conversation's own agent session: it runs another session (a
    /// brand-new one, opened before the conversation's session id was
    /// known), or it belongs to another conversation. Its live session is
    /// what an in-place fork forks, so the agent would be asked for a reply
    /// it has never seen. Refused before anything is linked or forked.
    /// Carries the reason shown to the user.
    #[error("{0}")]
    ForkSessionMismatch(String),
    /// Every enabled account of the local account pool is at its limit, so
    /// the agent cannot take a request: a prompt held back before it reached
    /// the agent, or an attach stopped because the agent hung in its own 429
    /// backoff. `resumes_at` (epoch seconds) is when the first account frees
    /// up, if the pool knows. Clients recognize it by its code or by the
    /// bracketed marker at the end of the message, which carries the time
    /// (see `pool_exhausted_marker`), keep the message queued and send it
    /// once the pool has headroom again.
    #[error("All Claude subscriptions behind the account pool are at their limit, so {agent} cannot take a request yet{}. {}", pool_frees_at(.resumes_at), pool_exhausted_marker(.resumes_at))]
    PoolExhausted {
        agent: String,
        resumes_at: Option<i64>,
    },
    /// A process codeg did not start runs the session (see
    /// `acp::outside_writer`), so codeg did not resume it: two processes
    /// appending to one session's transcript split its history. Clients
    /// recognize it by its code or by the bracketed marker at the end of the
    /// message, which names the process (see `running_elsewhere_marker`),
    /// then wait for that process to finish, or connect anyway when the user
    /// says so. `started_at` is when the process registered, in milliseconds
    /// since the epoch.
    #[error("This session is running in another process (pid {pid}); codeg connects once it finishes. {}", running_elsewhere_marker(.pid, .started_at))]
    SessionRunningElsewhere { pid: u32, started_at: Option<i64> },
    /// The agent deleted the session's history (its transcript is gone, see
    /// `commands::lost_history`), so the session can't be resumed: refused
    /// before an agent is started for it, which could only fail to load it.
    /// Clients open such a session read-only instead; they recognize this by
    /// its code or by the `[history_unavailable]` marker that ends the
    /// message (Tauri hands a command's error over as its message alone).
    #[error("{0} [history_unavailable]")]
    HistoryUnavailable(String),
    /// A side question (`/btw`) was asked of a session whose agent cannot
    /// answer one: its adapter did not advertise `_codeg/side_question`
    /// (`agentCapabilities._meta.codeg.sideQuestion`), which only codeg's own
    /// claude-agent-acp build does.
    #[error("this agent cannot answer side questions")]
    SideQuestionUnsupported,
    /// A side question got no answer in time (see `acp::side_question`).
    /// codeg cancelled it with `$/cancel_request`; the session is untouched.
    #[error("The side question got no answer within {secs} seconds, so codeg cancelled it. Try again, or ask in the conversation.")]
    SideQuestionTimedOut { secs: u64 },
    /// The agent could not answer the side question. Carries its own words:
    /// Claude Code not running for the session, the question failing, a
    /// cancellation.
    #[error("{0}")]
    SideQuestionFailed(String),
    /// The session's connection ended while the side question was out: the
    /// agent process exited or was stopped (its tab closed, the run that
    /// opened it ended), so no answer can arrive, although the model may
    /// already have been called. Nothing is stored; asking again opens the
    /// session anew.
    #[error("The session's agent stopped before its answer to the side question arrived (its connection closed mid-answer), so the answer is lost; the model may already have been called. Ask again.")]
    SideQuestionInterrupted,
    /// The side question is empty or too long. Carries which.
    #[error("invalid side question: {0}")]
    InvalidSideQuestion(String),
    /// The agent launched, but its own runtime is too old for the ACP adapter
    /// codeg pins, so no session can open. pi is the case today: pi-acp asks pi
    /// for the current model's thinking levels while opening every session, and
    /// a pi that predates that RPC answers `Unknown command`. Recognised from that
    /// answer rather than predicted from a version string (see
    /// `acp::connection::pi_runtime_is_outdated`). Carries codeg's upgrade
    /// instructions — which version is needed and how to get it — shown as the
    /// notification's detail under the localized headline.
    #[error("{0}")]
    AgentRuntimeOutdated(String),
    /// A prompt for a conversation the user moved to another folder arrived on
    /// a connection that was started in the folder it left. Sending it would
    /// run the turn in the old directory, so it is refused before any side
    /// effect; the client re-points its tab at `folder_id` and the next
    /// connection starts there. The frontend recognizes the stable Display
    /// text (both transports carry it as the message).
    #[error("conversation moved to another folder (folder {folder_id})")]
    ConversationMoved {
        conversation_id: i32,
        folder_id: i32,
    },
    /// An edited message's rewind (`crate::acp::rewind`) was declined: the
    /// agent's session is exactly as it was and the prompt was not sent.
    /// Carries the agent's `reason` (`busy`, `beforeCompaction`, …, or codeg's
    /// `unavailable`); the frontend recognizes the stable Display text and
    /// keeps the editor open.
    #[error("edited message refused: {0}")]
    RewindRefused(String),
}

impl AcpError {
    pub fn protocol(raw: impl Into<String>) -> Self {
        let raw = raw.into();
        let sanitized = sanitize_protocol_message(&raw);

        if is_executable_format_error(&sanitized) {
            return Self::Protocol(
                "Agent executable appears incompatible or corrupted. Please retry to re-download it."
                    .into(),
            );
        }

        Self::Protocol(sanitized)
    }

    /// [`Self::McpRejectedByAgent`] with the same sanitization
    /// [`Self::protocol`] applies — the agent's message is still shown, so it
    /// drops the spawn metadata too.
    pub fn mcp_rejected(raw: impl Into<String>) -> Self {
        Self::McpRejectedByAgent(sanitize_protocol_message(&raw.into()))
    }

    /// [`Self::AgentAuthRequired`] with the same sanitization. The payload is
    /// only a fallback (logs, and any surface that has no code mapping); the
    /// user-facing wording comes from the code.
    pub fn agent_auth_required(raw: impl Into<String>) -> Self {
        Self::AgentAuthRequired(sanitize_protocol_message(&raw.into()))
    }

    /// Stable machine-readable identifier for this error kind.
    ///
    /// Returned to the frontend alongside the human-readable message so
    /// the UI can render a localized message based on the code instead
    /// of parsing English text. `None` means "no stable code — show the
    /// raw message as a fallback".
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Self::SdkNotInstalled(_) => Some("sdk_not_installed"),
            Self::PiProjectTrustRequired(_) => Some("pi_project_trust_required"),
            Self::PlatformNotSupported(_) => Some("platform_not_supported"),
            Self::InitializeTimeout => Some("initialize_timeout"),
            Self::ProbeTimedOut => Some("probe_timed_out"),
            Self::AttachTimeout { .. } => Some("attach_timeout"),
            Self::ProcessExited => Some("process_exited"),
            Self::TurnInProgress => Some("turn_in_progress"),
            Self::NoActiveTurn => Some("no_active_turn"),
            Self::FeedbackDisabled => Some("feedback_disabled"),
            Self::InvalidFeedback(_) => Some("invalid_feedback"),
            Self::SpawnFailed(_) => Some("spawn_failed"),
            Self::DownloadFailed(_) => Some("download_failed"),
            Self::ConnectionNotFound(_) => Some("connection_not_found"),
            Self::McpRejectedByAgent(_) => Some("mcp_rejected_by_agent"),
            Self::AgentAuthRequired(_) => Some("agent_auth_required"),
            Self::ForkPointUnresolved(_) => Some("fork_point_unresolved"),
            Self::ForkNeedsIdle => Some("fork_needs_idle"),
            Self::ForkUnsupported => Some("fork_unsupported"),
            Self::ForkSessionMismatch(_) => Some("fork_session_mismatch"),
            Self::PoolExhausted { .. } => Some("pool_exhausted"),
            Self::SessionRunningElsewhere { .. } => Some("session_running_elsewhere"),
            Self::HistoryUnavailable(_) => Some("history_unavailable"),
            Self::SideQuestionUnsupported => Some("side_question_unsupported"),
            Self::SideQuestionTimedOut { .. } => Some("side_question_timed_out"),
            Self::SideQuestionFailed(_) => Some("side_question_failed"),
            Self::SideQuestionInterrupted => Some("side_question_interrupted"),
            Self::InvalidSideQuestion(_) => Some("invalid_side_question"),
            Self::AgentRuntimeOutdated(_) => Some("agent_runtime_outdated"),
            Self::ConversationMoved { .. } => Some("conversation_moved"),
            Self::RewindRefused(_) => Some("rewind_refused"),
            Self::Protocol(_) => None,
        }
    }
}

impl Serialize for AcpError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

/// "; the next one frees at 17:40 UTC" for [`AcpError::PoolExhausted`], or
/// nothing when the reset is unknown.
fn pool_frees_at(resumes_at: &Option<i64>) -> String {
    resumes_at
        .and_then(|t| chrono::DateTime::<chrono::Utc>::from_timestamp(t, 0))
        .map(|t| format!("; the next one frees at {} UTC", t.format("%H:%M")))
        .unwrap_or_default()
}

/// The machine-readable tail of [`AcpError::PoolExhausted`]'s message:
/// `[pool_exhausted resumes_at=<epoch seconds>]`, or `[pool_exhausted]` when
/// the reset is unknown. Tauri hands commands' errors over as this message
/// alone, so it is how a client learns when to try again.
fn pool_exhausted_marker(resumes_at: &Option<i64>) -> String {
    match resumes_at {
        Some(t) => format!("[pool_exhausted resumes_at={t}]"),
        None => "[pool_exhausted]".to_string(),
    }
}

/// The machine-readable tail of [`AcpError::SessionRunningElsewhere`]'s
/// message: `[running_elsewhere pid=<pid> started_at=<epoch ms>]`, without
/// `started_at` when the process did not say. Tauri hands a command's error
/// over as its message alone, so it is how a client learns which process to
/// wait for.
fn running_elsewhere_marker(pid: &u32, started_at: &Option<i64>) -> String {
    match started_at {
        Some(at) => format!("[running_elsewhere pid={pid} started_at={at}]"),
        None => format!("[running_elsewhere pid={pid}]"),
    }
}

/// Plain-words description of an attach phase for [`AcpError::AttachTimeout`].
fn attach_phase_description(phase: &str) -> &'static str {
    match phase {
        "queued" => "waiting for other sessions to open first",
        "pool_wait" => "waiting for an account of the account pool to free up",
        "starting" => "starting up",
        "resuming" => "resuming the session",
        "loading" => "loading the session",
        "creating" => "creating the session",
        "configuring" => "applying the saved mode and options",
        _ => "opening the session",
    }
}

/// Drops the spawn metadata (`"spawned_at": "…"`) an error's JSON can carry,
/// which tells the user nothing.
///
/// Local paths are kept. codeg is run by the person whose machine it runs on,
/// and the path is often the part of the message they act on: Claude Code's
/// `config_file_invalid` names the settings file to fix, and codeg's own
/// messages name the file they could not lock or write. These paths used to be
/// replaced with `<local-path>`, which hid exactly that, swallowed the
/// punctuation after each path, and only ever caught `/Users/` and `/home/`
/// (a Windows path showed in full).
fn sanitize_protocol_message(raw: &str) -> String {
    let without_spawned_at = regex::Regex::new(r#"\s*,?\s*"spawned_at"\s*:\s*"[^"]*"\s*,?"#)
        .ok()
        .map(|re| re.replace_all(raw, "").into_owned())
        .unwrap_or_else(|| raw.to_string());

    regex::Regex::new(r#",\s*([}\]])"#)
        .ok()
        .map(|re| re.replace_all(&without_spawned_at, "$1").into_owned())
        .unwrap_or(without_spawned_at)
}

fn is_executable_format_error(message: &str) -> bool {
    let lowered = message.to_lowercase();
    lowered.contains("malformed mach-o file")
        || lowered.contains("exec format error")
        || lowered.contains("bad cpu type in executable")
        || lowered.contains("not a valid win32 application")
        || lowered.contains("is not a valid application for this os platform")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Claude Code 2.1.318 refusing to start over a broken settings file
    /// (claude-agent-acp 0.101.0, `startupFailureReason: config_file_invalid`).
    const CONFIG_FILE_INVALID: &str = "Internal error: Configuration error in \
        /Users/me/.claude/.claude.json: JSON Parse error: Expected '}'\n\
        No backup of this file was found.\n\
        Fix the JSON in /Users/me/.claude/.claude.json, or move the file aside \
        to start with default settings.";

    fn payload(err: AcpError) -> String {
        match err {
            AcpError::Protocol(message)
            | AcpError::McpRejectedByAgent(message)
            | AcpError::AgentAuthRequired(message) => message,
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn a_protocol_error_keeps_the_paths_it_names() {
        assert_eq!(
            payload(AcpError::protocol(CONFIG_FILE_INVALID)),
            CONFIG_FILE_INVALID
        );
        let raw = "ENOENT: no such file or directory, open '/home/me/.codex/config.toml'";
        assert_eq!(payload(AcpError::protocol(raw)), raw);
    }

    #[test]
    fn the_agent_worded_errors_keep_their_paths_too() {
        let raw = "Please run 'agent login' first (reading /Users/me/.cursor/cli-config.json)";
        assert_eq!(payload(AcpError::agent_auth_required(raw)), raw);
        let raw = "cannot start MCP server /home/me/bin/codeg-mcp: permission denied";
        assert_eq!(payload(AcpError::mcp_rejected(raw)), raw);
    }

    #[test]
    fn spawn_metadata_is_still_dropped() {
        assert_eq!(
            payload(AcpError::protocol(
                r#"{"error":"boom","spawned_at":"2026-11-06T01:02:03Z"}"#
            )),
            r#"{"error":"boom"}"#
        );
    }

    /// The frontend reads the process to wait for out of the message (Tauri)
    /// or the code (web), so both are part of the contract.
    #[test]
    fn a_session_running_elsewhere_names_its_process_in_the_message() {
        let err = AcpError::SessionRunningElsewhere {
            pid: 4242,
            started_at: Some(1_793_616_490_351),
        };
        assert_eq!(err.code(), Some("session_running_elsewhere"));
        assert!(err
            .to_string()
            .ends_with("[running_elsewhere pid=4242 started_at=1793616490351]"));
        let unknown_start = AcpError::SessionRunningElsewhere {
            pid: 4242,
            started_at: None,
        };
        assert!(unknown_start
            .to_string()
            .ends_with("[running_elsewhere pid=4242]"));
    }
}
