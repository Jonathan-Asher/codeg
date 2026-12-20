//! Moving a session to another computer: from this codeg to another codeg
//! server the user saved a connection to (the desktop's remote workspaces),
//! with the agent's own history and, when the target lacks it, the folder.
//!
//! Two halves talk over the target's authenticated API:
//!
//! * **The source** ([`source`]) checks the session can go (a root session of
//!   Claude Code, Codex or Pi, idle, its history on disk), asks the target
//!   what it would do ([`ImportProbeRequest`] → [`ImportProbeResponse`]), and
//!   then streams one bundle to it: a zstd-compressed tar whose first entry is
//!   the [`BundleManifest`], then `history/<root>/<path>` entries (the agent's
//!   files, RAW) and, when the folder is missing on the target and the user
//!   copies it, `folder/<path>` entries. A missing folder can instead be left
//!   behind: only the history goes, and the target makes the folder empty
//!   (see [`HistoryOnlyReason`] for when that is suggested). After the target
//!   answers with the new
//!   conversation, the source is archived in codeg only: marked completed and
//!   given a move record (`record`) that links to the copy. A Codex thread is
//!   never archived, renamed or touched in Codex.
//! * **The target** ([`target`]) only ever writes under its user's home: the
//!   history files into the agent stores it resolves itself (Claude Code's
//!   project folder for the session's directory, Codex's `sessions/`, pi's
//!   bucket), and the folder into a directory that did not exist (copied, or
//!   made empty). Every path
//!   in the bundle is relative and checked; the paths INSIDE the history are
//!   rewritten for this machine (home, folder, the agents' own directories)
//!   as they are extracted. Everything lands in a staging directory first,
//!   then moves into place; the conversation row is written last, and a
//!   failure anywhere puts everything back.
//!
//! Credentials never travel: only the session's own history files and the
//! project folder are read, and the target refuses any path outside the
//! stores it names.

pub mod bundle;
pub mod paths;
pub mod record;
pub mod source;
pub mod target;

#[cfg(test)]
mod tests;

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::app_error::{AppCommandError, AppErrorCode};
use crate::models::AgentType;

/// The bundle format this build writes and reads.
pub const BUNDLE_VERSION: u32 = 1;

/// The bundle's first entry.
pub const MANIFEST_ENTRY: &str = "manifest.json";

/// Above this many bytes (history and folder together) the dialog asks for a
/// second confirmation.
pub const CONFIRM_THRESHOLD_BYTES: u64 = 200 * 1024 * 1024;

/// Room a move leaves free on the target's disk beyond what it writes.
pub const FREE_SPACE_MARGIN_BYTES: u64 = 512 * 1024 * 1024;

/// A folder copy of at least this many bytes is large: moving only the
/// history is suggested.
pub const LARGE_FOLDER_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// A folder copy of at least this many files is large too.
pub const LARGE_FOLDER_FILES: u64 = 50_000;

/// `bytes` as people read it: `"30.5 GB"`. Binary multiples with one decimal
/// above bytes, as the desktop's `formatBytes` writes them, so a detail
/// reads the same as the dialog around it.
pub fn format_bytes(bytes: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    let shown = format!("{value:.1}");
    if shown == "1024.0" && unit < UNITS.len() - 1 {
        return format!("1.0 {}", UNITS[unit + 1]);
    }
    format!("{shown} {}", UNITS[unit])
}

/// A "too large" refusal that names its sizes: readable in `detail`, and as
/// byte counts in the localization params (`needed` and `free` or `limit`)
/// for clients that write the sizes in the user's language.
fn too_large(detail: String, sizes: [(&str, u64); 2]) -> AppCommandError {
    let mut error = TransferRefusal::BundleTooLarge.error_with(Some(detail));
    let params = error.i18n_params.get_or_insert_with(BTreeMap::new);
    for (name, value) in sizes {
        params.insert(name.to_string(), value.to_string());
    }
    error
}

/// Refuse a move of `needed` bytes onto a disk with `free` bytes left.
pub fn check_free_space(needed: u64, free: Option<u64>) -> Result<(), AppCommandError> {
    match free {
        Some(free) if needed.saturating_add(FREE_SPACE_MARGIN_BYTES) > free => Err(too_large(
            format!(
                "{} to write, {} free there",
                format_bytes(needed),
                format_bytes(free)
            ),
            [("needed", needed), ("free", free)],
        )),
        _ => Ok(()),
    }
}

