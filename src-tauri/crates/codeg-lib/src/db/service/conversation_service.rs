use std::collections::HashMap;

use chrono::Utc;
use sea_orm::{
    ActiveModelTrait, ActiveValue::NotSet, ColumnTrait, Condition, DatabaseConnection, EntityTrait,
    QueryFilter, QueryOrder, QuerySelect, Set,
};

use crate::db::entities::conversation::ConversationKind;
use crate::db::entities::{conversation, folder};
use crate::db::error::DbError;
use crate::db::service::conversation_tag_service;
use crate::models::{AgentType, AssistantRunSnapshot, ConversationSelection, DbConversationSummary};

pub async fn create(
    conn: &DatabaseConnection,
    folder_id: i32,
    agent_type: AgentType,
    title: Option<String>,
    git_branch: Option<String>,
) -> Result<conversation::Model, DbError> {
    create_inner(
        conn,
        folder_id,
        agent_type,
        title,
        git_branch,
        None,
        ConversationKind::Regular,
        None,
    )
    .await
}

/// Mirror of [`create`] for folderless chat-mode conversations: identical row
/// shape but `kind = 'chat'`, so the sidebar routes the row to its flat "Chat"
/// section. Callers must pair it with the hidden chat folder created in the
/// same flow (`create_chat_conversation_core`).
pub async fn create_chat(
    conn: &DatabaseConnection,
    folder_id: i32,
    agent_type: AgentType,
    title: Option<String>,
    git_branch: Option<String>,
) -> Result<conversation::Model, DbError> {
    create_inner(
        conn,
        folder_id,
        agent_type,
        title,
        git_branch,
        None,
        ConversationKind::Chat,
        None,
    )
    .await
}

/// Create the conversation a check of a message ("is this right?") runs in:
/// a `kind = 'check'` row whose `parent_id` is the conversation the message is
/// in, so the sidebar nests it under that conversation and its Session Details
/// lists it, the way an ask is. Linked in the insert itself, so no read of the
/// list ever sees it as a root row. Always linked: a check of a conversation
/// that is deleted — before it starts or after — is hidden with it, as the
/// conversation's asks are (deleting a conversation leaves its children be).
pub async fn create_check(
    conn: &DatabaseConnection,
    checked_conversation_id: i32,
    folder_id: i32,
    agent_type: AgentType,
    title: Option<String>,
    git_branch: Option<String>,
) -> Result<conversation::Model, DbError> {
    create_inner(
        conn,
        folder_id,
        agent_type,
        title,
        git_branch,
        None,
        ConversationKind::Check,
        Some(checked_conversation_id),
    )
    .await
}

/// Mirror of [`create`] for one session segment of the personal agent:
/// `kind = 'personal'`, so it stays out of the sidebar's lists — the agent has
/// its own page, and its prompts are written by codeg's engine.
pub async fn create_personal(
    conn: &DatabaseConnection,
    folder_id: i32,
    agent_type: AgentType,
    title: Option<String>,
) -> Result<conversation::Model, DbError> {
    create_inner(
        conn,
        folder_id,
        agent_type,
        title,
        None,
        None,
        ConversationKind::Personal,
        None,
    )
    .await
}

/// Stamp a conversation an assistant dispatched: the assistant whose work it
/// is (what the sidebar draws its avatar and name from), what the work ran
/// on, and [`conversation::SOURCE_PERSONAL_AGENT`]. Written once, right after
/// the row is created and before it is first broadcast.
pub async fn set_dispatch_provenance(
    conn: &DatabaseConnection,
    conversation_id: i32,
    bot_uid: Option<&str>,
    snapshot: &AssistantRunSnapshot,
) -> Result<(), DbError> {
    use sea_orm::sea_query::Expr;
    let snapshot = serde_json::to_string(snapshot)
        .map_err(|e| DbError::Validation(format!("assistant snapshot: {e}")))?;
    conversation::Entity::update_many()
        .col_expr(conversation::Column::BotUid, Expr::value(bot_uid))
        .col_expr(conversation::Column::AssistantSnapshot, Expr::value(snapshot))
        .col_expr(
            conversation::Column::Source,
            Expr::value(conversation::SOURCE_PERSONAL_AGENT),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .exec(conn)
        .await?;
    Ok(())
}

/// Mirror of [`create`] plus optional delegation linkage. Used by the
/// multi-agent broker when spawning a child sub-session — populates
/// `parent_id` / `parent_tool_use_id` / `delegation_call_id` so the lifecycle
/// subscriber and frontend can rebuild the parent ↔ child binding without
/// inspecting the live broker state. `kind` follows the invariant
/// `delegate ⟺ parent_id set`.
pub async fn create_with_delegation(
    conn: &DatabaseConnection,
    folder_id: i32,
    agent_type: AgentType,
    title: Option<String>,
    git_branch: Option<String>,
    delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
) -> Result<conversation::Model, DbError> {
    let kind = if delegation.is_some() {
        ConversationKind::Delegate
    } else {
        ConversationKind::Regular
    };
    create_inner(
        conn, folder_id, agent_type, title, git_branch, delegation, kind, None,
    )
    .await
}

/// Create an ask conversation in `folder_id`: a `kind = 'ask'` row whose
/// `parent_id` is the conversation it was asked from, so the sidebar nests it
/// under that conversation (as it does a delegation child) and the
/// conversation's Session Details lists it.
///
/// `folder_id` is the folder the caller's agent is ALREADY running in (the
/// main conversation's, when the ask was composed), not re-read off the parent:
/// the main conversation can move to another project while the ask's agent is
/// starting, and a row filed elsewhere would send its first prompt to a session
/// running in the wrong directory.
///
/// Asking from inside an ask conversation links the new one to that
/// conversation's own main conversation, so a conversation's asks are all one
/// level under it — unless that main conversation is gone, in which case the
/// ask hangs off the ask it was asked from, the one conversation the user can
/// still see it under.
///
/// A retired hidden chat folder is revived rather than refused (see the body).
pub async fn create_ask(
    conn: &DatabaseConnection,
    parent_conversation_id: i32,
    folder_id: i32,
    agent_type: AgentType,
    title: Option<String>,
    git_branch: Option<String>,
) -> Result<conversation::Model, DbError> {
    let parent = conversation::Entity::find_by_id(parent_conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
        .ok_or_else(|| {
            DbError::Migration(format!("Conversation not found: {parent_conversation_id}"))
        })?;
    let mut root_id = parent.id;
    if parent.kind == ConversationKind::Ask {
        if let Some(main_id) = parent.parent_id {
            let main_live = conversation::Entity::find_by_id(main_id)
                .filter(conversation::Column::DeletedAt.is_null())
                .one(conn)
                .await?
                .is_some();
            if main_live {
                root_id = main_id;
            }
        }
    }
    let folder = folder::Entity::find_by_id(folder_id)
        .one(conn)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Folder not found: {folder_id}")))?;
    let in_chat_folder = folder.kind == crate::db::entities::folder::FolderKind::Chat;
    // A hidden chat folder is retired when its last conversation leaves it —
    // e.g. the main conversation being moved into a project while this ask's
    // agent was starting in its scratch directory. The agent is still running
    // there, so the folder comes back rather than the ask failing.
    if folder.deleted_at.is_some() {
        if !in_chat_folder {
            return Err(DbError::Migration(format!("Folder not found: {folder_id}")));
        }
        crate::db::service::folder_service::revive_chat_folder(conn, folder_id).await?;
    }
    let row = create_inner(
        conn,
        folder_id,
        agent_type,
        title,
        git_branch,
        None,
        ConversationKind::Ask,
        Some(root_id),
    )
    .await?;
    // The same race against the chat folder's retirement: a retirement that
    // ran between the revive above and the insert found the folder empty. One
    // that runs after the insert sees this row and leaves the folder alone
    // (`retire_folder_if_unused` is a single conditional statement), so one
    // more revive settles it.
    if in_chat_folder {
        crate::db::service::folder_service::revive_chat_folder(conn, folder_id).await?;
    }
    Ok(row)
}

#[allow(clippy::too_many_arguments)]
async fn create_inner(
    conn: &DatabaseConnection,
    folder_id: i32,
    agent_type: AgentType,
    title: Option<String>,
    git_branch: Option<String>,
    delegation: Option<crate::acp::delegation::spawner::DelegationLink>,
    kind: ConversationKind,
    // The row an ask (or check) conversation hangs off; ignored when
    // `delegation` is set (a delegation child's parent comes from its link).
    ask_parent_id: Option<i32>,
) -> Result<conversation::Model, DbError> {
    let at_str = serde_json::to_value(agent_type)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default();
    let now = Utc::now();
    let (parent_id, parent_tool_use_id, delegation_call_id, assistant) = match delegation {
        Some(link) => (
            Some(link.parent_conversation_id),
            Some(link.parent_tool_use_id),
            Some(link.delegation_call_id),
            link.assistant,
        ),
        None => (ask_parent_id, None, None, None),
    };
    let (assistant_id, bot_uid, assistant_snapshot) = match assistant {
        Some(a) => (
            a.id,
            a.bot_uid,
            Some(
                serde_json::to_string(&a.snapshot)
                    .map_err(|e| DbError::Migration(format!("assistant snapshot: {e}")))?,
            ),
        ),
        None => (None, None, None),
    };
    let model = conversation::ActiveModel {
        id: NotSet,
        folder_id: Set(folder_id),
        title: Set(title),
        title_locked: Set(false),
        agent_type: Set(at_str),
        status: Set(conversation::ConversationStatus::InProgress),
        kind: Set(kind),
        model: Set(None),
        git_branch: Set(git_branch),
        external_id: Set(None),
        parent_id: Set(parent_id),
        parent_tool_use_id: Set(parent_tool_use_id),
        delegation_call_id: Set(delegation_call_id),
        message_count: Set(0),
        created_at: Set(now),
        updated_at: Set(now),
        deleted_at: Set(None),
        pinned_at: Set(None),
        pin_order: Set(None),
        archived_at: Set(None),
        origin_cwd: Set(None),
        turn_state: Set(None),
        selector_state: Set(None),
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
        assistant_id: Set(assistant_id),
        assistant_snapshot: Set(assistant_snapshot),
        bot_uid: Set(bot_uid),
        source: Set(None),
        continued_from_id: Set(None),
    };
    Ok(model.insert(conn).await?)
}

/// "Continue in another agent": record that `conversation_id` continues
/// `continued_from_id`, right after the new conversation's row was created
/// (a new chat only becomes a row on its first send, which is where the
/// create calls this). Whether the link was written: a source that is gone
/// (deleted, or never there) or the conversation itself leaves the row
/// unlinked instead of failing the create — the first message must still go
/// out.
///
/// In the source's own folder the new row also takes the source's
/// `origin_cwd`, so a session that runs somewhere other than its folder's
/// path is continued — and reopened later — in that same directory.
///
/// Not activity: `updated_at` stays as the create left it.
pub async fn record_continuation(
    conn: &DatabaseConnection,
    conversation_id: i32,
    continued_from_id: i32,
) -> Result<bool, DbError> {
    if conversation_id == continued_from_id {
        return Ok(false);
    }
    let Some(source) = conversation::Entity::find_by_id(continued_from_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
    else {
        return Ok(false);
    };
    let Some(row) = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
    else {
        return Ok(false);
    };
    let inherit_cwd = row.folder_id == source.folder_id
        && row.origin_cwd.is_none()
        && source.origin_cwd.is_some();
    let mut active: conversation::ActiveModel = row.into();
    active.continued_from_id = Set(Some(continued_from_id));
    if inherit_cwd {
        active.origin_cwd = Set(source.origin_cwd);
    }
    active.update(conn).await?;
    Ok(true)
}

pub async fn update_status(
    conn: &DatabaseConnection,
    conversation_id: i32,
    status: conversation::ConversationStatus,
) -> Result<(), DbError> {
    let conv = conversation::Entity::find_by_id(conversation_id)
        .one(conn)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Conversation not found: {conversation_id}")))?;
    let mut active: conversation::ActiveModel = conv.into();
    active.status = Set(status);
    active.updated_at = Set(Utc::now());
    active.update(conn).await?;
    Ok(())
}

/// Conditional status transition (CAS): write `new_status` only if the row's
/// current `status` equals `expected`. Returns `true` when the row was
/// updated. Used by the lifecycle subscriber on disconnect/error so a
/// concurrent user-driven `completed` (or a prior `pending_review` from
/// `TurnComplete`) cannot be silently overwritten.
pub async fn update_status_if(
    conn: &DatabaseConnection,
    conversation_id: i32,
    expected: conversation::ConversationStatus,
    new_status: conversation::ConversationStatus,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let result = conversation::Entity::update_many()
        .col_expr(conversation::Column::Status, Expr::value(new_status))
        .col_expr(conversation::Column::UpdatedAt, Expr::value(Utc::now()))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::Status.eq(expected))
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

/// A typed SQL NULL for the `turn_state` column.
fn no_turn_state() -> sea_orm::Value {
    sea_orm::Value::String(None)
}

/// A typed SQL NULL for the `auto_resume` column.
fn no_auto_resume() -> sea_orm::Value {
    sea_orm::Value::String(None)
}

/// `auto_resume` for a turn that just started. The turn an automatic resume
/// claimed becomes `attempted` (and stays so through the repeated `Prompting`
/// transitions one turn can go through); any other mark is spent — a new turn
/// is running, and it is not the resume.
const AUTO_RESUME_ON_TURN_START: &str =
    "CASE WHEN auto_resume IN ('claimed', 'attempted') THEN 'attempted' ELSE NULL END";

/// `background_snapshot` for a turn that just started: a `pending` mark the
/// turn spends was the only reader of the snapshot the exit left (the work it
/// would have named); any other snapshot is the live writer's and stays.
const SNAPSHOT_ON_TURN_START: &str =
    "CASE WHEN auto_resume = 'pending' THEN NULL ELSE background_snapshot END";

/// `auto_resume` for a running turn that codeg's exit cut off: due to be
/// resumed, unless it is the automatic resume itself (`attempted`), the user
/// had already stopped it (`cancelled`), or a resume had claimed it.
const AUTO_RESUME_ON_EXIT: &str =
    "CASE WHEN auto_resume IS NULL OR auto_resume = 'pending' THEN 'pending' ELSE auto_resume END";

/// `auto_resume_reason` next to [`AUTO_RESUME_ON_EXIT`]: a turn was cut off.
/// Written in the same UPDATE, so it reads the row's old `auto_resume` (SQLite
/// evaluates every SET expression on the row as it was).
const AUTO_RESUME_REASON_ON_EXIT: &str =
    "CASE WHEN auto_resume IS NULL OR auto_resume = 'pending' THEN 'turn' \
     ELSE auto_resume_reason END";

/// The usage-limit pause columns for a turn that just started. The turn the
/// continuation claimed becomes `continuing` (and stays so through the
/// repeated `Prompting` transitions of one turn), keeping its reset time and
/// attempt count; any other turn settles the pause — the user sent something
/// themselves, which is the answer to the pause.
const LIMIT_STATE_ON_TURN_START: &str = "CASE WHEN limit_resume_state IN ('claimed', 'continuing') \
     THEN 'continuing' ELSE NULL END";
const LIMIT_AT_ON_TURN_START: &str = "CASE WHEN limit_resume_state IN ('claimed', 'continuing') \
     THEN limit_resume_at ELSE NULL END";
const LIMIT_ATTEMPTS_ON_TURN_START: &str =
    "CASE WHEN limit_resume_state IN ('claimed', 'continuing') \
     THEN limit_resume_attempts ELSE 0 END";
const LIMIT_REASON_ON_TURN_START: &str =
    "CASE WHEN limit_resume_state IN ('claimed', 'continuing') \
     THEN limit_resume_reason ELSE NULL END";

/// The pause columns for a turn that ended for any reason but the usage
/// limit: the continuation (if this was one) did its job. A `scheduled`
/// pause is kept — only the usage-limit end writes one, for the turn that
/// just ended.
const LIMIT_STATE_ON_TURN_END: &str =
    "CASE WHEN limit_resume_state = 'scheduled' THEN 'scheduled' ELSE NULL END";
const LIMIT_AT_ON_TURN_END: &str =
    "CASE WHEN limit_resume_state = 'scheduled' THEN limit_resume_at ELSE NULL END";
const LIMIT_ATTEMPTS_ON_TURN_END: &str =
    "CASE WHEN limit_resume_state = 'scheduled' THEN limit_resume_attempts ELSE 0 END";
const LIMIT_REASON_ON_TURN_END: &str =
    "CASE WHEN limit_resume_state = 'scheduled' THEN limit_resume_reason ELSE NULL END";

/// A typed SQL NULL for the `limit_resume_state` column.
fn no_limit_state() -> sea_orm::Value {
    sea_orm::Value::String(None)
}

/// A typed SQL NULL for the `limit_resume_at` column.
fn no_limit_at() -> sea_orm::Value {
    sea_orm::Value::ChronoDateTimeUtc(None)
}

/// The summary's view of a row's usage-limit pause: present while a pause is
/// recorded (`state` and `at` both set).
pub(crate) fn limit_pause_of(
    at: Option<chrono::DateTime<Utc>>,
    state: Option<conversation::ConversationLimitResume>,
    attempts: i32,
) -> Option<crate::models::LimitPause> {
    Some(crate::models::LimitPause {
        resets_at: at?,
        state: state?,
        attempts,
    })
}

/// A turn just started on this conversation: record it as running and stamp
/// `updated_at` — a turn starting is activity. Overwrites an `interrupted`
/// mark, which is the rule that any new turn clears it. Soft-deleted rows are
/// skipped. Returns `true` when a row was written, so the caller can broadcast
/// a sidebar upsert.
pub async fn mark_turn_running(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::TurnState,
            Expr::value(conversation::ConversationTurnState::Running),
        )
        .col_expr(
            conversation::Column::AutoResume,
            Expr::cust(AUTO_RESUME_ON_TURN_START),
        )
        // A pending resume this turn spends takes the background work it was
        // to name with it; the live writer records what runs from now on.
        .col_expr(
            conversation::Column::BackgroundSnapshot,
            Expr::cust(SNAPSHOT_ON_TURN_START),
        )
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::cust(LIMIT_STATE_ON_TURN_START),
        )
        .col_expr(
            conversation::Column::LimitResumeAt,
            Expr::cust(LIMIT_AT_ON_TURN_START),
        )
        .col_expr(
            conversation::Column::LimitResumeAttempts,
            Expr::cust(LIMIT_ATTEMPTS_ON_TURN_START),
        )
        .col_expr(
            conversation::Column::LimitResumeReason,
            Expr::cust(LIMIT_REASON_ON_TURN_START),
        )
        .col_expr(conversation::Column::UpdatedAt, Expr::value(Utc::now()))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// The turn ended, however it ended: it is neither running nor cut off any
/// more, so `turn_state` goes back to NULL and `updated_at` is stamped.
///
/// With `status` this is also the `TurnComplete` review-status transition
/// (what [`update_status`] used to write there), and it always writes. Without
/// one — a cancelled turn, whose status the cancel path already settled — only
/// a row still carrying a turn state is touched, so a repeated `TurnComplete`
/// on a settled turn writes nothing. Returns `true` when a row was written.
pub async fn finish_turn(
    conn: &DatabaseConnection,
    conversation_id: i32,
    status: Option<conversation::ConversationStatus>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let mut update = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::TurnState,
            Expr::value(no_turn_state()),
        )
        // The turn ended while codeg was alive to see it: whatever it meant
        // for the automatic resume is settled.
        .col_expr(
            conversation::Column::AutoResume,
            Expr::value(no_auto_resume()),
        )
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::cust(LIMIT_STATE_ON_TURN_END),
        )
        .col_expr(
            conversation::Column::LimitResumeAt,
            Expr::cust(LIMIT_AT_ON_TURN_END),
        )
        .col_expr(
            conversation::Column::LimitResumeAttempts,
            Expr::cust(LIMIT_ATTEMPTS_ON_TURN_END),
        )
        .col_expr(
            conversation::Column::LimitResumeReason,
            Expr::cust(LIMIT_REASON_ON_TURN_END),
        )
        .col_expr(conversation::Column::UpdatedAt, Expr::value(Utc::now()))
        .filter(conversation::Column::Id.eq(conversation_id));
    update = match status {
        Some(status) => update.col_expr(conversation::Column::Status, Expr::value(status)),
        None => update.filter(conversation::Column::TurnState.is_not_null()),
    };
    let res = update.exec(conn).await?;
    Ok(res.rows_affected > 0)
}

/// The connection or the agent process went away while a turn was running:
/// `running → interrupted`, as a compare-and-set so a turn that already ended
/// (or never started) is left alone. `updated_at` is not touched — nothing
/// happened, something stopped. Returns `true` when the row was marked.
pub async fn mark_turn_interrupted(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::TurnState,
            Expr::value(conversation::ConversationTurnState::Interrupted),
        )
        // A continuation after the usage limit that dies mid-turn is a plain
        // interruption now; its pause is over.
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::value(no_limit_state()),
        )
        .col_expr(conversation::Column::LimitResumeAt, Expr::value(no_limit_at()))
        .col_expr(conversation::Column::LimitResumeAttempts, Expr::value(0))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::TurnState.eq(conversation::ConversationTurnState::Running))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Drop an `interrupted` mark without continuing the turn — the user settled
/// the conversation by hand (marked it completed, cancelled it, reopened it),
/// which answers the "pick this back up?" question the mark asks. A running
/// turn is never touched. Returns `true` when a mark was cleared.
pub async fn clear_interrupted_turn(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::TurnState,
            Expr::value(no_turn_state()),
        )
        .col_expr(
            conversation::Column::AutoResume,
            Expr::value(no_auto_resume()),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(
            conversation::Column::TurnState.eq(conversation::ConversationTurnState::Interrupted),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Startup sweep: no turn outlives the process that ran it, so every row still
/// marked `running` when the database opens was cut off by that process
/// exiting — a quit, a crash, an update restart. Marks them all interrupted and
/// returns how many there were.
///
/// This is what makes the mark survive the cases where nothing gets to write
/// it at the time: the lifecycle subscriber records an interruption when it
/// sees the connection die, but a process that is exiting (or already gone)
/// may never get that far.
///
/// Because codeg's own exit is what cut these turns off, each is also marked
/// for the automatic resume (`auto_resume = pending`) — unless it is itself an
/// automatic resume, or the user had already stopped it (see
/// [`AUTO_RESUME_ON_EXIT`]). A graceful quit runs the same sweep before it
/// tears the connections down, so the lifecycle subscriber's connection-died
/// mark (which leaves `auto_resume` alone) finds nothing left running and the
/// exit is recorded as the cause.
///
/// The exit also stopped the background work the sessions' last snapshots
/// list (`acp::background_snapshot`); see [`mark_background_cut_off`]. Returns
/// how many turns were cut off: the running ones, and the turns agents ran on
/// their own.
pub async fn interrupt_orphaned_turns(conn: &DatabaseConnection) -> Result<u64, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::TurnState,
            Expr::value(conversation::ConversationTurnState::Interrupted),
        )
        // Before `auto_resume` in the statement only for reading's sake: both
        // read the row's old values.
        .col_expr(
            conversation::Column::AutoResumeReason,
            Expr::cust(AUTO_RESUME_REASON_ON_EXIT),
        )
        .col_expr(
            conversation::Column::AutoResume,
            Expr::cust(AUTO_RESUME_ON_EXIT),
        )
        // A continuation after the usage limit cut off by the exit is picked
        // up by the automatic resume like any other turn; its pause is over.
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::value(no_limit_state()),
        )
        .col_expr(conversation::Column::LimitResumeAt, Expr::value(no_limit_at()))
        .col_expr(conversation::Column::LimitResumeAttempts, Expr::value(0))
        .filter(conversation::Column::TurnState.eq(conversation::ConversationTurnState::Running))
        .exec(conn)
        .await?;
    let background = mark_background_cut_off(conn).await?;
    if background.stopped > 0 {
        tracing::info!(
            "[conversation] {} session(s) had background work running at the last exit; \
             marked for resume",
            background.stopped
        );
    }
    Ok(res.rows_affected + background.woken)
}

/// What [`mark_background_cut_off`] marked.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct BackgroundCutOff {
    /// Turns the agent ran on its own (woken by its background work), now
    /// interrupted like any running turn.
    pub woken: u64,
    /// Sessions whose turn had ended while background work they started ran.
    pub stopped: u64,
}

/// The exit half of the background snapshot (`acp::background_snapshot`):
/// every row whose last snapshot lists work still running when codeg exited
/// is marked for the automatic resume.
///
/// * A turn the agent was running on its own (woken by a task notification
///   or a cron prompt) is a turn cut off like any other: `interrupted`,
///   `auto_resume = pending`, reason `turn`.
/// * With no turn running, the turn had ended and only its background work
///   was stopped: `auto_resume = pending`, reason `background`, and
///   `turn_state` stays NULL — the turn itself finished.
///
/// Only a row with no turn state and no automatic-resume mark is marked here,
/// and a row paused on the usage limit is left to `acp::limit_continue`. A row
/// due a resume keeps its snapshot, whose list the resume's prompt names;
/// every other snapshot is dropped, so no later start reads stale work into a
/// session. Rows are few: only sessions with background work at the exit hold
/// one.
pub async fn mark_background_cut_off(
    conn: &DatabaseConnection,
) -> Result<BackgroundCutOff, DbError> {
    use crate::acp::background_snapshot::BackgroundSnapshot;
    use conversation::{ConversationAutoResume as A, ConversationAutoResumeReason as R};
    use sea_orm::sea_query::Expr;
    let rows = conversation::Entity::find()
        .filter(conversation::Column::BackgroundSnapshot.is_not_null())
        .all(conn)
        .await?;
    let mut out = BackgroundCutOff::default();
    for row in rows {
        let raw = row.background_snapshot.clone().unwrap_or_default();
        let snapshot = BackgroundSnapshot::parse(Some(raw.as_str()));
        let unmarked = row.deleted_at.is_none()
            && row.turn_state.is_none()
            && row.auto_resume.is_none()
            && row.limit_resume_state.is_none();
        let keep = match snapshot {
            Some(snapshot) if unmarked && snapshot.has_work() => {
                let woken = snapshot.had_turn_of_its_own();
                let mut update = conversation::Entity::update_many()
                    .col_expr(conversation::Column::AutoResume, Expr::value(A::Pending))
                    .col_expr(
                        conversation::Column::AutoResumeReason,
                        Expr::value(if woken { R::Turn } else { R::Background }),
                    );
                if woken {
                    update = update.col_expr(
                        conversation::Column::TurnState,
                        Expr::value(conversation::ConversationTurnState::Interrupted),
                    );
                }
                let marked = update
                    .filter(conversation::Column::Id.eq(row.id))
                    .filter(conversation::Column::TurnState.is_null())
                    .filter(conversation::Column::AutoResume.is_null())
                    .exec(conn)
                    .await?
                    .rows_affected;
                if woken {
                    out.woken += marked;
                } else {
                    out.stopped += marked;
                }
                marked > 0
            }
            // Already due a resume — a turn the running-turn sweep just
            // marked, or a graceful quit's sweep before this start: the list
            // goes into its prompt.
            Some(_) => row.deleted_at.is_none() && row.auto_resume == Some(A::Pending),
            None => false,
        };
        if !keep {
            clear_background_snapshot_if(conn, row.id, &raw).await?;
        }
    }
    Ok(out)
}

