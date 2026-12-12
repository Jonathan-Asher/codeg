use sea_orm::entity::prelude::*;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ConversationStatus {
    #[sea_orm(string_value = "in_progress")]
    InProgress,
    #[sea_orm(string_value = "pending_review")]
    PendingReview,
    #[sea_orm(string_value = "completed")]
    Completed,
    #[sea_orm(string_value = "cancelled")]
    Cancelled,
}

/// Where the conversation's latest turn stands. Independent of
/// [`ConversationStatus`], which is the conversation's review state (and which
/// the user can set by hand); this one says whether an agent is actually
/// working on it. `None` on the row means no turn is in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ConversationTurnState {
    /// A turn started and has not ended yet.
    #[sea_orm(string_value = "running")]
    Running,
    /// A turn was cut off before it ended: the connection or the agent
    /// process died mid-turn, or codeg itself exited while it ran. Cleared as
    /// soon as the next turn starts.
    #[sea_orm(string_value = "interrupted")]
    Interrupted,
}

/// Where a cut-off turn stands with respect to the automatic resume after a
/// restart (`acp::auto_resume`). Only meaningful next to
/// [`ConversationTurnState`]; `None` on the row means there is nothing to
/// resume automatically.
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ConversationAutoResume {
    /// The turn was cut off by codeg itself exiting (a quit, a crash, an
    /// update restart) and is due to be resumed on the next start.
    #[sea_orm(string_value = "pending")]
    Pending,
    /// This start claimed the turn and is resuming it; the next turn to start
    /// on the conversation is the automatic resume.
    #[sea_orm(string_value = "claimed")]
    Claimed,
    /// The turn running (or cut off) now is the automatic resume. Resumed at
    /// most once: an exit during it leaves a plain interruption.
    #[sea_orm(string_value = "attempted")]
    Attempted,
    /// The user stopped the running turn. An exit before the stop landed must
    /// not bring the turn back.
    #[sea_orm(string_value = "cancelled")]
    Cancelled,
}

/// Why a row marked `auto_resume = pending` is due an automatic resume
/// (`acp::auto_resume`). Set with the mark; meaningless without one. `None` on
/// a pending row (one marked before the reason was recorded) reads as
/// [`Self::Turn`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ConversationAutoResumeReason {
    /// A turn was cut off: one codeg sent, or one the agent ran on its own
    /// (woken by its background work). `turn_state` reads `interrupted`.
    #[sea_orm(string_value = "turn")]
    Turn,
    /// The turn had ended, but background work the session started (see
    /// `acp::background_snapshot`) was still running and was stopped.
    /// `turn_state` stays NULL: the turn itself finished.
    #[sea_orm(string_value = "background")]
    Background,
}

/// Where a conversation paused by the account's usage limit stands with
/// respect to the automatic continuation (`acp::limit_continue`). `None` on
/// the row means no pause.
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ConversationLimitResume {
    /// The last turn ended on the usage limit; a continuation goes out once
    /// the limit resets (`limit_resume_at`).
    #[sea_orm(string_value = "scheduled")]
    Scheduled,
    /// The continuation is being sent (the session is being reopened). The
    /// next turn to start on the conversation is that continuation.
    #[sea_orm(string_value = "claimed")]
    Claimed,
    /// The continuation's turn runs. Hitting the limit again reschedules it
    /// (up to the attempt cap); any other end settles the pause.
    #[sea_orm(string_value = "continuing")]
    Continuing,
}

/// What stopped the turn behind a usage-limit pause (`acp::limit_continue`).
/// Kept on the row once the pause ends without continuing, so the session
/// still says why its last turn stopped. `None` on the row: no limit stop
/// (or one recorded before the reason was).
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ConversationLimitReason {
    /// The account's own usage limit ("You've hit your weekly limit").
    #[sea_orm(string_value = "usage_limit")]
    UsageLimit,
    /// The local account pool answered 429: no account behind it could take
    /// the request ("all 2 Claude accounts are at their limit").
    #[sea_orm(string_value = "pool_capacity")]
    PoolCapacity,
}