/// Refuse a move of `needed` bytes the target said it cannot take: more than
/// its disk has room for, or more than one bundle may unpack to there. The
/// target holds a bundle to the same limits, so this only says so before
/// anything is sent.
pub fn check_target_room(needed: u64, probe: &ImportProbeResponse) -> Result<(), AppCommandError> {
    check_free_space(needed, probe.free_bytes)?;
    if probe.max_bundle_bytes > 0 && needed > probe.max_bundle_bytes {
        return Err(too_large(
            format!(
                "{} to send, {} at most there",
                format_bytes(needed),
                format_bytes(probe.max_bundle_bytes)
            ),
            [("needed", needed), ("limit", probe.max_bundle_bytes)],
        ));
    }
    Ok(())
}

/// Why moving only the history is suggested for a folder missing on the
/// target (copying it stays the default otherwise).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryOnlyReason {
    /// The copy does not fit there (its disk, or what one bundle may carry).
    TooLarge,
    /// The folder holds several projects rather than being one (a parent
    /// such as `~/Work`).
    ManyProjects,
    /// The copy is large ([`LARGE_FOLDER_BYTES`], [`LARGE_FOLDER_FILES`]).
    Large,
}

/// The agents whose history a move carries.
pub fn is_supported_agent(agent: AgentType) -> bool {
    matches!(
        agent,
        AgentType::ClaudeCode | AgentType::Codex | AgentType::Pi
    )
}

/// Where a history file belongs on the target. The target maps each to a
/// directory of its own; nothing else can be written.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryRoot {
    /// Claude Code's project folder for the session's directory
    /// (`<config>/projects/<encoded cwd>/`): `<id>.jsonl` and `<id>/…`.
    ClaudeProject,
    /// Claude Code's file checkpoints (`<config>/file-history/<id>/…`).
    ClaudeFileHistory,
    /// Codex's live rollouts (`<codex home>/sessions/YYYY/MM/DD/rollout-…`).
    CodexSessions,
    /// Codex's archived rollouts (`<codex home>/archived_sessions/rollout-…`),
    /// only ones a moved thread's history points at.
    CodexArchived,
    /// pi's session directory for the session's directory: the session file
    /// and its `<stem>/` folder (sub-agent runs).
    PiSession,
}

impl HistoryRoot {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeProject => "claude_project",
            Self::ClaudeFileHistory => "claude_file_history",
            Self::CodexSessions => "codex_sessions",
            Self::CodexArchived => "codex_archived",
            Self::PiSession => "pi_session",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "claude_project" => Self::ClaudeProject,
            "claude_file_history" => Self::ClaudeFileHistory,
            "codex_sessions" => Self::CodexSessions,
            "codex_archived" => Self::CodexArchived,
            "pi_session" => Self::PiSession,
            _ => return None,
        })
    }

    /// The roots an agent's history may use.
    pub fn allowed_for(self, agent: AgentType) -> bool {
        matches!(
            (agent, self),
            (
                AgentType::ClaudeCode,
                Self::ClaudeProject | Self::ClaudeFileHistory
            ) | (AgentType::Codex, Self::CodexSessions | Self::CodexArchived)
                | (AgentType::Pi, Self::PiSession)
        )
    }
}

/// One history file of the bundle: `history/<root>/<path>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryFile {
    pub root: HistoryRoot,
    /// Relative, `/`-separated.
    pub path: String,
    pub size: u64,
}

/// Where the session's folder lands on the target: the same path under the
/// target's home (`home_relative`), or a path the user chose (`absolute`,
/// which wins).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSpec {
    #[serde(default)]
    pub home_relative: Option<String>,
    #[serde(default)]
    pub absolute: Option<String>,
}

/// The source's own paths, which the target rewrites inside the history.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePaths {
    pub home: String,
    /// The session's folder.
    pub root: String,
    /// `root` with symlinks resolved, when that differs.
    #[serde(default)]
    pub root_canonical: Option<String>,
    /// The directory the agent ran in (`root` or inside it).
    pub cwd: String,
    /// Claude Code: the project folder the transcript was in.
    #[serde(default)]
    pub claude_project_dir: Option<String>,
    /// Claude Code: its config directory (holds `file-history/`).
    #[serde(default)]
    pub claude_config_dir: Option<String>,
    /// pi: the directory the session file was in.
    #[serde(default)]
    pub pi_session_dir: Option<String>,
    /// Codex: its home.
    #[serde(default)]
    pub codex_home: Option<String>,
}