/// Record what a session's live connection runs in the background (`None`:
/// nothing). Written by `acp::background_snapshot`'s writer only; bookkeeping,
/// so `updated_at` is left alone. Returns `true` when a row was written.
pub async fn set_background_snapshot(
    conn: &DatabaseConnection,
    conversation_id: i32,
    snapshot: Option<String>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::BackgroundSnapshot,
            Expr::value(sea_orm::Value::String(snapshot.map(Box::new))),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Drop a row's snapshot if it is still exactly `raw` — the one a resume read
/// to name the stopped work — so a newer one a live connection wrote since is
/// kept. Returns `true` when it was dropped.
pub async fn clear_background_snapshot_if(
    conn: &DatabaseConnection,
    conversation_id: i32,
    raw: &str,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::BackgroundSnapshot,
            Expr::value(sea_orm::Value::String(None)),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::BackgroundSnapshot.eq(raw))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// One conversation the automatic resume may pick back up, with what it needs
/// to word the prompt.
#[derive(Debug, Clone)]
pub struct AutoResumeCandidate {
    pub conversation: DbConversationSummary,
    /// Why it is due: a turn was cut off, or only its background work was.
    pub reason: conversation::ConversationAutoResumeReason,
    /// The background work the exit stopped, when the session had any.
    pub background: Option<crate::acp::background_snapshot::BackgroundSnapshot>,
    /// The stored snapshot text, so the resume drops exactly that one
    /// ([`clear_background_snapshot_if`]).
    pub background_raw: Option<String>,
    /// Automatic resumes since the user last sent a turn.
    pub resumes_in_a_row: i32,
}

/// The conversations whose turn codeg's last exit cut off and that the
/// automatic resume should pick back up, most recently active first.
///
/// A candidate is a row that is:
/// * marked `auto_resume = pending` by the exit — cut off by the exit itself
///   (not by an agent dying while codeg ran), not stopped by the user, and not
///   an automatic resume already — and either `interrupted` (a turn was cut
///   off) or, with no turn state, marked for its background work (reason
///   `background`: the turn had ended);
/// * active within `max_age` of `now` (`updated_at`, which a running turn's
///   heartbeat keeps current, or the background snapshot's time, which the
///   writer keeps current while the work runs): a turn cut off long ago is
///   stale work;
/// * not deleted, and a top-level session — a delegation child is resumed
///   through its parent, if at all;
/// * bound to an agent session (`external_id`), which is what gets resumed;
/// * not driven by a work task or an automation run: those engines settle
///   their own interrupted runs at boot, and a resume behind their back would
///   run work their state says has failed.
pub async fn list_auto_resume_candidates(
    conn: &DatabaseConnection,
    now: chrono::DateTime<Utc>,
    max_age: chrono::Duration,
) -> Result<Vec<AutoResumeCandidate>, DbError> {
    use crate::acp::background_snapshot::BackgroundSnapshot;
    use crate::db::entities::{automation_run, work_task};
    use conversation::ConversationAutoResumeReason as R;
    use sea_orm::sea_query::Query;
    let rows = conversation::Entity::find()
        .filter(
            Condition::any()
                .add(
                    conversation::Column::TurnState
                        .eq(conversation::ConversationTurnState::Interrupted),
                )
                .add(
                    Condition::all()
                        .add(conversation::Column::TurnState.is_null())
                        .add(conversation::Column::AutoResumeReason.eq(R::Background)),
                ),
        )
        .filter(
            conversation::Column::AutoResume.eq(conversation::ConversationAutoResume::Pending),
        )
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::ParentId.is_null())
        .filter(
            conversation::Column::Kind.is_in([ConversationKind::Regular, ConversationKind::Chat]),
        )
        .filter(conversation::Column::ExternalId.is_not_null())
        .filter(
            conversation::Column::Id.not_in_subquery(
                Query::select()
                    .column(work_task::Column::ConversationId)
                    .from(work_task::Entity)
                    .and_where(work_task::Column::ConversationId.is_not_null())
                    .to_owned(),
            ),
        )
        .filter(
            conversation::Column::Id.not_in_subquery(
                Query::select()
                    .column(automation_run::Column::ConversationId)
                    .from(automation_run::Entity)
                    .and_where(automation_run::Column::ConversationId.is_not_null())
                    .to_owned(),
            ),
        )
        .order_by_desc(conversation::Column::UpdatedAt)
        .all(conn)
        .await?;
    let cutoff = now - max_age;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let background = BackgroundSnapshot::parse(row.background_snapshot.as_deref());
            // The snapshot's time is the last moment the work was seen
            // running, which for a session whose turn had ended is the only
            // sign of life `updated_at` does not carry.
            let last_active = background
                .as_ref()
                .map_or(row.updated_at, |s| s.at.max(row.updated_at));
            if last_active < cutoff {
                return None;
            }
            // An interrupted turn is a turn, whatever was recorded with it.
            let reason = if row.turn_state.is_some() {
                R::Turn
            } else {
                R::Background
            };
            let background_raw = row.background_snapshot.clone();
            let resumes_in_a_row = row.auto_resume_count;
            Some(AutoResumeCandidate {
                conversation: conv_to_summary(row),
                reason,
                background,
                background_raw,
                resumes_in_a_row,
            })
        })
        .collect())
}

/// Drop every `pending` automatic-resume mark except those on `keep`: the rows
/// this start will not resume (too old, deleted, a delegation child, owned by
/// an engine, the setting is off, the user said stop) go back to being plain
/// interruptions with a manual Continue, so no later start resumes them out of
/// the blue — and a row due one only for its background work goes back to
/// what it was, a finished turn. The background work they list is dropped
/// with the mark. Returns how many marks were dropped.
pub async fn discard_pending_auto_resumes(
    conn: &DatabaseConnection,
    keep: &[i32],
) -> Result<u64, DbError> {
    use sea_orm::sea_query::Expr;
    let mut update = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::AutoResume,
            Expr::value(no_auto_resume()),
        )
        .col_expr(
            conversation::Column::AutoResumeReason,
            Expr::value(sea_orm::Value::String(None)),
        )
        .col_expr(
            conversation::Column::BackgroundSnapshot,
            Expr::value(sea_orm::Value::String(None)),
        )
        .filter(
            conversation::Column::AutoResume.eq(conversation::ConversationAutoResume::Pending),
        );
    if !keep.is_empty() {
        update = update.filter(conversation::Column::Id.is_not_in(keep.iter().copied()));
    }
    let res = update.exec(conn).await?;
    Ok(res.rows_affected)
}

/// Claim a candidate for this start's automatic resume: `pending → claimed`,
/// as a compare-and-set on a row that is still interrupted (or, due a resume
/// for its background work, still has no turn running) and not deleted.
/// `false` means someone got there first — the user continued it by hand (the
/// new turn spent the mark), settled it, or deleted it — and it must be left
/// alone. The claim is what makes a resume happen at most once: the turn the
/// resume starts turns it into `attempted`, which no later exit re-arms. It
/// also counts the resume (`auto_resume_count`).
pub async fn claim_auto_resume(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::AutoResume,
            Expr::value(conversation::ConversationAutoResume::Claimed),
        )
        .col_expr(
            conversation::Column::AutoResumeCount,
            Expr::cust("auto_resume_count + 1"),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(
            conversation::Column::AutoResume.eq(conversation::ConversationAutoResume::Pending),
        )
        .filter(
            Condition::any()
                .add(
                    conversation::Column::TurnState
                        .eq(conversation::ConversationTurnState::Interrupted),
                )
                .add(
                    Condition::all()
                        .add(conversation::Column::TurnState.is_null())
                        .add(
                            conversation::Column::AutoResumeReason
                                .eq(conversation::ConversationAutoResumeReason::Background),
                        ),
                ),
        )
        .filter(conversation::Column::DeletedAt.is_null())
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Give up a claim before the resumed turn started (the user said stop, the
/// session could not be reopened, the prompt was refused): the row stays a
/// plain interruption with a manual Continue (or, resumed for its background
/// work, a finished turn), and is not resumed again.
pub async fn release_auto_resume(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::AutoResume,
            Expr::value(no_auto_resume()),
        )
        .col_expr(
            conversation::Column::AutoResumeReason,
            Expr::value(sea_orm::Value::String(None)),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(
            conversation::Column::AutoResume.eq(conversation::ConversationAutoResume::Claimed),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// The user stopped this conversation's running turn. Until the agent confirms
/// (and the turn's end clears every mark), an exit must not bring the turn
/// back, so the running row is marked `cancelled`. A row with no running turn
/// is left alone.
pub async fn mark_turn_cancelled_by_user(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::AutoResume,
            Expr::value(conversation::ConversationAutoResume::Cancelled),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::TurnState.eq(conversation::ConversationTurnState::Running))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// A new turn was asked for on this conversation by anyone but the automatic
/// resume (whose own prompt goes out while the row is `claimed`): an
/// `attempted` mark left by an earlier resume is spent, so an exit during the
/// new turn is a new interruption, due its own single resume — and the count
/// of automatic resumes in a row starts over.
pub async fn clear_spent_auto_resume(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use conversation::ConversationAutoResume as A;
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::AutoResume,
            Expr::cust("CASE WHEN auto_resume = 'attempted' THEN NULL ELSE auto_resume END"),
        )
        .col_expr(
            conversation::Column::AutoResumeCount,
            Expr::cust("CASE WHEN auto_resume = 'claimed' THEN auto_resume_count ELSE 0 END"),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(
            Condition::any()
                .add(conversation::Column::AutoResume.eq(A::Attempted))
                .add(
                    Condition::all()
                        .add(conversation::Column::AutoResumeCount.gt(0))
                        .add(
                            Condition::any()
                                .add(conversation::Column::AutoResume.is_null())
                                .add(conversation::Column::AutoResume.ne(A::Claimed)),
                        ),
                ),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

// ─── Usage-limit pause (`acp::limit_continue`) ─────────────────────────

/// How a turn that ended on the account's usage limit was recorded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageLimitTurnEnd {
    /// Paused until the limit resets; `attempts` continuations were already
    /// sent for this pause (0 for a fresh one).
    Paused { attempts: i32 },
    /// The continuations kept hitting the limit: the turn is left as a plain
    /// interruption, with the manual Continue.
    GaveUp,
    /// Not paused (the feature is off for it, or it is not a session the
    /// backend continues on its own): finished like any other turn.
    NotPaused,
}

/// Whether a work task or an automation run drives this conversation. Those
/// engines settle their own runs; a continuation behind their back would run
/// work their state says has ended.
async fn is_engine_driven(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use crate::db::entities::{automation_run, work_task};
    use sea_orm::PaginatorTrait;
    let tasks = work_task::Entity::find()
        .filter(work_task::Column::ConversationId.eq(conversation_id))
        .count(conn)
        .await?;
    if tasks > 0 {
        return Ok(true);
    }
    let runs = automation_run::Entity::find()
        .filter(automation_run::Column::ConversationId.eq(conversation_id))
        .count(conn)
        .await?;
    Ok(runs > 0)
}

/// Whether the backend may continue this conversation on its own after the
/// usage limit resets: a live session bound to an agent session, not driven
/// by an engine, with its per-session switch on — a top-level one, or one
/// another session delegated to (the limit stopped it mid-task too, and its
/// parent's delegation call has already ended with that stop).
async fn limit_continue_eligible(
    conn: &DatabaseConnection,
    row: &conversation::Model,
) -> Result<bool, DbError> {
    let top_level = row.parent_id.is_none()
        && matches!(row.kind, ConversationKind::Regular | ConversationKind::Chat);
    let delegated = row.kind == ConversationKind::Delegate && row.delegation_call_id.is_some();
    if row.deleted_at.is_some()
        || !(top_level || delegated)
        || row.external_id.is_none()
        || !row.limit_auto_continue
    {
        return Ok(false);
    }
    Ok(!is_engine_driven(conn, row.id).await?)
}

/// The turn ended because the account hit its usage limit, which resets at
/// `resets_at`. Records the turn's end (the same columns [`finish_turn`]
/// writes, with `status`) and, when the conversation can be continued on its
/// own (`enabled` is the global setting), pauses it until the reset:
///
/// * a fresh pause starts at 0 attempts;
/// * a continuation that hit the limit again keeps its attempt count, and is
///   rescheduled from the new reset time while it is under `max_attempts` —
///   at the cap it gives up and leaves an interruption that still names
///   `reason`, with the manual Continue.
pub async fn finish_turn_on_usage_limit(
    conn: &DatabaseConnection,
    conversation_id: i32,
    status: Option<conversation::ConversationStatus>,
    resets_at: chrono::DateTime<Utc>,
    max_attempts: i32,
    enabled: bool,
    reason: conversation::ConversationLimitReason,
) -> Result<UsageLimitTurnEnd, DbError> {
    use conversation::ConversationLimitResume as L;
    let Some(row) = conversation::Entity::find_by_id(conversation_id)
        .one(conn)
        .await?
    else {
        return Ok(UsageLimitTurnEnd::NotPaused);
    };
    if !enabled || !limit_continue_eligible(conn, &row).await? {
        finish_turn(conn, conversation_id, status).await?;
        return Ok(UsageLimitTurnEnd::NotPaused);
    }
    let attempts = match row.limit_resume_state {
        Some(L::Claimed | L::Continuing) => row.limit_resume_attempts,
        _ => 0,
    };
    let mut active: conversation::ActiveModel = row.into();
    active.auto_resume = Set(None);
    active.updated_at = Set(Utc::now());
    active.limit_resume_reason = Set(Some(reason));
    if let Some(status) = status {
        active.status = Set(status);
    }
    let outcome = if attempts >= max_attempts {
        active.turn_state = Set(Some(conversation::ConversationTurnState::Interrupted));
        active.limit_resume_state = Set(None);
        active.limit_resume_at = Set(None);
        active.limit_resume_attempts = Set(0);
        UsageLimitTurnEnd::GaveUp
    } else {
        active.turn_state = Set(None);
        active.limit_resume_state = Set(Some(L::Scheduled));
        active.limit_resume_at = Set(Some(resets_at));
        active.limit_resume_attempts = Set(attempts);
        UsageLimitTurnEnd::Paused { attempts }
    };
    active.update(conn).await?;
    Ok(outcome)
}

/// The paused conversations whose limit has reset by `now`, most recently
/// active first — the order they are continued in.
pub async fn list_due_limit_resumes(
    conn: &DatabaseConnection,
    now: chrono::DateTime<Utc>,
) -> Result<Vec<conversation::Model>, DbError> {
    Ok(conversation::Entity::find()
        .filter(
            conversation::Column::LimitResumeState
                .eq(conversation::ConversationLimitResume::Scheduled),
        )
        .filter(conversation::Column::LimitResumeAt.lte(now))
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_desc(conversation::Column::UpdatedAt)
        .all(conn)
        .await?)
}

/// Every conversation paused and waiting for its reset.
pub async fn list_scheduled_limit_resumes(
    conn: &DatabaseConnection,
) -> Result<Vec<conversation::Model>, DbError> {
    Ok(conversation::Entity::find()
        .filter(
            conversation::Column::LimitResumeState
                .eq(conversation::ConversationLimitResume::Scheduled),
        )
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_asc(conversation::Column::LimitResumeAt)
        .all(conn)
        .await?)
}

/// Move a paused conversation's continuation to `at` without sending it:
/// the account pool still has no account that can take it. `false` when it
/// is no longer waiting (it was claimed, settled or cancelled meanwhile).
pub async fn defer_limit_resume(
    conn: &DatabaseConnection,
    conversation_id: i32,
    at: chrono::DateTime<Utc>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::LimitResumeAt, Expr::value(at))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(
            conversation::Column::LimitResumeState
                .eq(conversation::ConversationLimitResume::Scheduled),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// The conversations whose last turn may have stopped on the account pool's
/// 429 before codeg recognized that stop: Claude Code sessions — top-level,
/// or one another session delegated to — bound to an agent session, with
/// the per-session switch on, no turn
/// running or cut off, no pause, and activity since `since`. At most `limit`
/// rows, most recently active first. The caller reads each one's transcript
/// to tell (`acp::limit_continue`).
pub async fn list_limit_catch_up_candidates(
    conn: &DatabaseConnection,
    agent_type: AgentType,
    since: chrono::DateTime<Utc>,
    limit: u64,
) -> Result<Vec<conversation::Model>, DbError> {
    let agent = match serde_json::to_value(agent_type) {
        Ok(serde_json::Value::String(agent)) => agent,
        _ => return Ok(Vec::new()),
    };
    Ok(conversation::Entity::find()
        .filter(conversation::Column::AgentType.eq(agent))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(
            Condition::any()
                .add(
                    Condition::all()
                        .add(conversation::Column::ParentId.is_null())
                        .add(
                            conversation::Column::Kind
                                .is_in([ConversationKind::Regular, ConversationKind::Chat]),
                        ),
                )
                .add(
                    Condition::all()
                        .add(conversation::Column::Kind.eq(ConversationKind::Delegate))
                        .add(conversation::Column::DelegationCallId.is_not_null()),
                ),
        )
        .filter(conversation::Column::ExternalId.is_not_null())
        .filter(conversation::Column::LimitAutoContinue.eq(true))
        .filter(conversation::Column::TurnState.is_null())
        .filter(conversation::Column::LimitResumeState.is_null())
        .filter(conversation::Column::UpdatedAt.gte(since))
        .order_by_desc(conversation::Column::UpdatedAt)
        .limit(limit)
        .all(conn)
        .await?)
}

/// Pause a conversation whose last turn already ended on a usage limit
/// (one codeg recognized only later — see `acp::limit_continue`'s catch-up)
/// until `resets_at`, like [`finish_turn_on_usage_limit`] would have: a fresh
/// pause at 0 attempts. Only a row that is still eligible and still idle —
/// no turn running or cut off, no pause — is written; `updated_at` is left
/// alone, since nothing happened in the session itself. Returns whether the
/// row was paused.
pub async fn pause_ended_turn_on_usage_limit(
    conn: &DatabaseConnection,
    conversation_id: i32,
    resets_at: chrono::DateTime<Utc>,
    reason: conversation::ConversationLimitReason,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let Some(row) = conversation::Entity::find_by_id(conversation_id)
        .one(conn)
        .await?
    else {
        return Ok(false);
    };
    if !limit_continue_eligible(conn, &row).await? {
        return Ok(false);
    }
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::value(conversation::ConversationLimitResume::Scheduled),
        )
        .col_expr(conversation::Column::LimitResumeAt, Expr::value(resets_at))
        .col_expr(conversation::Column::LimitResumeAttempts, Expr::value(0))
        .col_expr(conversation::Column::LimitResumeReason, Expr::value(reason))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::TurnState.is_null())
        .filter(conversation::Column::LimitResumeState.is_null())
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Claim a paused conversation for its continuation: `scheduled → claimed`,
/// counting one more attempt, as a compare-and-set on a live row with no turn
/// running. `false`: someone got there first (the user sent a message, which
/// settled the pause; cancelled it; deleted the row).
pub async fn claim_limit_resume(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::value(conversation::ConversationLimitResume::Claimed),
        )
        .col_expr(
            conversation::Column::LimitResumeAttempts,
            Expr::cust("limit_resume_attempts + 1"),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(
            conversation::Column::LimitResumeState
                .eq(conversation::ConversationLimitResume::Scheduled),
        )
        .filter(conversation::Column::TurnState.is_null())
        .filter(conversation::Column::DeletedAt.is_null())
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Put a claimed continuation back on the schedule, due at `at`: the session
/// could not be reopened, or the prompt did not go out. `false` when the
/// claim is gone (a turn started meanwhile).
pub async fn reschedule_limit_resume(
    conn: &DatabaseConnection,
    conversation_id: i32,
    at: chrono::DateTime<Utc>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::value(conversation::ConversationLimitResume::Scheduled),
        )
        .col_expr(conversation::Column::LimitResumeAt, Expr::value(at))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(
            conversation::Column::LimitResumeState
                .eq(conversation::ConversationLimitResume::Claimed),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// End a pause without continuing: the user cancelled the continuation (or
/// turned it off), or it gave up. A pause with no turn running becomes a
/// plain interruption, with the manual Continue; a continuation whose turn
/// already runs is left to finish. Returns whether a pause was ended.
pub async fn end_limit_pause(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::TurnState,
            Expr::value(conversation::ConversationTurnState::Interrupted),
        )
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::value(no_limit_state()),
        )
        .col_expr(conversation::Column::LimitResumeAt, Expr::value(no_limit_at()))
        .col_expr(conversation::Column::LimitResumeAttempts, Expr::value(0))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::LimitResumeState.is_in([
            conversation::ConversationLimitResume::Scheduled,
            conversation::ConversationLimitResume::Claimed,
        ]))
        .filter(conversation::Column::TurnState.is_null())
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Startup: a continuation claimed when the last process exited never got
/// its prompt out (its turn would have made it `continuing`). Put it back on
/// the schedule. Returns how many there were.
pub async fn requeue_claimed_limit_resumes(conn: &DatabaseConnection) -> Result<u64, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::LimitResumeState,
            Expr::value(conversation::ConversationLimitResume::Scheduled),
        )
        .filter(
            conversation::Column::LimitResumeState
                .eq(conversation::ConversationLimitResume::Claimed),
        )
        .filter(conversation::Column::TurnState.is_null())
        .exec(conn)
        .await?;
    Ok(res.rows_affected)
}

/// The per-session "continue when the usage limit resets" switch. A view
/// preference, so it never bumps `updated_at`.
pub async fn update_limit_auto_continue(
    conn: &DatabaseConnection,
    conversation_id: i32,
    enabled: bool,
) -> Result<conversation::Model, DbError> {
    let conv = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Conversation not found: {conversation_id}")))?;
    let mut active: conversation::ActiveModel = conv.into();
    active.limit_auto_continue = Set(enabled);
    Ok(active.update(conn).await?)
}

/// Heartbeat for a turn that is still streaming: move `updated_at` forward to
/// `at`, so "Updated" and the sidebar's recency order follow a long turn while
/// it works instead of freezing at the moment it started. The caller throttles
/// (see `acp::lifecycle::TurnActivityThrottle`); this only guards the write:
///
/// * `turn_state = 'running'` — a late event after the turn ended must not
///   bump, and neither may one on a row whose turn was never recorded.
/// * `updated_at < at` — strictly forward, like
///   [`refresh_external_activity`].
/// * `deleted_at IS NULL` — a deleted row stays out of the sidebar.
///
/// Returns `true` when a row was written, so the caller can broadcast a
/// sidebar upsert.
pub async fn touch_running_turn(
    conn: &DatabaseConnection,
    conversation_id: i32,
    at: chrono::DateTime<Utc>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::UpdatedAt, Expr::value(at))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::TurnState.eq(conversation::ConversationTurnState::Running))
        .filter(conversation::Column::UpdatedAt.lt(at))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// The live (not soft-deleted) conversation row bound to agent session
/// `external_id` of `agent_type`, newest first if several match.
pub async fn find_live_id_for_session(
    conn: &DatabaseConnection,
    external_id: &str,
    agent_type: AgentType,
) -> Result<Option<i32>, DbError> {
    let at_str = serde_json::to_value(agent_type)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default();
    let row = conversation::Entity::find()
        .filter(conversation::Column::ExternalId.eq(external_id))
        .filter(conversation::Column::AgentType.eq(at_str))
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_desc(conversation::Column::Id)
        .one(conn)
        .await?;
    Ok(row.map(|r| r.id))
}

/// The title of the live conversation bound to agent session `external_id` of
/// `agent_type` (newest first, like [`find_live_id_for_session`]), or `None`
/// when no row is bound or it has no title.
pub async fn find_live_title_for_session(
    conn: &DatabaseConnection,
    external_id: &str,
    agent_type: AgentType,
) -> Result<Option<String>, DbError> {
    let row = conversation::Entity::find()
        .filter(conversation::Column::ExternalId.eq(external_id))
        .filter(conversation::Column::AgentType.eq(agent_type.as_wire().into_owned()))
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_desc(conversation::Column::Id)
        .one(conn)
        .await?;
    Ok(row.and_then(|r| r.title))
}

/// Manual rename: set the title AND lock it. Once locked, the per-turn
/// auto-title backfill ([`refresh_auto_title`]) leaves this row alone, so the
/// user's hand-picked name survives every subsequent session-file parse.
pub async fn update_title(
    conn: &DatabaseConnection,
    conversation_id: i32,
    title: String,
) -> Result<(), DbError> {
    let conv = conversation::Entity::find_by_id(conversation_id)
        .one(conn)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Conversation not found: {conversation_id}")))?;
    let mut active: conversation::ActiveModel = conv.into();
    active.title = Set(Some(title));
    active.title_locked = Set(true);
    active.updated_at = Set(Utc::now());
    active.update(conn).await?;
    Ok(())
}

/// Auto-derive counterpart to [`update_title`]: write `title` ONLY when the row
/// is not user-locked and the value actually changed. Never sets `title_locked`
/// (the title stays eligible for future auto-refreshes, e.g. when an agent like
/// OpenCode regenerates its own session title) and deliberately does NOT bump
/// `updated_at` — a title backfill is metadata, not user activity, so it must
/// not float the row to the top of a recency-sorted sidebar. Returns `true`
/// when a row was written so the caller can broadcast a sidebar upsert.
///
/// Implemented as a single conditional UPDATE (`... WHERE id = ? AND
/// title_locked = false AND (title IS NULL OR title <> ?)`) so the lock/equality
/// checks and the write are atomic: a manual rename ([`update_title`], which
/// sets `title_locked = true`) that lands between a would-be read and the write
/// can never be clobbered, because the lock predicate is re-evaluated at write
/// time by the database. A non-existent row simply matches nothing (`false`).
pub async fn refresh_auto_title(
    conn: &DatabaseConnection,
    conversation_id: i32,
    title: String,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let title = title.trim();
    if title.is_empty() {
        return Ok(false);
    }
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::Title, Expr::value(title))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::TitleLocked.eq(false))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(
            sea_orm::Condition::any()
                .add(conversation::Column::Title.is_null())
                .add(conversation::Column::Title.ne(title)),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// First-prompt seed: write `title` ONLY when the row is unlocked AND still
/// empty. Unlike [`refresh_auto_title`], this will not replace an existing
/// name — a later user prompt must not overwrite the first one, and an
/// agent-generated ACP title that already landed must not be clobbered by
/// the next send. Returns `true` when a row was written so the caller can
/// broadcast a sidebar upsert. Does not bump `updated_at` or set the lock.
pub async fn seed_auto_title_if_empty(
    conn: &DatabaseConnection,
    conversation_id: i32,
    title: String,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let title = title.trim();
    if title.is_empty() {
        return Ok(false);
    }
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::Title, Expr::value(title))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::TitleLocked.eq(false))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(
            sea_orm::Condition::any()
                .add(conversation::Column::Title.is_null())
                .add(conversation::Column::Title.eq("")),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Write the session's `model` ONLY when the row still has none. The sibling
/// of [`seed_auto_title_if_empty`], and for the same reason: a conversation
/// row is inserted before the agent has named a model, so the column is NULL
/// for every session started in-app and only the transcript knows the answer.
/// Without this the sidebar — which reads the row, not the transcript — could
/// only show a model for imported sessions.
///
/// First value wins. The detail view re-reads the transcript on every open and
/// stays exact, so the stored value is a cheap projection for the list rather
/// than a second source of truth; re-writing it on every model switch would
/// buy a row write per switch for a chip nobody reads mid-turn.
///
/// Returns `true` when a row was written so the caller can broadcast a sidebar
/// upsert. Does not bump `updated_at` — the sidebar sorts on it, and merely
/// opening a conversation must not float it to the top of Recent (same
/// reasoning as [`update_pin`]).
pub async fn seed_model_if_empty(
    conn: &DatabaseConnection,
    conversation_id: i32,
    model: &str,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let model = model.trim();
    if model.is_empty() {
        return Ok(false);
    }
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::Model, Expr::value(model))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(
            sea_orm::Condition::any()
                .add(conversation::Column::Model.is_null())
                .add(conversation::Column::Model.eq("")),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Set the session's `model` to the one it runs on now (see
/// `crate::session_model`, which decides when that is a change). Writes only
/// when the stored value differs, never to a soft-deleted row, and does not
/// bump `updated_at`, for the reason [`seed_model_if_empty`] gives. Returns
/// `true` when a row was written so the caller can broadcast a sidebar upsert.
pub async fn update_model(
    conn: &DatabaseConnection,
    conversation_id: i32,
    model: &str,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let model = model.trim();
    if model.is_empty() {
        return Ok(false);
    }
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::Model, Expr::value(model))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(
            sea_orm::Condition::any()
                .add(conversation::Column::Model.is_null())
                .add(conversation::Column::Model.ne(model)),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Lock a row's title WITHOUT rewriting it. For a conversation whose name was
/// typed by the user somewhere else — a work task's title, an automation's name
/// — the seed passed to [`create`] already IS the name; all that's missing is
/// the promise that [`refresh_auto_title`] will keep its hands off it, exactly
/// as it does after a manual rename ([`update_title`]).
///
/// Without this, a task-launched session drifts to whatever the agent's session
/// file parses to — for agents with no title of their own, the first line of the
/// composed prompt — and the board's own name for the work is lost (issue #495).
///
/// Deliberately does NOT touch `title` or bump `updated_at`: like
/// [`refresh_auto_title`], flipping this flag is metadata, not user activity,
/// and must not float the row to the top of a recency-sorted sidebar. A
/// non-existent row simply matches nothing.
///
/// Callers must lock BEFORE broadcasting the row's first sidebar upsert: the
/// conversation id is not knowable to any client until that broadcast, so
/// locking first makes an auto-title backfill on this row impossible rather
/// than merely unlikely.
/// Record where conversation `conversation_id` was started from (see
/// `conversation::Model::source`). Written once, right after the row is
/// created and before it is announced, so the first upsert carries it.
pub async fn set_source(
    conn: &DatabaseConnection,
    conversation_id: i32,
    source: &str,
) -> Result<(), DbError> {
    use sea_orm::sea_query::Expr;
    conversation::Entity::update_many()
        .col_expr(conversation::Column::Source, Expr::value(source))
        .filter(conversation::Column::Id.eq(conversation_id))
        .exec(conn)
        .await?;
    Ok(())
}

pub async fn lock_title(conn: &DatabaseConnection, conversation_id: i32) -> Result<(), DbError> {
    use sea_orm::sea_query::Expr;
    conversation::Entity::update_many()
        .col_expr(conversation::Column::TitleLocked, Expr::value(true))
        .filter(conversation::Column::Id.eq(conversation_id))
        .exec(conn)
        .await?;
    Ok(())
}

/// Rename a locked title when its OWNER was renamed: write `new_title` only if
/// the row still carries `expected`. Used when a work task is retitled — the
/// session it produced should follow the card it came from, but only while the
/// two are still in sync.
///
/// The equality guard is the whole point. Both a task-derived title and a hand
/// picked one leave `title_locked = true`, so the flag alone cannot tell them
/// apart; `expected` (the task's PREVIOUS title) can. If the user renamed the
/// conversation themselves, nothing matches and not a byte is written. Same
/// optimistic shape as [`refresh_auto_title`]: one conditional UPDATE, so the
/// comparison happens at write time in the database and a rename landing in
/// between can never be clobbered. Returns `true` when a row was written.
///
/// Leaves `title_locked` alone (already true for every row this can match) and,
/// like its siblings, does not bump `updated_at`.
pub async fn retitle_if_unchanged(
    conn: &DatabaseConnection,
    conversation_id: i32,
    expected: &str,
    new_title: &str,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let new_title = new_title.trim();
    if new_title.is_empty() || new_title == expected {
        return Ok(false);
    }
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::Title, Expr::value(new_title))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::Title.eq(expected))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Conditionally adopt one title discovered from Codex's session index.
///
/// Every field used to select the candidate is re-checked in the UPDATE, plus
/// the title observed by the candidate read. This prevents a delayed refresh
/// from writing an index title after the row was re-pointed, deleted, manually
/// renamed, moved into a deleted folder, or refreshed by another task.
///
/// `kind` is deliberately absent: it is written once at insert and never
/// updated, so the candidate query's filter cannot go stale between the two.
async fn refresh_codex_auto_title_candidate(
    conn: &DatabaseConnection,
    candidate: &conversation::Model,
    title: &str,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;

    let title = title.trim();
    let Some(external_id) = candidate.external_id.as_deref() else {
        return Ok(false);
    };
    if title.is_empty() || candidate.title.as_deref() == Some(title) {
        return Ok(false);
    }

    let old_title = match candidate.title.as_deref() {
        Some(old_title) => conversation::Column::Title.eq(old_title),
        None => conversation::Column::Title.is_null(),
    };
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::Title, Expr::value(title))
        .filter(conversation::Column::Id.eq(candidate.id))
        .filter(conversation::Column::AgentType.eq(AgentType::Codex.as_wire().into_owned()))
        .filter(conversation::Column::ExternalId.eq(external_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::TitleLocked.eq(false))
        .filter(
            conversation::Column::FolderId.in_subquery(
                sea_orm::sea_query::Query::select()
                    .column(folder::Column::Id)
                    .from(folder::Entity)
                    .and_where(folder::Column::DeletedAt.is_null())
                    .to_owned(),
            ),
        )
        .filter(old_title)
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Refresh every live, unlocked Codex conversation whose external session id
/// has a title in `titles`. Candidate selection is limited to indexed session
/// ids and chunked below SQLite's bound-variable limit. Each UPDATE atomically
/// re-checks the complete candidate identity via
/// [`refresh_codex_auto_title_candidate`]. Converged rows issue no UPDATE and
/// title refreshes never bump `updated_at`. This is a best-effort reconciliation:
/// a failed chunk or row is logged and skipped while successful row ids are
/// retained for downstream notifications.
///
/// Candidate scope mirrors [`list_all`]'s own visibility rules — a live folder
/// and `kind != 'loop'` — because every refreshed id is broadcast as a sidebar
/// upsert. Refreshing a row this query would never return would push a row the
/// list deliberately hides into every client's sidebar until its next refetch.
///
/// Each candidate keeps its OWN autocommit UPDATE rather than sharing one
/// transaction per chunk: the guarantee callers rely on is that a row that
/// failed (or lost its CAS) never holds back the rows that succeeded, and a
/// chunk-wide transaction would roll those back together.
pub(crate) async fn refresh_codex_auto_titles(
    conn: &DatabaseConnection,
    titles: &HashMap<String, String>,
) -> Vec<i32> {
    if titles.is_empty() {
        return Vec::new();
    }

    const SQLITE_TITLE_QUERY_CHUNK_SIZE: usize = 500;
    let external_ids: Vec<String> = titles
        .iter()
        .filter(|(_, title)| !title.trim().is_empty())
        .map(|(external_id, _)| external_id.clone())
        .collect();
    let mut refreshed = Vec::new();

    for external_id_chunk in external_ids.chunks(SQLITE_TITLE_QUERY_CHUNK_SIZE) {
        let candidates = match conversation::Entity::find()
            .filter(conversation::Column::AgentType.eq(AgentType::Codex.as_wire().into_owned()))
            .filter(conversation::Column::ExternalId.is_in(external_id_chunk.iter().cloned()))
            .filter(conversation::Column::DeletedAt.is_null())
            .filter(conversation::Column::TitleLocked.eq(false))
            .filter(conversation::Column::Kind.ne(ConversationKind::Loop))
            .filter(
                conversation::Column::FolderId.in_subquery(
                    sea_orm::sea_query::Query::select()
                        .column(folder::Column::Id)
                        .from(folder::Entity)
                        .and_where(folder::Column::DeletedAt.is_null())
                        .to_owned(),
                ),
            )
            .order_by_asc(conversation::Column::Id)
            .all(conn)
            .await
        {
            Ok(candidates) => candidates,
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    session_count = external_id_chunk.len(),
                    "failed to select Codex title refresh candidates; skipping chunk"
                );
                continue;
            }
        };

        for candidate in candidates {
            let Some(external_id) = candidate.external_id.as_deref() else {
                continue;
            };
            let Some(title) = titles.get(external_id) else {
                continue;
            };
            match refresh_codex_auto_title_candidate(conn, &candidate, title).await {
                Ok(true) => refreshed.push(candidate.id),
                Ok(false) => {}
                Err(error) => tracing::warn!(
                    error = %error,
                    conversation_id = candidate.id,
                    external_id,
                    "failed to refresh Codex title candidate; skipping row"
                ),
            }
        }
    }

    refreshed
}

/// Adopt an imported conversation's newest activity from its agent-side
/// transcript: stamp `updated_at` with the session file's own last-activity
/// time (never `now()` — the scan is not the activity) and re-sync
/// `message_count`. Returns `true` when a row was written, so the caller can
/// broadcast a sidebar upsert.
///
/// This is the counterpart to [`refresh_auto_title`] for the OTHER half of a
/// re-import: a session the user kept working on in the agent's own CLI after
/// importing it into codeg. Its title may be unchanged while its activity is
/// hours newer, and `updated_at` is what the sidebar's "recently updated"
/// ordering (and the relative timestamp on each row) reads.
///
/// One conditional UPDATE, guarded so it can never do harm:
/// * `updated_at < activity_at` — strictly forward. A re-import can never move
///   a conversation backwards or re-order an unchanged one, re-running is a
///   no-op, and a turn running live in codeg (which stamps `updated_at =
///   now()`) wins over a transcript tail parsed moments earlier.
/// * `deleted_at IS NULL` — a soft-deleted conversation stays deleted; agent
///   activity must not half-resurrect an invisible row.
/// * `parent_id IS NULL` — delegation children are not sidebar rows and are
///   maintained by the delegation flow.
///
/// Everything else the user owns is left alone: `created_at`, `title` (and its
/// lock), `pinned_at`, `status`, and folder placement.
pub async fn refresh_external_activity(
    conn: &DatabaseConnection,
    conversation_id: i32,
    activity_at: chrono::DateTime<Utc>,
    message_count: u32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::UpdatedAt, Expr::value(activity_at))
        .col_expr(
            conversation::Column::MessageCount,
            Expr::value(message_count as i32),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::UpdatedAt.lt(activity_at))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// A turn codeg did not send, seen by a live connection's transcript watcher
/// (`acp::background_watch`): a cron or `/loop` prompt, a task notification,
/// a message from another session, or the agent's reply to one. Moves
/// `updated_at` to `at`, the transcript's own time for that turn, so the
/// conversation takes its place in the activity ordering exactly as a turn
/// codeg sent would. The watcher reports each new turn once, so this is one
/// write per turn, never one per streamed chunk. Returns `true` when a row
/// was written, so the caller can broadcast a sidebar upsert.
///
/// The guards of [`refresh_external_activity`]: strictly forward (a turn a
/// later one or the running turn's heartbeat already covered is a no-op), not
/// on a deleted row, not on a delegation child.
pub async fn record_out_of_turn_activity(
    conn: &DatabaseConnection,
    conversation_id: i32,
    at: chrono::DateTime<Utc>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::UpdatedAt, Expr::value(at))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::UpdatedAt.lt(at))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// A conversation whose agent session keeps a transcript codeg can follow: the
/// row, its agent and session, and its activity time now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActivityCandidate {
    pub id: i32,
    pub agent_type: AgentType,
    pub external_id: String,
    pub updated_at: chrono::DateTime<Utc>,
}