/// A conversation's Talk mode: a hands-free voice conversation held from the
/// phone (see `crate::talk`). `None` on the row means Talk is off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ConversationTalkState {
    /// Talk is on: new messages carry the talk rules.
    #[sea_orm(string_value = "on")]
    On,
    /// Talk was turned off and the agent has not been told yet: the next
    /// message carries the Off note, then the state clears.
    #[sea_orm(string_value = "ending")]
    Ending,
}

/// What kind of row this conversation is — drives sidebar visibility and
/// grouping. `regular` renders under its folder group; `chat` renders in the
/// flat "Chat" section; `loop` belongs to the Loop Engineering workbench and is
/// excluded from the sidebar list entirely (no write path yet — reserved for
/// the loop engine); `delegate` is a delegation child nested under its
/// parent's tool-call view; `personal` is one session segment of the personal
/// agent, which has its own page and stays out of the sidebar list too; `ask`
/// is an "ask about this selection" conversation, nested under the
/// conversation it was asked from (its `parent_id`) in the sidebar and listed
/// in that conversation's Session Details; `check` is the personal agent's
/// check of a message (or a sentence of one) of a conversation — "is this
/// right?" — nested and listed the same way under the conversation the
/// message is in. Invariant: `kind ∈ {Delegate, Ask, Check}` ⟺
/// `parent_id IS NOT NULL`, and only a `Delegate` row carries the
/// delegation columns (`parent_tool_use_id`, `delegation_call_id`,
/// `assistant_*`). Written once at insert — a check's row is nested under the
/// conversation it checks as it is created (`conversation_service::
/// create_check`) — with two exceptions: a chat conversation the user moves
/// into a project becomes `regular`
/// (`conversation_service::relocate_conversations`) — it is an ordinary
/// project conversation from then on — and an ask or a check the user
/// converts into an ordinary conversation becomes `regular` / `chat` with no
/// `parent_id` (`conversation_service::detach_ask`).
#[derive(Debug, Clone, PartialEq, Eq, EnumIter, DeriveActiveEnum, Serialize, Deserialize)]
#[sea_orm(rs_type = "String", db_type = "String(StringLen::None)")]
#[serde(rename_all = "snake_case")]
pub enum ConversationKind {
    #[sea_orm(string_value = "regular")]
    Regular,
    #[sea_orm(string_value = "chat")]
    Chat,
    #[sea_orm(string_value = "loop")]
    Loop,
    #[sea_orm(string_value = "delegate")]
    Delegate,
    #[sea_orm(string_value = "personal")]
    Personal,
    #[sea_orm(string_value = "ask")]
    Ask,
    #[sea_orm(string_value = "check")]
    Check,
}