/// A tag the conversation carries, matched by name on the target.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagMeta {
    pub name: String,
    pub color: String,
    /// Global, or scoped to the conversation's folder.
    pub global: bool,
}

/// The conversation row as the target recreates it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMeta {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub title_locked: bool,
    /// `conversation.status` as stored.
    pub status: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub git_branch: Option<String>,
    #[serde(default)]
    pub message_count: i32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    #[serde(default)]
    pub tags: Vec<TagMeta>,
}

/// Who sent the bundle.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceInfo {
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub instance_name: Option<String>,
    pub conversation_id: i32,
    /// `codeg://session/<id>?server=<instance>` of the source conversation.
    #[serde(default)]
    pub link: Option<String>,
}

/// The bundle's first entry: everything the target needs before it writes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleManifest {
    pub version: u32,
    pub agent_type: AgentType,
    /// The agent's own session id (`conversation.external_id`).
    pub session_id: String,
    pub source: SourceInfo,
    pub paths: SourcePaths,
    pub folder: FolderSpec,
    /// The agent's directory relative to the folder (`""`: the folder).
    #[serde(default)]
    pub cwd_relative: String,
    /// The bundle carries the folder (`folder/…` entries); the target folder
    /// must not exist. Without it (and without `creates_folder`), the target
    /// folder must exist.
    pub copies_folder: bool,
    /// Only the history goes and the folder was missing on the target: the
    /// target makes it, empty, when it is still missing (and uses it as it is
    /// when it is there by now). Never with `copies_folder`.
    #[serde(default)]
    pub creates_folder: bool,
    /// Replace a copy of this session already on the target.
    #[serde(default)]
    pub replace: bool,
    pub conversation: ConversationMeta,
    pub files: Vec<HistoryFile>,
    #[serde(default)]
    pub folder_bytes: u64,
    #[serde(default)]
    pub folder_entries: u64,
}

/// What the source asks the target before a move (`session_import_probe`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProbeRequest {
    pub agent_type: AgentType,
    pub session_id: String,
    pub folder: FolderSpec,
    #[serde(default)]
    pub cwd_relative: String,
}

/// The target folder as the target sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderState {
    /// Not there: the move copies it, or (only the history going) makes it
    /// empty.
    Missing,
    /// There, a directory: used as it is, nothing copied.
    Exists,
    /// Something else is there.
    NotADirectory,
    /// No target folder could be named (see `refusal`).
    Unknown,
}

/// The target's answer to [`ImportProbeRequest`]. Read-only on its side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProbeResponse {
    pub version: u32,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub instance_name: Option<String>,
    pub home: String,
    #[serde(default)]
    pub target_folder: Option<String>,
    pub folder_state: FolderState,
    /// The folder (or the directory it would be made in) can be written.
    pub folder_writable: bool,
    /// Why the move cannot land (a [`TransferRefusal`] code).
    #[serde(default)]
    pub refusal: Option<String>,
    /// A live conversation of this session already there.
    #[serde(default)]
    pub existing_conversation_id: Option<i32>,
    /// History files of this session already there.
    #[serde(default)]
    pub history_exists: bool,
    /// Whether "replace" may overwrite what is there (never for Codex).
    pub replace_allowed: bool,
    /// The most bytes one bundle may unpack to.
    pub max_bundle_bytes: u64,
    /// Free space where the folder lands, when the target can tell.
    #[serde(default)]
    pub free_bytes: Option<u64>,
    /// This target makes a missing folder empty when only the history goes
    /// (`BundleManifest::creates_folder`); an older one does not.
    #[serde(default)]
    pub can_create_folder: bool,
}

/// What the target answers once the bundle is in place.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub conversation_id: i32,
    pub folder_id: i32,
    pub folder_path: String,
    /// `codeg://session/<id>?server=<instance>` of the new conversation.
    #[serde(default)]
    pub link: Option<String>,
    #[serde(default)]
    pub instance_id: Option<String>,
    #[serde(default)]
    pub instance_name: Option<String>,
    /// An existing copy was replaced.
    pub replaced: bool,
    pub history_files: u64,
    pub folder_copied: bool,
    /// The folder was missing and made empty (only the history went).
    #[serde(default)]
    pub folder_created: bool,
    pub bytes: u64,
}