/// The conversations of `agent_types` the session lists show (live, a root row,
/// not a loop run, in a live folder) that are bound to an agent session. The
/// watcher for activity outside codeg (`acp::outside_activity`) follows their
/// transcripts, and every row it moves is broadcast as a list upsert, so it may
/// only see rows [`list_all`] returns.
pub async fn list_activity_candidates(
    conn: &DatabaseConnection,
    agent_types: &[AgentType],
) -> Result<Vec<ActivityCandidate>, DbError> {
    let rows = conversation::Entity::find()
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::ParentId.is_null())
        .filter(conversation::Column::Kind.ne(ConversationKind::Loop))
        .filter(conversation::Column::ExternalId.is_not_null())
        .filter(
            conversation::Column::AgentType
                .is_in(agent_types.iter().map(|agent| agent.as_wire().into_owned())),
        )
        .filter(
            conversation::Column::FolderId.in_subquery(
                sea_orm::sea_query::Query::select()
                    .column(folder::Column::Id)
                    .from(folder::Entity)
                    .and_where(folder::Column::DeletedAt.is_null())
                    .to_owned(),
            ),
        )
        .order_by_asc(conversation::Column::Id)
        .all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            Some(ActivityCandidate {
                id: row.id,
                agent_type: AgentType::from_wire(&row.agent_type)?,
                external_id: row.external_id.filter(|id| !id.is_empty())?,
                updated_at: row.updated_at,
            })
        })
        .collect())
}

/// `updated_at` of a live root conversation, or `None` once it is deleted (or
/// for a delegation child, which the lists never show).
pub async fn activity_floor(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<chrono::DateTime<Utc>>, DbError> {
    let row = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::ParentId.is_null())
        .one(conn)
        .await?;
    Ok(row.map(|row| row.updated_at))
}

/// The user opened this conversation (made it the active tab) at `at`, on
/// any client. Writes `last_viewed_at` only: a view is not activity, so
/// `updated_at` stays put (same reasoning as [`refresh_auto_title`]).
/// Strictly forward, so a late or repeated report never moves a view back,
/// and a deleted row is left alone. Returns `true` when a row was written, so
/// the caller can broadcast a sidebar upsert.
pub async fn mark_viewed(
    conn: &DatabaseConnection,
    conversation_id: i32,
    at: chrono::DateTime<Utc>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::{Condition, Expr};
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::LastViewedAt, Expr::value(at))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(
            Condition::any()
                .add(conversation::Column::LastViewedAt.is_null())
                .add(conversation::Column::LastViewedAt.lt(at)),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Pin or unpin a conversation. Sets `pinned_at = now()` when pinning, `NULL`
/// when unpinning, and clears `pin_order` either way; pinning also clears
/// `archived_at` (see [`update_archived`]). Nothing else is written —
/// `updated_at` is deliberately left untouched (SeaORM updates only the `Set`
/// fields), because pinning is a view preference, not conversation activity,
/// and must not float the row to the top of a recency-sorted sidebar (same
/// reasoning as [`refresh_auto_title`]). The sidebar's "Pinned" section puts
/// rows without a `pin_order` on top, by `pinned_at` descending, so a freshly
/// (re-)pinned conversation jumps to the top instead of into a slot left over
/// from an earlier drag.
pub async fn update_pin(
    conn: &DatabaseConnection,
    conversation_id: i32,
    pinned: bool,
) -> Result<(), DbError> {
    let conv = conversation::Entity::find_by_id(conversation_id)
        .one(conn)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Conversation not found: {conversation_id}")))?;
    let mut active: conversation::ActiveModel = conv.into();
    active.pinned_at = Set(pinned.then(Utc::now));
    active.pin_order = Set(None);
    // An archived conversation isn't pinned (see `update_archived`), so pinning
    // one brings it back out of the archive.
    if pinned {
        active.archived_at = Set(None);
    }
    active.update(conn).await?;
    Ok(())
}

/// Archive or unarchive a conversation (per-session archive). Archiving
/// stamps `archived_at = now()` and clears the pin (`pinned_at`, `pin_order`):
/// an archived conversation isn't pinned. Unarchiving clears `archived_at`
/// and leaves everything else as it is (the pin stays gone).
///
/// A view preference like [`update_pin`], never activity: `updated_at` stays
/// put. Nothing outside this row is touched — not the agent's session files,
/// not a running turn (an archived conversation keeps running, it is only
/// listed apart), and never an agent's own archive (Codex's included).
///
/// Returns whether the archive state changed: archiving a row that is already
/// archived is a no-op that keeps the first timestamp (`false`), as is
/// unarchiving one that isn't. Each transition is one conditional statement,
/// so two concurrent archives report exactly one change. Errors when the row
/// does not exist or is deleted (a deleted conversation is left alone).
pub async fn update_archived(
    conn: &DatabaseConnection,
    conversation_id: i32,
    archived: bool,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let live_row = || {
        conversation::Entity::update_many()
            .filter(conversation::Column::Id.eq(conversation_id))
            .filter(conversation::Column::DeletedAt.is_null())
    };
    let not_found = || DbError::NotFound(format!("Conversation not found: {conversation_id}"));
    if archived {
        let res = live_row()
            .col_expr(conversation::Column::ArchivedAt, Expr::value(Utc::now()))
            .col_expr(
                conversation::Column::PinnedAt,
                Expr::value(None::<chrono::DateTime<Utc>>),
            )
            .col_expr(conversation::Column::PinOrder, Expr::value(None::<i32>))
            .filter(conversation::Column::ArchivedAt.is_null())
            .exec(conn)
            .await?;
        if res.rows_affected > 0 {
            return Ok(true);
        }
        // Already archived (or gone). Keep the first timestamp; only make sure
        // the row isn't pinned, which also tells a live row from a missing one.
        let res = live_row()
            .col_expr(
                conversation::Column::PinnedAt,
                Expr::value(None::<chrono::DateTime<Utc>>),
            )
            .col_expr(conversation::Column::PinOrder, Expr::value(None::<i32>))
            .exec(conn)
            .await?;
        if res.rows_affected > 0 {
            Ok(false)
        } else {
            Err(not_found())
        }
    } else {
        let res = live_row()
            .col_expr(
                conversation::Column::ArchivedAt,
                Expr::value(None::<chrono::DateTime<Utc>>),
            )
            .filter(conversation::Column::ArchivedAt.is_not_null())
            .exec(conn)
            .await?;
        if res.rows_affected > 0 {
            return Ok(true);
        }
        conversation::Entity::find_by_id(conversation_id)
            .filter(conversation::Column::DeletedAt.is_null())
            .one(conn)
            .await?
            .map(|_| false)
            .ok_or_else(not_found)
    }
}

/// Mark or unmark a conversation critical, and optionally set its stall
/// detection switch (`None` leaves it as it is). Like [`update_pin`] this is a
/// preference, not activity: only the two columns are written and
/// `updated_at` stays put. Errors when the row does not exist or is deleted.
pub async fn update_critical(
    conn: &DatabaseConnection,
    conversation_id: i32,
    critical: bool,
    stall: Option<bool>,
) -> Result<conversation::Model, DbError> {
    let conv = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Conversation not found: {conversation_id}")))?;
    let mut active: conversation::ActiveModel = conv.into();
    active.critical = Set(critical);
    if let Some(stall) = stall {
        active.critical_stall = Set(stall);
    }
    Ok(active.update(conn).await?)
}

/// Whether a live conversation of `agent_type` saw activity since `since`:
/// the sign-in alarm (`acp::sign_in_watch`) only speaks for an agent in use.
pub async fn agent_used_since(
    conn: &DatabaseConnection,
    agent_type: AgentType,
    since: chrono::DateTime<Utc>,
) -> Result<bool, DbError> {
    use sea_orm::PaginatorTrait;
    let count = conversation::Entity::find()
        .filter(conversation::Column::AgentType.eq(agent_type.as_wire().into_owned()))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::UpdatedAt.gte(since))
        .count(conn)
        .await?;
    Ok(count > 0)
}

/// Every live conversation marked critical — what the critical session
/// watchdog watches. A partial scan in practice: few rows are ever critical.
pub async fn list_critical(conn: &DatabaseConnection) -> Result<Vec<conversation::Model>, DbError> {
    Ok(conversation::Entity::find()
        .filter(conversation::Column::Critical.eq(true))
        .filter(conversation::Column::DeletedAt.is_null())
        .all(conn)
        .await?)
}

/// A conversation's Talk state (`crate::talk`): `None` when there is no live
/// row, `Some(None)` when Talk is off.
pub async fn read_talk_state(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<Option<conversation::ConversationTalkState>>, DbError> {
    Ok(conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
        .map(|row| row.talk_state))
}

/// The live conversations in Talk (`on`).
pub async fn list_talk_on(conn: &DatabaseConnection) -> Result<Vec<i32>, DbError> {
    Ok(conversation::Entity::find()
        .select_only()
        .column(conversation::Column::Id)
        .filter(conversation::Column::TalkState.eq(conversation::ConversationTalkState::On))
        .filter(conversation::Column::DeletedAt.is_null())
        .into_tuple::<i32>()
        .all(conn)
        .await?)
}

/// A typed SQL value for the `talk_state` column.
fn talk_state_value(state: Option<conversation::ConversationTalkState>) -> sea_orm::Value {
    match state {
        Some(state) => state.into(),
        None => sea_orm::Value::String(None),
    }
}

/// Set a conversation's Talk state. Like [`update_critical`] this is a
/// preference, not activity: only the one column is written and `updated_at`
/// stays put. Returns whether it changed anything (a live row holding another
/// state).
pub async fn set_talk_state(
    conn: &DatabaseConnection,
    conversation_id: i32,
    state: Option<conversation::ConversationTalkState>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::{Condition, Expr};
    let differs = match state {
        Some(state) => Condition::any()
            .add(conversation::Column::TalkState.is_null())
            .add(conversation::Column::TalkState.ne(state)),
        None => Condition::all().add(conversation::Column::TalkState.is_not_null()),
    };
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::TalkState,
            Expr::value(talk_state_value(state)),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(differs)
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// [`set_talk_state`] only while the row still holds `from` — a compare and
/// set, so the Off note's delivery clearing `ending` never undoes a Talk
/// switched on again meanwhile. Returns whether the row was written.
pub async fn swap_talk_state(
    conn: &DatabaseConnection,
    conversation_id: i32,
    from: Option<conversation::ConversationTalkState>,
    to: Option<conversation::ConversationTalkState>,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let update = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::TalkState,
            Expr::value(talk_state_value(to)),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null());
    let update = match from {
        Some(state) => update.filter(conversation::Column::TalkState.eq(state)),
        None => update.filter(conversation::Column::TalkState.is_null()),
    };
    Ok(update.exec(conn).await?.rows_affected > 0)
}

/// Persist a manual order for the sidebar's "Pinned" section: `pin_order =
/// index` for each id in `ordered_ids` (top to bottom, 0-based). The frontend
/// sends the section's full order, so every pinned row it shows is written.
///
/// Only live, pinned rows are written: an id unpinned or deleted since the
/// frontend took its snapshot has no place in the section and is skipped.
/// `updated_at` is left alone for the same reason as [`update_pin`]. One
/// statement per id inside a single transaction, so a failure part-way through
/// never leaves a half-applied order behind.
pub async fn reorder_pins(conn: &DatabaseConnection, ordered_ids: &[i32]) -> Result<(), DbError> {
    use sea_orm::sea_query::Expr;
    use sea_orm::TransactionTrait;

    let txn = conn.begin().await?;
    for (index, id) in ordered_ids.iter().enumerate() {
        conversation::Entity::update_many()
            .col_expr(conversation::Column::PinOrder, Expr::value(index as i32))
            .filter(conversation::Column::Id.eq(*id))
            .filter(conversation::Column::PinnedAt.is_not_null())
            .filter(conversation::Column::DeletedAt.is_null())
            .exec(&txn)
            .await?;
    }
    txn.commit().await?;
    Ok(())
}

/// Bind an agent session id (`external_id`) to a conversation row WITHOUT ever
/// orphaning the session it was previously bound to.
///
/// Returns `Some(preserved_row_id)` when the previous session had to be moved
/// onto a freshly inserted row to keep it reachable, `None` when the write was
/// an ordinary (re)binding that created nothing.
///
/// Either `Ok` is a promise the caller builds on: **the row is now bound to
/// `external_id`**. `send_prompt_linked` flips the row to `InProgress` and
/// dispatches the prompt on exactly that basis. When the id cannot be taken
/// because another row holds it, this returns [`DbError::Conflict`] rather than
/// a quiet `Ok(None)` — see the conflict guard in the body for why reporting a
/// refusal as success would misfile the user's turn.
///
/// # The invariant
///
/// **After this commits, the previous session's history is still reachable.**
///
/// Stated as a post-condition on purpose. The tempting phrasing ("before
/// re-pointing, some other row must already hold S1") reads as an ordering
/// requirement and leads straight into the unique index below.
///
/// Note "history is reachable", not "some row holds the id". `continues` is
/// what separates the two: it lists the sessions the INCOMING id carries
/// forward (see [`crate::acp::continued_session_ids`]). When the outgoing id
/// is one of them, this is the same conversation moving to a new agent
/// session — its turns are still readable through the new id, so the row just
/// advances and nothing is split off. Passing an empty slice is always safe
/// in the sense that it never loses data; it only risks splitting a
/// continuation into a duplicate conversation.
///
/// Why it matters: the conversation list is built purely from DB rows
/// (`list_all`) — nothing scans the agent's own transcript store. So a session
/// id that no row references is invisible in the UI even though its transcript
/// is intact on disk, and the user reasonably reads that as "my conversation
/// was deleted". That is codeg#500: a connection spawned with `session_id =
/// None` mints a fresh session, then a prompt carrying an existing
/// `conversation_id` adopts that row and the fresh id lands on top of the id
/// the row's whole history hangs off.
///
/// # Why the writes are ordered the way they are
///
/// `idx_conversation_external_agent` is UNIQUE over
/// `(external_id, agent_type)` (see the init migration). So the preserving row
/// can only be inserted AFTER the current row has released S1 — insert-first
/// fails the constraint every time. Both statements share one transaction, so
/// the "S1 released but nobody holds it" window can never be observed by
/// another connection and never commits. (SQLite treats NULLs as distinct, so
/// any number of rows may sit at `external_id IS NULL`.)
///
/// The claim write that opens the transaction is a SELF-ASSIGNMENT
/// (`updated_at = updated_at`). It exists for the same reason as the one in
/// `persist_fork_outcome` — lead with a write so SQLite takes the writer lock
/// immediately instead of a deferred read snapshot it may fail to promote
/// (`SQLITE_BUSY_SNAPSHOT`, surfaced as a bogus "database is locked") — but it
/// must not CHANGE `updated_at`, because the row is read straight afterwards
/// and the preserving row copies that pre-transition timestamp to hold its
/// place in the sidebar's activity ordering. A self-assigning UPDATE still
/// matches the row and still claims the lock.
///
/// The `deleted_at IS NULL` guard is inherited from the previous
/// `update_external_id`: `SessionStarted` writes are not serialized against
/// deletes (deleting only soft-marks the row; the agent stays connected and
/// bound), so a late event must not half-resurrect an invisible row.
pub async fn bind_external_id(
    conn: &DatabaseConnection,
    conversation_id: i32,
    external_id: &str,
    continues: &[String],
) -> Result<Option<i32>, DbError> {
    use sea_orm::sea_query::Expr;
    use sea_orm::TransactionTrait;

    let external_id = external_id.to_string();
    let continues: Vec<String> = continues.to_vec();
    // The closure below MOVES `external_id`; keep a copy for the conflict
    // message, which is built after the transaction has returned.
    let requested_id = external_id.clone();
    let outcome = conn
        .transaction::<_, BindTxOutcome, sea_orm::DbErr>(|txn| {
            Box::pin(async move {
                let now = Utc::now();

                // Claim the writer lock without disturbing any value.
                let claimed = conversation::Entity::update_many()
                    .col_expr(
                        conversation::Column::UpdatedAt,
                        Expr::col(conversation::Column::UpdatedAt).into(),
                    )
                    .filter(conversation::Column::Id.eq(conversation_id))
                    .filter(conversation::Column::DeletedAt.is_null())
                    .exec(txn)
                    .await?;
                if claimed.rows_affected == 0 {
                    // Gone or soft-deleted. Every caller treats "no live row" as
                    // nothing to do, so this stays Ok — same contract the old
                    // `update_external_id` had.
                    return Ok(BindTxOutcome::Bound(None));
                }

                // Read under the write lock: pristine values, and no other
                // writer can interpose before this transaction finishes.
                let current = conversation::Entity::find_by_id(conversation_id)
                    .one(txn)
                    .await?
                    .ok_or_else(|| {
                        sea_orm::DbErr::Custom(format!("conversation {conversation_id} not found"))
                    })?;

                let previous = current.external_id.clone();
                let repoints_away = matches!(
                    previous.as_deref(),
                    Some(prev) if prev != external_id && !continues.iter().any(|c| c == prev)
                );

                // Conflict guard, covering BOTH write branches below.
                //
                // `idx_conversation_external_agent` is UNIQUE over
                // `(external_id, agent_type)` and — unlike every read in this
                // module — carries no `deleted_at` predicate, so a soft-deleted
                // row still occupies its id. Claiming an id another row holds
                // therefore fails the constraint outright, rolls the whole
                // transaction back, and surfaces a raw "UNIQUE constraint
                // failed" out of `send_prompt_linked`: the user's prompt just
                // errors. Both branches are exposed — the plain bind (a fresh
                // row whose connection resumed a session codeg already has a
                // row for) as much as the split's release.
                //
                // Refuse instead, and change nothing. The invariant still
                // holds, from both ends: this row keeps the session it had, and
                // the incoming session is already reachable through the row
                // that holds it. Taking the id would orphan THAT row's history
                // — the very failure this function exists to prevent — so there
                // is no better move available here, only a louder one.
                //
                // A soft-deleted holder is refused on the same terms rather
                // than having its id taken, matching how the rest of this
                // module treats rows the sidebar never shows (`import_one` and
                // `refresh_existing` return `Skipped` for one instead of
                // rewriting it). Conversations have no restore path, so such a
                // row is inert — but it is inert with the id, and the index
                // counts it.
                //
                // Skipped when this row already holds the id: it is then the
                // holder, so by the same index no other row can be.
                //
                // Surfaced as `DbError::Conflict`, NOT as a quiet `Ok(None)`.
                // The distinction is load-bearing: `Ok` here means "this row is
                // bound to `external_id`", and `send_prompt_linked` goes on to
                // flip the row to `InProgress` and dispatch the prompt on that
                // basis. A refusal reported as success would send the turn into
                // a session the row does not own — it would land in the HOLDER
                // row's transcript while every event named the refused row, so
                // the user's message would move conversations on reload. An
                // `Err` returns before either step, exactly as the raw unique
                // violation used to, and the retry in
                // `lifecycle::handle_event_with_retry` gives up after three
                // attempts.
                if previous.as_deref() != Some(external_id.as_str()) {
                    let holder = conversation::Entity::find()
                        .filter(conversation::Column::ExternalId.eq(external_id.clone()))
                        .filter(conversation::Column::AgentType.eq(current.agent_type.clone()))
                        .filter(conversation::Column::Id.ne(conversation_id))
                        .one(txn)
                        .await?;
                    if let Some(holder) = holder {
                        // Logged here rather than left to the caller: these
                        // fields are what post-hoc diagnosis needs, and the
                        // error string that reaches the user must stay short.
                        tracing::warn!(
                            conversation_id,
                            holder_row_id = holder.id,
                            holder_deleted = holder.deleted_at.is_some(),
                            from_session = previous.as_deref().unwrap_or("<none>"),
                            to_session = %external_id,
                            agent_type = %current.agent_type,
                            "[conversation] refused to bind a session another row \
                             already holds; both histories left where they are"
                        );
                        return Ok(BindTxOutcome::Refused {
                            holder_row_id: holder.id,
                        });
                    }
                }

                // A row that already holds this id, or holds none yet, is an
                // ordinary bind: first bind, resume, or a duplicate
                // SessionStarted. A row whose id the INCOMING session carries
                // forward is one too — same conversation, new agent session,
                // with the earlier turns still readable through the new id (see
                // `continues`). Splitting that would clone the conversation in
                // the sidebar every time a memory-only custom agent restarts.
                // Nothing to preserve in any of these.
                if !repoints_away {
                    let mut active: conversation::ActiveModel = current.into();
                    active.external_id = Set(Some(external_id));
                    active.updated_at = Set(now);
                    active.update(txn).await?;
                    return Ok(BindTxOutcome::Bound(None));
                }

                let previous = previous.expect("repoints_away implies a previous id");

                // Does another live row already carry the outgoing session?
                //
                // Under today's schema it cannot: this row holds `previous`,
                // and the unique index admits exactly one holder per
                // `(external_id, agent_type)`. The cases that look like they
                // produce it do not. Fork writes its sibling INSERT and its
                // re-point in ONE transaction, so `previous` is observable only
                // on this row (before) or on the sibling with this row already
                // advanced (after — and then `repoints_away` is false and we
                // never reach here). A replayed `SessionStarted` is likewise
                // the idempotent branch above.
                //
                // Kept as a guard rather than an assert because the cost is one
                // indexed lookup and the failure it covers is silent data loss:
                // if the index is ever narrowed (a partial `WHERE deleted_at IS
                // NULL` would do it), two rows COULD hold `previous`, and
                // preserving it a second time would then insert a duplicate
                // conversation for history that already has a home.
                let already_preserved = conversation::Entity::find()
                    .filter(conversation::Column::ExternalId.eq(previous.clone()))
                    .filter(conversation::Column::AgentType.eq(current.agent_type.clone()))
                    .filter(conversation::Column::Id.ne(conversation_id))
                    .filter(conversation::Column::DeletedAt.is_null())
                    .one(txn)
                    .await?
                    .is_some();

                // Snapshot what the preserving row inherits BEFORE the re-point
                // consumes `current`.
                let carried = CarriedOverRow::from(&current);

                // Release S1 first — the unique index leaves no other order.
                let mut active: conversation::ActiveModel = current.into();
                active.external_id = Set(Some(external_id.clone()));
                // The model described the session being released, and `carried`
                // has already taken it for the row that keeps S1's history. Left
                // in place it would name S1's model on a row that is now S2 —
                // and `seed_model_if_empty` only fills an EMPTY column, so
                // nothing would ever correct it. Cleared, S2 seeds itself on its
                // next open.
                active.model = Set(None);
                active.updated_at = Set(now);
                active.update(txn).await?;

                if already_preserved {
                    tracing::info!(
                        conversation_id,
                        from_session = %previous,
                        to_session = %external_id,
                        "[conversation] re-pointed a conversation to a new session; the \
                         previous session is already held by another row"
                    );
                    return Ok(BindTxOutcome::Bound(None));
                }

                let agent_type = carried.agent_type.clone();
                let preserved = carried.into_active_model(previous.clone()).insert(txn).await?;
                // The preserving row IS the old conversation as far as the user
                // can tell, so it keeps the tags they put on it.
                conversation_tag_service::copy_conversation_tags(txn, conversation_id, preserved.id)
                    .await?;
                // The one signal that this happened at all. Deliberately WARN:
                // every occurrence means a connection bound to a row while
                // holding a session unrelated to that row's history, which is
                // never intentional — the split keeps it from destroying data,
                // but the cause is still worth finding. These five fields are
                // what post-hoc diagnosis actually needs (codeg#500 was
                // reconstructed by hand from WAL dumps for want of them).
                tracing::warn!(
                    conversation_id,
                    preserved_row_id = preserved.id,
                    from_session = %previous,
                    to_session = %external_id,
                    agent_type = %agent_type,
                    "[conversation] session changed under a bound conversation; \
                     preserved the previous session's history on a new row"
                );
                Ok(BindTxOutcome::Bound(Some(preserved.id)))
            })
        })
        .await
        .map_err(|e| match e {
            sea_orm::TransactionError::Connection(e)
            | sea_orm::TransactionError::Transaction(e) => DbError::Database(e),
        })?;
    match outcome {
        BindTxOutcome::Bound(preserved) => Ok(preserved),
        // Raised AFTER the transaction commits rather than by rolling it back:
        // the only statement it ran is the self-assigning claim, which changes
        // no value, so commit and rollback are indistinguishable on disk and
        // committing keeps the writer lock held for the shortest time.
        //
        // The message is what reaches the user through
        // `AcpError::protocol(e.to_string())`, so it names the conflict in
        // terms the sidebar can be read against; the WARN inside the
        // transaction carries the full diagnostic tuple.
        BindTxOutcome::Refused { holder_row_id } => Err(DbError::Conflict(format!(
            "agent session {requested_id} is already bound to conversation \
             {holder_row_id}; refusing to move it onto conversation \
             {conversation_id}"
        ))),
    }
}

/// What [`bind_external_id`]'s transaction concluded.
///
/// A refusal has to leave the closure as a distinct VALUE rather than an early
/// `Ok(None)`, because the two mean opposite things to a caller: `Bound` means
/// the row now holds the requested session and it is safe to build on that,
/// while `Refused` means nothing was written and the operation must be
/// abandoned. It is translated to [`DbError::Conflict`] outside the
/// transaction (a `sea_orm::DbErr` raised inside would be flattened into
/// `DbError::Database` by the `TransactionError` mapping and become
/// indistinguishable from transient contention).
enum BindTxOutcome {
    /// The row holds `external_id`. `Some(id)` when the outgoing session had to
    /// be split onto a new row to stay reachable.
    Bound(Option<i32>),
    /// Another row already holds `(external_id, agent_type)`. Nothing written.
    Refused { holder_row_id: i32 },
}

/// The fields a preserving row inherits from the row it is splitting off from.
///
/// Snapshotted before the re-point because turning the model into an
/// `ActiveModel` consumes it.
struct CarriedOverRow {
    folder_id: i32,
    title: Option<String>,
    title_locked: bool,
    agent_type: String,
    status: conversation::ConversationStatus,
    kind: ConversationKind,
    model: Option<String>,
    git_branch: Option<String>,
    parent_id: Option<i32>,
    message_count: i32,
    created_at: chrono::DateTime<Utc>,
    updated_at: chrono::DateTime<Utc>,
    origin_cwd: Option<String>,
    selector_state: Option<String>,
    assistant_id: Option<i32>,
    assistant_snapshot: Option<String>,
    bot_uid: Option<String>,
    source: Option<String>,
}

impl CarriedOverRow {
    fn from(row: &conversation::Model) -> Self {
        Self {
            folder_id: row.folder_id,
            title: row.title.clone(),
            title_locked: row.title_locked,
            agent_type: row.agent_type.clone(),
            // `InProgress` is deliberately NOT carried over: no agent is
            // attached to the outgoing session any more, so copying it would
            // leave a row spinning in the sidebar forever. This is the same
            // call `persist_fork_outcome` makes for its sibling. A row that
            // already reached a terminal state keeps it — that state is
            // user-visible and still true of the history being preserved.
            status: match row.status {
                conversation::ConversationStatus::InProgress => {
                    conversation::ConversationStatus::PendingReview
                }
                ref settled => settled.clone(),
            },
            kind: row.kind.clone(),
            model: row.model.clone(),
            git_branch: row.git_branch.clone(),
            // Carried so the `kind == Delegate ⟺ parent_id IS NOT NULL`
            // invariant survives, and so a preserved child stays inside its
            // parent's sub-session subtree instead of surfacing as a root.
            parent_id: row.parent_id,
            message_count: row.message_count,
            // Copied, not stamped `now`: the preserving row IS the old
            // conversation, so it must keep its place in the sidebar's
            // activity ordering rather than jumping to the top as if new.
            created_at: row.created_at,
            updated_at: row.updated_at,
            // The Gemini/Cline stale-external-id fallback matches on
            // `origin_cwd ?? folder.path`, so dropping this would break
            // history lookup for a re-parented conversation.
            origin_cwd: row.origin_cwd.clone(),
            // Carried: the preserved history ran with this selection, which
            // belongs to the session this row keeps. A fork overwrites it
            // afterwards with the selection the fork actually inherited
            // (`persist_fork_outcome`).
            selector_state: row.selector_state.clone(),
            // Carried: the preserved history is what ran as that assistant,
            // so it keeps drawing as it.
            assistant_id: row.assistant_id,
            assistant_snapshot: row.assistant_snapshot.clone(),
            bot_uid: row.bot_uid.clone(),
            // Carried: the history was started where the conversation was.
            source: row.source.clone(),
            // Carried: the preserved history belongs to the same ask, so it
            // stays under its main conversation instead of surfacing in the
            // sidebar.
        }
    }

    fn into_active_model(self, external_id: String) -> conversation::ActiveModel {
        conversation::ActiveModel {
            id: NotSet,
            folder_id: Set(self.folder_id),
            title: Set(self.title),
            title_locked: Set(self.title_locked),
            agent_type: Set(self.agent_type),
            status: Set(self.status),
            kind: Set(self.kind),
            model: Set(self.model),
            git_branch: Set(self.git_branch),
            external_id: Set(Some(external_id)),
            parent_id: Set(self.parent_id),
            // Deliberately NOT carried: both are close to unique per delegation
            // call, and duplicating them would point the parent's tool-call view
            // at two children for one call.
            parent_tool_use_id: Set(None),
            delegation_call_id: Set(None),
            message_count: Set(self.message_count),
            created_at: Set(self.created_at),
            updated_at: Set(self.updated_at),
            deleted_at: Set(None),
            // Pinning is a view preference attached to the row the user pinned,
            // not to the history.
            pinned_at: Set(None),
            pin_order: Set(None),
            archived_at: Set(None),
            origin_cwd: Set(self.origin_cwd),
            // The preserved row holds the OUTGOING session, which no agent is
            // attached to any more: nothing is running on it, and whatever was
            // cut off belongs to the conversation that keeps going.
            turn_state: Set(None),
            selector_state: Set(self.selector_state),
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
            assistant_id: Set(self.assistant_id),
            assistant_snapshot: Set(self.assistant_snapshot),
            bot_uid: Set(self.bot_uid),
            source: Set(self.source),
            continued_from_id: Set(None),
        }
    }
}

/// Re-point a conversation at a DIFFERENT SPELLING of the session it is already
/// bound to — an alias normalization, not a session change.
///
/// The one caller is the detail load, which resolves an ACP-minted UUID to the
/// branch id the parser actually indexes by (Gemini / Cline) and writes it back
/// so later lookups go direct. Because both ids denote the same session, there
/// is no history to preserve and [`bind_external_id`]'s split would be wrong
/// here — it would manufacture a phantom conversation for the old spelling.
///
/// `expected_old` makes that narrow intent explicit and doubles as a CAS: the
/// caller passes the exact id it resolved FROM, so a concurrent rebind (a
/// `SessionStarted` landing mid-parse) leaves the write matching nothing
/// instead of clobbering the newer binding. A no-match is a silent no-op.
pub async fn renormalize_external_id_alias(
    conn: &DatabaseConnection,
    conversation_id: i32,
    expected_old: Option<&str>,
    external_id: String,
) -> Result<(), DbError> {
    use sea_orm::sea_query::Expr;
    let mut query = conversation::Entity::update_many()
        .col_expr(conversation::Column::ExternalId, Expr::value(external_id))
        .col_expr(conversation::Column::UpdatedAt, Expr::value(Utc::now()))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null());
    query = match expected_old {
        Some(old) => query.filter(conversation::Column::ExternalId.eq(old)),
        None => query.filter(conversation::Column::ExternalId.is_null()),
    };
    query.exec(conn).await?;
    Ok(())
}