#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "conversation")]
pub struct Model {
    #[sea_orm(primary_key)]
    pub id: i32,
    pub folder_id: i32,
    pub title: Option<String>,
    /// True once a deliberate user action fixed this conversation's name:
    /// a manual rename, or the `[Fork] ` prefix a fork stamps on the row it
    /// re-points. Gates the per-turn auto-title backfill (see
    /// `get_folder_conversation_core`) so such a title is never overwritten by
    /// a parsed session-file title.
    pub title_locked: bool,
    pub agent_type: String,
    pub status: ConversationStatus,
    pub kind: ConversationKind,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    pub external_id: Option<String>,
    pub parent_id: Option<i32>,
    pub parent_tool_use_id: Option<String>,
    pub delegation_call_id: Option<String>,
    pub message_count: i32,
    pub created_at: DateTimeUtc,
    pub updated_at: DateTimeUtc,
    pub deleted_at: Option<DateTimeUtc>,
    /// When the user pinned this conversation; `None` means not pinned. Drives
    /// the sidebar's "Pinned" section (sorted by this timestamp descending,
    /// except for rows placed by hand — see `pin_order`). Pinning never bumps
    /// `updated_at` — it is a view preference, not activity.
    pub pinned_at: Option<DateTimeUtc>,
    /// Manual position within the "Pinned" section (0 = top), written when the
    /// user drags the section into an order of their own. `None` until then,
    /// and cleared again by every pin / unpin; such rows sort above the placed
    /// ones, most recently pinned first.
    pub pin_order: Option<i32>,
    /// When the user archived this conversation; `None` means not archived.
    /// An archived conversation leaves its folder's normal sidebar list (each
    /// list shows it under a collapsed "Archived" row instead) and its tabs
    /// are closed. A view preference like `pinned_at`, never activity: written
    /// only through `conversation_service::update_archived` (and cleared by a
    /// pin), never with `updated_at`. Archiving clears the pin; the agent's own
    /// files are never touched. Added by
    /// `m20261212_000001_conversation_archived`.
    pub archived_at: Option<DateTimeUtc>,
    /// The working directory this conversation's session was recorded in, when
    /// that differs from its (current) folder's path — written when a deleted
    /// task worktree's conversations are re-parented to the project folder, or
    /// when the user moves a conversation to another project (see
    /// `conversation_service::effective_origin_after_move`, and
    /// `crate::session_move` for a move that leaves the session's files where
    /// the agent recorded them). The
    /// Gemini/Cline/OpenClaw stale-external-id fallback matches on
    /// `origin_cwd ?? folder.path`, and the chat scratch-dir GC keeps a dir a
    /// live row remembers. NULL for conversations that never moved.
    pub origin_cwd: Option<String>,
    /// Whether the latest turn is running, was interrupted, or ended (`None`).
    /// See [`ConversationTurnState`].
    pub turn_state: Option<ConversationTurnState>,
    /// JSON `ConversationSelection`: this conversation's own selector state
    /// (applied mode, pending composer mode, config option values), written
    /// by the backend from the live session (`acp::selection`) and replayed
    /// alone when the conversation reconnects. `None` until first recorded (a
    /// one-time fallback, then frozen). Read and written only through
    /// `conversation_service::{get,set}_selector_state`, which own the
    /// document shape. Never bumps `updated_at`. Added by
    /// `m20260928_000001_conversation_selector_state`.
    #[sea_orm(column_type = "Text", nullable)]
    pub selector_state: Option<String>,
    /// The automatic-resume mark of the latest cut-off turn, if any. See
    /// [`ConversationAutoResume`]; written only through the
    /// `conversation_service` turn-state functions.
    pub auto_resume: Option<ConversationAutoResume>,
    /// The user marked this conversation critical: the critical session
    /// watchdog (`acp::critical_watch`) alerts when it sits idle with nothing
    /// happening. A view-and-alerting preference, so setting it never bumps
    /// `updated_at`.
    pub critical: bool,
    /// Stall detection for a critical conversation: alert when a working turn
    /// has streamed nothing for the stall threshold. Defaults on; ignored
    /// while `critical` is false.
    pub critical_stall: bool,
    /// When the usage limit that paused this conversation resets (UTC). Set
    /// together with `limit_resume_state`; `None` means no pause. Written
    /// only through the `conversation_service` limit functions.
    pub limit_resume_at: Option<DateTimeUtc>,
    /// Where the pause stands; see [`ConversationLimitResume`].
    pub limit_resume_state: Option<ConversationLimitResume>,
    /// Continuations sent for the current pause. Capped: a limit that keeps
    /// coming back ends as a plain interruption.
    pub limit_resume_attempts: i32,
    /// Per-session switch for the continuation after the usage limit resets.
    /// On by default; the global setting has to be on too.
    pub limit_auto_continue: bool,
    /// What stopped the turn behind the pause; see [`ConversationLimitReason`].
    /// Set with the pause, kept once it ends without continuing, cleared when
    /// the next turn starts.
    pub limit_resume_reason: Option<ConversationLimitReason>,
    /// When the user last opened this conversation (made it the active tab)
    /// on any client. A view is not activity: written only through
    /// `conversation_service::mark_viewed`, never with `updated_at`.
    pub last_viewed_at: Option<DateTimeUtc>,
    /// Talk mode; see [`ConversationTalkState`]. A preference, not activity:
    /// written only through `conversation_service::set_talk_state`, never
    /// with `updated_at`.
    pub talk_state: Option<ConversationTalkState>,
    /// The working directory the agent ran this session in before a move to
    /// another project changed it, while the agent has not been told yet: the
    /// next message carries a one-line note naming the old and the new folder
    /// (see `crate::session_move`), then this clears. Not activity: written
    /// only through `conversation_service`, never with `updated_at`.
    pub moved_from_cwd: Option<String>,
    /// What the session's live connection runs in the background, as JSON
    /// (`acp::background_snapshot::BackgroundSnapshot`), kept current while
    /// codeg runs, so the next start knows what an exit stopped. `None` when
    /// nothing runs. Bookkeeping: never written with `updated_at`.
    #[sea_orm(column_type = "Text", nullable)]
    pub background_snapshot: Option<String>,
    /// Why a pending automatic resume is due; see
    /// [`ConversationAutoResumeReason`].
    pub auto_resume_reason: Option<ConversationAutoResumeReason>,
    /// Automatic resumes since the user last sent a turn (claimed resumes
    /// count; the next turn anyone but the automatic resume asks for resets
    /// it). Caps a resume that keeps re-launching work an exit keeps stopping.
    pub auto_resume_count: i32,
    /// The assistant a delegation child ran as; `None` for every other row.
    /// Written once with the child, never updated, and deliberately not a
    /// foreign key — the child keeps its identity even if the assistant row
    /// is gone. See `m20261016_000002_conversation_assistant`.
    pub assistant_id: Option<i32>,
    /// JSON `AssistantRunSnapshot`: the assistant's name, options and
    /// instructions as they were when the delegation started. A resume replays
    /// this, never the assistant's current row.
    pub assistant_snapshot: Option<String>,
    /// The owner's assistant (`personal_agent.uid`) a delegation child or a
    /// piece of an assistant's work ran as; `None` for every other row, and
    /// for the children of the collaboration settings' assistants from
    /// before (`assistant_id`). Written once, never updated, no foreign key,
    /// like `assistant_id`. See `m20261125_000001_personal_agent`.
    #[sea_orm(column_type = "Text", nullable)]
    pub bot_uid: Option<String>,
    /// Where the conversation was started from, when not the window:
    /// [`SOURCE_CLI`] for a `codeg-cli` run. `None` otherwise. Text, so a
    /// value from a newer build never stops an older one decoding the row.
    /// See `m20261017_000002_conversation_source`.
    pub source: Option<String>,
    /// "Continue in another agent": the conversation this one picked the work
    /// up from — another agent wrote it a handoff, which this one's first
    /// message carried. Written once, when this row is created
    /// (`conversation_service::record_continuation`); `None` for every other
    /// row. Unrelated to `parent_id`, which only a delegation sets. The
    /// reverse link (the old conversation's "Continued in …") is read off the
    /// rows that name it.
    pub continued_from_id: Option<i32>,
}

/// [`Model::source`] of a conversation a `codeg-cli` run started.
pub const SOURCE_CLI: &str = "cli";

/// [`Model::source`] of a conversation the personal agent dispatched to a role
/// assistant (a chat or a work conversation).
pub const SOURCE_PERSONAL_AGENT: &str = "personal_agent";

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {
    #[sea_orm(
        belongs_to = "super::folder::Entity",
        from = "Column::FolderId",
        to = "super::folder::Column::Id"
    )]
    Folder,
}

impl Related<super::folder::Entity> for Entity {
    fn to() -> RelationDef {
        Relation::Folder.def()
    }
}

impl ActiveModelBehavior for ActiveModel {}