/// Why a move is refused, on either side. [`TransferRefusal::code`] is the
/// stable code a client maps: the error's `i18n_key` is `errors.<code>`, and
/// `i18n_params.code` carries it bare; the target's refusals reach the user
/// through the source unchanged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransferRefusal {
    ConversationNotFound,
    UnsupportedAgent,
    UnsupportedConversation,
    NoSession,
    WorkTaskLinked,
    ConversationRunning,
    ResumePending,
    RunningElsewhere,
    SessionClosing,
    HistoryNotFound,
    FolderMissing,
    FolderUnsafe,
    TargetFolderRequired,
    ConnectionNotFound,
    TargetUnreachable,
    TargetOutdated,
    TargetFolderInvalid,
    TargetFolderNotWritable,
    TargetFolderConflict,
    AlreadyOnTarget,
    CodexAlreadyOnTarget,
    AgentStoreOutsideHome,
    BundleInvalid,
    BundleTooLarge,
    ImportBusy,
    TransferFailed,
}

impl TransferRefusal {
    pub const ALL: [TransferRefusal; 26] = [
        Self::ConversationNotFound,
        Self::UnsupportedAgent,
        Self::UnsupportedConversation,
        Self::NoSession,
        Self::WorkTaskLinked,
        Self::ConversationRunning,
        Self::ResumePending,
        Self::RunningElsewhere,
        Self::SessionClosing,
        Self::HistoryNotFound,
        Self::FolderMissing,
        Self::FolderUnsafe,
        Self::TargetFolderRequired,
        Self::ConnectionNotFound,
        Self::TargetUnreachable,
        Self::TargetOutdated,
        Self::TargetFolderInvalid,
        Self::TargetFolderNotWritable,
        Self::TargetFolderConflict,
        Self::AlreadyOnTarget,
        Self::CodexAlreadyOnTarget,
        Self::AgentStoreOutsideHome,
        Self::BundleInvalid,
        Self::BundleTooLarge,
        Self::ImportBusy,
        Self::TransferFailed,
    ];