/// Re-parent every live conversation of `from_folder_id` (a task worktree
/// folder about to be removed) onto the project folder, remembering where each
/// one ran. History loading is external_id-driven and unaffected; the
/// Gemini/Cline/OpenClaw stale-id fallback matches on `origin_cwd ?? folder.path`,
/// which [`effective_origin_after_move`] preserves.
///
/// A thin wrapper over [`relocate_conversations`] — the same primitive a user's
/// "move to project" uses — so both paths share the `origin_cwd` rule. Bumps
/// `updated_at`, as this always has. `origin_cwd` is the worktree folder's own
/// path. Returns the number of rows moved.
pub async fn reparent_folder_conversations(
    conn: &DatabaseConnection,
    from_folder_id: i32,
    to_folder_id: i32,
    origin_cwd: &str,
) -> Result<u64, DbError> {
    let target_path = folder::Entity::find_by_id(to_folder_id)
        .one(conn)
        .await?
        .map(|f| f.path)
        .unwrap_or_default();
    let outcome = relocate_conversations(
        conn,
        RelocateSelection::Folder {
            from_folder_id,
            from_path: origin_cwd.to_string(),
        },
        to_folder_id,
        &target_path,
        RelocateOptions {
            touch_updated_at: true,
        },
    )
    .await?;
    Ok(match outcome {
        RelocateOutcome::Moved(rows) => rows.len() as u64,
        RelocateOutcome::Skipped(_) => 0,
    })
}

/// The `origin_cwd` a conversation should carry after it moves from a folder at
/// `from_path` to one at `to_path`.
///
/// `origin_cwd` names the directory the agent's session was actually recorded
/// in, which is what the stale-id history fallback has to match. So:
/// - empty → the source folder's path (the conversation ran where it lived);
/// - already set → kept (it moved before; its session still lives at the
///   first place, not at the folder it is leaving);
/// - the destination IS that place → cleared (back home, nothing to remember).
pub fn effective_origin_after_move(
    existing: Option<&str>,
    from_path: &str,
    to_path: &str,
) -> Option<String> {
    let effective = existing.filter(|s| !s.is_empty()).unwrap_or(from_path);
    if effective.is_empty() || crate::parsers::path_eq_for_matching(effective, to_path) {
        None
    } else {
        Some(effective.to_string())
    }
}

/// Which rows [`relocate_conversations`] moves.
#[derive(Debug, Clone)]
pub enum RelocateSelection {
    /// Every live row in a folder, children included (a removed worktree).
    /// `from_path` is the folder's own registered path.
    Folder {
        from_folder_id: i32,
        from_path: String,
    },
    /// A root conversation plus its live delegation subtree that shares the
    /// root's folder (a user's "move to project"). A child that was delegated
    /// into a different folder stays where it is.
    Tree { root_id: i32 },
}

#[derive(Debug, Clone, Copy)]
pub struct RelocateOptions {
    /// Stamp `updated_at` on the moved rows. Worktree re-parenting does (it
    /// always has); a user's move does not — reorganizing is not activity.
    pub touch_updated_at: bool,
}

/// One row [`relocate_conversations`] moved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelocatedRow {
    pub id: i32,
    pub from_folder_id: i32,
    /// The row was a chat conversation and is now a regular one.
    pub was_chat: bool,
}

/// Why a `Tree` relocation moved nothing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelocateSkip {
    /// No such row, or it is soft-deleted.
    NotFound,
    /// A loop or delegation row — only root regular/chat conversations move.
    NotMovable,
    /// Already in the target folder.
    AlreadyThere,
    /// A row changed folder (or was deleted) between the read and the write;
    /// nothing was moved.
    Conflict,
    /// The target is no longer an open project folder (closed, removed, or not
    /// a regular folder) — checked inside the transaction, so a folder removed
    /// after the caller's own check never receives the rows.
    TargetUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RelocateOutcome {
    Moved(Vec<RelocatedRow>),
    Skipped(RelocateSkip),
}

/// Move conversations to `target_folder_id` (at `target_path`), in one
/// transaction. Shared by the worktree re-parent and the user's "move to
/// project", so the two cannot drift on what a move does to a row:
///
/// - `folder_id` → the target;
/// - `origin_cwd` → [`effective_origin_after_move`];
/// - `kind` chat → regular (a chat conversation that lands in a project is an
///   ordinary project conversation from then on — the sidebar groups by the
///   row's own kind, so it would otherwise stay in the Chat section);
/// - `updated_at` only when [`RelocateOptions::touch_updated_at`].
///
/// Each row is written with a compare-and-set on the folder it was read in,
/// so a concurrent move or delete is never overwritten. In `Tree` mode a lost
/// CAS rolls the whole tree back (`Skipped(Conflict)`) — a tree is never split
/// across folders; in `Folder` mode the row that changed is simply left alone.
///
/// The transaction opens with a self-assigning write, the same claim
/// `bind_external_id` uses: it takes SQLite's writer lock up front instead of
/// a read snapshot that could fail to upgrade ("database is locked").
pub async fn relocate_conversations(
    conn: &DatabaseConnection,
    selection: RelocateSelection,
    target_folder_id: i32,
    target_path: &str,
    opts: RelocateOptions,
) -> Result<RelocateOutcome, DbError> {
    use sea_orm::sea_query::Expr;
    use sea_orm::TransactionTrait;

    let txn = conn.begin().await?;

    // Claim the writer lock without changing anything.
    let claim = conversation::Entity::update_many().col_expr(
        conversation::Column::UpdatedAt,
        Expr::col(conversation::Column::UpdatedAt).into(),
    );
    let claim = match &selection {
        RelocateSelection::Folder { from_folder_id, .. } => {
            claim.filter(conversation::Column::FolderId.eq(*from_folder_id))
        }
        RelocateSelection::Tree { root_id } => claim.filter(conversation::Column::Id.eq(*root_id)),
    };
    claim
        .filter(conversation::Column::DeletedAt.is_null())
        .exec(&txn)
        .await?;

    let (rows, from_path, strict) = match &selection {
        RelocateSelection::Folder {
            from_folder_id,
            from_path,
        } => {
            let rows = conversation::Entity::find()
                .filter(conversation::Column::FolderId.eq(*from_folder_id))
                .filter(conversation::Column::DeletedAt.is_null())
                .all(&txn)
                .await?;
            (rows, from_path.clone(), false)
        }
        RelocateSelection::Tree { root_id } => {
            let Some(root) = conversation::Entity::find_by_id(*root_id)
                .filter(conversation::Column::DeletedAt.is_null())
                .one(&txn)
                .await?
            else {
                return Ok(RelocateOutcome::Skipped(RelocateSkip::NotFound));
            };
            if root.parent_id.is_some()
                || !matches!(
                    root.kind,
                    ConversationKind::Regular | ConversationKind::Chat
                )
            {
                return Ok(RelocateOutcome::Skipped(RelocateSkip::NotMovable));
            }
            if root.folder_id == target_folder_id {
                return Ok(RelocateOutcome::Skipped(RelocateSkip::AlreadyThere));
            }
            // Re-validated under the writer lock: a target closed or removed
            // since the caller looked must not end up holding the rows.
            let target_open = folder::Entity::find_by_id(target_folder_id)
                .one(&txn)
                .await?
                .is_some_and(|f| {
                    f.deleted_at.is_none()
                        && f.is_open
                        && f.kind == crate::db::entities::folder::FolderKind::Regular
                });
            if !target_open {
                return Ok(RelocateOutcome::Skipped(RelocateSkip::TargetUnavailable));
            }
            let from_path = folder::Entity::find_by_id(root.folder_id)
                .one(&txn)
                .await?
                .map(|f| f.path)
                .unwrap_or_default();
            let rows = collect_same_folder_subtree(&txn, root).await?;
            (rows, from_path, true)
        }
    };

    let now = Utc::now();
    let mut moved = Vec::with_capacity(rows.len());
    for row in rows {
        let origin =
            effective_origin_after_move(row.origin_cwd.as_deref(), &from_path, target_path);
        let was_chat = row.kind == ConversationKind::Chat;
        let mut update = conversation::Entity::update_many()
            .col_expr(
                conversation::Column::FolderId,
                Expr::value(target_folder_id),
            )
            .col_expr(conversation::Column::OriginCwd, Expr::value(origin));
        if was_chat {
            update = update.col_expr(
                conversation::Column::Kind,
                Expr::value(ConversationKind::Regular),
            );
        }
        if opts.touch_updated_at {
            update = update.col_expr(conversation::Column::UpdatedAt, Expr::value(now));
        }
        let res = update
            .filter(conversation::Column::Id.eq(row.id))
            .filter(conversation::Column::FolderId.eq(row.folder_id))
            .filter(conversation::Column::DeletedAt.is_null())
            .exec(&txn)
            .await?;
        if res.rows_affected == 0 {
            if strict {
                txn.rollback().await?;
                return Ok(RelocateOutcome::Skipped(RelocateSkip::Conflict));
            }
            continue;
        }
        moved.push(RelocatedRow {
            id: row.id,
            from_folder_id: row.folder_id,
            was_chat,
        });
    }
    txn.commit().await?;
    Ok(RelocateOutcome::Moved(moved))
}

/// `root` plus every live descendant (by `parent_id`) that sits in the root's
/// folder. A descendant elsewhere is not followed: it was delegated into
/// another folder on purpose, and so were its own children.
async fn collect_same_folder_subtree<C: sea_orm::ConnectionTrait>(
    conn: &C,
    root: conversation::Model,
) -> Result<Vec<conversation::Model>, DbError> {
    let folder_id = root.folder_id;
    let mut frontier = vec![root.id];
    let mut seen: std::collections::HashSet<i32> = frontier.iter().copied().collect();
    let mut out = vec![root];
    while !frontier.is_empty() {
        let children = conversation::Entity::find()
            .filter(conversation::Column::ParentId.is_in(frontier.clone()))
            .filter(conversation::Column::FolderId.eq(folder_id))
            .filter(conversation::Column::DeletedAt.is_null())
            .all(conn)
            .await?;
        frontier.clear();
        for child in children {
            if seen.insert(child.id) {
                frontier.push(child.id);
                out.push(child);
            }
        }
    }
    Ok(out)
}

/// Every non-empty `origin_cwd` a live conversation remembers. The chat
/// scratch-dir GC keeps these: a chat conversation moved into a project still
/// has its session — and whatever the agent wrote — in its old scratch dir.
pub async fn list_live_origin_cwds(conn: &DatabaseConnection) -> Result<Vec<String>, DbError> {
    let rows: Vec<Option<String>> = conversation::Entity::find()
        .select_only()
        .column(conversation::Column::OriginCwd)
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::OriginCwd.is_not_null())
        .into_tuple()
        .all(conn)
        .await?;
    Ok(rows
        .into_iter()
        .flatten()
        .filter(|p| !p.is_empty())
        .collect())
}

pub async fn soft_delete(conn: &DatabaseConnection, conversation_id: i32) -> Result<(), DbError> {
    let conv = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Conversation not found: {conversation_id}")))?;
    let mut active: conversation::ActiveModel = conv.into();
    active.deleted_at = Set(Some(Utc::now()));
    active.update(conn).await?;
    Ok(())
}

/// Undo [`soft_delete`] for a conversation the user re-selected in the
/// import picker. Returns `true` when this call is the one that brought the row
/// back, `false` when it was already live (or is a delegation child, which is
/// never a sidebar row) — so a caller can count restores without double-
/// counting a concurrent one.
///
/// Deleting a conversation in codeg never touches the agent's own session file
/// and never removes the row: it only stamps `deleted_at`. Everything needed to
/// bring it back is therefore still on both sides, which is what makes restore
/// a single conditional UPDATE rather than a re-insert — the conversation keeps
/// its id, so bound tabs, token-usage rows and delegation children all still
/// point at it.
///
/// Three columns move, and only these:
/// * `deleted_at → NULL` — the restore itself.
/// * `folder_id → folder_id` — the folder the import is landing this session's
///   group in, which `add_folder` has just made live AND open. The row's own
///   `folder_id` is deliberately NOT preserved: it may point at a folder the
///   user has since removed or closed, and restoring into an invisible folder
///   looks exactly like a restore that did not work. This is also the folder
///   header the user checked the row under in the picker. (Live rows are still
///   never moved — see `import_service::refresh_existing`; this applies only to
///   a row being brought back.)
/// * `status → pending_review` — the same status a fresh import lands on, and
///   for the same reason: the sidebar's "show completed" filter defaults OFF,
///   so a conversation restored as `completed` would come back invisible.
///
/// `updated_at` is deliberately left alone: a restore is not activity, and the
/// caller's `refresh_external_activity` pass adopts the transcript's real
/// last-activity time right after, so the row sorts where it belongs.
///
/// The `deleted_at IS NOT NULL` guard is re-evaluated by the database at write
/// time, so a row that was un-deleted between the caller's read and this write
/// is not clobbered back to `pending_review`.
pub async fn restore_soft_deleted(
    conn: &DatabaseConnection,
    conversation_id: i32,
    folder_id: i32,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::DeletedAt,
            Expr::value(None::<chrono::DateTime<Utc>>),
        )
        .col_expr(conversation::Column::FolderId, Expr::value(folder_id))
        .col_expr(
            conversation::Column::Status,
            Expr::value(conversation::ConversationStatus::PendingReview),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_not_null())
        .filter(conversation::Column::ParentId.is_null())
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

pub(crate) fn parse_agent_type(s: &str) -> AgentType {
    match serde_json::from_value(serde_json::Value::String(s.to_string())) {
        Ok(at) => at,
        Err(_) => {
            // DB has a value the enum does not recognise (manual edit or removed variant).
            // Fall back to ClaudeCode so the row stays readable, but log so resume-as-wrong-agent
            // regressions are traceable.
            tracing::warn!(
                "[conversation_service] unknown agent_type {s:?} in DB, falling back to ClaudeCode"
            );
            AgentType::ClaudeCode
        }
    }
}

fn conv_to_summary(r: conversation::Model) -> DbConversationSummary {
    let status = serde_json::to_value(&r.status)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_else(|| format!("{:?}", r.status));
    DbConversationSummary {
        id: r.id,
        folder_id: r.folder_id,
        title: r.title,
        title_locked: r.title_locked,
        agent_type: parse_agent_type(&r.agent_type),
        status,
        kind: r.kind.clone(),
        model: r.model,
        git_branch: r.git_branch,
        external_id: r.external_id,
        message_count: r.message_count as u32,
        // Pure mapper: `child_count` is backfilled by `fill_child_counts` over
        // the returned set, never queried per-row here.
        child_count: 0,
        created_at: r.created_at,
        updated_at: r.updated_at,
        last_viewed_at: r.last_viewed_at,
        pinned_at: r.pinned_at,
        pin_order: r.pin_order,
        archived_at: r.archived_at,
        parent_id: r.parent_id,
        parent_tool_use_id: r.parent_tool_use_id,
        delegation_call_id: r.delegation_call_id,
        origin_cwd: r.origin_cwd,
        // Pure mapper: backfilled by `fill_working_dirs`, which reads the
        // folders' paths for the whole set at once.
        working_dir: None,
        turn_state: r.turn_state,
        critical: r.critical,
        critical_stall: r.critical_stall,
        talk_mode: r.talk_state == Some(conversation::ConversationTalkState::On),
        limit_pause: limit_pause_of(r.limit_resume_at, r.limit_resume_state, r.limit_resume_attempts),
        limit_auto_continue: r.limit_auto_continue,
        limit_reason: r.limit_resume_reason,
        selector_state: recorded_selection(r.selector_state.as_deref()),
        background: None,
        assistant_name: r
            .assistant_snapshot
            .as_deref()
            .and_then(AssistantRunSnapshot::name_from_json),
        assistant_id: r.assistant_id,
        bot_uid: r.bot_uid,
        source: r.source,
        // Backfilled by `fill_summary_extras`, like `child_count`.
        tag_ids: Vec::new(),
        continued_from_id: r.continued_from_id,
    }
}

/// Where an agent session of a conversation runs: `origin_cwd` while that
/// directory still exists, else the folder's path.
///
/// `origin_cwd` names the directory a session really ran in when that is not
/// its folder's path: a task worktree's conversations re-filed under their
/// project, or a session moved to another project without its files (see
/// `crate::session_move`). Every reopen connects with this. A removed worktree
/// falls back to the folder, which is what reopening it did before.
pub fn effective_working_dir(origin_cwd: Option<&str>, folder_path: &str) -> String {
    match origin_cwd {
        Some(cwd) if !cwd.trim().is_empty() && std::path::Path::new(cwd).is_dir() => {
            cwd.to_string()
        }
        _ => folder_path.to_string(),
    }
}