    pub fn code(self) -> &'static str {
        match self {
            Self::ConversationNotFound => "conversation_not_found",
            Self::UnsupportedAgent => "unsupported_agent",
            Self::UnsupportedConversation => "unsupported_conversation",
            Self::NoSession => "no_session",
            Self::WorkTaskLinked => "work_task_linked",
            Self::ConversationRunning => "conversation_running",
            Self::ResumePending => "resume_pending",
            Self::RunningElsewhere => "running_elsewhere",
            Self::SessionClosing => "session_closing",
            Self::HistoryNotFound => "history_not_found",
            Self::FolderMissing => "folder_missing",
            Self::FolderUnsafe => "folder_unsafe",
            Self::TargetFolderRequired => "target_folder_required",
            Self::ConnectionNotFound => "connection_not_found",
            Self::TargetUnreachable => "target_unreachable",
            Self::TargetOutdated => "target_outdated",
            Self::TargetFolderInvalid => "target_folder_invalid",
            Self::TargetFolderNotWritable => "target_folder_not_writable",
            Self::TargetFolderConflict => "target_folder_conflict",
            Self::AlreadyOnTarget => "already_on_target",
            Self::CodexAlreadyOnTarget => "codex_already_on_target",
            Self::AgentStoreOutsideHome => "agent_store_outside_home",
            Self::BundleInvalid => "bundle_invalid",
            Self::BundleTooLarge => "bundle_too_large",
            Self::ImportBusy => "import_busy",
            Self::TransferFailed => "transfer_failed",
        }
    }

    pub fn from_code(code: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|refusal| refusal.code() == code)
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::ConversationNotFound => "The session no longer exists.",
            Self::UnsupportedAgent => {
                "Only Claude Code, Codex and Pi sessions can be moved to another computer."
            }
            Self::UnsupportedConversation => {
                "Only a project session can be moved to another computer (not a chat or a \
                 sub-session)."
            }
            Self::NoSession => "The session has no agent history yet.",
            Self::WorkTaskLinked => "A work task runs this session; it stays with the task.",
            Self::ConversationRunning => {
                "The session is working. Move it once its reply has finished."
            }
            Self::ResumePending => {
                "The session is about to continue by itself. Move it once that is done."
            }
            Self::RunningElsewhere => {
                "Claude Code is running this session outside codeg. Move it once that process \
                 has finished."
            }
            Self::SessionClosing => "The session's agent is still closing. Try again in a moment.",
            Self::HistoryNotFound => "The agent's history for this session was not found here.",
            Self::FolderMissing => "The session's folder is not on this computer any more.",
            Self::FolderUnsafe => {
                "The session runs in the home folder (or a hidden one); codeg does not copy that."
            }
            Self::TargetFolderRequired => {
                "The session's folder is outside the home folder; choose where it goes."
            }
            Self::ConnectionNotFound => "That server is not saved any more.",
            Self::TargetUnreachable => "The other computer could not be reached.",
            Self::TargetOutdated => {
                "The other computer runs a codeg that cannot receive sessions yet; update it first."
            }
            Self::TargetFolderInvalid => {
                "The target folder must be inside the home folder on the other computer, and not \
                 a hidden or system folder."
            }
            Self::TargetFolderNotWritable => {
                "The target folder cannot be written on the other computer."
            }
            Self::TargetFolderConflict => {
                "Something that is not a folder is in the target folder's place."
            }
            Self::AlreadyOnTarget => "This session is already on the other computer.",
            Self::CodexAlreadyOnTarget => {
                "This Codex thread is already on the other computer, and codeg never overwrites \
                 Codex history."
            }
            Self::AgentStoreOutsideHome => {
                "The agent keeps its history outside the home folder on the other computer; \
                 codeg does not write there."
            }
            Self::BundleInvalid => "The session's files were not accepted; nothing was changed.",
            Self::BundleTooLarge => "The session and its folder are too large to move.",
            Self::ImportBusy => "Another session is being moved there. Try again in a moment.",
            Self::TransferFailed => "The move did not complete; nothing was changed.",
        }
    }

    fn app_code(self) -> AppErrorCode {
        match self {
            Self::ConversationNotFound | Self::ConnectionNotFound | Self::HistoryNotFound => {
                AppErrorCode::NotFound
            }
            Self::ConversationRunning
            | Self::ResumePending
            | Self::SessionClosing
            | Self::ImportBusy => AppErrorCode::TurnInProgress,
            Self::RunningElsewhere => AppErrorCode::SessionRunningElsewhere,
            Self::TargetUnreachable => AppErrorCode::NetworkError,
            Self::AlreadyOnTarget | Self::CodexAlreadyOnTarget | Self::TargetFolderConflict => {
                AppErrorCode::AlreadyExists
            }
            Self::TargetFolderNotWritable | Self::AgentStoreOutsideHome => {
                AppErrorCode::PermissionDenied
            }
            Self::TransferFailed => AppErrorCode::IoError,
            Self::UnsupportedAgent
            | Self::UnsupportedConversation
            | Self::NoSession
            | Self::WorkTaskLinked
            | Self::FolderMissing
            | Self::FolderUnsafe
            | Self::TargetFolderRequired
            | Self::TargetOutdated
            | Self::TargetFolderInvalid
            | Self::BundleInvalid
            | Self::BundleTooLarge => AppErrorCode::InvalidInput,
        }
    }

    pub fn into_error(self) -> AppCommandError {
        self.error_with(None)
    }

    pub fn error_with(self, cause: Option<String>) -> AppCommandError {
        // The code rides the localization hint, not `detail`: clients show a
        // `detail` in place of the message, and a bare code is no message.
        let params = BTreeMap::from([("code".to_string(), self.code().to_string())]);
        let error = AppCommandError::new(self.app_code(), self.message())
            .with_i18n(format!("errors.{}", self.code()), params);
        match cause {
            Some(cause) => error.with_detail(cause),
            None => error,
        }
    }
}

impl From<TransferRefusal> for AppCommandError {
    fn from(refusal: TransferRefusal) -> Self {
        refusal.into_error()
    }
}

/// The refusal an error from either side carries, if it is one.
pub fn refusal_of(error: &AppCommandError) -> Option<TransferRefusal> {
    error
        .i18n_params
        .as_ref()
        .and_then(|params| params.get("code"))
        .and_then(|code| TransferRefusal::from_code(code))
        .filter(|refusal| {
            error.i18n_key.as_deref() == Some(format!("errors.{}", refusal.code()).as_str())
        })
}