/// [`effective_working_dir`] for one live conversation: the directory its
/// agent session is reopened in. `None` when the row or its folder is gone.
pub async fn working_dir_of(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<String>, DbError> {
    let Some(row) = find_live_row(conn, conversation_id).await? else {
        return Ok(None);
    };
    Ok(folder::Entity::find_by_id(row.folder_id)
        .one(conn)
        .await?
        .map(|folder| effective_working_dir(row.origin_cwd.as_deref(), &folder.path)))
}

/// Backfill each summary's `working_dir` ([`effective_working_dir`]) with ONE
/// query for the folders' paths over the whole set. A summary whose folder is
/// gone keeps `None`. No-op on an empty slice.
async fn fill_working_dirs(
    conn: &DatabaseConnection,
    summaries: &mut [DbConversationSummary],
) -> Result<(), DbError> {
    if summaries.is_empty() {
        return Ok(());
    }
    let mut folder_ids: Vec<i32> = summaries.iter().map(|s| s.folder_id).collect();
    folder_ids.sort_unstable();
    folder_ids.dedup();
    let paths: std::collections::HashMap<i32, String> = folder::Entity::find()
        .select_only()
        .column(folder::Column::Id)
        .column(folder::Column::Path)
        .filter(folder::Column::Id.is_in(folder_ids))
        .into_tuple::<(i32, String)>()
        .all(conn)
        .await?
        .into_iter()
        .collect();
    for s in summaries.iter_mut() {
        s.working_dir = paths
            .get(&s.folder_id)
            .map(|path| effective_working_dir(s.origin_cwd.as_deref(), path));
    }
    Ok(())
}

/// Backfill each summary's `child_count` with its number of direct, non-deleted
/// delegation children using ONE `GROUP BY` aggregate over the whole set (never
/// per-row — no N+1). `child_count > 0` iff `list_children` would return rows
/// (same `parent_id == id AND deleted_at IS NULL` predicate), so the sidebar
/// chevron neither expands to nothing nor hides a real subtree. No-op on an
/// empty slice (avoids an `IN ()`).
async fn fill_child_counts(
    conn: &DatabaseConnection,
    summaries: &mut [DbConversationSummary],
) -> Result<(), DbError> {
    if summaries.is_empty() {
        return Ok(());
    }
    let ids: Vec<i32> = summaries.iter().map(|s| s.id).collect();
    let pairs: Vec<(Option<i32>, i64)> = conversation::Entity::find()
        .select_only()
        .column(conversation::Column::ParentId)
        .column_as(conversation::Column::Id.count(), "cnt")
        .filter(conversation::Column::ParentId.is_in(ids))
        .filter(conversation::Column::DeletedAt.is_null())
        .group_by(conversation::Column::ParentId)
        .into_tuple()
        .all(conn)
        .await?;
    let mut counts: std::collections::HashMap<i32, u32> =
        std::collections::HashMap::with_capacity(pairs.len());
    for (parent_id, cnt) in pairs {
        if let Some(pid) = parent_id {
            counts.insert(pid, cnt.max(0) as u32);
        }
    }
    for s in summaries.iter_mut() {
        s.child_count = counts.get(&s.id).copied().unwrap_or(0);
    }
    Ok(())
}

/// Backfill what a summary carries but its row does not: `child_count`,
/// `working_dir` and `tag_ids`, each with ONE query over the whole set. Every
/// summary that leaves this module for the UI goes through here — the sidebar
/// replaces a row wholesale on each `conversation://changed` upsert, so a path
/// that skipped the tags would wipe them from the sidebar until the next full
/// refresh.
async fn fill_summary_extras(
    conn: &DatabaseConnection,
    summaries: &mut [DbConversationSummary],
) -> Result<(), DbError> {
    fill_child_counts(conn, summaries).await?;
    fill_working_dirs(conn, summaries).await?;
    if summaries.is_empty() {
        return Ok(());
    }
    let ids: Vec<i32> = summaries.iter().map(|s| s.id).collect();
    let mut tags = conversation_tag_service::tag_ids_by_conversation(conn, &ids).await?;
    for s in summaries.iter_mut() {
        s.tag_ids = tags.remove(&s.id).unwrap_or_default();
    }
    Ok(())
}

/// The live (non-deleted) row of `conversation_id`, as stored.
pub async fn find_live_row(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<conversation::Model>, DbError> {
    Ok(conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?)
}

/// The live rows whose `parent_id` is `parent_id` (direct delegation
/// children), oldest first.
pub async fn list_live_child_rows(
    conn: &DatabaseConnection,
    parent_id: i32,
) -> Result<Vec<conversation::Model>, DbError> {
    Ok(conversation::Entity::find()
        .filter(conversation::Column::ParentId.eq(parent_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_asc(conversation::Column::Id)
        .all(conn)
        .await?)
}

/// One row's new place, written by [`move_rows_to_folder`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RowMove {
    pub conversation_id: i32,
    pub folder_id: i32,
    /// The directory the session keeps running in when that is not the new
    /// folder's path (a move without the agent's files); `None` otherwise.
    pub origin_cwd: Option<String>,
    /// `Some` rewrites `git_branch` (re-detected in the new working dir).
    pub git_branch: Option<Option<String>>,
    /// The pending move note's old directory ([`take_move_note_from`]).
    pub moved_from_cwd: Option<String>,
}

/// File rows under new folders, all or none: one transaction. `updated_at` is
/// left alone — a move is not activity. Only live rows are written; returns how
/// many were.
pub async fn move_rows_to_folder(
    conn: &DatabaseConnection,
    moves: &[RowMove],
) -> Result<u64, DbError> {
    use sea_orm::sea_query::Expr;
    use sea_orm::TransactionTrait;
    let txn = conn.begin().await?;
    let mut written = 0;
    for row in moves {
        let mut update = conversation::Entity::update_many()
            .col_expr(conversation::Column::FolderId, Expr::value(row.folder_id))
            .col_expr(
                conversation::Column::OriginCwd,
                Expr::value(row.origin_cwd.clone()),
            )
            .col_expr(
                conversation::Column::MovedFromCwd,
                Expr::value(row.moved_from_cwd.clone()),
            );
        if let Some(branch) = &row.git_branch {
            update = update.col_expr(conversation::Column::GitBranch, Expr::value(branch.clone()));
        }
        written += update
            .filter(conversation::Column::Id.eq(row.conversation_id))
            .filter(conversation::Column::DeletedAt.is_null())
            .exec(&txn)
            .await?
            .rows_affected;
    }
    txn.commit().await?;
    Ok(written)
}

/// The directory a moved session ran in before its move, while the agent has
/// not been told yet (`None`: nothing pending, or no such live row).
pub async fn take_move_note_from(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<String>, DbError> {
    Ok(find_live_row(conn, conversation_id)
        .await?
        .and_then(|row| row.moved_from_cwd)
        .filter(|from| !from.trim().is_empty()))
}

/// Clear the pending move note once it reached the agent — only while it
/// still names `from`, so a second move made meanwhile keeps its own note.
/// Returns whether the row was written.
pub async fn clear_move_note(
    conn: &DatabaseConnection,
    conversation_id: i32,
    from: &str,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::MovedFromCwd,
            Expr::value(sea_orm::Value::String(None)),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::MovedFromCwd.eq(from))
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// The stored selection of a LIVE conversation row. `None` when the row is
/// missing, deleted, has no stored selection (legacy NULL) or holds
/// unparsable JSON.
pub async fn get_selector_state<C: sea_orm::ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<Option<ConversationSelection>, DbError> {
    let row = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?;
    Ok(row.and_then(|r| ConversationSelection::parse(r.selector_state.as_deref())))
}

/// What a row holds after `selection` is written over `stored`: the mode and
/// each config value `selection` names replace the stored ones, the composer's
/// pending pick is taken as it is (`None` clears it), and config values it does
/// not name are kept — an option the agent stops offering for a while (a model
/// without an effort selector) keeps its last value for when it comes back, and
/// a connect replays only the values the agent offers.
fn merged_selection(
    stored: Option<ConversationSelection>,
    selection: &ConversationSelection,
) -> ConversationSelection {
    let Some(mut merged) = stored else {
        return selection.clone();
    };
    if selection.mode_id.is_some() {
        merged.mode_id = selection.mode_id.clone();
    }
    merged.composer_mode_id = selection.composer_mode_id.clone();
    merged.config_values.extend(
        selection
            .config_values
            .iter()
            .map(|(k, v)| (k.clone(), v.clone())),
    );
    merged
}

/// A row's stored selection as a conversation summary carries it: `None` when
/// nothing is recorded, the document is unreadable, or it names nothing.
pub fn recorded_selection(raw: Option<&str>) -> Option<ConversationSelection> {
    ConversationSelection::parse(raw).filter(|s| {
        s.mode_id.is_some() || s.composer_mode_id.is_some() || !s.config_values.is_empty()
    })
}

/// Write a live row's selection, merged over what it holds (see
/// [`merged_selection`]). Unchanged values are a no-op, and the write never
/// bumps `updated_at` — the selection is not activity and must not reorder
/// the sidebar. Returns whether a row changed.
///
/// A read, then a write: the one writer (`acp::selection::SelectionPersister`)
/// serializes every call under its mutex.
pub async fn set_selector_state<C: sea_orm::ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
    selection: &ConversationSelection,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::{Condition, Expr};
    let Some(row) = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
    else {
        return Ok(false);
    };
    let stored = ConversationSelection::parse(row.selector_state.as_deref());
    let json = merged_selection(stored, selection).to_json();
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::SelectorState, Expr::value(json.clone()))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(
            Condition::any()
                .add(conversation::Column::SelectorState.is_null())
                .add(conversation::Column::SelectorState.ne(json)),
        )
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

/// Write a selection only where none is stored yet (`selector_state IS
/// NULL`) — freezes a legacy row so its next reopen never takes the
/// new-conversation default. Returns whether a row changed.
pub async fn set_selector_state_if_absent<C: sea_orm::ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
    selection: &ConversationSelection,
) -> Result<bool, DbError> {
    use sea_orm::sea_query::Expr;
    let res = conversation::Entity::update_many()
        .col_expr(
            conversation::Column::SelectorState,
            Expr::value(selection.to_json()),
        )
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::SelectorState.is_null())
        .exec(conn)
        .await?;
    Ok(res.rows_affected > 0)
}

pub async fn get_by_id(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<DbConversationSummary, DbError> {
    let conv = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Conversation not found: {conversation_id}")))?;

    let mut summary = conv_to_summary(conv);
    fill_summary_extras(conn, std::slice::from_mut(&mut summary)).await?;
    Ok(summary)
}

/// Resolve a `codeg://session/<ref>` path to a live (non-deleted) conversation.
///
/// `session_ref` is either Codeg's numeric primary key (what MCP and the
/// `codeg://session/<id>` markdown mentions use) or the agent's own session
/// id stored as `external_id` (a Grok UUID, a Codex thread id, …). Several
/// rows can share an `external_id` across agents; the most recently updated
/// live row wins. Missing rows return `Ok(None)` — a stale deep link is not
/// an error.
///
/// A numeric ref is tried as a primary key *first* and as an `external_id`
/// only if no live row carries that id: nothing stops an agent from handing
/// out all-digit session ids, and silently resolving one to an unrelated
/// conversation that happens to own that PK is worse than a second query.
pub async fn find_live_by_session_ref(
    conn: &DatabaseConnection,
    session_ref: &str,
) -> Result<Option<DbConversationSummary>, DbError> {
    let session_ref = session_ref.trim();
    if session_ref.is_empty() {
        return Ok(None);
    }
    let by_pk = match session_ref.parse::<i32>() {
        Ok(id) if id > 0 => {
            conversation::Entity::find_by_id(id)
                .filter(conversation::Column::DeletedAt.is_null())
                .one(conn)
                .await?
        }
        _ => None,
    };
    let conv = match by_pk {
        Some(conv) => Some(conv),
        None => {
            conversation::Entity::find()
                .filter(conversation::Column::ExternalId.eq(session_ref))
                .filter(conversation::Column::DeletedAt.is_null())
                .order_by_desc(conversation::Column::UpdatedAt)
                .one(conn)
                .await?
        }
    };
    match conv {
        Some(conv) => {
            let mut summary = conv_to_summary(conv);
            fill_summary_extras(conn, std::slice::from_mut(&mut summary)).await?;
            Ok(Some(summary))
        }
        None => Ok(None),
    }
}

/// Look up a child conversation by its `delegation_call_id` (the broker's
/// `task_id`). Returns `Ok(None)` when no row matches — used by the broker's
/// `ChildStatusLookup` DB fallback to recover a delegation task's terminal
/// status after its in-memory result was evicted from the completed-cache.
/// Unlike [`get_by_id`] this never errors hard on "not found": a missing row
/// is a legitimate "unknown task" answer.
pub async fn get_by_delegation_call_id(
    conn: &DatabaseConnection,
    delegation_call_id: &str,
) -> Result<Option<DbConversationSummary>, DbError> {
    let conv = conversation::Entity::find()
        .filter(conversation::Column::DelegationCallId.eq(delegation_call_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?;
    Ok(conv.map(conv_to_summary))
}

/// The snapshot an assistant delegation child's row was written with — one
/// of the owner's assistants (`bot_uid`), or a collaboration settings'
/// assistant from before them (`assistant_id`). `None` for any row that is
/// not an assistant child (or no row); `Some(None)` for an assistant child
/// whose snapshot is missing or no longer parses — the caller must not
/// mistake that for "no options".
pub async fn get_assistant_run(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<Option<AssistantRunSnapshot>>, DbError> {
    let Some(row) = conversation::Entity::find_by_id(conversation_id)
        .one(conn)
        .await?
    else {
        return Ok(None);
    };
    if row.assistant_id.is_none() && row.bot_uid.is_none() {
        return Ok(None);
    }
    let snapshot = row.assistant_snapshot.as_deref().and_then(|raw| {
        serde_json::from_str::<AssistantRunSnapshot>(raw)
            .map_err(|e| {
                tracing::warn!(
                    "[conversation_service] conversation {conversation_id}: unreadable \
                     assistant snapshot: {e}"
                );
            })
            .ok()
    });
    Ok(Some(snapshot))
}

pub async fn list_by_folder(
    conn: &DatabaseConnection,
    folder_id: i32,
    agent_type: Option<AgentType>,
    search: Option<String>,
    sort_by: Option<String>,
    status: Option<String>,
) -> Result<Vec<DbConversationSummary>, DbError> {
    let mut query = conversation::Entity::find()
        .filter(conversation::Column::FolderId.eq(folder_id))
        .filter(conversation::Column::DeletedAt.is_null());

    // Filter by agent_type
    if let Some(ref at) = agent_type {
        let at_str = serde_json::to_value(at)
            .ok()
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_default();
        query = query.filter(conversation::Column::AgentType.eq(at_str));
    }

    // Search by title
    if let Some(ref s) = search {
        if !s.is_empty() {
            query = query.filter(conversation::Column::Title.contains(s));
        }
    }

    // Filter by status
    if let Some(ref st) = status {
        if let Ok(status_enum) = serde_json::from_value::<conversation::ConversationStatus>(
            serde_json::Value::String(st.clone()),
        ) {
            query = query.filter(conversation::Column::Status.eq(status_enum));
        }
    }

    // Sort
    query = match sort_by.as_deref() {
        Some("oldest") => query.order_by_asc(conversation::Column::CreatedAt),
        _ => query.order_by_desc(conversation::Column::CreatedAt),
    };

    let rows = query.all(conn).await?;

    let mut summaries: Vec<DbConversationSummary> = rows.into_iter().map(conv_to_summary).collect();
    fill_summary_extras(conn, &mut summaries).await?;

    Ok(summaries)
}

/// List conversations across folders. When `folder_ids` is `None`, queries all
/// When `folder_ids` is provided, results are scoped to that set. Otherwise
/// returns conversations across every non-deleted folder (open or not).
///
/// `include_children` controls visibility of delegation sub-sessions. When
/// `false` (the default for the top-level list), rows whose `parent_id` is
/// non-null are filtered out — they belong to their parent's tool-call view,
/// not the workspace conversation list. Rows with `kind = 'loop'` are always
/// excluded — they belong to the loops workbench.
pub async fn list_all(
    conn: &DatabaseConnection,
    folder_ids: Option<Vec<i32>>,
    agent_type: Option<AgentType>,
    search: Option<String>,
    sort_by: Option<String>,
    status: Option<String>,
    include_children: bool,
) -> Result<Vec<DbConversationSummary>, DbError> {
    let mut query = conversation::Entity::find().filter(conversation::Column::DeletedAt.is_null());

    // Loop-engineering runs never surface in the workspace conversation list —
    // their entry point is the loops workbench — and neither do the personal
    // agent's own session segments, which live on its page.
    query = query.filter(conversation::Column::Kind.ne(ConversationKind::Loop));
    query = query.filter(conversation::Column::Kind.ne(ConversationKind::Personal));

    if !include_children {
        query = query.filter(conversation::Column::ParentId.is_null());
    }

    match folder_ids {
        Some(ids) if !ids.is_empty() => {
            query = query.filter(conversation::Column::FolderId.is_in(ids));
        }
        _ => {
            // Exclude conversations whose folder was soft-deleted.
            let active_folder_ids: Vec<i32> = folder::Entity::find()
                .filter(folder::Column::DeletedAt.is_null())
                .all(conn)
                .await?
                .into_iter()
                .map(|m| m.id)
                .collect();
            if active_folder_ids.is_empty() {
                return Ok(Vec::new());
            }
            query = query.filter(conversation::Column::FolderId.is_in(active_folder_ids));
        }
    }

    if let Some(ref at) = agent_type {
        let at_str = serde_json::to_value(at)
            .ok()
            .and_then(|v| v.as_str().map(String::from))
            .unwrap_or_default();
        query = query.filter(conversation::Column::AgentType.eq(at_str));
    }

    if let Some(ref s) = search {
        if !s.is_empty() {
            query = query.filter(conversation::Column::Title.contains(s));
        }
    }

    if let Some(ref st) = status {
        if let Ok(status_enum) = serde_json::from_value::<conversation::ConversationStatus>(
            serde_json::Value::String(st.clone()),
        ) {
            query = query.filter(conversation::Column::Status.eq(status_enum));
        }
    }

    query = match sort_by.as_deref() {
        Some("oldest") => query.order_by_asc(conversation::Column::UpdatedAt),
        _ => query.order_by_desc(conversation::Column::UpdatedAt),
    };

    let rows = query.all(conn).await?;
    let mut summaries: Vec<DbConversationSummary> = rows.into_iter().map(conv_to_summary).collect();
    fill_summary_extras(conn, &mut summaries).await?;
    Ok(summaries)
}

/// List the children of a single parent conversation — delegation sub-sessions
/// and ask conversations alike — newest first (`created_at` DESC), matching
/// the sidebar's newest-on-top ordering so a freshly-spawned sub-agent (or a
/// new ask) surfaces right under its parent. The only other
/// consumer (`inject_delegation_meta`) keys these by `parent_tool_use_id` and
/// is order-agnostic. Returns rows where `parent_id == parent_conversation_id`.
/// Soft-deleted children are filtered out so a removed sub-session stays hidden
/// in the parent's tool-call view too.
pub async fn list_children(
    conn: &DatabaseConnection,
    parent_conversation_id: i32,
) -> Result<Vec<DbConversationSummary>, DbError> {
    let rows = conversation::Entity::find()
        .filter(conversation::Column::ParentId.eq(parent_conversation_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_desc(conversation::Column::CreatedAt)
        // Explicit id tie-break so same-timestamp siblings are deterministic and
        // match the frontend re-sort (which tie-breaks id DESC): the raw fetch
        // snapshot and a live-inserted child then land in the same order.
        .order_by_desc(conversation::Column::Id)
        .all(conn)
        .await?;
    let mut summaries: Vec<DbConversationSummary> = rows.into_iter().map(conv_to_summary).collect();
    fill_summary_extras(conn, &mut summaries).await?;
    Ok(summaries)
}

/// The ask conversations of `parent_conversation_id` — its children of kind
/// `ask` — newest first (`created_at` DESC, id DESC as the tie-break).
/// Soft-deleted rows are left out.
pub async fn list_ask_children(
    conn: &DatabaseConnection,
    parent_conversation_id: i32,
) -> Result<Vec<DbConversationSummary>, DbError> {
    list_children_of_kind(conn, parent_conversation_id, ConversationKind::Ask).await
}

/// The check conversations of `parent_conversation_id` — its children of kind
/// `check` — in the order [`list_ask_children`] lists asks.
pub async fn list_check_children(
    conn: &DatabaseConnection,
    parent_conversation_id: i32,
) -> Result<Vec<DbConversationSummary>, DbError> {
    list_children_of_kind(conn, parent_conversation_id, ConversationKind::Check).await
}

async fn list_children_of_kind(
    conn: &DatabaseConnection,
    parent_conversation_id: i32,
    kind: ConversationKind,
) -> Result<Vec<DbConversationSummary>, DbError> {
    let rows = conversation::Entity::find()
        .filter(conversation::Column::ParentId.eq(parent_conversation_id))
        .filter(conversation::Column::Kind.eq(kind))
        .filter(conversation::Column::DeletedAt.is_null())
        .order_by_desc(conversation::Column::CreatedAt)
        .order_by_desc(conversation::Column::Id)
        .all(conn)
        .await?;
    let mut summaries: Vec<DbConversationSummary> = rows.into_iter().map(conv_to_summary).collect();
    fill_summary_extras(conn, &mut summaries).await?;
    Ok(summaries)
}

/// Turn a live ask or check conversation into an ordinary one: drop its
/// `parent_id` and give it the kind of the folder it runs in (`chat` in a
/// hidden chat folder, `regular` anywhere else), so it becomes a root row of
/// the sidebar. Never bumps `updated_at` — unlinking is not activity. `None`
/// for a row that is missing, deleted, or neither an ask nor a check.
pub async fn detach_ask(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<DetachedAsk>, DbError> {
    use sea_orm::sea_query::Expr;
    let Some(row) = conversation::Entity::find_by_id(conversation_id)
        .filter(conversation::Column::Kind.is_in([ConversationKind::Ask, ConversationKind::Check]))
        .filter(conversation::Column::DeletedAt.is_null())
        .one(conn)
        .await?
    else {
        return Ok(None);
    };
    let in_chat_folder = folder::Entity::find_by_id(row.folder_id)
        .one(conn)
        .await?
        .is_some_and(|f| f.kind == crate::db::entities::folder::FolderKind::Chat);
    let kind = if in_chat_folder {
        ConversationKind::Chat
    } else {
        ConversationKind::Regular
    };
    // Conditional on the row still being the same live ask (or check) in the
    // same folder: a concurrent unlink, delete or move leaves it alone.
    let res = conversation::Entity::update_many()
        .col_expr(conversation::Column::ParentId, Expr::value(None::<i32>))
        .col_expr(conversation::Column::Kind, Expr::value(kind))
        .filter(conversation::Column::Id.eq(conversation_id))
        .filter(conversation::Column::Kind.eq(row.kind.clone()))
        .filter(conversation::Column::FolderId.eq(row.folder_id))
        .filter(conversation::Column::DeletedAt.is_null())
        .exec(conn)
        .await?;
    Ok((res.rows_affected > 0).then_some(DetachedAsk {
        former_parent_id: row.parent_id,
    }))
}

/// What [`detach_ask`] changed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DetachedAsk {
    /// The conversation the ask was linked to — its `child_count` just
    /// dropped.
    pub former_parent_id: Option<i32>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::delegation::spawner::DelegationLink;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};

    #[tokio::test]
    async fn live_title_for_session_reads_the_bound_live_row() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/session-title").await;
        let row = create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("Release prep".into()),
            None,
        )
        .await
        .unwrap();
        bind_external_id(&db.conn, row.id, "sess-1", &[]).await.unwrap();

        let title = |agent_type| {
            let conn = db.conn.clone();
            async move {
                find_live_title_for_session(&conn, "sess-1", agent_type)
                    .await
                    .unwrap()
            }
        };
        assert_eq!(title(AgentType::ClaudeCode).await.as_deref(), Some("Release prep"));
        // Another agent's session with the same id is a different session.
        assert_eq!(title(AgentType::Codex).await, None);
        // A deleted row names nothing.
        soft_delete(&db.conn, row.id).await.unwrap();
        assert_eq!(title(AgentType::ClaudeCode).await, None);
    }

    #[tokio::test]
    async fn a_check_is_created_under_the_conversation_it_checks_until_converted() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-check-list").await;
        let main = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("main");
        let ask = create_ask(&db.conn, main.id, folder, AgentType::Codex, None, None)
            .await
            .expect("ask");
        let check = create_check(&db.conn, main.id, folder, AgentType::Codex, None, None)
            .await
            .expect("check");
        assert_eq!(check.kind, ConversationKind::Check);
        assert_eq!(check.parent_id, Some(main.id));
        assert_eq!(
            (check.parent_tool_use_id, check.delegation_call_id),
            (None, None),
            "not a delegation"
        );

        // Nested, apart from the asks.
        let roots = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list");
        assert_eq!(
            roots.iter().map(|s| s.id).collect::<Vec<_>>(),
            vec![main.id]
        );
        assert_eq!(roots[0].child_count, 2);
        let checks = list_check_children(&db.conn, main.id)
            .await
            .expect("checks");
        assert_eq!(
            checks.iter().map(|s| s.id).collect::<Vec<_>>(),
            vec![check.id]
        );
        let asks = list_ask_children(&db.conn, main.id).await.expect("asks");
        assert_eq!(asks.iter().map(|s| s.id).collect::<Vec<_>>(), vec![ask.id]);

        // Converted, it is an ordinary root conversation.
        assert_eq!(
            detach_ask(&db.conn, check.id).await.expect("detach"),
            Some(DetachedAsk {
                former_parent_id: Some(main.id)
            })
        );
        let row = get_by_id(&db.conn, check.id).await.expect("row");
        assert_eq!((row.kind, row.parent_id), (ConversationKind::Regular, None));
        assert!(list_check_children(&db.conn, main.id)
            .await
            .expect("checks")
            .is_empty());
    }

    #[tokio::test]
    async fn a_check_of_a_deleted_conversation_is_hidden_with_it() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-check-gone").await;
        let main = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("main");
        soft_delete(&db.conn, main.id).await.expect("delete");
        let check = create_check(&db.conn, main.id, folder, AgentType::Codex, None, None)
            .await
            .expect("check");
        assert_eq!(
            (check.kind, check.parent_id),
            (ConversationKind::Check, Some(main.id))
        );
        let roots = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list");
        assert!(roots.iter().all(|s| s.id != check.id), "not a root row");
    }

    #[tokio::test]
    async fn an_ask_is_a_child_of_its_main_conversation_until_converted() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-ask-list").await;
        let main = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("main");
        let ask = create_ask(&db.conn, main.id, folder, AgentType::Codex, None, None)
            .await
            .expect("ask");
        assert_eq!(ask.kind, ConversationKind::Ask);
        assert_eq!(ask.parent_id, Some(main.id));
        assert_eq!(ask.folder_id, folder);
        assert_eq!(
            (ask.parent_tool_use_id, ask.delegation_call_id),
            (None, None),
            "not a delegation"
        );

        // Not a root of the workspace list; nested under its main conversation,
        // which counts it toward its chevron.
        let roots = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list");
        assert_eq!(
            roots.iter().map(|s| s.id).collect::<Vec<_>>(),
            vec![main.id]
        );
        assert_eq!(roots[0].child_count, 1);
        let children = list_children(&db.conn, main.id).await.expect("children");
        assert_eq!(
            children.iter().map(|s| s.id).collect::<Vec<_>>(),
            vec![ask.id]
        );
        let asks = list_ask_children(&db.conn, main.id).await.expect("asks");
        assert_eq!(asks.iter().map(|s| s.id).collect::<Vec<_>>(), vec![ask.id]);

        // Converted, it is an ordinary root conversation.
        let detached = detach_ask(&db.conn, ask.id).await.expect("detach");
        assert_eq!(
            detached,
            Some(DetachedAsk {
                former_parent_id: Some(main.id)
            })
        );
        assert_eq!(
            detach_ask(&db.conn, ask.id).await.expect("detach twice"),
            None
        );
        let row = get_by_id(&db.conn, ask.id).await.expect("row");
        assert_eq!((row.kind, row.parent_id), (ConversationKind::Regular, None));
        let mut ids: Vec<i32> = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list")
            .into_iter()
            .map(|s| s.id)
            .collect();
        ids.sort();
        assert_eq!(ids, vec![main.id, ask.id]);
        assert!(list_ask_children(&db.conn, main.id)
            .await
            .expect("asks")
            .is_empty());
    }

    #[tokio::test]
    async fn only_ask_conversations_convert_and_asks_list_only_asks() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-ask-only-asks").await;
        let (parent, child) = seed_parent_with_child(&db.conn, folder).await;
        let ask = create_ask(&db.conn, parent, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("ask");
        let asks = list_ask_children(&db.conn, parent).await.expect("asks");
        assert_eq!(asks.iter().map(|s| s.id).collect::<Vec<_>>(), vec![ask.id]);
        assert_eq!(detach_ask(&db.conn, child).await.expect("delegate"), None);
        assert_eq!(detach_ask(&db.conn, parent).await.expect("root"), None);
        let child_row = get_by_id(&db.conn, child).await.expect("child");
        assert_eq!(child_row.kind, ConversationKind::Delegate);
        assert_eq!(child_row.parent_id, Some(parent));
    }

    #[tokio::test]
    async fn asking_from_an_ask_links_to_the_main_conversation() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-ask-nested").await;
        let main = create_chat(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("main");
        let first = create_ask(&db.conn, main.id, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("first");
        let second = create_ask(
            &db.conn,
            first.id,
            folder,
            AgentType::ClaudeCode,
            None,
            None,
        )
        .await
        .expect("second");
        assert_eq!(second.parent_id, Some(main.id));
        let ids: Vec<i32> = list_ask_children(&db.conn, main.id)
            .await
            .expect("asks")
            .into_iter()
            .map(|s| s.id)
            .collect();
        assert_eq!(ids, vec![second.id, first.id], "newest first");
        assert!(list_ask_children(&db.conn, first.id)
            .await
            .expect("asks")
            .is_empty());
    }

    #[tokio::test]
    async fn an_ask_is_filed_in_the_folder_it_runs_in_and_unlinks_to_its_routing() {
        let db = fresh_in_memory_db().await;
        let project = seed_folder(&db, "/tmp/codeg-ask-route-project").await;
        let chat = seed_folder(&db, "/tmp/codeg-ask-route-chat").await;
        folder::Entity::update_many()
            .col_expr(
                folder::Column::Kind,
                sea_orm::sea_query::Expr::value(crate::db::entities::folder::FolderKind::Chat),
            )
            .filter(folder::Column::Id.eq(chat))
            .exec(&db.conn)
            .await
            .expect("make chat folder");
        let main = create_chat(&db.conn, chat, AgentType::ClaudeCode, None, None)
            .await
            .expect("main");
        let in_chat = create_ask(&db.conn, main.id, chat, AgentType::ClaudeCode, None, None)
            .await
            .expect("ask in chat folder");
        assert_eq!(in_chat.kind, ConversationKind::Ask);
        assert_eq!(in_chat.folder_id, chat);
        // The main conversation moved to a project while the ask's agent was
        // starting in the chat folder: the row is filed where that agent runs,
        // not where the main conversation is now.
        let moved = create_ask(
            &db.conn,
            main.id,
            project,
            AgentType::ClaudeCode,
            None,
            None,
        )
        .await
        .expect("ask in project");
        assert_eq!(moved.kind, ConversationKind::Ask);
        assert_eq!(moved.folder_id, project);

        // Converted, each takes the sidebar routing of its own folder.
        let detached = detach_ask(&db.conn, in_chat.id).await.expect("detach");
        assert_eq!(
            detached,
            Some(DetachedAsk {
                former_parent_id: Some(main.id)
            })
        );
        detach_ask(&db.conn, moved.id).await.expect("detach");
        let find = |id| conversation::Entity::find_by_id(id).one(&db.conn);
        let in_chat = find(in_chat.id).await.expect("query").expect("row");
        assert_eq!(
            (in_chat.kind, in_chat.parent_id),
            (ConversationKind::Chat, None)
        );
        let moved = find(moved.id).await.expect("query").expect("row");
        assert_eq!(
            (moved.kind, moved.parent_id),
            (ConversationKind::Regular, None)
        );
    }

    #[tokio::test]
    async fn a_chat_folder_retired_under_a_starting_ask_comes_back() {
        use crate::db::service::folder_service;
        let db = fresh_in_memory_db().await;
        let chat = seed_folder(&db, "/tmp/codeg-ask-retired-chat").await;
        folder::Entity::update_many()
            .col_expr(
                folder::Column::Kind,
                sea_orm::sea_query::Expr::value(crate::db::entities::folder::FolderKind::Chat),
            )
            .filter(folder::Column::Id.eq(chat))
            .exec(&db.conn)
            .await
            .expect("make chat folder");
        let main = create_chat(&db.conn, chat, AgentType::ClaudeCode, None, None)
            .await
            .expect("main");
        // In use: the retirement is refused in the same statement.
        assert!(!folder_service::retire_folder_if_unused(&db.conn, chat)
            .await
            .expect("retire in use"));
        // The main conversation leaves (moved away); the folder retires.
        soft_delete(&db.conn, main.id).await.expect("leave");
        assert!(folder_service::retire_folder_if_unused(&db.conn, chat)
            .await
            .expect("retire unused"));

        // The ask whose agent was already running in that folder still lands.
        let other = create(&db.conn, chat, AgentType::ClaudeCode, None, None)
            .await
            .expect("another root");
        let ask = create_ask(&db.conn, other.id, chat, AgentType::ClaudeCode, None, None)
            .await
            .expect("ask in the retired chat folder");
        assert_eq!(ask.kind, ConversationKind::Ask);
        let row = folder::Entity::find_by_id(chat)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("folder");
        assert_eq!(row.deleted_at, None, "the folder is live again");
        assert!(!folder_service::retire_folder_if_unused(&db.conn, chat)
            .await
            .expect("retire with the ask in it"));
    }

    #[tokio::test]
    async fn an_ask_is_refused_in_a_removed_project_folder() {
        use crate::db::service::folder_service;
        let db = fresh_in_memory_db().await;
        let project = seed_folder(&db, "/tmp/codeg-ask-removed-project").await;
        let home = seed_folder(&db, "/tmp/codeg-ask-removed-project-home").await;
        let main = create(&db.conn, home, AgentType::ClaudeCode, None, None)
            .await
            .expect("main");
        folder_service::soft_delete_folder(&db.conn, project)
            .await
            .expect("remove project");
        assert!(create_ask(
            &db.conn,
            main.id,
            project,
            AgentType::ClaudeCode,
            None,
            None
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn asks_are_left_as_they_are_when_their_main_conversation_is_deleted() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-ask-root-gone").await;
        let main = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("main");
        let first = create_ask(&db.conn, main.id, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("first");
        soft_delete(&db.conn, main.id).await.expect("delete main");
        let row = get_by_id(&db.conn, first.id).await.expect("ask");
        assert_eq!(
            (row.kind, row.parent_id),
            (ConversationKind::Ask, Some(main.id))
        );
        // Asked from that ask now, the new one hangs off the ask itself — the
        // only place left to show it under.
        let late = create_ask(
            &db.conn,
            first.id,
            folder,
            AgentType::ClaudeCode,
            None,
            None,
        )
        .await
        .expect("late ask");
        assert_eq!(late.parent_id, Some(first.id));
    }

    /// Build a parent + a delegation child for filter assertions.
    async fn seed_parent_with_child(conn: &DatabaseConnection, folder_id: i32) -> (i32, i32) {
        let parent = create(
            conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("P".into()),
            None,
        )
        .await
        .expect("parent");
        let link = DelegationLink {
            parent_conversation_id: parent.id,
            parent_tool_use_id: "tu-1".into(),
            delegation_call_id: "call-1".into(),
            assistant: None,
        };
        let child = create_with_delegation(
            conn,
            folder_id,
            AgentType::Codex,
            Some("C".into()),
            None,
            Some(link),
        )
        .await
        .expect("child");
        (parent.id, child.id)
    }

    #[tokio::test]
    async fn list_all_excludes_children_by_default() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-list-children-default").await;
        let (parent, _child) = seed_parent_with_child(&db.conn, folder).await;

        let rows = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list");
        let ids: Vec<i32> = rows.iter().map(|r| r.id).collect();
        assert!(ids.contains(&parent), "parent must remain visible: {ids:?}");
        assert_eq!(
            rows.len(),
            1,
            "expected only the parent, got {} rows: {ids:?}",
            rows.len()
        );
    }

    #[tokio::test]
    async fn list_all_includes_children_when_requested() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-list-children-on").await;
        let (parent, child) = seed_parent_with_child(&db.conn, folder).await;

        let rows = list_all(&db.conn, None, None, None, None, None, true)
            .await
            .expect("list");
        let ids: Vec<i32> = rows.iter().map(|r| r.id).collect();
        assert!(
            ids.contains(&parent) && ids.contains(&child),
            "both parent + child must appear when include_children=true, got: {ids:?}",
        );
    }

    #[tokio::test]
    async fn list_children_returns_only_matching_parent() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-list-children-only").await;
        let (parent_a, child_a) = seed_parent_with_child(&db.conn, folder).await;
        let (_parent_b, _child_b) = seed_parent_with_child(&db.conn, folder).await;

        let rows = list_children(&db.conn, parent_a).await.expect("list");
        assert_eq!(
            rows.len(),
            1,
            "expected 1 child of parent_a, got {}",
            rows.len()
        );
        assert_eq!(rows[0].id, child_a);
        assert_eq!(rows[0].parent_id, Some(parent_a));
    }

    #[tokio::test]
    async fn list_children_orders_newest_first() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-list-children-order").await;
        let parent = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("P".into()),
            None,
        )
        .await
        .expect("parent");
        // Two children created oldest → newest under the same parent.
        let first = create_with_delegation(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("first".into()),
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "tu-1".into(),
                delegation_call_id: "call-1".into(),
                assistant: None,
            }),
        )
        .await
        .expect("first child");
        let second = create_with_delegation(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("second".into()),
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "tu-2".into(),
                delegation_call_id: "call-2".into(),
                assistant: None,
            }),
        )
        .await
        .expect("second child");

        // The sidebar shows sub-sessions newest-first so a freshly-spawned
        // sub-agent surfaces right under its parent.
        let rows = list_children(&db.conn, parent.id).await.expect("list");
        let ids: Vec<i32> = rows.iter().map(|r| r.id).collect();
        assert_eq!(
            ids,
            vec![second.id, first.id],
            "newest child must come first"
        );
    }

    #[tokio::test]
    async fn child_count_reflects_direct_children() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-child-count-direct").await;
        let (parent, child) = seed_parent_with_child(&db.conn, folder).await;

        // The root listing carries the parent's direct-child count so the
        // sidebar knows to show a chevron; the leaf child carries 0.
        let roots = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list");
        let parent_row = roots.iter().find(|r| r.id == parent).expect("parent row");
        assert_eq!(parent_row.child_count, 1, "parent has one delegation child");

        let children = list_children(&db.conn, parent).await.expect("children");
        assert_eq!(children.len(), 1);
        assert_eq!(children[0].id, child);
        assert_eq!(children[0].child_count, 0, "leaf child has no children");
    }

    #[tokio::test]
    async fn child_count_counts_grandchildren_for_nested_chevron() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-child-count-nested").await;
        let (parent, child) = seed_parent_with_child(&db.conn, folder).await;

        // Delegate a grandchild from the child so the child itself becomes
        // expandable one level down.
        let link = DelegationLink {
            parent_conversation_id: child,
            parent_tool_use_id: "tu-2".into(),
            delegation_call_id: "call-2".into(),
            assistant: None,
        };
        create_with_delegation(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("G".into()),
            None,
            Some(link),
        )
        .await
        .expect("grandchild");

        // list_children(parent) must report the child's OWN child_count (1) so
        // the recursive chevron appears on the nested row.
        let children = list_children(&db.conn, parent).await.expect("children");
        let child_row = children.iter().find(|r| r.id == child).expect("child row");
        assert_eq!(child_row.child_count, 1, "child has one grandchild");
    }

    #[tokio::test]
    async fn child_count_excludes_soft_deleted_children() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-child-count-deleted").await;
        let (parent, child) = seed_parent_with_child(&db.conn, folder).await;

        soft_delete(&db.conn, child)
            .await
            .expect("soft delete child");

        // A removed sub-session must not keep the parent's chevron alive: the
        // aggregate filters deleted_at IS NULL, matching list_children.
        let roots = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list");
        let parent_row = roots.iter().find(|r| r.id == parent).expect("parent row");
        assert_eq!(
            parent_row.child_count, 0,
            "soft-deleted child must not be counted"
        );
    }

    #[tokio::test]
    async fn seed_model_fills_an_empty_column_once_without_bumping_updated_at() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-seed-model").await;
        let conv = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("c".into()),
            None,
        )
        .await
        .expect("create");

        // The gap this closes: a row created in-app carries no model at all,
        // which is why the sidebar could only ever show one for imported
        // sessions.
        let before = get_by_id(&db.conn, conv.id).await.expect("get before");
        assert!(before.model.is_none(), "a new row names no model");
        let updated_at_before = before.updated_at;

        assert!(
            seed_model_if_empty(&db.conn, conv.id, "  gpt-5-codex  ")
                .await
                .expect("seed"),
            "an empty column must be filled, and report that it was so the \
             caller knows to broadcast"
        );
        let seeded = get_by_id(&db.conn, conv.id).await.expect("get seeded");
        assert_eq!(seeded.model.as_deref(), Some("gpt-5-codex"), "trimmed");
        assert_eq!(
            seeded.updated_at, updated_at_before,
            "seeding must not bump updated_at: the sidebar sorts on it, and \
             merely opening a conversation must not float it to the top"
        );

        // First value wins. The detail view re-reads the transcript and stays
        // exact; the column is a projection for the list, not a second source
        // of truth that fights the parse.
        assert!(
            !seed_model_if_empty(&db.conn, conv.id, "gpt-5.2")
                .await
                .expect("second seed"),
            "a populated column must be left alone, and say nothing was written"
        );
        assert_eq!(
            get_by_id(&db.conn, conv.id)
                .await
                .expect("get after")
                .model
                .as_deref(),
            Some("gpt-5-codex")
        );

        // A transcript that names no model asks for no write at all.
        assert!(
            !seed_model_if_empty(&db.conn, conv.id, "   ")
                .await
                .expect("blank seed")
        );
    }

    #[tokio::test]
    async fn seed_model_skips_a_soft_deleted_row() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-seed-model-deleted").await;
        let conv = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("c".into()),
            None,
        )
        .await
        .expect("create");
        soft_delete(&db.conn, conv.id).await.expect("delete");

        assert!(
            !seed_model_if_empty(&db.conn, conv.id, "gpt-5-codex")
                .await
                .expect("seed"),
            "a deleted conversation is not something an open can resurrect a \
             column on"
        );
    }

    #[tokio::test]
    async fn update_model_moves_a_stale_column_without_bumping_updated_at() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-update-model").await;
        let conv = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("c".into()),
            None,
        )
        .await
        .expect("create");
        assert!(seed_model_if_empty(&db.conn, conv.id, "claude-fable-5-1")
            .await
            .expect("seed"));
        let before = get_by_id(&db.conn, conv.id).await.expect("get before");

        // The session moved on: the column follows.
        assert!(update_model(&db.conn, conv.id, " claude-fable-5-2 ")
            .await
            .expect("update"));
        let after = get_by_id(&db.conn, conv.id).await.expect("get after");
        assert_eq!(after.model.as_deref(), Some("claude-fable-5-2"));
        assert_eq!(
            after.updated_at, before.updated_at,
            "not conversation activity"
        );

        // The same value again, or none: no row written.
        assert!(!update_model(&db.conn, conv.id, "claude-fable-5-2")
            .await
            .expect("same"));
        assert!(!update_model(&db.conn, conv.id, "  ").await.expect("blank"));

        soft_delete(&db.conn, conv.id).await.expect("delete");
        assert!(!update_model(&db.conn, conv.id, "claude-opus-5-5")
            .await
            .expect("deleted"));
    }

    #[tokio::test]
    async fn update_critical_marks_unmarks_and_lists_without_bumping_updated_at() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-update-critical").await;
        let conv = create(&db.conn, folder, AgentType::ClaudeCode, Some("c".into()), None)
            .await
            .expect("create");
        let other = create(&db.conn, folder, AgentType::Codex, Some("o".into()), None)
            .await
            .expect("create other");

        let before = get_by_id(&db.conn, conv.id).await.expect("get before");
        assert!(!before.critical, "a new conversation is not critical");
        assert!(before.critical_stall, "stall detection defaults on");
        assert!(list_critical(&db.conn).await.expect("list").is_empty());

        // Mark: the flag reaches the summary, `updated_at` stays, the stall
        // switch is left alone when not given.
        update_critical(&db.conn, conv.id, true, None)
            .await
            .expect("mark");
        let marked = get_by_id(&db.conn, conv.id).await.expect("get marked");
        assert!(marked.critical);
        assert!(marked.critical_stall);
        assert_eq!(marked.updated_at, before.updated_at, "no activity bump");
        let listed: Vec<i32> = list_critical(&db.conn)
            .await
            .expect("list")
            .into_iter()
            .map(|m| m.id)
            .collect();
        assert_eq!(listed, vec![conv.id], "only the marked row is watched");

        // The stall switch is per session.
        update_critical(&db.conn, conv.id, true, Some(false))
            .await
            .expect("stall off");
        let no_stall = get_by_id(&db.conn, conv.id).await.expect("get");
        assert!(no_stall.critical && !no_stall.critical_stall);

        // Unmark.
        update_critical(&db.conn, conv.id, false, None)
            .await
            .expect("unmark");
        assert!(!get_by_id(&db.conn, conv.id).await.expect("get").critical);
        assert!(list_critical(&db.conn).await.expect("list").is_empty());

        // A deleted conversation is never watched, and cannot be marked.
        update_critical(&db.conn, other.id, true, None)
            .await
            .expect("mark other");
        soft_delete(&db.conn, other.id).await.expect("delete");
        assert!(list_critical(&db.conn).await.expect("list").is_empty());
        assert!(update_critical(&db.conn, other.id, true, None).await.is_err());
        assert!(update_critical(&db.conn, 999_999, true, None).await.is_err());
    }

    #[tokio::test]
    async fn update_pin_sets_and_clears_without_bumping_updated_at() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-update-pin").await;
        let conv = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("c".into()),
            None,
        )
        .await
        .expect("create");

        // Freshly created rows are unpinned, and the summary projection carries
        // the field through (conv_to_summary mapping).
        let before = get_by_id(&db.conn, conv.id).await.expect("get before");
        assert!(
            before.pinned_at.is_none(),
            "new conversation must be unpinned"
        );
        let updated_at_before = before.updated_at;

        // Pin → pinned_at populated; updated_at must NOT move (pin is a view
        // preference, not activity).
        update_pin(&db.conn, conv.id, true).await.expect("pin");
        let pinned = get_by_id(&db.conn, conv.id).await.expect("get pinned");
        assert!(
            pinned.pinned_at.is_some(),
            "pinned_at must be set after pin"
        );
        assert_eq!(
            pinned.updated_at, updated_at_before,
            "pinning must not bump updated_at"
        );

        // Unpin → pinned_at cleared back to NULL; updated_at still unchanged.
        update_pin(&db.conn, conv.id, false).await.expect("unpin");
        let unpinned = get_by_id(&db.conn, conv.id).await.expect("get unpinned");
        assert!(
            unpinned.pinned_at.is_none(),
            "pinned_at must clear after unpin"
        );
        assert_eq!(
            unpinned.updated_at, updated_at_before,
            "unpinning must not bump updated_at"
        );
    }

    async fn pin_order_of(conn: &DatabaseConnection, id: i32) -> Option<i32> {
        get_by_id(conn, id).await.expect("get").pin_order
    }

    #[tokio::test]
    async fn reorder_pins_positions_pinned_rows_and_pin_toggles_clear_them() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-reorder-pins").await;
        let mut ids = Vec::new();
        for _ in 0..3 {
            let row = create(&db.conn, folder, AgentType::Codex, None, None)
                .await
                .expect("create");
            ids.push(row.id);
        }
        let (a, b, never_pinned) = (ids[0], ids[1], ids[2]);
        update_pin(&db.conn, a, true).await.expect("pin a");
        update_pin(&db.conn, b, true).await.expect("pin b");
        let updated_at_before = get_by_id(&db.conn, a).await.expect("get").updated_at;

        // The frontend sends the section's full order, top to bottom. An id that
        // is not pinned (any more) has no place in the section and is skipped.
        reorder_pins(&db.conn, &[b, a, never_pinned])
            .await
            .expect("reorder");
        assert_eq!(pin_order_of(&db.conn, b).await, Some(0));
        assert_eq!(pin_order_of(&db.conn, a).await, Some(1));
        assert_eq!(pin_order_of(&db.conn, never_pinned).await, None);
        assert_eq!(
            get_by_id(&db.conn, a).await.expect("get").updated_at,
            updated_at_before,
            "reordering must not bump updated_at"
        );

        // Every pin toggle clears the position, so a (re-)pinned conversation
        // starts over at the top of the section instead of in an old slot.
        update_pin(&db.conn, b, false).await.expect("unpin b");
        assert_eq!(pin_order_of(&db.conn, b).await, None);
        update_pin(&db.conn, a, true).await.expect("pin a again");
        assert_eq!(pin_order_of(&db.conn, a).await, None);
    }

    #[tokio::test]
    async fn update_archived_archives_and_unarchives_without_bumping_updated_at() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-archive").await;
        let conv = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("create");
        let before = get_by_id(&db.conn, conv.id).await.expect("get");
        assert!(before.archived_at.is_none(), "new rows are not archived");

        assert!(
            update_archived(&db.conn, conv.id, true)
                .await
                .expect("archive"),
            "the first archive is a change"
        );
        let archived = get_by_id(&db.conn, conv.id).await.expect("get");
        assert!(archived.archived_at.is_some());
        assert_eq!(
            archived.updated_at, before.updated_at,
            "archiving is not activity"
        );

        assert!(update_archived(&db.conn, conv.id, false)
            .await
            .expect("unarchive"));
        let unarchived = get_by_id(&db.conn, conv.id).await.expect("get");
        assert!(unarchived.archived_at.is_none());
        assert_eq!(unarchived.updated_at, before.updated_at);
        // Unarchiving one that isn't archived changes nothing.
        assert!(!update_archived(&db.conn, conv.id, false)
            .await
            .expect("unarchive again"));
    }

    #[tokio::test]
    async fn update_archived_twice_keeps_the_first_timestamp() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-archive-twice").await;
        let conv = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("create");
        assert!(update_archived(&db.conn, conv.id, true)
            .await
            .expect("archive"));
        let first = get_by_id(&db.conn, conv.id)
            .await
            .expect("get")
            .archived_at
            .expect("archived");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        assert!(
            !update_archived(&db.conn, conv.id, true)
                .await
                .expect("archive again"),
            "archiving an archived row is a no-op"
        );
        assert_eq!(
            get_by_id(&db.conn, conv.id).await.expect("get").archived_at,
            Some(first)
        );
    }

    #[tokio::test]
    async fn update_archived_clears_the_pin_and_a_pin_unarchives() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-archive-pin").await;
        let (a, b) = (
            create(&db.conn, folder, AgentType::Codex, None, None)
                .await
                .expect("create a")
                .id,
            create(&db.conn, folder, AgentType::Codex, None, None)
                .await
                .expect("create b")
                .id,
        );
        update_pin(&db.conn, a, true).await.expect("pin a");
        update_pin(&db.conn, b, true).await.expect("pin b");
        reorder_pins(&db.conn, &[a, b]).await.expect("place pins");
        assert_eq!(pin_order_of(&db.conn, a).await, Some(0));

        update_archived(&db.conn, a, true).await.expect("archive a");
        let row = get_by_id(&db.conn, a).await.expect("get");
        assert!(row.archived_at.is_some());
        assert!(row.pinned_at.is_none(), "an archived session isn't pinned");
        assert_eq!(row.pin_order, None);
        // The other pin is left alone.
        assert!(get_by_id(&db.conn, b)
            .await
            .expect("get b")
            .pinned_at
            .is_some());

        // Unarchiving does not bring the pin back.
        update_archived(&db.conn, a, false)
            .await
            .expect("unarchive a");
        assert!(get_by_id(&db.conn, a)
            .await
            .expect("get")
            .pinned_at
            .is_none());

        // Pinning an archived session takes it out of the archive.
        update_archived(&db.conn, a, true)
            .await
            .expect("archive a again");
        update_pin(&db.conn, a, true).await.expect("pin a again");
        let row = get_by_id(&db.conn, a).await.expect("get");
        assert!(row.pinned_at.is_some());
        assert!(row.archived_at.is_none());
    }

    #[tokio::test]
    async fn update_archived_leaves_a_deleted_row_alone() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-archive-deleted").await;
        let conv = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("create");
        soft_delete(&db.conn, conv.id).await.expect("delete");
        assert!(update_archived(&db.conn, conv.id, true).await.is_err());
        assert!(update_archived(&db.conn, conv.id, false).await.is_err());
        assert!(update_archived(&db.conn, 999_999, true).await.is_err());
        let row = conversation::Entity::find_by_id(conv.id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row");
        assert!(row.archived_at.is_none(), "a deleted row is never archived");
    }

    /// Every summary the list routes build carries `archived_at`, as `null`
    /// when the row isn't archived: clients detect the feature by the key.
    #[tokio::test]
    async fn summaries_always_carry_archived_at() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-archive-summary").await;
        let (kept, archived) = (
            create(&db.conn, folder, AgentType::Codex, None, None)
                .await
                .expect("create kept")
                .id,
            create(&db.conn, folder, AgentType::Codex, None, None)
                .await
                .expect("create archived")
                .id,
        );
        update_archived(&db.conn, archived, true)
            .await
            .expect("archive");

        let all = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list all");
        let by_folder = list_by_folder(&db.conn, folder, None, None, None, None)
            .await
            .expect("list by folder");
        for list in [&all, &by_folder] {
            assert_eq!(list.len(), 2, "an archived session is still listed");
            for summary in list.iter() {
                let json = serde_json::to_value(summary).expect("serialize");
                let value = json
                    .get("archived_at")
                    .expect("archived_at is always serialized");
                if summary.id == kept {
                    assert!(value.is_null(), "not archived → null");
                } else {
                    assert_eq!(summary.id, archived);
                    let stamp = value.as_str().expect("an ISO timestamp");
                    assert!(
                        chrono::DateTime::parse_from_rfc3339(stamp).is_ok(),
                        "{stamp}"
                    );
                }
            }
        }
        let single =
            serde_json::to_value(get_by_id(&db.conn, kept).await.expect("get")).expect("serialize");
        assert!(single["archived_at"].is_null());
    }

    #[tokio::test]
    async fn list_children_excludes_soft_deleted() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-list-children-soft-del").await;
        let (parent, child) = seed_parent_with_child(&db.conn, folder).await;

        soft_delete(&db.conn, child).await.expect("soft delete");

        let rows = list_children(&db.conn, parent).await.expect("list");
        assert!(
            rows.is_empty(),
            "soft-deleted child must not appear: {rows:?}"
        );
    }

    #[tokio::test]
    async fn create_leaves_title_unlocked() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-unlocked").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("hi".into()),
            None,
        )
        .await
        .expect("create");
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert!(
            !summary.title_locked,
            "new conversation must start unlocked"
        );
    }

    #[tokio::test]
    async fn update_title_locks_the_title() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-lock").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("create");
        update_title(&db.conn, row.id, "My name".into())
            .await
            .expect("rename");
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("My name"));
        assert!(summary.title_locked, "manual rename must lock the title");
    }

    /// Read a row straight from the table — `get_by_id` returns a summary and
    /// filters deleted rows, but these tests assert on raw persisted columns.
    async fn raw_row(conn: &DatabaseConnection, id: i32) -> conversation::Model {
        conversation::Entity::find_by_id(id)
            .one(conn)
            .await
            .expect("query")
            .expect("row")
    }

    /// The single live row (if any) holding `external_id`, whatever its id.
    async fn rows_holding(conn: &DatabaseConnection, external_id: &str) -> Vec<conversation::Model> {
        conversation::Entity::find()
            .filter(conversation::Column::ExternalId.eq(external_id))
            .filter(conversation::Column::DeletedAt.is_null())
            .all(conn)
            .await
            .expect("query by external_id")
    }

    #[tokio::test]
    async fn bind_external_id_preserves_the_outgoing_session_on_a_new_row() {
        // codeg#500 in miniature: a row bound to S1 is handed S2 (a fresh
        // session that knows nothing about it). S1 must survive on a row of its
        // own, wearing the identity the user recognises, or it disappears from
        // a sidebar that is built purely from DB rows.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-preserve").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("nouveauté de cette version".into()),
            Some("main".into()),
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "S1", &[])
            .await
            .expect("first bind");
        seed_model_if_empty(&db.conn, row.id, "gpt-5-codex")
            .await
            .expect("seed S1's model");
        let before = raw_row(&db.conn, row.id).await;

        let preserved_id = bind_external_id(&db.conn, row.id, "S2", &[])
            .await
            .expect("rebind")
            .expect("a session change with nothing holding S1 must preserve it");

        let current = raw_row(&db.conn, row.id).await;
        assert_eq!(
            current.external_id.as_deref(),
            Some("S2"),
            "the live row advances to the new session"
        );
        assert!(
            current.model.is_none(),
            "the model described S1; left behind it would name S1's model on a \
             row that is now S2, and `seed_model_if_empty` only fills an EMPTY \
             column, so nothing would ever correct it"
        );

        let preserved = raw_row(&db.conn, preserved_id).await;
        assert_eq!(preserved.external_id.as_deref(), Some("S1"));
        assert_eq!(
            preserved.title.as_deref(),
            Some("nouveauté de cette version"),
            "the preserved row must keep the name the user recognises"
        );
        assert_eq!(preserved.folder_id, before.folder_id);
        assert_eq!(preserved.agent_type, before.agent_type);
        assert_eq!(preserved.git_branch.as_deref(), Some("main"));
        assert_eq!(
            preserved.model.as_deref(),
            Some("gpt-5-codex"),
            "the model belongs to S1, and this row is what S1 becomes"
        );
        assert_eq!(
            preserved.created_at, before.created_at,
            "created_at is carried, not stamped now — the preserved row IS the \
             old conversation and must not read as freshly created"
        );
        assert_eq!(
            preserved.updated_at, before.updated_at,
            "updated_at is carried so the sidebar's activity ordering keeps the \
             conversation in place instead of floating it to the top. This also \
             pins the self-assigning claim write: bumping updated_at to claim \
             the writer lock would make the SELECT read the clobbered value."
        );
        assert!(preserved.deleted_at.is_none());
        assert!(
            preserved.pinned_at.is_none(),
            "pinning belongs to the row the user pinned, not to the history"
        );
    }

    #[tokio::test]
    async fn bind_external_id_advances_in_place_when_the_session_is_carried_forward() {
        // A custom agent that keeps sessions in memory forgets them on every
        // restart. codeg's answer is to open a fresh session and link the
        // transcripts (`continues_from`), and both the reader and the generic
        // parser then render the chain as ONE conversation — the parser even
        // hides the superseded ids, precisely so the conversation isn't listed
        // twice.
        //
        // So a bind whose incoming session carries the outgoing one forward
        // must NOT split. Splitting would clone the conversation in the sidebar
        // on every restart, with each copy rendering a longer prefix of the
        // same history (S1, S1+S2, S1+S2+S3...), and double-count its tokens.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-continues").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::Custom("goose"),
            Some("Long-running chat".into()),
            None,
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "S1", &[])
            .await
            .expect("first bind");

        // Restart 1: S2 continues S1.
        let preserved = bind_external_id(&db.conn, row.id, "S2", &["S1".to_string()])
            .await
            .expect("continuation bind");
        assert_eq!(
            preserved, None,
            "a carried-forward session is the same conversation, not a new one"
        );

        // Restart 2: S3 continues S2 (and transitively S1).
        let preserved = bind_external_id(
            &db.conn,
            row.id,
            "S3",
            &["S2".to_string(), "S1".to_string()],
        )
        .await
        .expect("second continuation bind");
        assert_eq!(preserved, None);

        let rows = conversation::Entity::find()
            .filter(conversation::Column::DeletedAt.is_null())
            .all(&db.conn)
            .await
            .expect("list");
        assert_eq!(
            rows.len(),
            1,
            "two restarts must leave ONE conversation, got {rows:?}"
        );
        assert_eq!(rows[0].external_id.as_deref(), Some("S3"));

        // The guard is not over-broad: an UNRELATED session on the same row is
        // still split off, which is the bug this whole primitive exists for.
        let preserved = bind_external_id(&db.conn, row.id, "UNRELATED", &[])
            .await
            .expect("unrelated bind")
            .expect("an unrelated session must still preserve the history");
        assert_eq!(
            raw_row(&db.conn, preserved).await.external_id.as_deref(),
            Some("S3")
        );
    }

    #[tokio::test]
    async fn bind_external_id_survives_the_unique_index() {
        // `idx_conversation_external_agent` is UNIQUE over
        // `(external_id, agent_type)`, so the preserving row can only be
        // inserted after the current row has released S1. Insert-first would
        // fail the constraint every single time — this test exists so a
        // refactor that "tidies" the two writes into the intuitive order gets
        // caught here rather than in production.
        //
        // The migrations run in `fresh_in_memory_db`, so the index is real.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-unique").await;
        let row = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("create");
        bind_external_id(&db.conn, row.id, "S1", &[])
            .await
            .expect("first bind");

        bind_external_id(&db.conn, row.id, "S2", &[])
            .await
            .expect("the split must not trip the unique index")
            .expect("preserved");

        assert_eq!(
            rows_holding(&db.conn, "S1").await.len(),
            1,
            "exactly one row holds the old session"
        );
        assert_eq!(
            rows_holding(&db.conn, "S2").await.len(),
            1,
            "exactly one row holds the new session"
        );
    }

    #[tokio::test]
    async fn bind_external_id_refuses_a_session_another_row_already_holds() {
        // The incoming id is exposed to the unique index in BOTH branches, and
        // neither used to check for a holder, so each of these used to raise a
        // raw `UNIQUE constraint failed`.
        //
        // Two things are asserted together because they only make sense
        // together: the DB is left completely untouched, AND the caller is told
        // so. `Conflict` rather than `Ok(None)` is the load-bearing half —
        // `send_prompt_linked` reads any `Ok` as "the row is bound now" and
        // goes on to dispatch the prompt, which would then land in the HOLDER
        // row's transcript while every event named this row.
        for repointing in [false, true] {
            let db = fresh_in_memory_db().await;
            let folder = seed_folder(&db, "/tmp/codeg-bind-conflict").await;
            let holder = create(&db.conn, folder, AgentType::Codex, None, None)
                .await
                .expect("holder");
            bind_external_id(&db.conn, holder.id, "S_SHARED", &[])
                .await
                .expect("seed holder");

            let row = create(&db.conn, folder, AgentType::Codex, None, None)
                .await
                .expect("create");
            // `false` exercises the plain-bind branch (a fresh row whose
            // connection resumed a session codeg already indexed); `true` the
            // split branch, which would otherwise fail on the release write
            // before ever reaching its INSERT.
            if repointing {
                bind_external_id(&db.conn, row.id, "S_OWN", &[])
                    .await
                    .expect("seed own session");
            }

            let err = bind_external_id(&db.conn, row.id, "S_SHARED", &[])
                .await
                .expect_err("a taken session id must be refused, not reported bound");

            assert!(
                matches!(err, DbError::Conflict(_)),
                "must be distinguishable from transient contention, got {err:?}"
            );
            assert!(
                err.to_string().contains(&holder.id.to_string()),
                "the message must name the row that actually holds the session, got {err}"
            );
            assert_eq!(
                raw_row(&db.conn, row.id).await.external_id.as_deref(),
                repointing.then_some("S_OWN"),
                "the refused row keeps exactly the session it had"
            );
            let holders = rows_holding(&db.conn, "S_SHARED").await;
            assert_eq!(holders.len(), 1, "the original holder is untouched");
            assert_eq!(holders[0].id, holder.id);
        }
    }

    #[tokio::test]
    async fn bind_external_id_refuses_a_session_a_soft_deleted_row_holds() {
        // The unique index carries no `deleted_at` predicate, so a soft-deleted
        // row still occupies its id — a lookup that filtered on `deleted_at IS
        // NULL` would miss it and walk straight into the constraint. Refused on
        // the same terms as a live holder rather than having its id taken,
        // matching `import_one` / `refresh_existing`, which skip such a row
        // instead of rewriting it.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-conflict-deleted").await;
        let holder = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("holder");
        bind_external_id(&db.conn, holder.id, "S_SHARED", &[])
            .await
            .expect("seed holder");
        soft_delete(&db.conn, holder.id).await.expect("soft delete");

        let row = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("create");
        bind_external_id(&db.conn, row.id, "S_OWN", &[])
            .await
            .expect("seed own session");

        let err = bind_external_id(&db.conn, row.id, "S_SHARED", &[])
            .await
            .expect_err("a deleted row's id is still taken; refuse it");

        assert!(matches!(err, DbError::Conflict(_)), "got {err:?}");
        assert_eq!(
            raw_row(&db.conn, row.id).await.external_id.as_deref(),
            Some("S_OWN")
        );
        let holder_after = raw_row(&db.conn, holder.id).await;
        assert_eq!(holder_after.external_id.as_deref(), Some("S_SHARED"));
        assert!(
            holder_after.deleted_at.is_some(),
            "a refused bind must not resurrect the deleted holder"
        );
    }

    #[tokio::test]
    async fn bind_external_id_is_a_plain_write_on_first_bind() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-first").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("create");

        let preserved = bind_external_id(&db.conn, row.id, "S1", &[])
            .await
            .expect("first bind");

        assert_eq!(
            preserved, None,
            "a row with no session yet has nothing to preserve"
        );
        assert_eq!(raw_row(&db.conn, row.id).await.external_id.as_deref(), Some("S1"));
    }

    #[tokio::test]
    async fn bind_external_id_is_idempotent_for_the_same_session() {
        // A duplicate SessionStarted (replay, agent re-init, or simply both
        // subscribers handling the same event) must not fork the history.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-idem").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("create");
        bind_external_id(&db.conn, row.id, "S1", &[]).await.expect("bind");

        let preserved = bind_external_id(&db.conn, row.id, "S1", &[])
            .await
            .expect("rebind to the same id");

        assert_eq!(preserved, None, "rebinding the same id preserves nothing");
        assert_eq!(rows_holding(&db.conn, "S1").await.len(), 1);
    }

    #[tokio::test]
    async fn bind_external_id_adopts_a_row_that_already_holds_the_old_session() {
        // What fork establishes: a sibling already carries S1, so the invariant
        // holds before we start and re-preserving would both duplicate the row
        // and (given the unique index) fail outright. Either race order must
        // land on exactly two rows.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-adopt").await;
        let row = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("create");
        bind_external_id(&db.conn, row.id, "S1", &[]).await.expect("bind");
        // Stand in for fork's sibling insert.
        let sibling = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("sibling");
        bind_external_id(&db.conn, sibling.id, "S1_HOLDER", &[])
            .await
            .expect("seed");
        let mut active: conversation::ActiveModel = raw_row(&db.conn, sibling.id).await.into();
        active.external_id = Set(Some("S1".into()));
        // Release S1 on the original first, exactly as the real fork does.
        let mut original: conversation::ActiveModel = raw_row(&db.conn, row.id).await.into();
        original.external_id = Set(Some("S2".into()));
        original.update(&db.conn).await.expect("release");
        active.update(&db.conn).await.expect("hand S1 to the sibling");

        // Now the late SessionStarted{S2} arrives for the original row.
        let preserved = bind_external_id(&db.conn, row.id, "S2", &[])
            .await
            .expect("late rebind");

        assert_eq!(
            preserved, None,
            "S1 already has a home; preserving again would duplicate it"
        );
        assert_eq!(rows_holding(&db.conn, "S1").await.len(), 1);
    }

    #[tokio::test]
    async fn bind_external_id_maps_in_progress_to_pending_review() {
        // The preserved row has no agent attached any more, so carrying
        // `InProgress` over would leave it spinning in the sidebar forever.
        // Settled states are carried as-is — they are user-visible and still
        // true of the history being preserved.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-status").await;

        for (original, expected) in [
            (
                conversation::ConversationStatus::InProgress,
                conversation::ConversationStatus::PendingReview,
            ),
            (
                conversation::ConversationStatus::Completed,
                conversation::ConversationStatus::Completed,
            ),
            (
                conversation::ConversationStatus::Cancelled,
                conversation::ConversationStatus::Cancelled,
            ),
        ] {
            let row = create(&db.conn, folder, AgentType::Codex, None, None)
                .await
                .expect("create");
            let seed = format!("S1-{original:?}");
            bind_external_id(&db.conn, row.id, &seed, &[]).await.expect("bind");
            update_status(&db.conn, row.id, original.clone())
                .await
                .expect("status");

            let preserved_id = bind_external_id(&db.conn, row.id, &format!("S2-{original:?}"), &[])
                .await
                .expect("rebind")
                .expect("preserved");

            assert_eq!(
                raw_row(&db.conn, preserved_id).await.status,
                expected,
                "{original:?} must be preserved as {expected:?}"
            );
        }
    }

    #[tokio::test]
    async fn bind_external_id_keeps_a_delegation_child_inside_its_parent() {
        // `kind == Delegate ⟺ parent_id IS NOT NULL` is a documented invariant,
        // and a preserved child that lost its parent would surface as a stray
        // root in the sidebar. The two near-unique delegation identity fields
        // are deliberately NOT carried — duplicating them would point the
        // parent's tool-call view at two children for one call.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-delegate").await;
        let (parent_id, child_id) = seed_parent_with_child(&db.conn, folder).await;
        bind_external_id(&db.conn, child_id, "S1", &[])
            .await
            .expect("bind child");

        let preserved_id = bind_external_id(&db.conn, child_id, "S2", &[])
            .await
            .expect("rebind child")
            .expect("preserved");

        let preserved = raw_row(&db.conn, preserved_id).await;
        assert_eq!(preserved.parent_id, Some(parent_id));
        assert_eq!(preserved.kind, ConversationKind::Delegate);
        assert_eq!(preserved.parent_tool_use_id, None);
        assert_eq!(preserved.delegation_call_id, None);
    }

    #[tokio::test]
    async fn bind_external_id_ignores_the_same_session_under_another_agent() {
        // The uniqueness the index enforces is per-AGENT, and so is the
        // "already preserved" lookup. A row belonging to a different agent that
        // happens to share the id string must not be mistaken for a home for
        // this agent's outgoing session.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-bind-agent-scope").await;
        let other_agent = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("other agent row");
        bind_external_id(&db.conn, other_agent.id, "S1", &[])
            .await
            .expect("bind other agent");
        let row = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("create");
        bind_external_id(&db.conn, row.id, "S1", &[])
            .await
            .expect("same id, different agent is allowed by the index");

        let preserved = bind_external_id(&db.conn, row.id, "S2", &[])
            .await
            .expect("rebind")
            .expect("the other agent's row is not a home for OUR session");

        let preserved = raw_row(&db.conn, preserved).await;
        assert_eq!(preserved.agent_type, row.agent_type);
    }

    #[tokio::test]
    async fn renormalize_external_id_alias_is_a_compare_and_swap() {
        // The alias path rewrites one spelling of a session into another and
        // must NOT split history. Its expected-old guard exists so a
        // `SessionStarted` that rebound the row while the parse was running
        // cannot be clobbered by the stale write that follows.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-alias").await;
        let row = create(&db.conn, folder, AgentType::Gemini, None, None)
            .await
            .expect("create");
        bind_external_id(&db.conn, row.id, "acp-uuid", &[])
            .await
            .expect("bind");

        renormalize_external_id_alias(&db.conn, row.id, Some("acp-uuid"), "branch-id".into())
            .await
            .expect("normalize");
        assert_eq!(
            raw_row(&db.conn, row.id).await.external_id.as_deref(),
            Some("branch-id"),
            "the alias is normalized in place, with no second row"
        );
        assert_eq!(
            rows_holding(&db.conn, "acp-uuid").await.len(),
            0,
            "an alias rewrite must not leave a phantom conversation behind"
        );

        // Stale write: the row has since moved on. It must match nothing.
        renormalize_external_id_alias(&db.conn, row.id, Some("acp-uuid"), "stale".into())
            .await
            .expect("a no-match is a silent no-op, not an error");
        assert_eq!(
            raw_row(&db.conn, row.id).await.external_id.as_deref(),
            Some("branch-id"),
            "a stale alias write must not clobber a newer binding"
        );
    }

    #[tokio::test]
    async fn bind_external_id_skips_soft_deleted_row() {
        // A late/stale `SessionStarted` write — e.g. a fork's SessionStarted{S2}
        // landing after the user deleted the conversation — must NOT mutate a
        // soft-deleted row. `bind_external_id` is guarded on `deleted_at IS
        // NULL`, so it is a silent no-op: the deleted row keeps its old
        // external_id and is never half-resurrected.
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-extid-deleted").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("Doomed".into()),
            None,
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "session-S1", &[])
            .await
            .expect("seed external_id");
        soft_delete(&db.conn, row.id).await.expect("soft delete");

        // The guarded write must no-op (Ok) without touching the deleted row.
        // Critically it must ALSO not preserve anything: a deleted row's
        // session is not being orphaned, so manufacturing a preserving row
        // here would resurrect a conversation the user just deleted.
        let preserved = bind_external_id(&db.conn, row.id, "session-S2", &[])
            .await
            .expect("a stale SessionStarted write must be a no-op, not an error");
        assert_eq!(
            preserved, None,
            "a soft-deleted row must not spawn a preserving row"
        );

        // Inspect the raw row directly — `get_by_id` filters deleted rows out.
        let raw = conversation::Entity::find_by_id(row.id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row still exists (soft-deleted)");
        assert!(raw.deleted_at.is_some(), "row must remain soft-deleted");
        assert_eq!(
            raw.external_id.as_deref(),
            Some("session-S1"),
            "a stale external_id write must not re-point a soft-deleted row"
        );

        // Sanity: the guard is not over-broad — a LIVE row still updates.
        let live = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("Live".into()),
            None,
        )
        .await
        .expect("create live");
        bind_external_id(&db.conn, live.id, "session-S9", &[])
            .await
            .expect("live update");
        let live_raw = conversation::Entity::find_by_id(live.id)
            .one(&db.conn)
            .await
            .expect("query live")
            .expect("live row");
        assert_eq!(
            live_raw.external_id.as_deref(),
            Some("session-S9"),
            "a live row must still receive its external_id"
        );
    }

    #[tokio::test]
    async fn refresh_auto_title_writes_when_unlocked_and_changed() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-auto").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("old".into()),
            None,
        )
        .await
        .expect("create");

        let wrote = refresh_auto_title(&db.conn, row.id, "fresh".into())
            .await
            .expect("auto");
        assert!(wrote, "an unlocked, changed title must be written");

        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("fresh"));
        assert!(
            !summary.title_locked,
            "auto refresh must NOT lock — the title stays eligible for future refreshes"
        );
    }

    #[tokio::test]
    async fn refresh_auto_title_skips_when_unchanged_or_empty() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-auto-skip").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("same".into()),
            None,
        )
        .await
        .expect("create");

        assert!(
            !refresh_auto_title(&db.conn, row.id, "same".into())
                .await
                .expect("auto-same"),
            "identical title must be a no-op"
        );
        assert!(
            !refresh_auto_title(&db.conn, row.id, String::new())
                .await
                .expect("auto-empty"),
            "empty title must be a no-op"
        );
    }

    #[tokio::test]
    async fn refresh_auto_title_never_clobbers_a_locked_title() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-auto-locked").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("create");
        update_title(&db.conn, row.id, "User pick".into())
            .await
            .expect("rename");

        let wrote = refresh_auto_title(&db.conn, row.id, "parser title".into())
            .await
            .expect("auto");
        assert!(!wrote, "a locked title must never be auto-overwritten");
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("User pick"));
        assert!(summary.title_locked);
    }

    #[tokio::test]
    async fn refresh_auto_title_does_not_bump_updated_at() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-no-bump").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("old".into()),
            None,
        )
        .await
        .expect("create");
        let before = row.updated_at;

        let wrote = refresh_auto_title(&db.conn, row.id, "fresh".into())
            .await
            .expect("auto");
        assert!(wrote);

        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("fresh"));
        assert_eq!(
            summary.updated_at, before,
            "auto-title backfill is metadata, not activity — it must not bump updated_at"
        );
    }

    #[tokio::test]
    async fn seed_auto_title_if_empty_writes_only_when_untitled() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-seed").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("create");
        let before = row.updated_at;

        assert!(
            seed_auto_title_if_empty(&db.conn, row.id, "  First prompt  ".into())
                .await
                .expect("seed"),
            "an empty unlocked title must be seeded"
        );
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("First prompt"));
        assert!(!summary.title_locked);
        assert_eq!(summary.updated_at, before, "seed must not bump updated_at");

        assert!(
            !seed_auto_title_if_empty(&db.conn, row.id, "Second prompt".into())
                .await
                .expect("seed-2"),
            "a later prompt must not replace the first-prompt seed"
        );
        let summary = get_by_id(&db.conn, row.id).await.expect("get-2");
        assert_eq!(summary.title.as_deref(), Some("First prompt"));
    }

    #[tokio::test]
    async fn seed_auto_title_if_empty_skips_locked_and_empty() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-seed-skip").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("create");
        update_title(&db.conn, row.id, "User pick".into())
            .await
            .expect("rename");

        assert!(
            !seed_auto_title_if_empty(&db.conn, row.id, "First prompt".into())
                .await
                .expect("seed-locked"),
            "a locked title must not be seeded over"
        );
        assert!(
            !seed_auto_title_if_empty(&db.conn, row.id, String::new())
                .await
                .expect("seed-empty")
        );
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("User pick"));
    }

    /// Neither auto-title primitive may write a soft-deleted row. Both are now
    /// driven from the live ACP path (a title can land while the user is
    /// deleting the conversation), and a late write to a deleted row is a
    /// resurrection the sidebar can never show — `emit_conversation_upsert`
    /// filters it out, so the row would silently diverge from every client.
    #[tokio::test]
    async fn auto_title_writes_skip_soft_deleted_rows() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-deleted").await;

        // Untitled + deleted: the first-prompt seed must not name it.
        let seeded = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("create");
        soft_delete(&db.conn, seeded.id).await.expect("soft delete");
        assert!(
            !seed_auto_title_if_empty(&db.conn, seeded.id, "First prompt".into())
                .await
                .expect("seed"),
            "a soft-deleted row must not be seeded"
        );

        // Titled + deleted: a live ACP title must not replace it either.
        let refreshed = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("Old name".into()),
            None,
        )
        .await
        .expect("create");
        soft_delete(&db.conn, refreshed.id).await.expect("soft delete");
        assert!(
            !refresh_auto_title(&db.conn, refreshed.id, "Agent title".into())
                .await
                .expect("refresh"),
            "a soft-deleted row must not be auto-retitled"
        );

        for (id, expected) in [(seeded.id, None), (refreshed.id, Some("Old name"))] {
            let row = conversation::Entity::find_by_id(id)
                .one(&db.conn)
                .await
                .expect("query")
                .expect("row still present");
            assert_eq!(row.title.as_deref(), expected);
        }
    }

    /// The work-task / automation launch path: the seed IS the name, so locking
    /// must keep the title byte-identical, keep the row where it is in a
    /// recency-sorted sidebar, and make the next auto-title a no-op.
    #[tokio::test]
    async fn lock_title_freezes_the_seed_without_rewriting_or_bumping() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-title-lock-seed").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("Fix the login flow".into()),
            None,
        )
        .await
        .expect("create");
        let before = row.updated_at;
        assert!(!row.title_locked, "a fresh row starts unlocked");

        lock_title(&db.conn, row.id).await.expect("lock");

        let locked = get_by_id(&db.conn, row.id).await.expect("get");
        assert!(locked.title_locked, "lock_title must set the flag");
        assert_eq!(
            locked.title.as_deref(),
            Some("Fix the login flow"),
            "lock_title must not rewrite the title"
        );
        assert_eq!(
            locked.updated_at, before,
            "locking is metadata, not activity — it must not bump updated_at"
        );

        // The whole point: the parsed session title can no longer take over.
        assert!(
            !refresh_auto_title(&db.conn, row.id, "项目：/Users/me/app".into())
                .await
                .expect("auto"),
            "a seeded-and-locked title must survive the per-turn backfill"
        );
        let after = get_by_id(&db.conn, row.id).await.expect("get again");
        assert_eq!(after.title.as_deref(), Some("Fix the login flow"));
    }

    /// A missing row must not be an error — the caller locks on a best-effort
    /// path where a failure would be worse than the drift it prevents.
    #[tokio::test]
    async fn lock_title_on_a_missing_row_is_a_no_op() {
        let db = fresh_in_memory_db().await;
        lock_title(&db.conn, 999_999).await.expect("no-op lock");
    }

    #[tokio::test]
    async fn retitle_if_unchanged_follows_the_owner_rename() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-retitle-follow").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("old".into()),
            None,
        )
        .await
        .expect("create");
        let before = row.updated_at;
        lock_title(&db.conn, row.id).await.expect("lock");

        let wrote = retitle_if_unchanged(&db.conn, row.id, "old", "new")
            .await
            .expect("retitle");
        assert!(wrote, "a title still in sync with its owner must follow it");

        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("new"));
        assert!(summary.title_locked, "the row must stay locked");
        assert_eq!(
            summary.updated_at, before,
            "following an owner rename is metadata, not activity"
        );
    }

    /// The guard that makes the sync safe: once the user names the conversation
    /// themselves, the owner's rename must not reach it. `title_locked` is true
    /// in BOTH cases, so only the expected-value comparison can tell them apart.
    #[tokio::test]
    async fn retitle_if_unchanged_refuses_after_a_manual_rename() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-retitle-refuse").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("old".into()),
            None,
        )
        .await
        .expect("create");
        update_title(&db.conn, row.id, "User pick".into())
            .await
            .expect("rename");

        let wrote = retitle_if_unchanged(&db.conn, row.id, "old", "new")
            .await
            .expect("retitle");
        assert!(!wrote, "a hand-picked title must not follow the owner");
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("User pick"));
    }

    #[tokio::test]
    async fn retitle_if_unchanged_skips_empty_and_identical() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-retitle-skip").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("same".into()),
            None,
        )
        .await
        .expect("create");

        assert!(
            !retitle_if_unchanged(&db.conn, row.id, "same", "same")
                .await
                .expect("identical"),
            "an unchanged owner name must be a no-op"
        );
        assert!(
            !retitle_if_unchanged(&db.conn, row.id, "same", "   ")
                .await
                .expect("blank"),
            "a blank new title must never erase the name"
        );
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.title.as_deref(), Some("same"));
    }

    #[tokio::test]
    async fn refresh_codex_auto_titles_converges_without_bumping_updated_at() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-index-title").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("Makefile 文件的作用".into()),
            None,
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "codex-session-1", &[])
            .await
            .expect("set external id");
        let before = get_by_id(&db.conn, row.id).await.expect("get before");
        let titles = HashMap::from([(
            "codex-session-1".to_string(),
            "解释 Makefile 文件作用".to_string(),
        )]);

        assert_eq!(
            refresh_codex_auto_titles(&db.conn, &titles).await,
            vec![row.id]
        );
        let refreshed = get_by_id(&db.conn, row.id).await.expect("get refreshed");
        assert_eq!(refreshed.title.as_deref(), Some("解释 Makefile 文件作用"));
        assert_eq!(
            refreshed.updated_at, before.updated_at,
            "index title refresh must not count as conversation activity"
        );

        assert_eq!(
            refresh_codex_auto_titles(&db.conn, &titles).await,
            Vec::<i32>::new(),
            "a converged title map must issue no UPDATE"
        );
    }

    #[tokio::test]
    async fn refresh_codex_auto_titles_keeps_partial_successes_after_row_failure() {
        use sea_orm::{ConnectionTrait, DbBackend, Statement};

        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-index-partial-failure").await;
        let successful = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("old success".into()),
            None,
        )
        .await
        .expect("create successful candidate");
        bind_external_id(&db.conn, successful.id, "session-success", &[])
            .await
            .expect("set successful external id");
        let failing = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("old failure".into()),
            None,
        )
        .await
        .expect("create failing candidate");
        bind_external_id(&db.conn, failing.id, "session-failure", &[])
            .await
            .expect("set failing external id");
        db.conn
            .execute(Statement::from_string(
                DbBackend::Sqlite,
                format!(
                    r#"CREATE TRIGGER fail_second_codex_title_sync
                       BEFORE UPDATE OF title ON conversation
                       WHEN OLD.id = {}
                       BEGIN
                         SELECT RAISE(FAIL, 'injected partial title sync failure');
                       END"#,
                    failing.id
                ),
            ))
            .await
            .expect("install title failure trigger");
        let titles = HashMap::from([
            ("session-success".to_string(), "new success".to_string()),
            ("session-failure".to_string(), "new failure".to_string()),
        ]);

        let refreshed = refresh_codex_auto_titles(&db.conn, &titles).await;

        assert_eq!(refreshed, vec![successful.id]);
        assert_eq!(
            get_by_id(&db.conn, successful.id)
                .await
                .expect("get successful row")
                .title
                .as_deref(),
            Some("new success")
        );
        assert_eq!(
            get_by_id(&db.conn, failing.id)
                .await
                .expect("get failing row")
                .title
                .as_deref(),
            Some("old failure")
        );
    }

    #[tokio::test]
    async fn refresh_codex_auto_title_candidate_rechecks_external_id_at_write_time() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-index-race").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("old title".into()),
            None,
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "session-before", &[])
            .await
            .expect("set initial external id");
        let stale_candidate = conversation::Entity::find_by_id(row.id)
            .one(&db.conn)
            .await
            .expect("query candidate")
            .expect("candidate exists");

        // In-place re-point: this test is about the CAS seeing a changed
        // `external_id`, not about session preservation, so it uses the alias
        // rewrite rather than `bind_external_id` (which would additionally
        // split `session-before` onto a preserving row and put a second
        // candidate-shaped row in front of the assertions below).
        renormalize_external_id_alias(
            &db.conn,
            row.id,
            Some("session-before"),
            "session-after".into(),
        )
        .await
        .expect("re-point conversation");
        let wrote = refresh_codex_auto_title_candidate(
            &db.conn,
            &stale_candidate,
            "title for session-before",
        )
        .await
        .expect("conditional refresh");

        assert!(!wrote, "a stale candidate must not update a re-pointed row");
        let current = get_by_id(&db.conn, row.id).await.expect("read current row");
        assert_eq!(current.external_id.as_deref(), Some("session-after"));
        assert_eq!(current.title.as_deref(), Some("old title"));
    }

    #[tokio::test]
    async fn refresh_codex_auto_title_candidate_rechecks_original_title_at_write_time() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-index-title-race").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("candidate title".into()),
            None,
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "session-title-race", &[])
            .await
            .expect("set external id");
        let stale_candidate = conversation::Entity::find_by_id(row.id)
            .one(&db.conn)
            .await
            .expect("query candidate")
            .expect("candidate exists");

        refresh_auto_title(&db.conn, row.id, "newer automatic title".into())
            .await
            .expect("apply concurrent automatic title");
        let wrote = refresh_codex_auto_title_candidate(
            &db.conn,
            &stale_candidate,
            "stale session index title",
        )
        .await
        .expect("conditional refresh");

        assert!(!wrote, "a stale candidate must not overwrite a newer title");
        let current = get_by_id(&db.conn, row.id).await.expect("read current row");
        assert_eq!(current.title.as_deref(), Some("newer automatic title"));
    }

    #[tokio::test]
    async fn refresh_codex_auto_title_candidate_rechecks_deleted_at_at_write_time() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-index-delete-race").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("candidate title".into()),
            None,
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "session-delete-race", &[])
            .await
            .expect("set external id");
        let stale_candidate = conversation::Entity::find_by_id(row.id)
            .one(&db.conn)
            .await
            .expect("query candidate")
            .expect("candidate exists");

        soft_delete(&db.conn, row.id)
            .await
            .expect("concurrently delete candidate");
        let wrote = refresh_codex_auto_title_candidate(
            &db.conn,
            &stale_candidate,
            "stale session index title",
        )
        .await
        .expect("conditional refresh");

        assert!(!wrote, "a stale candidate must not update a deleted row");
        let current = conversation::Entity::find_by_id(row.id)
            .one(&db.conn)
            .await
            .expect("read current row")
            .expect("soft-deleted row remains persisted");
        assert!(current.deleted_at.is_some());
        assert_eq!(current.title.as_deref(), Some("candidate title"));
    }

    #[tokio::test]
    async fn refresh_codex_auto_title_candidate_rechecks_title_lock_at_write_time() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-index-lock-race").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("same manual title".into()),
            None,
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "session-lock-race", &[])
            .await
            .expect("set external id");
        let stale_candidate = conversation::Entity::find_by_id(row.id)
            .one(&db.conn)
            .await
            .expect("query candidate")
            .expect("candidate exists");

        update_title(&db.conn, row.id, "same manual title".into())
            .await
            .expect("lock title without changing its value");
        let wrote = refresh_codex_auto_title_candidate(
            &db.conn,
            &stale_candidate,
            "stale session index title",
        )
        .await
        .expect("conditional refresh");

        assert!(
            !wrote,
            "a stale candidate must not overwrite a locked title"
        );
        let current = get_by_id(&db.conn, row.id).await.expect("read current row");
        assert!(current.title_locked);
        assert_eq!(current.title.as_deref(), Some("same manual title"));
    }

    #[tokio::test]
    async fn refresh_codex_auto_title_candidate_rechecks_folder_deletion_at_write_time() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-index-folder-race").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::Codex,
            Some("old title".into()),
            None,
        )
        .await
        .expect("create");
        bind_external_id(&db.conn, row.id, "session-folder-race", &[])
            .await
            .expect("set external id");
        let stale_candidate = conversation::Entity::find_by_id(row.id)
            .one(&db.conn)
            .await
            .expect("query candidate")
            .expect("candidate exists");

        crate::db::service::folder_service::soft_delete_folder(&db.conn, folder)
            .await
            .expect("soft delete folder");
        let wrote =
            refresh_codex_auto_title_candidate(&db.conn, &stale_candidate, "index title").await;

        assert!(
            !wrote.expect("conditional refresh"),
            "a row whose folder was deleted mid-refresh must not be rewritten (and so must not be broadcast)"
        );
        let current = get_by_id(&db.conn, row.id).await.expect("read current row");
        assert_eq!(current.title.as_deref(), Some("old title"));
    }

    #[tokio::test]
    async fn refresh_codex_auto_title_candidate_adopts_a_title_over_null() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-codex-index-null-title").await;
        let row = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("create");
        bind_external_id(&db.conn, row.id, "session-null-title", &[])
            .await
            .expect("set external id");
        let candidate = conversation::Entity::find_by_id(row.id)
            .one(&db.conn)
            .await
            .expect("query candidate")
            .expect("candidate exists");
        assert!(candidate.title.is_none(), "fixture must start titleless");

        assert!(
            refresh_codex_auto_title_candidate(&db.conn, &candidate, "first Codex title")
                .await
                .expect("conditional refresh"),
            "the IS NULL branch of the observed-title CAS must still write"
        );
        assert_eq!(
            get_by_id(&db.conn, row.id)
                .await
                .expect("read current row")
                .title
                .as_deref(),
            Some("first Codex title")
        );

        // ...and once a title exists, the same stale (title = NULL) candidate
        // must no longer match.
        assert!(
            !refresh_codex_auto_title_candidate(&db.conn, &candidate, "second Codex title")
                .await
                .expect("conditional refresh"),
            "a stale titleless candidate must not clobber the title it just wrote"
        );
    }

    #[tokio::test]
    async fn refresh_codex_auto_titles_skips_rows_the_sidebar_list_hides() {
        let db = fresh_in_memory_db().await;
        let live_folder = seed_folder(&db, "/tmp/codeg-codex-index-visible").await;
        let dead_folder = seed_folder(&db, "/tmp/codeg-codex-index-hidden").await;

        let visible = create(
            &db.conn,
            live_folder,
            AgentType::Codex,
            Some("old visible".into()),
            None,
        )
        .await
        .expect("create visible");
        bind_external_id(&db.conn, visible.id, "session-visible", &[])
            .await
            .expect("set visible external id");

        let in_dead_folder = create(
            &db.conn,
            dead_folder,
            AgentType::Codex,
            Some("old hidden".into()),
            None,
        )
        .await
        .expect("create hidden");
        bind_external_id(&db.conn, in_dead_folder.id, "session-hidden", &[])
            .await
            .expect("set hidden external id");
        crate::db::service::folder_service::soft_delete_folder(&db.conn, dead_folder)
            .await
            .expect("soft delete folder");

        let loop_row = create(
            &db.conn,
            live_folder,
            AgentType::Codex,
            Some("old loop".into()),
            None,
        )
        .await
        .expect("create loop row");
        bind_external_id(&db.conn, loop_row.id, "session-loop", &[])
            .await
            .expect("set loop external id");
        // No public write path mints kind='loop' yet, so flip it directly.
        let mut active: conversation::ActiveModel = conversation::Entity::find_by_id(loop_row.id)
            .one(&db.conn)
            .await
            .expect("query loop row")
            .expect("loop row exists")
            .into();
        active.kind = Set(ConversationKind::Loop);
        active.update(&db.conn).await.expect("flip kind");

        let titles = HashMap::from([
            ("session-visible".to_string(), "new visible".to_string()),
            ("session-hidden".to_string(), "new hidden".to_string()),
            ("session-loop".to_string(), "new loop".to_string()),
        ]);

        let refreshed = refresh_codex_auto_titles(&db.conn, &titles).await;

        assert_eq!(
            refreshed,
            vec![visible.id],
            "only rows `list_all` would return may be refreshed — every refreshed id is broadcast as a sidebar upsert"
        );
        assert_eq!(
            get_by_id(&db.conn, in_dead_folder.id)
                .await
                .expect("read hidden row")
                .title
                .as_deref(),
            Some("old hidden")
        );
        assert_eq!(
            get_by_id(&db.conn, loop_row.id)
                .await
                .expect("read loop row")
                .title
                .as_deref(),
            Some("old loop")
        );
    }

    #[tokio::test]
    async fn out_of_turn_activity_moves_forward_once_per_turn() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-out-of-turn").await;
        let parent = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("t".into()),
            None,
        )
        .await
        .expect("parent");
        let before = parent.updated_at;

        // A message from another session lands: the row moves to its time.
        let turn = before + chrono::Duration::minutes(5);
        assert!(record_out_of_turn_activity(&db.conn, parent.id, turn)
            .await
            .expect("bump"));
        let summary = get_by_id(&db.conn, parent.id).await.expect("get");
        assert_eq!(summary.updated_at, turn);
        assert_eq!(summary.created_at, parent.created_at);

        // The same turn reported again, or an older one, writes nothing.
        for at in [turn, before] {
            assert!(!record_out_of_turn_activity(&db.conn, parent.id, at)
                .await
                .expect("no-op"));
        }

        // The agent's reply is the next turn: it moves the row again.
        let reply = turn + chrono::Duration::seconds(40);
        assert!(record_out_of_turn_activity(&db.conn, parent.id, reply)
            .await
            .expect("reply"));
        assert_eq!(
            get_by_id(&db.conn, parent.id).await.unwrap().updated_at,
            reply
        );

        // A delegation child and a deleted row are left alone.
        let child = create_with_delegation(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            None,
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "tu-out-of-turn".into(),
                delegation_call_id: "call-out-of-turn".into(),
                assistant: None,
            }),
        )
        .await
        .expect("child");
        let later = reply + chrono::Duration::hours(1);
        assert!(!record_out_of_turn_activity(&db.conn, child.id, later)
            .await
            .expect("child"));
        soft_delete(&db.conn, parent.id).await.expect("delete");
        assert!(!record_out_of_turn_activity(&db.conn, parent.id, later)
            .await
            .expect("deleted"));
    }

    #[tokio::test]
    async fn mark_viewed_moves_forward_and_leaves_activity_alone() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-viewed").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("v".into()),
            None,
        )
        .await
        .expect("create");
        assert_eq!(row.last_viewed_at, None, "a new row was never viewed");
        let updated_before = row.updated_at;

        let first = updated_before + chrono::Duration::minutes(1);
        assert!(mark_viewed(&db.conn, row.id, first).await.expect("view"));
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.last_viewed_at, Some(first));
        assert_eq!(
            summary.updated_at, updated_before,
            "a view is not activity: updated_at must not move"
        );

        // A late or repeated report never moves the view back.
        for at in [first, updated_before] {
            assert!(!mark_viewed(&db.conn, row.id, at).await.expect("no-op"));
        }
        let second = first + chrono::Duration::minutes(3);
        assert!(mark_viewed(&db.conn, row.id, second).await.expect("again"));
        assert_eq!(
            get_by_id(&db.conn, row.id).await.unwrap().last_viewed_at,
            Some(second)
        );

        // Activity does not touch the view either.
        let turn = second + chrono::Duration::minutes(1);
        assert!(record_out_of_turn_activity(&db.conn, row.id, turn)
            .await
            .expect("bump"));
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(
            (summary.updated_at, summary.last_viewed_at),
            (turn, Some(second))
        );

        soft_delete(&db.conn, row.id).await.expect("delete");
        assert!(
            !mark_viewed(&db.conn, row.id, turn + chrono::Duration::minutes(1))
                .await
                .expect("deleted")
        );
    }

    #[tokio::test]
    async fn refresh_external_activity_moves_forward_only() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-activity").await;
        let row = create(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            Some("kept".into()),
            None,
        )
        .await
        .expect("create");
        let created_at = row.created_at;
        let before = row.updated_at;

        // The session kept running in the agent's own CLI after import.
        let later = before + chrono::Duration::hours(2);
        assert!(
            refresh_external_activity(&db.conn, row.id, later, 7)
                .await
                .expect("newer"),
            "newer transcript activity must be adopted"
        );
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.updated_at, later);
        assert_eq!(summary.message_count, 7);
        assert_eq!(
            summary.created_at, created_at,
            "created_at is the import/creation time and must not move"
        );
        assert_eq!(summary.title.as_deref(), Some("kept"));

        // Re-scanning the same (or an older) transcript must not move the row
        // back or re-order a sidebar sorted by recency.
        for (at, label) in [(later, "identical"), (before, "older")] {
            assert!(
                !refresh_external_activity(&db.conn, row.id, at, 1)
                    .await
                    .expect("no-op"),
                "{label} activity must be a no-op"
            );
        }
        let summary = get_by_id(&db.conn, row.id).await.expect("get");
        assert_eq!(summary.updated_at, later);
        assert_eq!(summary.message_count, 7, "a no-op must not resync counts");
    }

    #[tokio::test]
    async fn refresh_external_activity_skips_deleted_and_child_rows() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/codeg-activity-guards").await;
        let parent = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("parent");
        let child = create_with_delegation(
            &db.conn,
            folder,
            AgentType::ClaudeCode,
            None,
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "tu-activity".into(),
                delegation_call_id: "call-activity".into(),
                assistant: None,
            }),
        )
        .await
        .expect("child");
        let deleted = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("deleted");
        soft_delete(&db.conn, deleted.id)
            .await
            .expect("soft delete");

        let later = Utc::now() + chrono::Duration::hours(1);
        assert!(
            !refresh_external_activity(&db.conn, child.id, later, 9)
                .await
                .expect("child"),
            "a delegation child is not a sidebar row"
        );
        assert!(
            !refresh_external_activity(&db.conn, deleted.id, later, 9)
                .await
                .expect("deleted"),
            "a soft-deleted conversation must never be half-resurrected"
        );

        for id in [child.id, deleted.id] {
            let raw = conversation::Entity::find_by_id(id)
                .one(&db.conn)
                .await
                .expect("query")
                .expect("row present");
            assert_eq!(raw.message_count, 0, "row {id} untouched");
        }
    }

    #[tokio::test]
    async fn create_paths_write_expected_kinds() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/kinds").await;

        let regular = create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
            .await
            .expect("regular");
        assert_eq!(regular.kind, ConversationKind::Regular);

        let chat = create_chat(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
            .await
            .expect("chat");
        assert_eq!(chat.kind, ConversationKind::Chat);

        let child = create_with_delegation(
            &db.conn,
            folder_id,
            AgentType::Codex,
            None,
            None,
            Some(DelegationLink {
                parent_conversation_id: regular.id,
                parent_tool_use_id: "tu-kind".into(),
                delegation_call_id: "call-kind".into(),
                assistant: None,
            }),
        )
        .await
        .expect("delegate");
        assert_eq!(child.kind, ConversationKind::Delegate);
        assert_eq!(child.parent_id, Some(regular.id));
    }

    #[tokio::test]
    async fn list_all_excludes_loop_kind_rows() {
        let db = fresh_in_memory_db().await;
        let folder_id = seed_folder(&db, "/tmp/loop-filter").await;
        let keep = create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("keep".into()),
            None,
        )
        .await
        .expect("keep");
        let hide = create(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("hide".into()),
            None,
        )
        .await
        .expect("hide");
        // No public write path mints kind='loop' yet (reserved for the loop
        // engine), so flip the row directly to exercise the filter.
        let mut active: conversation::ActiveModel = hide.into();
        active.kind = Set(ConversationKind::Loop);
        active.update(&db.conn).await.expect("flip kind");

        let rows = list_all(&db.conn, None, None, None, None, None, false)
            .await
            .expect("list");
        assert!(rows.iter().any(|r| r.id == keep.id), "regular row stays");
        assert!(
            !rows.iter().any(|r| r.title.as_deref() == Some("hide")),
            "loop row must be excluded"
        );
    }

    // ── Turn state ────────────────────────────────────────────────────────

    use crate::db::entities::conversation::ConversationTurnState;

    async fn turn_state_of(db: &crate::db::AppDatabase, id: i32) -> Option<ConversationTurnState> {
        conversation::Entity::find_by_id(id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("row present")
            .turn_state
    }

    #[tokio::test]
    async fn startup_sweep_interrupts_running_turns_and_nothing_else() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/turn-sweep").await;
        let new_row = |title: &'static str| {
            let conn = db.conn.clone();
            async move {
                create(
                    &conn,
                    folder,
                    AgentType::ClaudeCode,
                    Some(title.into()),
                    None,
                )
                .await
                .expect("row")
                .id
            }
        };
        let running = new_row("running").await;
        let idle = new_row("idle").await;
        let already = new_row("already interrupted").await;
        assert!(mark_turn_running(&db.conn, running).await.unwrap());
        assert!(mark_turn_running(&db.conn, already).await.unwrap());
        assert!(mark_turn_interrupted(&db.conn, already).await.unwrap());
        let updated_before = get_by_id(&db.conn, running).await.unwrap().updated_at;

        assert_eq!(interrupt_orphaned_turns(&db.conn).await.unwrap(), 1);
        assert_eq!(
            turn_state_of(&db, running).await,
            Some(ConversationTurnState::Interrupted),
            "a turn still running at startup was cut off by the last exit"
        );
        assert_eq!(turn_state_of(&db, idle).await, None);
        assert_eq!(
            turn_state_of(&db, already).await,
            Some(ConversationTurnState::Interrupted)
        );
        assert_eq!(
            get_by_id(&db.conn, running).await.unwrap().updated_at,
            updated_before,
            "the sweep is bookkeeping, not activity"
        );
        // Idempotent: a second start finds nothing left running.
        assert_eq!(interrupt_orphaned_turns(&db.conn).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn interrupted_mark_is_only_set_from_running() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/turn-cas").await;
        let row = create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("row");
        assert!(
            !mark_turn_interrupted(&db.conn, row.id).await.unwrap(),
            "no turn ran, so none was cut off"
        );
        mark_turn_running(&db.conn, row.id).await.unwrap();
        assert!(finish_turn(&db.conn, row.id, None).await.unwrap());
        assert!(
            !mark_turn_interrupted(&db.conn, row.id).await.unwrap(),
            "a turn that ended cannot be interrupted afterwards"
        );
        assert_eq!(turn_state_of(&db, row.id).await, None);
    }

    #[tokio::test]
    async fn finish_turn_without_a_status_skips_a_settled_row() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/turn-finish").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("row");
        // A repeated `TurnComplete{cancelled}` on a turn that already ended.
        assert!(!finish_turn(&db.conn, row.id, None).await.unwrap());
        // With a status it is the TurnComplete transition and always writes.
        let review = Some(conversation::ConversationStatus::PendingReview);
        assert!(finish_turn(&db.conn, row.id, review).await.unwrap());
        assert_eq!(
            get_by_id(&db.conn, row.id).await.unwrap().status,
            "pending_review"
        );
    }

    #[tokio::test]
    async fn heartbeat_only_touches_a_running_turn_and_only_forward() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/turn-heartbeat").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("row");
        let later = Utc::now() + chrono::Duration::minutes(5);
        assert!(
            !touch_running_turn(&db.conn, row.id, later).await.unwrap(),
            "no turn is running"
        );

        mark_turn_running(&db.conn, row.id).await.unwrap();
        assert!(touch_running_turn(&db.conn, row.id, later).await.unwrap());
        assert_eq!(get_by_id(&db.conn, row.id).await.unwrap().updated_at, later);
        let earlier = later - chrono::Duration::minutes(1);
        assert!(
            !touch_running_turn(&db.conn, row.id, earlier).await.unwrap(),
            "never backwards"
        );

        mark_turn_interrupted(&db.conn, row.id).await.unwrap();
        let even_later = later + chrono::Duration::minutes(1);
        assert!(
            !touch_running_turn(&db.conn, row.id, even_later)
                .await
                .unwrap(),
            "a late event after the turn was cut off must not bump"
        );
    }

    #[tokio::test]
    async fn settling_by_hand_clears_an_interrupted_mark_but_not_a_running_turn() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/turn-dismiss").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("row");
        mark_turn_running(&db.conn, row.id).await.unwrap();
        assert!(
            !clear_interrupted_turn(&db.conn, row.id).await.unwrap(),
            "a running turn is not the user's to dismiss"
        );
        assert_eq!(
            turn_state_of(&db, row.id).await,
            Some(ConversationTurnState::Running)
        );
        mark_turn_interrupted(&db.conn, row.id).await.unwrap();
        assert!(clear_interrupted_turn(&db.conn, row.id).await.unwrap());
        assert_eq!(turn_state_of(&db, row.id).await, None);
    }

    #[tokio::test]
    async fn summary_carries_the_turn_state() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/turn-summary").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("row");
        let json = serde_json::to_value(get_by_id(&db.conn, row.id).await.unwrap()).unwrap();
        assert_eq!(
            json["turn_state"],
            serde_json::Value::Null,
            "always present, so a client can tell `none` from an older server"
        );
        mark_turn_running(&db.conn, row.id).await.unwrap();
        mark_turn_interrupted(&db.conn, row.id).await.unwrap();
        let json = serde_json::to_value(get_by_id(&db.conn, row.id).await.unwrap()).unwrap();
        assert_eq!(json["turn_state"], "interrupted");
    }

    // ── Selector record ───────────────────────────────────────────────

    fn selection(
        mode: Option<&str>,
        composer: Option<&str>,
        values: &[(&str, &str)],
    ) -> ConversationSelection {
        ConversationSelection {
            mode_id: mode.map(String::from),
            composer_mode_id: composer.map(String::from),
            config_values: values
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
        }
    }

    #[tokio::test]
    async fn a_selector_write_round_trips_and_merges() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/selector-rt").await;
        let row = create(&db.conn, folder, AgentType::ClaudeCode, None, None)
            .await
            .unwrap();
        assert_eq!(get_selector_state(&db.conn, row.id).await.unwrap(), None);

        let wrote = set_selector_state(
            &db.conn,
            row.id,
            &selection(
                Some("default"),
                Some("plan"),
                &[("model", "opus"), ("effort", "max")],
            ),
        )
        .await
        .unwrap();
        assert!(wrote);
        assert_eq!(
            get_selector_state(&db.conn, row.id).await.unwrap(),
            Some(selection(
                Some("default"),
                Some("plan"),
                &[("model", "opus"), ("effort", "max")]
            ))
        );

        // A later write replaces what it names and keeps the config values it
        // doesn't (an option the agent stopped offering for a while); the
        // composer's pick is taken as written, a cleared one included.
        set_selector_state(
            &db.conn,
            row.id,
            &selection(Some("plan"), None, &[("effort", "low")]),
        )
        .await
        .unwrap();
        assert_eq!(
            get_selector_state(&db.conn, row.id).await.unwrap(),
            Some(selection(
                Some("plan"),
                None,
                &[("model", "opus"), ("effort", "low")]
            ))
        );

        // Writing what is already stored is a no-op, and so is an empty write.
        assert!(
            !set_selector_state(&db.conn, row.id, &selection(Some("plan"), None, &[]))
                .await
                .unwrap()
        );
        assert!(
            !set_selector_state(&db.conn, row.id, &selection(None, None, &[]))
                .await
                .unwrap()
        );

        // A deleted row is never written.
        soft_delete(&db.conn, row.id).await.unwrap();
        assert!(
            !set_selector_state(&db.conn, row.id, &selection(Some("x"), None, &[]))
                .await
                .unwrap()
        );
    }

    #[test]
    fn an_unreadable_or_empty_selector_document_reads_as_nothing_recorded() {
        assert_eq!(recorded_selection(None), None);
        assert_eq!(recorded_selection(Some("not json")), None);
        assert_eq!(recorded_selection(Some("{}")), None);
        assert_eq!(
            recorded_selection(Some(r#"{"modeId":"plan","configValues":{"effort":"max"}}"#)),
            Some(selection(Some("plan"), None, &[("effort", "max")]))
        );
        assert_eq!(
            recorded_selection(Some(r#"{"composerModeId":"plan"}"#)),
            Some(selection(None, Some("plan"), &[]))
        );
    }

    // -- relocation (move to project / worktree re-parent) -------------------

    async fn raw(conn: &DatabaseConnection, id: i32) -> conversation::Model {
        conversation::Entity::find_by_id(id)
            .one(conn)
            .await
            .expect("query")
            .expect("row")
    }

    async fn tree_move(
        conn: &DatabaseConnection,
        root_id: i32,
        target: i32,
        target_path: &str,
    ) -> RelocateOutcome {
        relocate_conversations(
            conn,
            RelocateSelection::Tree { root_id },
            target,
            target_path,
            RelocateOptions {
                touch_updated_at: false,
            },
        )
        .await
        .expect("relocate")
    }

    #[test]
    fn effective_origin_follows_the_session_not_the_folder() {
        // Never moved: the session was recorded where the row lived.
        assert_eq!(
            effective_origin_after_move(None, "/x", "/y").as_deref(),
            Some("/x")
        );
        // Moved before: the session is still at the first place.
        assert_eq!(
            effective_origin_after_move(Some("/x"), "/w", "/y").as_deref(),
            Some("/x")
        );
        // Back where it started: nothing to remember (trailing slash ignored).
        assert_eq!(effective_origin_after_move(Some("/x"), "/w", "/x/"), None);
        assert_eq!(effective_origin_after_move(None, "/x", "/x"), None);
        // An empty stored value counts as unset.
        assert_eq!(
            effective_origin_after_move(Some(""), "/x", "/y").as_deref(),
            Some("/x")
        );
    }

    #[tokio::test]
    async fn tree_move_takes_the_same_folder_subtree_and_leaves_the_rest() {
        let db = fresh_in_memory_db().await;
        let from = seed_folder(&db, "/tmp/codeg-move-from").await;
        let to = seed_folder(&db, "/tmp/codeg-move-to").await;
        let elsewhere = seed_folder(&db, "/tmp/codeg-move-elsewhere").await;
        let (root, child) = seed_parent_with_child(&db.conn, from).await;
        // A grandchild in the same folder moves too.
        let grandchild = create_with_delegation(
            &db.conn,
            from,
            AgentType::Codex,
            None,
            None,
            Some(DelegationLink {
                parent_conversation_id: child,
                parent_tool_use_id: "tu-2".into(),
                delegation_call_id: "call-2".into(),
                assistant: None,
            }),
        )
        .await
        .expect("grandchild")
        .id;
        // A child delegated into another folder stays there.
        let remote = create_with_delegation(
            &db.conn,
            elsewhere,
            AgentType::Codex,
            None,
            None,
            Some(DelegationLink {
                parent_conversation_id: root,
                parent_tool_use_id: "tu-3".into(),
                delegation_call_id: "call-3".into(),
                assistant: None,
            }),
        )
        .await
        .expect("remote child")
        .id;
        let before = raw(&db.conn, root).await.updated_at;

        let outcome = tree_move(&db.conn, root, to, "/tmp/codeg-move-to").await;
        let RelocateOutcome::Moved(rows) = outcome else {
            panic!("expected a move, got {outcome:?}");
        };
        let mut ids: Vec<i32> = rows.iter().map(|r| r.id).collect();
        ids.sort_unstable();
        let mut expected = vec![root, child, grandchild];
        expected.sort_unstable();
        assert_eq!(ids, expected);
        assert!(rows.iter().all(|r| r.from_folder_id == from && !r.was_chat));

        for id in [root, child, grandchild] {
            let row = raw(&db.conn, id).await;
            assert_eq!(row.folder_id, to);
            assert_eq!(row.origin_cwd.as_deref(), Some("/tmp/codeg-move-from"));
        }
        assert_eq!(raw(&db.conn, child).await.kind, ConversationKind::Delegate);
        assert_eq!(
            raw(&db.conn, root).await.updated_at,
            before,
            "a user's move is not activity"
        );
        let remote_row = raw(&db.conn, remote).await;
        assert_eq!(remote_row.folder_id, elsewhere);
        assert_eq!(remote_row.origin_cwd, None);
    }

    #[tokio::test]
    async fn tree_move_turns_a_chat_root_into_a_regular_conversation() {
        let db = fresh_in_memory_db().await;
        let chat_folder = crate::db::service::folder_service::add_chat_folder(
            &db.conn,
            "/data/chat-sessions/2026-11-12/abc",
        )
        .await
        .expect("chat folder")
        .id;
        let to = seed_folder(&db, "/tmp/codeg-move-chat-to").await;
        let chat = create_chat(&db.conn, chat_folder, AgentType::ClaudeCode, None, None)
            .await
            .expect("chat");

        let RelocateOutcome::Moved(rows) =
            tree_move(&db.conn, chat.id, to, "/tmp/codeg-move-chat-to").await
        else {
            panic!("chat root should move");
        };
        assert_eq!(
            rows,
            vec![RelocatedRow {
                id: chat.id,
                from_folder_id: chat_folder,
                was_chat: true,
            }]
        );
        let row = raw(&db.conn, chat.id).await;
        assert_eq!(row.kind, ConversationKind::Regular);
        assert_eq!(row.folder_id, to);
        assert_eq!(
            row.origin_cwd.as_deref(),
            Some("/data/chat-sessions/2026-11-12/abc")
        );
    }

    #[tokio::test]
    async fn tree_move_skips_what_it_must_not_move() {
        let db = fresh_in_memory_db().await;
        let from = seed_folder(&db, "/tmp/codeg-move-skip-from").await;
        let to = seed_folder(&db, "/tmp/codeg-move-skip-to").await;
        let (_root, child) = seed_parent_with_child(&db.conn, from).await;
        let deleted = create(&db.conn, from, AgentType::ClaudeCode, None, None)
            .await
            .unwrap()
            .id;
        soft_delete(&db.conn, deleted).await.unwrap();
        let looped = create(&db.conn, from, AgentType::ClaudeCode, None, None)
            .await
            .unwrap();
        let mut active: conversation::ActiveModel = looped.clone().into();
        active.kind = Set(ConversationKind::Loop);
        active.update(&db.conn).await.unwrap();
        let home = create(&db.conn, to, AgentType::ClaudeCode, None, None)
            .await
            .unwrap()
            .id;

        let path = "/tmp/codeg-move-skip-to";
        assert_eq!(
            tree_move(&db.conn, 9999, to, path).await,
            RelocateOutcome::Skipped(RelocateSkip::NotFound)
        );
        assert_eq!(
            tree_move(&db.conn, deleted, to, path).await,
            RelocateOutcome::Skipped(RelocateSkip::NotFound)
        );
        assert_eq!(
            tree_move(&db.conn, child, to, path).await,
            RelocateOutcome::Skipped(RelocateSkip::NotMovable)
        );
        assert_eq!(
            tree_move(&db.conn, looped.id, to, path).await,
            RelocateOutcome::Skipped(RelocateSkip::NotMovable)
        );
        assert_eq!(
            tree_move(&db.conn, home, to, path).await,
            RelocateOutcome::Skipped(RelocateSkip::AlreadyThere)
        );
        assert_eq!(raw(&db.conn, child).await.folder_id, from);
        assert_eq!(raw(&db.conn, looped.id).await.folder_id, from);

        // A target closed (or removed) after the caller checked it is refused
        // inside the transaction; nothing moves.
        let movable = create(&db.conn, from, AgentType::ClaudeCode, None, None)
            .await
            .unwrap()
            .id;
        crate::db::service::folder_service::set_folder_open(&db.conn, to, false)
            .await
            .unwrap();
        assert_eq!(
            tree_move(&db.conn, movable, to, path).await,
            RelocateOutcome::Skipped(RelocateSkip::TargetUnavailable)
        );
        crate::db::service::folder_service::set_folder_open(&db.conn, to, true)
            .await
            .unwrap();
        crate::db::service::folder_service::soft_delete_folder(&db.conn, to)
            .await
            .unwrap();
        assert_eq!(
            tree_move(&db.conn, movable, to, path).await,
            RelocateOutcome::Skipped(RelocateSkip::TargetUnavailable)
        );
        assert_eq!(raw(&db.conn, movable).await.folder_id, from);
    }

    #[tokio::test]
    async fn worktree_reparent_keeps_the_first_origin_and_clears_it_at_home() {
        let db = fresh_in_memory_db().await;
        let x = seed_folder(&db, "/tmp/codeg-origin-x").await;
        let p = seed_folder(&db, "/tmp/codeg-origin-p").await;
        let w = seed_folder(&db, "/tmp/codeg-origin-w").await;
        let from_x = create(&db.conn, x, AgentType::ClaudeCode, None, None)
            .await
            .unwrap()
            .id;
        let from_p = create(&db.conn, p, AgentType::ClaudeCode, None, None)
            .await
            .unwrap()
            .id;
        let born_in_w = create(&db.conn, w, AgentType::ClaudeCode, None, None)
            .await
            .unwrap()
            .id;
        // X → W and P → W by the user…
        tree_move(&db.conn, from_x, w, "/tmp/codeg-origin-w").await;
        tree_move(&db.conn, from_p, w, "/tmp/codeg-origin-w").await;
        let before = raw(&db.conn, born_in_w).await.updated_at;

        // …then W is removed and everything in it goes back to P.
        let moved = reparent_folder_conversations(&db.conn, w, p, "/tmp/codeg-origin-w")
            .await
            .unwrap();
        assert_eq!(moved, 3);

        let x_row = raw(&db.conn, from_x).await;
        assert_eq!(x_row.folder_id, p);
        assert_eq!(
            x_row.origin_cwd.as_deref(),
            Some("/tmp/codeg-origin-x"),
            "the session is still where it was first recorded"
        );
        assert_eq!(
            raw(&db.conn, from_p).await.origin_cwd,
            None,
            "back at its first folder, there is nothing to remember"
        );
        let w_row = raw(&db.conn, born_in_w).await;
        assert_eq!(w_row.origin_cwd.as_deref(), Some("/tmp/codeg-origin-w"));
        assert!(
            w_row.updated_at >= before,
            "the worktree re-parent keeps bumping updated_at"
        );
    }

    #[tokio::test]
    async fn live_origin_cwds_skip_deleted_rows() {
        let db = fresh_in_memory_db().await;
        let x = seed_folder(&db, "/tmp/codeg-origins-x").await;
        let y = seed_folder(&db, "/tmp/codeg-origins-y").await;
        let kept = create(&db.conn, x, AgentType::ClaudeCode, None, None)
            .await
            .unwrap()
            .id;
        let gone = create(&db.conn, x, AgentType::Codex, None, None)
            .await
            .unwrap()
            .id;
        create(&db.conn, x, AgentType::Gemini, None, None)
            .await
            .unwrap();
        tree_move(&db.conn, kept, y, "/tmp/codeg-origins-y").await;
        tree_move(&db.conn, gone, y, "/tmp/codeg-origins-y").await;
        soft_delete(&db.conn, gone).await.unwrap();

        assert_eq!(
            list_live_origin_cwds(&db.conn).await.unwrap(),
            vec!["/tmp/codeg-origins-x".to_string()]
        );
    }
}
