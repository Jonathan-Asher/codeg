use std::collections::BTreeMap;
use std::sync::Arc;

use axum::{
    extract::Extension,
    http::{header, HeaderValue},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;

use crate::acp::error::AcpError;
use crate::acp::opencode_plugins::PluginList;
use crate::acp::preflight::PreflightResult;
use crate::acp::types::{
    AcpAgentInfo, AcpAgentStatus, AgentDiagnosticsReport, AgentSkillContent, AgentSkillItem,
    AgentSkillLayout, AgentSkillScope, AgentSkillsListResult, ConnectionInfo, ForkResultInfo,
};
use crate::app_error::{AppCommandError, AppErrorCode};
use crate::app_state::AppState;
use crate::commands::acp as acp_commands;
use crate::commands::custom_agents as custom_agent_commands;
use crate::commands::deepseek_settings as deepseek_settings_commands;
use crate::models::agent::AgentType;
use crate::web::live_images;
use crate::web::ws_frame_cap::{
    to_snapshot_text, HTTP_SNAPSHOT_BYTES, HTTP_SNAPSHOT_WITHOUT_LIVE_BYTES,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTypeParams {
    pub agent_type: AgentType,
}

pub async fn acp_get_agent_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AgentTypeParams>,
) -> Result<Json<AcpAgentStatus>, AppCommandError> {
    let db = &state.db;
    let result = acp_commands::acp_get_agent_status_core(params.agent_type, db)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

pub async fn acp_list_agents(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<AcpAgentInfo>>, AppCommandError> {
    let db = &state.db;
    let result = acp_commands::acp_list_agents_core(db)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpEnvDiagnosticsParams {
    #[serde(default)]
    pub agent_type: Option<AgentType>,
}

pub async fn acp_env_diagnostics(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpEnvDiagnosticsParams>,
) -> Result<Json<AgentDiagnosticsReport>, AppCommandError> {
    let db = &state.db;
    let result = acp_commands::acp_env_diagnostics_core(db, params.agent_type)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConnectParams {
    pub agent_type: AgentType,
    pub working_dir: Option<String>,
    pub session_id: Option<String>,
    #[serde(default)]
    pub preferred_mode_id: Option<String>,
    #[serde(default)]
    pub preferred_config_values: Option<BTreeMap<String, String>>,
    /// A Quick Ask private question: ask the agent not to keep a transcript.
    #[serde(default)]
    pub ephemeral: Option<bool>,
    /// The user saw that another process runs the session and chose to
    /// connect anyway (see `acp::outside_writer`).
    #[serde(default)]
    pub allow_outside_writer: Option<bool>,
    /// The conversation this connect opens, when it is an existing one: its
    /// stored selection wins over the client's default (codeg#1179). Older
    /// clients omit it and fall back to the session-id lookup.
    #[serde(default)]
    pub conversation_id: Option<i32>,
}

pub async fn acp_connect(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpConnectParams>,
) -> Result<Json<String>, AppCommandError> {
    let db = &state.db;

    let mut runtime_env = acp_commands::build_session_runtime_env(
        db,
        params.agent_type,
        params.session_id.as_deref(),
        &state.data_dir,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    if params.ephemeral.unwrap_or(false) {
        crate::acp::session_persistence::SessionPersistence::mark_off(&mut runtime_env);
    }

    // Guard: the session page must never trigger a download or install.
    // If the agent isn't ready, return SdkNotInstalled here so the frontend
    // can prompt the user to install it from Agent Settings.
    acp_commands::verify_agent_installed(params.agent_type)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;

    // A session whose history the agent deleted is not resumed: the attempt
    // could only fail to load it (see `commands::lost_history`).
    crate::commands::lost_history::refuse_lost_history(
        &db.conn,
        params.agent_type,
        params.session_id.as_deref(),
        &runtime_env,
    )
    .await
    .map_err(|e| AppCommandError::not_found(e.to_string()))?;

    let emitter = state.emitter.clone();
    // Detached: return as soon as the connection exists and let the client
    // follow the attach over its event stream. A resume can outlast any HTTP
    // timeout between here and the client (a remote workspace caps requests
    // at 30 s), and a dropped request used to surface a healthy-but-slow
    // attach as a failed connect.
    //
    // Run in a task of its own, so a client that goes away mid-request (the
    // HTTP future is dropped with it) cannot cut the establishment short
    // between the dedup lookup and the spawn: whatever this request started
    // finishes and lands in the connection map, where the client's retry finds
    // and shares it.
    //
    // A resume re-establishes the conversation's own selection, not the
    // client's default (see `acp_commands::resolve_connect_selection`).
    let spawn_state = Arc::clone(&state);
    let outside_writer = acp_commands::outside_writer_policy(params.allow_outside_writer);
    let spawned = tokio::spawn(async move {
        acp_commands::spawn_and_bind_conversation_selection(
            &spawn_state.connection_manager,
            &spawn_state.db.conn,
            params.agent_type,
            params.working_dir,
            params.session_id,
            runtime_env,
            "web".to_string(),
            emitter,
            params.conversation_id,
            params.preferred_mode_id,
            params.preferred_config_values.unwrap_or_default(),
            acp_commands::ConnectSpawn::Detached(outside_writer),
        )
        .await
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
    .map_err(|e| {
        let message = e.to_string();
        // Another process runs the session: the client waits for it, which
        // is no server fault (409, like a turn already in progress).
        match e {
            AcpError::SessionRunningElsewhere { .. } => {
                AppCommandError::new(AppErrorCode::SessionRunningElsewhere, message)
            }
            _ => AppCommandError::task_execution_failed(message),
        }
    })?;
    // A connection that ended before it could be bound is reported like a
    // closed one: the web client's attach needs a live connection.
    spawned
        .bound
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    let connection_id = spawned.connection_id;
    // This client owns it now — including a warm or pre-opened connection the
    // dedup just handed back.
    state
        .connection_manager
        .claim_for_view(&connection_id)
        .await;

    Ok(Json(connection_id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpOutsideWriterStatusParams {
    pub agent_type: AgentType,
    pub session_id: String,
}

/// Whether a process codeg did not start runs the session, and how its
/// transcript stands; see `acp_commands::acp_outside_writer_status_core`.
pub async fn acp_outside_writer_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpOutsideWriterStatusParams>,
) -> Result<Json<crate::acp::outside_writer::OutsideWriterStatus>, AppCommandError> {
    let status = acp_commands::acp_outside_writer_status_core(
        &state.connection_manager,
        params.agent_type,
        params.session_id,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(status))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPreconnectParams {
    pub agent_type: AgentType,
    pub working_dir: Option<String>,
    pub session_id: String,
}

/// Open a session in the background because the user is about to look at it;
/// see `ConnectionManager::preconnect`.
pub async fn acp_preconnect(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPreconnectParams>,
) -> Result<Json<crate::acp::manager::PreconnectOutcome>, AppCommandError> {
    // Own task, like `acp_connect`: a client that goes away mid-request must
    // not cut the spawn short between the dedup lookup and the map insert.
    let spawn_state = Arc::clone(&state);
    let outcome = tokio::spawn(async move {
        acp_commands::acp_preconnect_core(
            &spawn_state.connection_manager,
            &spawn_state.db,
            &spawn_state.data_dir,
            params.agent_type,
            params.working_dir,
            params.session_id,
            "web".to_string(),
            spawn_state.emitter.clone(),
        )
        .await
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(outcome))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpReleaseConnectionParams {
    pub connection_id: String,
}

/// A surface let go of its connection; see `ConnectionManager::release`.
pub async fn acp_release_connection(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpReleaseConnectionParams>,
) -> Result<Json<crate::acp::manager::ReleaseOutcome>, AppCommandError> {
    let outcome = state
        .connection_manager
        .release(&params.connection_id)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(outcome))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSetComposerModeParams {
    pub connection_id: String,
    #[serde(default)]
    pub mode_id: Option<String>,
    #[serde(default)]
    pub initial: Option<bool>,
}

pub async fn acp_set_composer_mode(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpSetComposerModeParams>,
) -> Result<Json<bool>, AppCommandError> {
    let applied = state
        .connection_manager
        .set_composer_mode(
            &params.connection_id,
            params.mode_id,
            params.initial.unwrap_or(false),
        )
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(applied))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDisconnectParams {
    pub connection_id: String,
    #[serde(default)]
    pub only_if_idle: bool,
}

pub async fn acp_disconnect(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDisconnectParams>,
) -> Result<Json<Option<bool>>, AppCommandError> {
    let manager = &state.connection_manager;
    let result = if params.only_if_idle {
        manager
            .release_idle(&params.connection_id, chrono::Utc::now())
            .await
            .map(Some)
    } else {
        manager
            .disconnect(&params.connection_id)
            .await
            .map(|()| None)
    };
    result
        .map(Json)
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpTouchConnectionParams {
    pub connection_id: String,
    /// The active tab's touch: ranks the session for the warm set.
    #[serde(default)]
    pub viewed: Option<bool>,
}

pub async fn acp_touch_connection(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpTouchConnectionParams>,
) -> Result<Json<bool>, AppCommandError> {
    let touched = acp_commands::acp_touch_connection_core(
        &state.connection_manager,
        &params.connection_id,
        params.viewed.unwrap_or(false),
    )
    .await;
    Ok(Json(touched))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptParams {
    pub connection_id: String,
    pub blocks: Vec<crate::acp::types::PromptInputBlock>,
    pub folder_id: Option<i32>,
    pub conversation_id: Option<i32>,
    #[serde(default)]
    pub client_message_id: Option<String>,
    /// The user spoke this message (the phone's Talk mode, see `crate::talk`).
    #[serde(default)]
    pub spoken: Option<bool>,
    /// An edited message's rewind (see the Tauri command of the same name).
    #[serde(default)]
    pub rewind: Option<crate::acp::rewind::RewindTarget>,
}

/// Answers `{"duplicate": bool}`: `true` when a message with the same
/// `clientMessageId` was already accepted for the conversation and was not
/// sent again (a retry after a lost answer). An older client ignores the body.
pub async fn acp_prompt(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPromptParams>,
) -> Result<Json<crate::acp::manager::PromptAccepted>, AppCommandError> {
    let manager = &state.connection_manager;
    let sent = match params.rewind {
        // An edited message: cut the session back to just before the message
        // it replaces, in the same step (see `crate::acp::rewind`). The app's
        // own Edit forks instead; this serves API clients.
        Some(rewind) => manager
            .send_prompt_linked_rewinding(
                &state.db,
                &params.connection_id,
                params.blocks,
                params.folder_id,
                params.conversation_id,
                params.client_message_id,
                rewind,
            )
            .await
            .map(|_| crate::acp::manager::PromptAccepted { duplicate: false }),
        None => {
            manager
                .send_client_prompt_spoken(
                    &state.db,
                    &params.connection_id,
                    params.blocks,
                    params.folder_id,
                    params.conversation_id,
                    params.client_message_id,
                    params.spoken.unwrap_or(false),
                )
                .await
        }
    };
    let accepted = sent.map_err(|e| {
        let message = e.to_string();
        // A concurrent send while a turn is in flight is an expected,
        // recoverable condition (409), not a server fault (500). The
        // frontend re-queues the draft. So is a prompt held back while the
        // account pool is out: it stays queued until the pool has room.
        // Other errors stay 500.
        match e {
            AcpError::TurnInProgress => {
                AppCommandError::new(AppErrorCode::TurnInProgress, message)
            }
            AcpError::PoolExhausted { .. } => {
                AppCommandError::new(AppErrorCode::PoolExhausted, message)
            }
            // An edited message's rewind was declined: expected, nothing
            // changed, and the client keeps its editor open.
            AcpError::RewindRefused(_) => AppCommandError::new(AppErrorCode::InvalidInput, message),
            // The conversation was moved to another folder: expected, and
            // the client recovers by re-pointing its tab — not a fault.
            AcpError::ConversationMoved { .. } => {
                AppCommandError::new(AppErrorCode::InvalidInput, message)
            }
            _ => AppCommandError::task_execution_failed(message),
        }
    })?;
    // A person typed this in a codeg window: a dispatch they write in is
    // theirs from now on.
    crate::personal_agent::note_owner_prompt(&params.connection_id, params.conversation_id);
    Ok(Json(accepted))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPromptUnlinkedParams {
    pub connection_id: String,
    pub blocks: Vec<crate::acp::types::PromptInputBlock>,
}

/// Web twin of the `acp_prompt_unlinked` Tauri command: a Quick Ask private
/// question, sent without creating a conversation row.
pub async fn acp_prompt_unlinked(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPromptUnlinkedParams>,
) -> Result<Json<()>, AppCommandError> {
    state
        .connection_manager
        .send_prompt_unlinked(&params.connection_id, params.blocks)
        .await
        .map_err(|e| {
            let message = e.to_string();
            match e {
                AcpError::TurnInProgress => {
                    AppCommandError::new(AppErrorCode::TurnInProgress, message)
                }
                // The conversation was moved to another folder: expected, and
                // the client recovers by re-pointing its tab — not a fault.
                AcpError::ConversationMoved { .. } => {
                    AppCommandError::new(AppErrorCode::InvalidInput, message)
                }
                _ => AppCommandError::task_execution_failed(message),
            }
        })?;
    Ok(Json(()))
}

// --- Pattern A: Pure function handlers ---

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPreflightParams {
    pub agent_type: AgentType,
    pub force_refresh: Option<bool>,
}

pub async fn acp_preflight(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPreflightParams>,
) -> Result<Json<PreflightResult>, AppCommandError> {
    let result = acp_commands::acp_preflight_core(&state.db, params.agent_type, params.force_refresh)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

pub async fn acp_clear_binary_cache(
    Json(params): Json<AgentTypeParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_clear_binary_cache(params.agent_type)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpListAgentSkillsParams {
    pub agent_type: AgentType,
    pub workspace_path: Option<String>,
    /// List dangling links under a skill's name too (owner `broken`).
    #[serde(default)]
    pub include_broken: Option<bool>,
}

pub async fn acp_list_agent_skills(
    Json(params): Json<AcpListAgentSkillsParams>,
) -> Result<Json<AgentSkillsListResult>, AppCommandError> {
    let result = acp_commands::acp_list_agent_skills_with(
        params.agent_type,
        params.workspace_path,
        params.include_broken.unwrap_or(false),
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

pub async fn acp_list_agent_runtime_skills(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpListAgentSkillsParams>,
) -> Result<Json<AgentSkillsListResult>, AppCommandError> {
    let result = acp_commands::acp_list_agent_runtime_skills_core(
        params.agent_type,
        params.workspace_path,
        &state.db,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpReadAgentSkillParams {
    pub agent_type: AgentType,
    pub scope: AgentSkillScope,
    pub skill_id: String,
    pub workspace_path: Option<String>,
}

pub async fn acp_read_agent_skill(
    Json(params): Json<AcpReadAgentSkillParams>,
) -> Result<Json<AgentSkillContent>, AppCommandError> {
    let result = acp_commands::acp_read_agent_skill(
        params.agent_type,
        params.scope,
        params.skill_id,
        params.workspace_path,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSaveAgentSkillParams {
    pub agent_type: AgentType,
    pub scope: AgentSkillScope,
    pub skill_id: String,
    pub content: String,
    pub workspace_path: Option<String>,
    pub layout: Option<AgentSkillLayout>,
    /// A new skill: refused when the id is already used (`id_taken`).
    #[serde(default)]
    pub create: Option<bool>,
}

pub async fn acp_save_agent_skill(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpSaveAgentSkillParams>,
) -> Result<Json<AgentSkillItem>, AppCommandError> {
    let skill = acp_commands::acp_save_agent_skill_core(
        &state.emitter,
        params.agent_type,
        params.scope,
        params.skill_id,
        params.content,
        params.workspace_path,
        params.layout,
        params.create.unwrap_or(false),
    )
    .await?;
    Ok(Json(skill))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDeleteAgentSkillParams {
    pub agent_type: AgentType,
    pub scope: AgentSkillScope,
    pub skill_id: String,
    pub workspace_path: Option<String>,
    /// Say what the delete would do (who else loses the skill), do nothing.
    #[serde(default)]
    pub preflight: Option<bool>,
    /// The `ack` the preflight returned, for a delete in a folder other
    /// agents read.
    #[serde(default)]
    pub ack: Option<String>,
}

pub async fn acp_delete_agent_skill(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDeleteAgentSkillParams>,
) -> Result<Json<acp_commands::SkillPageDeleteResult>, AppCommandError> {
    let result = acp_commands::acp_delete_agent_skill_core(
        &state.emitter,
        params.agent_type,
        params.scope,
        params.skill_id,
        params.workspace_path,
        acp_commands::SkillPageDeleteConfirm {
            preflight: params.preflight.unwrap_or(false),
            ack: params.ack,
        },
    )
    .await?;
    Ok(Json(result))
}

// --- Pattern C: ConnectionManager handlers ---

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConnectionIdParams {
    pub connection_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpForkParams {
    pub connection_id: String,
    /// Caller-supplied linkage for a resumed historical conversation whose row
    /// isn't bound to the connection yet (fork-send forks before the first
    /// prompt links it). Both are ignored once the connection is already
    /// linked. See `ConnectionManager::fork_session`.
    #[serde(default)]
    pub conversation_id: Option<i32>,
    #[serde(default)]
    pub folder_id: Option<i32>,
    /// "Fork from here": the rendered turn to fork at. Absent = fork at the
    /// tail, the composer's fork-send behaviour.
    #[serde(default)]
    pub fork_from_turn_id: Option<String>,
    /// What the fork is for. Absent (or null) = a plain branch; an edit
    /// (`edit_in_place`, or `edit` to keep the original as a separate
    /// conversation) refuses a fork point it cannot name — see `ForkMode`.
    #[serde(default)]
    pub mode: Option<crate::acp::fork::ForkMode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSetModeParams {
    pub connection_id: String,
    pub mode_id: String,
}

pub async fn acp_set_mode(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpSetModeParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .set_mode(&params.connection_id, params.mode_id)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSetConfigOptionParams {
    pub connection_id: String,
    pub config_id: String,
    pub value_id: String,
}

pub async fn acp_set_config_option(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpSetConfigOptionParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .set_config_option(&params.connection_id, params.config_id, params.value_id)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpResolveConfigRestoreParams {
    pub connection_id: String,
    pub config_id: String,
    pub keep: bool,
}

/// See `commands::acp::acp_resolve_config_restore`.
pub async fn acp_resolve_config_restore(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpResolveConfigRestoreParams>,
) -> Result<Json<bool>, AppCommandError> {
    let settled = state
        .connection_manager
        .resolve_config_restore(&params.connection_id, params.config_id, params.keep)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(settled))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAntigravityBypassRestartNowParams {
    pub connection_id: String,
}

/// See `commands::acp::acp_antigravity_bypass_restart_now`.
pub async fn acp_antigravity_bypass_restart_now(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAntigravityBypassRestartNowParams>,
) -> Result<Json<bool>, AppCommandError> {
    let waiting = state
        .connection_manager
        .antigravity_bypass_restart_now(&state.db, &params.connection_id)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(waiting))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGoalControlParams {
    pub connection_id: String,
    pub action: crate::acp::connection::GoalControlAction,
}

pub async fn acp_goal_control(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpGoalControlParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .goal_control(&state.db.conn, &params.connection_id, params.action)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDescribeAgentOptionsParams {
    pub agent_type: crate::models::AgentType,
    #[serde(default)]
    pub working_dir: Option<String>,
    /// Config selections to apply on the probe session before reading the
    /// snapshot — callers pass the model so per-model option lists match.
    #[serde(default)]
    pub config_values: Option<std::collections::BTreeMap<String, String>>,
}

pub async fn acp_describe_agent_options(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDescribeAgentOptionsParams>,
) -> Result<Json<crate::acp::types::AgentOptionsSnapshot>, AppCommandError> {
    let snapshot = crate::commands::acp::acp_describe_agent_options_core(
        &state.connection_manager,
        &state.db,
        &state.data_dir,
        params.agent_type,
        params.working_dir,
        params.config_values.unwrap_or_default(),
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(snapshot))
}

pub async fn acp_cancel(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpConnectionIdParams>,
) -> Result<Json<()>, AppCommandError> {
    // A personal agent's handed-out work: the owner stopping it (D2),
    // through to its end even if this request is dropped.
    let conn = params.connection_id.clone();
    let stopped = crate::commands::personal_agent::on_own_task(async move {
        crate::personal_agent::stop::note_owner_cancel(&conn)
            .await
            .map_err(AppCommandError::task_execution_failed)
    })
    .await?;
    if stopped {
        return Ok(Json(()));
    }
    let manager = &state.connection_manager;
    manager
        .cancel(&state.db.conn, &params.connection_id)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_fork(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpForkParams>,
) -> Result<Json<ForkResultInfo>, AppCommandError> {
    let manager = &state.connection_manager;
    let result = manager
        .fork_session(
            &state.db,
            &params.connection_id,
            params.conversation_id,
            params.folder_id,
            params.fork_from_turn_id,
            params.mode.unwrap_or_default(),
        )
        .await
        .map_err(|e| {
            let message = e.to_string();
            // A fork requested while a turn is in flight is an expected,
            // recoverable condition (409) — the frontend re-queues — not a
            // server fault (500). Mirror `acp_prompt`. So is an edit whose fork
            // point cannot be named, and a connection that does not run the
            // conversation's session: the request is refused, nothing broke
            // (400). Other errors stay 500.
            match e {
                AcpError::TurnInProgress => {
                    AppCommandError::new(AppErrorCode::TurnInProgress, message)
                }
                AcpError::ForkPointUnresolved(_) | AcpError::ForkSessionMismatch(_) => {
                    AppCommandError::new(AppErrorCode::InvalidInput, message)
                }
                _ => AppCommandError::task_execution_failed(message),
            }
        })?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpForkToNewConversationParams {
    pub connection_id: String,
    /// The conversation the tab shows, for a connection that has not linked
    /// its row yet. See `ConnectionManager::fork_session_to_new_conversation`.
    #[serde(default)]
    pub conversation_id: Option<i32>,
    /// The finished reply to fork at.
    pub fork_from_turn_id: String,
}

/// "Fork from here" while a turn is running — into a new conversation, in a
/// separate agent process. See `ConnectionManager::fork_session_to_new_conversation`.
pub async fn acp_fork_to_new_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpForkToNewConversationParams>,
) -> Result<Json<crate::acp::types::ForkToNewConversationInfo>, AppCommandError> {
    let result = acp_commands::acp_fork_to_new_conversation_core(
        &state.connection_manager,
        &state.db,
        &state.data_dir,
        &params.connection_id,
        params.conversation_id,
        &params.fork_from_turn_id,
    )
    .await
    .map_err(|e| {
        let message = e.to_string();
        // Refusals are answers about this request, not server faults: an
        // agent that only forks between turns, a reply that is not a fork
        // point (still being written, or not one the agent can name), and an
        // agent that cannot fork at all.
        match e {
            AcpError::ForkNeedsIdle
            | AcpError::ForkPointUnresolved(_)
            | AcpError::ForkUnsupported => AppCommandError::new(AppErrorCode::InvalidInput, message),
            _ => AppCommandError::task_execution_failed(message),
        }
    })?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpForkConversationParams {
    pub conversation_id: i32,
}

/// "Fork" on a whole conversation, open or not — into a new conversation, in
/// a separate agent process. See
/// `ConnectionManager::fork_conversation_to_new_conversation`.
pub async fn acp_fork_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpForkConversationParams>,
) -> Result<Json<crate::acp::types::ForkToNewConversationInfo>, AppCommandError> {
    let result = acp_commands::acp_fork_conversation_core(
        &state.connection_manager,
        &state.db,
        &state.data_dir,
        params.conversation_id,
        "web".to_string(),
        state.emitter.clone(),
    )
    .await
    .map_err(|e| {
        let message = e.to_string();
        // Refusals about this conversation, not server faults: a running turn
        // on an agent that forks only between turns, no finished reply, an
        // agent that cannot fork.
        match e {
            AcpError::ForkNeedsIdle
            | AcpError::ForkPointUnresolved(_)
            | AcpError::ForkUnsupported => AppCommandError::new(AppErrorCode::InvalidInput, message),
            _ => AppCommandError::task_execution_failed(message),
        }
    })?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpStopAsyncTaskParams {
    pub connection_id: String,
    pub task_id: String,
}

/// `Ok(false)` = the adapter declined to stop the task — a real answer, not a
/// failure, so it is a 200 with `false` rather than an error status.
pub async fn acp_stop_async_task(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpStopAsyncTaskParams>,
) -> Result<Json<bool>, AppCommandError> {
    let stopped = state
        .connection_manager
        .stop_async_task(&params.connection_id, &params.task_id)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(stopped))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRespondPermissionParams {
    pub connection_id: String,
    pub request_id: String,
    pub option_id: String,
}

pub async fn acp_respond_permission(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpRespondPermissionParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .respond_permission(&params.connection_id, &params.request_id, &params.option_id)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAnswerQuestionParams {
    pub connection_id: String,
    pub question_id: String,
    pub answer: crate::acp::question::QuestionAnswer,
}

pub async fn acp_answer_question(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAnswerQuestionParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .answer_question(&params.connection_id, &params.question_id, params.answer)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAnswerPlanApprovalParams {
    pub connection_id: String,
    pub approval_id: String,
    pub answer: crate::acp::plan_approval::PlanApprovalAnswer,
}

pub async fn acp_answer_plan_approval(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAnswerPlanApprovalParams>,
) -> Result<Json<()>, AppCommandError> {
    let manager = &state.connection_manager;
    manager
        .answer_plan_approval(&params.connection_id, &params.approval_id, params.answer)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_list_connections(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<ConnectionInfo>>, AppCommandError> {
    let manager = &state.connection_manager;
    let result = manager.list_connections().await;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGetSessionSnapshotParams {
    pub connection_id: String,
    /// Leave the running reply and its tool calls out. For a client that wants
    /// a flag or the notes; an older server ignores it and answers whole.
    #[serde(default)]
    pub omit_live: bool,
}

pub async fn acp_get_session_snapshot(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpGetSessionSnapshotParams>,
) -> Result<Response, AppCommandError> {
    let snap = acp_commands::acp_get_session_snapshot_core(
        &state.connection_manager,
        &params.connection_id,
        params.omit_live,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    snapshot_response(snap, params.omit_live).await
}

/// The answer to a snapshot read. A turn that runs for a day holds tens of
/// megabytes, which no client on a slow line gets within its request timeout,
/// so one over [`HTTP_SNAPSHOT_BYTES`] goes out shrunk (see
/// [`to_snapshot_text`]). Off the async workers: a long turn's images are
/// decoded and hashed on the way.
async fn snapshot_response(
    snap: Option<crate::acp::LiveSessionSnapshot>,
    omit_live: bool,
) -> Result<Response, AppCommandError> {
    let cap = if omit_live {
        HTTP_SNAPSHOT_WITHOUT_LIVE_BYTES
    } else {
        HTTP_SNAPSHOT_BYTES
    };
    let frame = tokio::task::spawn_blocking(move || {
        to_snapshot_text(&snap, cap, live_images::store())
    })
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    if let Some(s) = frame.shrunk {
        tracing::debug!(
            "[snapshot] HTTP read shrunk from {} to {} bytes: {} images by reference, \
             {} finished tool payloads left out",
            s.original_bytes,
            s.sent_bytes,
            s.images,
            s.tool_payloads
        );
    }
    let json = HeaderValue::from_static("application/json");
    Ok(([(header::CONTENT_TYPE, json)], frame.text).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpGetSessionSnapshotByConversationParams {
    pub conversation_id: i32,
    /// See [`AcpGetSessionSnapshotParams::omit_live`].
    #[serde(default)]
    pub omit_live: bool,
}

pub async fn acp_get_session_snapshot_by_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpGetSessionSnapshotByConversationParams>,
) -> Result<Response, AppCommandError> {
    let snap = acp_commands::acp_get_session_snapshot_by_conversation_core(
        &state.connection_manager,
        params.conversation_id,
        params.omit_live,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    snapshot_response(snap, params.omit_live).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpFindConnectionForConversationParams {
    pub conversation_id: i32,
    /// Optional session id (`external_id`) fallback, matched (with `agent_type`)
    /// when no live connection is bound to `conversation_id` yet (pre-first-
    /// prompt window).
    #[serde(default)]
    pub session_id: Option<String>,
    pub agent_type: AgentType,
}

pub async fn acp_find_connection_for_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpFindConnectionForConversationParams>,
) -> Result<Json<Option<crate::acp::ConversationConnectionInfo>>, AppCommandError> {
    let info = acp_commands::acp_find_connection_for_conversation_core(
        &state.connection_manager,
        &state.db.conn,
        params.conversation_id,
        params.session_id.as_deref(),
        params.agent_type,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(info))
}

// --- Pattern B+: Core function handlers ---

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateAgentPreferencesParams {
    pub agent_type: AgentType,
    pub enabled: bool,
    pub env: BTreeMap<String, String>,
    pub config_json: Option<String>,
    pub codex_auth_json: Option<String>,
    pub codex_config_toml: Option<String>,
}

pub async fn acp_update_agent_preferences(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateAgentPreferencesParams>,
) -> Result<Json<usize>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    let affected = acp_commands::acp_update_agent_preferences_and_refresh(
        params.agent_type,
        params.enabled,
        params.env,
        params.config_json,
        params.codex_auth_json,
        params.codex_config_toml,
        db,
        &state.connection_manager,
        &state.data_dir,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(affected))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateAgentEnvParams {
    pub agent_type: AgentType,
    pub enabled: bool,
    pub env: BTreeMap<String, String>,
    pub model_provider_id: Option<i32>,
    #[serde(default)]
    pub model_provider_protocol: Option<crate::models::model_provider::ProviderProtocol>,
    #[serde(default)]
    pub model_provider_model: Option<String>,
}

pub async fn acp_update_agent_env(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateAgentEnvParams>,
) -> Result<Json<usize>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    let affected = acp_commands::acp_update_agent_env_and_refresh(
        params.agent_type,
        params.enabled,
        params.env,
        acp_commands::ProviderBindingRequest::from_args(
            params.model_provider_id,
            params.model_provider_protocol,
            params.model_provider_model,
        ),
        db,
        &state.connection_manager,
        &state.data_dir,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(affected))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateAgentConfigParams {
    pub agent_type: AgentType,
    pub config_json: Option<String>,
    pub system_instructions_content: Option<String>,
    #[serde(default)]
    pub system_instructions_file_path: Option<String>,
    pub codex_auth_json: Option<String>,
    pub codex_config_toml: Option<String>,
    #[serde(default)]
    pub codex_config_toml_baseline: Option<String>,
    pub codex_model_catalog: Option<String>,
    pub codex_sandbox: Option<crate::acp::types::CodexSandboxStructuredConfig>,
    pub grok_config_toml: Option<String>,
    pub grok_structured: Option<crate::acp::types::GrokStructuredConfig>,
    pub cursor_cli_config_json: Option<String>,
    pub cursor_structured: Option<crate::acp::types::CursorStructuredConfig>,
}

pub async fn acp_update_agent_config(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateAgentConfigParams>,
) -> Result<Json<usize>, AppCommandError> {
    let emitter = state.emitter.clone();
    let affected = acp_commands::acp_update_agent_config_and_refresh(
        params.agent_type,
        params.config_json,
        params.system_instructions_content,
        params.system_instructions_file_path,
        params.codex_auth_json,
        params.codex_config_toml,
        params.codex_config_toml_baseline,
        params.codex_model_catalog,
        params.codex_sandbox,
        params.grok_config_toml,
        params.grok_structured,
        params.cursor_cli_config_json,
        params.cursor_structured,
        &state.db,
        &state.connection_manager,
        &state.data_dir,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(affected))
}

/// Optional live personal access token from the Qoder settings form, forwarded
/// so the `status` probe reports on what's on screen.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct QoderProbeParams {
    pub personal_access_token: Option<String>,
}

pub async fn acp_qoder_auth_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<QoderProbeParams>,
) -> Result<Json<crate::acp::types::QoderAuthStatus>, AppCommandError> {
    Ok(Json(
        acp_commands::acp_qoder_auth_status_core(&state.db, params.personal_access_token).await,
    ))
}

/// Optional live API key from the Cursor settings form, forwarded so the
/// `status` / `models` probes test what's on screen (empty ⇒ browser-login).
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct CursorProbeParams {
    pub api_key: Option<String>,
}

pub async fn acp_cursor_auth_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CursorProbeParams>,
) -> Result<Json<crate::acp::types::CursorAuthStatus>, AppCommandError> {
    Ok(Json(
        acp_commands::acp_cursor_auth_status_core(&state.db, params.api_key).await,
    ))
}

pub async fn acp_cursor_list_models(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CursorProbeParams>,
) -> Result<Json<crate::acp::types::CursorModelsResult>, AppCommandError> {
    Ok(Json(
        acp_commands::acp_cursor_list_models_core(&state.db, params.api_key).await,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateHermesConfigParams {
    pub provider: String,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub raw_config_yaml: Option<String>,
}

pub async fn acp_update_hermes_config(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateHermesConfigParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    acp_commands::acp_update_hermes_config_core(
        acp_commands::HermesConfigUpdate {
            provider: params.provider,
            api_key: params.api_key,
            model: params.model,
            base_url: params.base_url,
            raw_config_yaml: params.raw_config_yaml,
        },
        &emitter,
    )
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateKimiCodeConfigParams {
    pub mode: String,
    #[serde(default)]
    pub interface_type: Option<String>,
    #[serde(default)]
    pub auth_type: Option<String>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub max_context_size: Option<i64>,
    #[serde(default)]
    pub vertex_project: Option<String>,
    #[serde(default)]
    pub vertex_location: Option<String>,
    #[serde(default)]
    pub raw_config_toml: Option<String>,
    #[serde(default)]
    pub reasoning_enabled: Option<bool>,
    #[serde(default)]
    pub always_thinking: Option<bool>,
    #[serde(default)]
    pub support_efforts: Option<Vec<String>>,
    #[serde(default)]
    pub default_effort: Option<String>,
}

#[derive(Deserialize)]
pub struct AcpUpdateClaudeModelPickerParams {
    pub models: Vec<String>,
}

pub async fn acp_update_claude_model_picker(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateClaudeModelPickerParams>,
) -> Result<Json<usize>, AppCommandError> {
    let affected = acp_commands::acp_update_claude_model_picker_core(
        params.models,
        &state.db,
        &state.connection_manager,
        &state.data_dir,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(affected))
}

pub async fn acp_update_kimi_code_config(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateKimiCodeConfigParams>,
) -> Result<Json<usize>, AppCommandError> {
    let emitter = state.emitter.clone();
    let affected = acp_commands::acp_update_kimi_code_config_and_refresh(
        acp_commands::KimiCodeConfigUpdate {
            mode: params.mode,
            interface_type: params.interface_type,
            auth_type: params.auth_type,
            base_url: params.base_url,
            api_key: params.api_key,
            model: params.model,
            max_context_size: params.max_context_size,
            vertex_project: params.vertex_project,
            vertex_location: params.vertex_location,
            raw_config_toml: params.raw_config_toml,
            reasoning_enabled: params.reasoning_enabled,
            always_thinking: params.always_thinking,
            support_efforts: params.support_efforts,
            default_effort: params.default_effort,
        },
        &state.db,
        &state.connection_manager,
        &state.data_dir,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(affected))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdatePiConfigParams {
    pub provider: String,
    pub model: String,
    #[serde(default)]
    pub thinking_level: Option<String>,
    #[serde(default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub custom_base_url: Option<String>,
    #[serde(default)]
    pub custom_api: Option<String>,
    #[serde(default)]
    pub model_reasoning: Option<acp_commands::PiModelReasoningSpec>,
    #[serde(default)]
    pub custom_models: Option<Vec<String>>,
}

pub async fn acp_update_pi_config(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdatePiConfigParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    acp_commands::acp_update_pi_config_core(
        acp_commands::PiConfigUpdate {
            provider: params.provider,
            model: params.model,
            thinking_level: params.thinking_level,
            api_key: params.api_key,
            custom_base_url: params.custom_base_url,
            custom_api: params.custom_api,
            model_reasoning: params.model_reasoning,
            custom_models: params.custom_models,
        },
        &state.db,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_load_pi_config(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<acp_commands::PiConfigProjection>, AppCommandError> {
    let config = acp_commands::load_pi_config_for_db(&state.db)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(config))
}

pub async fn acp_list_pi_model_capabilities(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<acp_commands::PiModelCatalog>, AppCommandError> {
    Ok(Json(
        acp_commands::list_pi_model_catalog_core(&state.db, &state.data_dir).await,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpLoadDeepSeekModelCatalogParams {
    /// The deepseek-acp version the settings page judges by (installed, else
    /// pinned): it decides which document holds the catalog.
    #[serde(default)]
    pub version: Option<String>,
}

pub async fn acp_load_deepseek_model_catalog(
    Json(params): Json<AcpLoadDeepSeekModelCatalogParams>,
) -> Result<Json<deepseek_settings_commands::DeepSeekModelCatalog>, AppCommandError> {
    Ok(Json(
        deepseek_settings_commands::load_deepseek_model_catalog_core(params.version.as_deref()),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateDeepSeekModelCatalogParams {
    /// Absent (or empty) clears the stored catalog so the agent's built-in one
    /// is inherited again.
    #[serde(default)]
    pub models: Option<Vec<deepseek_settings_commands::DeepSeekCatalogModel>>,
    /// As in [`AcpLoadDeepSeekModelCatalogParams::version`].
    #[serde(default)]
    pub version: Option<String>,
}

pub async fn acp_update_deepseek_model_catalog(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateDeepSeekModelCatalogParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    deepseek_settings_commands::update_deepseek_model_catalog_core(
        params.models,
        params.version.as_deref(),
        &emitter,
    )
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_load_deepseek_provider_routes(
) -> Result<Json<deepseek_settings_commands::DeepSeekProviderRoutes>, AppCommandError> {
    Ok(Json(
        deepseek_settings_commands::load_deepseek_provider_routes_core(),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateDeepSeekProviderRoutesParams {
    /// Absent (or empty) clears the stored routes so only the official
    /// DeepSeek route remains.
    #[serde(default)]
    pub routes: Option<Vec<deepseek_settings_commands::DeepSeekProviderRoute>>,
}

pub async fn acp_update_deepseek_provider_routes(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateDeepSeekProviderRoutesParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    deepseek_settings_commands::update_deepseek_provider_routes_core(params.routes, &emitter)
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpValidatePiCommandParams {
    pub command: String,
}

pub async fn acp_validate_pi_command(
    Json(params): Json<AcpValidatePiCommandParams>,
) -> Result<Json<acp_commands::PiCommandValidation>, AppCommandError> {
    Ok(Json(acp_commands::acp_validate_pi_command_core(
        params.command,
    )))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAntigravityLoginStartParams {
    pub method_id: String,
}

pub async fn acp_antigravity_login_start(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAntigravityLoginStartParams>,
) -> Result<Json<crate::acp::antigravity_login::AntigravityLoginStart>, AppCommandError> {
    let result = acp_commands::acp_antigravity_login_start_core(&state.db, params.method_id)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAntigravityLoginFinishParams {
    pub handle: String,
    pub redirect: String,
}

pub async fn acp_antigravity_login_finish(
    Json(params): Json<AcpAntigravityLoginFinishParams>,
) -> Result<Json<crate::acp::antigravity_login::AntigravityLoginOutcome>, AppCommandError> {
    let result = acp_commands::acp_antigravity_login_finish_core(params.handle, params.redirect)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAntigravityLoginCancelParams {
    pub handle: String,
}

pub async fn acp_antigravity_login_cancel(
    Json(params): Json<AcpAntigravityLoginCancelParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_antigravity_login_cancel_core(params.handle)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_antigravity_sign_out(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_antigravity_sign_out_core(&state.db, &state.connection_manager)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPiProjectTrustStateParams {
    pub workspace: String,
}

pub async fn acp_pi_project_trust_state(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPiProjectTrustStateParams>,
) -> Result<Json<acp_commands::PiProjectTrustState>, AppCommandError> {
    let result = acp_commands::acp_pi_project_trust_state_core(&state.db, params.workspace)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPiSetProjectTrustParams {
    pub workspace: String,
    /// `null` clears codeg's entry for this exact folder (revoke), rather than
    /// recording a verdict — matching the command's `Option<bool>`.
    #[serde(default)]
    pub trusted: Option<bool>,
}

pub async fn acp_pi_set_project_trust(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPiSetProjectTrustParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_pi_set_project_trust_core(&state.db, params.workspace, params.trusted)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPiAcknowledgeProjectTrustParams {
    pub workspace: String,
}

pub async fn acp_pi_acknowledge_project_trust(
    Json(params): Json<AcpPiAcknowledgeProjectTrustParams>,
) -> Result<Json<()>, AppCommandError> {
    acp_commands::acp_pi_acknowledge_project_trust_core(params.workspace)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_pi_list_trust_entries(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<acp_commands::PiTrustEntry>>, AppCommandError> {
    let result = acp_commands::acp_pi_list_trust_entries_core(&state.db)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDownloadAgentBinaryParams {
    pub agent_type: AgentType,
    #[serde(default)]
    pub version: Option<String>,
    pub task_id: String,
}

pub async fn acp_download_agent_binary(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDownloadAgentBinaryParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    acp_commands::acp_download_agent_binary_core(
        params.agent_type,
        params.version,
        params.task_id,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUpdateSystemAgentParams {
    pub agent_type: AgentType,
    pub task_id: String,
}

pub async fn acp_update_system_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUpdateSystemAgentParams>,
) -> Result<Json<Option<String>>, AppCommandError> {
    let emitter = state.emitter.clone();
    let version = acp_commands::acp_update_system_agent_core(
        params.agent_type,
        params.task_id,
        &state.db,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(version))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpInstallUvToolParams {
    pub task_id: String,
}

pub async fn acp_install_uv_tool(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpInstallUvToolParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    acp_commands::acp_install_uv_tool_core(params.task_id, &emitter)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_detect_agent_local_version(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AgentTypeParams>,
) -> Result<Json<Option<String>>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    let result =
        acp_commands::acp_detect_agent_local_version_core(params.agent_type, &db.conn, &emitter)
            .await
            .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

pub async fn acp_fetch_agent_latest_release(
    Json(params): Json<AgentTypeParams>,
) -> Result<Json<Option<crate::acp::latest_release::AgentLatestRelease>>, AppCommandError> {
    let result = acp_commands::acp_fetch_agent_latest_release_core(params.agent_type)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPrepareNpxAgentParams {
    pub agent_type: AgentType,
    pub registry_version: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub clean_first: bool,
    pub task_id: String,
}

pub async fn acp_prepare_npx_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPrepareNpxAgentParams>,
) -> Result<Json<String>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    let result = acp_commands::acp_prepare_npx_agent_core(
        params.agent_type,
        params.registry_version,
        params.version,
        params.clean_first,
        params.task_id,
        db,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpUninstallAgentParams {
    pub agent_type: AgentType,
    pub task_id: String,
}

pub async fn acp_uninstall_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpUninstallAgentParams>,
) -> Result<Json<()>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    acp_commands::acp_uninstall_agent_core(params.agent_type, params.task_id, db, &emitter)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpPiBinaryParams {
    pub task_id: String,
}

pub async fn acp_install_pi_binary(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPiBinaryParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    acp_commands::acp_install_pi_binary_core(params.task_id, &emitter)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_uninstall_pi_binary(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpPiBinaryParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    acp_commands::acp_uninstall_pi_binary_core(params.task_id, &emitter)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpReorderAgentsParams {
    pub agent_types: Vec<AgentType>,
}

pub async fn acp_reorder_agents(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpReorderAgentsParams>,
) -> Result<Json<()>, AppCommandError> {
    let db = &state.db;
    let emitter = state.emitter.clone();
    acp_commands::acp_reorder_agents_core(&params.agent_types, db, &emitter)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn opencode_list_plugins() -> Result<Json<PluginList>, AppCommandError> {
    let result = acp_commands::opencode_list_plugins_core()
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpencodeProviderCatalogParams {
    #[serde(default)]
    pub force_refresh: Option<bool>,
}

pub async fn opencode_provider_catalog(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<OpencodeProviderCatalogParams>,
) -> Result<Json<Vec<crate::acp::opencode_catalog::CatalogProvider>>, AppCommandError> {
    let catalog = acp_commands::opencode_provider_catalog_core(
        &state.data_dir,
        params.force_refresh.unwrap_or(false),
    )
    .await;
    Ok(Json(catalog))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexBundledCatalogParams {
    #[serde(default)]
    pub force_refresh: Option<bool>,
}

pub async fn codex_bundled_catalog(
    Extension(_state): Extension<Arc<AppState>>,
    Json(params): Json<CodexBundledCatalogParams>,
) -> Result<Json<Vec<serde_json::Value>>, AppCommandError> {
    Ok(Json(
        acp_commands::codex_bundled_catalog_core(params.force_refresh.unwrap_or(false)).await,
    ))
}

/// Wrapper matching the Tauri commands' single `params` argument.
#[derive(Deserialize)]
pub struct CodexCatalogRequestBody {
    pub params: crate::commands::codex_catalog::CodexCatalogRequestParams,
}

#[derive(Deserialize)]
pub struct CodexPlanPreviewBody {
    pub params: crate::commands::codex_catalog::CodexPlanPreviewParams,
}

pub async fn codex_catalog_plan_preview(
    Json(body): Json<CodexPlanPreviewBody>,
) -> Result<Json<crate::acp::codex_catalog_commit::PlanPreview>, AppCommandError> {
    crate::commands::codex_catalog::codex_catalog_plan_preview_core(body.params)
        .await
        .map(Json)
}

pub async fn codex_fetch_endpoint_catalog(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<CodexCatalogRequestBody>,
) -> Result<Json<crate::commands::codex_catalog::CodexEndpointCatalogView>, AppCommandError> {
    crate::commands::codex_catalog::codex_fetch_endpoint_catalog_core(&state.db, body.params)
        .await
        .map(Json)
}

pub async fn codex_endpoint_catalog_published(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<CodexCatalogRequestBody>,
) -> Result<Json<crate::commands::codex_catalog::CatalogLookup>, AppCommandError> {
    crate::commands::codex_catalog::codex_endpoint_catalog_published_core(&state.db, body.params)
        .await
        .map(Json)
}

pub async fn codex_endpoint_catalog_cached(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<CodexCatalogRequestBody>,
) -> Result<Json<crate::commands::codex_catalog::CatalogLookup>, AppCommandError> {
    crate::commands::codex_catalog::codex_endpoint_catalog_cached_core(&state.db, body.params)
        .await
        .map(Json)
}

pub async fn codex_endpoint_catalog_status(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<crate::commands::codex_catalog::CodexCatalogStatus>, AppCommandError> {
    crate::commands::codex_catalog::codex_endpoint_catalog_status_core(&state.db)
        .await
        .map(Json)
}

pub async fn codex_refresh_endpoint_catalog(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<crate::commands::codex_catalog::CodexCatalogStatus>, AppCommandError> {
    let emitter = state.emitter.clone();
    crate::commands::codex_catalog::codex_refresh_endpoint_catalog_core(&state.db, &emitter)
        .await
        .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpencodePluginSpecParams {
    pub spec: String,
}

pub async fn opencode_add_plugin(
    Json(params): Json<OpencodePluginSpecParams>,
) -> Result<Json<PluginList>, AppCommandError> {
    let result = acp_commands::opencode_add_plugin_core(params.spec)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

pub async fn opencode_remove_plugin(
    Json(params): Json<OpencodePluginSpecParams>,
) -> Result<Json<PluginList>, AppCommandError> {
    let result = acp_commands::opencode_remove_plugin_core(params.spec)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

pub async fn codex_request_device_code(
) -> Result<Json<acp_commands::CodexDeviceCodeResponse>, AppCommandError> {
    let result = acp_commands::codex_request_device_code_core()
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexPollDeviceCodeParams {
    pub device_auth_id: String,
    pub user_code: String,
}

pub async fn codex_poll_device_code(
    Json(params): Json<CodexPollDeviceCodeParams>,
) -> Result<Json<acp_commands::CodexDeviceCodePollResult>, AppCommandError> {
    let result = acp_commands::codex_poll_device_code_core(params.device_auth_id, params.user_code)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

// ---------------------------------------------------------------------------
// Custom ACP agents (user-registered). See `commands::custom_agents`.
// ---------------------------------------------------------------------------

pub async fn acp_list_custom_agents(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<custom_agent_commands::CustomAgentInfo>>, AppCommandError> {
    let result = custom_agent_commands::acp_list_custom_agents_core(&state.db)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

/// Wrapper matching the Tauri command's single `params` argument — the shared
/// frontend client sends the same body to both runtimes.
#[derive(Deserialize)]
pub struct AcpSaveCustomAgentBody {
    pub params: custom_agent_commands::SaveCustomAgentParams,
}

pub async fn acp_save_custom_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(body): Json<AcpSaveCustomAgentBody>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    custom_agent_commands::acp_save_custom_agent_params_core(body.params, &state.db, &emitter)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpDeleteCustomAgentParams {
    pub registry_id: String,
    #[serde(default)]
    pub delete_transcripts: bool,
}

pub async fn acp_delete_custom_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpDeleteCustomAgentParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    custom_agent_commands::acp_delete_custom_agent_core(
        params.registry_id,
        params.delete_transcripts,
        &state.db,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_fetch_registry_catalog(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<crate::acp::remote_registry::RegistryCatalogAgent>>, AppCommandError> {
    let result = custom_agent_commands::acp_fetch_registry_catalog_core(&state.db)
        .await
        .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAddRegistryAgentParams {
    pub registry_id: String,
    #[serde(default)]
    pub distribution_kind: Option<String>,
}

pub async fn acp_add_registry_agent(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<AcpAddRegistryAgentParams>,
) -> Result<Json<()>, AppCommandError> {
    let emitter = state.emitter.clone();
    custom_agent_commands::acp_add_registry_agent_core(
        params.registry_id,
        params.distribution_kind,
        &state.db,
        &emitter,
    )
    .await
    .map_err(|e| AppCommandError::task_execution_failed(e.to_string()))?;
    Ok(Json(()))
}

pub async fn acp_current_platform() -> Json<String> {
    Json(custom_agent_commands::acp_current_platform_core())
}

#[cfg(test)]
mod tests {

    use super::*;

    use crate::acp::agent_mentions::append_agent_routes;
    use crate::acp::types::AcpEvent;
    use crate::web::event_bridge::EventEmitter;
    use base64::Engine as _;
    use serde_json::{json, Value};

    const LONG_TURN_CALLS: usize = 5200;
    /// One call in this many returned a screenshot: 127 of them.
    const CALLS_PER_IMAGE: usize = 41;

    /// A turn that has been open for a day, as one was measured: thousands of
    /// finished calls, most of them shell commands that are their own label,
    /// a hundred screenshots, and a reply that keeps growing. The user has
    /// inserted a note with a picture, and the agent is waiting for a decision.
    fn run_a_day_long_turn(state: &mut crate::acp::SessionState) {
        let mut apply = |event: Value| {
            let event: AcpEvent = serde_json::from_value(event).expect("a wire event");
            state.apply_event(&event);
        };
        let png = |fill: usize, bytes: usize| {
            base64::engine::general_purpose::STANDARD.encode(vec![fill as u8; bytes])
        };
        apply(json!({
            "type": "user_message", "message_id": "m1",
            "blocks": [{"type": "text", "text": "Run the plan"}],
        }));
        let script = "print('checking the next batch of rows')\n".repeat(85);
        for i in 0..LONG_TURN_CALLS {
            let id = format!("toolu_{i:06}");
            let command = format!("python3 - <<'EOF'\n# step {i}\n{script}EOF");
            apply(json!({
                "type": "tool_call", "tool_call_id": id, "title": command, "kind": "execute",
                "status": "in_progress", "raw_input": json!({"command": command}).to_string(),
                "meta": {"claudeCode": {"toolName": "Bash"}},
            }));
            let images = (i % CALLS_PER_IMAGE == 0).then(|| {
                json!([{"data": png(i / CALLS_PER_IMAGE, 126_000), "mime_type": "image/png"}])
            });
            apply(json!({
                "type": "tool_call_update", "tool_call_id": id, "status": "completed",
                "raw_output": "ok\n".repeat(300), "images": images,
            }));
            apply(json!({"type": "content_delta", "text": format!("Step {i} is done. ").repeat(6)}));
        }
        apply(json!({
            "type": "tool_call", "tool_call_id": "toolu_running", "title": "cargo test",
            "kind": "execute", "status": "in_progress", "raw_output": "running\n".repeat(7_000),
        }));
        apply(json!({"type": "feedback_submitted", "item": {
            "id": "note-1", "text": "Use the second sheet. ".repeat(150), "status": "delivered",
            "created_at": "2026-12-24T09:00:00Z",
            "blocks": [{"type": "image", "data": png(200, 900_000), "mime_type": "image/png"}],
        }}));
        apply(json!({
            "type": "permission_request", "request_id": "req-1", "options": [],
            "tool_call": {"toolCallId": "toolu_running", "rawInput": {"command": script}},
        }));
        apply(json!({"type": "question_request", "question_id": "q-1", "questions": []}));
        apply(json!({
            "type": "plan_approval_request", "approval_id": "p-1", "tool_call_id": "toolu_plan",
            "plan_markdown": "- a step of the plan\n".repeat(2_000),
        }));
    }

    /// The body of a snapshot read, as a client gets it.
    async fn read_snapshot(state: &Arc<AppState>, params: Value) -> String {
        let params = serde_json::from_value(params).unwrap();
        let response = acp_get_session_snapshot(Extension(state.clone()), Json(params))
            .await
            .unwrap();
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        body_text(response).await
    }

    async fn body_text(response: Response) -> String {
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await;
        String::from_utf8(body.unwrap().to_vec()).unwrap()
    }

    /// The whole of one long turn is tens of megabytes, which a desktop on a
    /// slow line never receives within its 30 seconds. What it reads instead
    /// stays at a few, and gives up nothing the user can lose.
    #[tokio::test]
    async fn a_day_long_turn_reads_as_a_few_megabytes_over_http() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let tmp = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new_for_test(db, tmp.path().join("data")));
        let manager = &state.connection_manager;
        manager
            .insert_test_connection("c1", AgentType::ClaudeCode, None, EventEmitter::Noop)
            .await;
        let session = manager.get_state("c1").await.unwrap();
        let (held, live) = {
            let mut session = session.write().await;
            session.conversation_id = Some(385);
            run_a_day_long_turn(&mut session);
            let calls = serde_json::to_string(&session.active_tool_calls).unwrap();
            let live = serde_json::to_value(&session.live_message).unwrap();
            (calls.len(), live)
        };
        assert!(held > 40_000_000, "the turn holds {held} bytes");

        let body = read_snapshot(&state, json!({"connectionId": "c1"})).await;
        assert!(
            body.len() < 5_000_000,
            "a snapshot read must stay at a few megabytes, got {}",
            body.len()
        );
        let snap: Value = serde_json::from_str(&body).unwrap();

        // The reply arrives whole, and each of its calls is there to draw.
        assert_eq!(snap["live_message"], live);
        let calls = snap["active_tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), LONG_TURN_CALLS + 1);
        let running = calls.iter().find(|c| c["id"] == "toolu_running").unwrap();
        assert_eq!(
            running["output"]["content"].as_str().unwrap(),
            "running\n".repeat(7_000)
        );

        // So do the decisions the agent waits for, and the note.
        let whole = serde_json::to_value(session.read().await.to_snapshot()).unwrap();
        for key in [
            "pending_permission",
            "pending_question",
            "pending_plan_approval",
            "pending_user_message",
        ] {
            assert!(whole[key].is_object(), "{key} is pending");
            assert_eq!(snap[key], whole[key], "{key}");
        }
        assert_eq!(snap["feedback"][0]["text"], whole["feedback"][0]["text"]);

        // No image is lost: each is a reference the server answers.
        let images: Vec<&Value> = calls
            .iter()
            .flat_map(|c| c["images"].as_array().unwrap())
            .chain(snap["feedback"][0]["blocks"].as_array().unwrap())
            .collect();
        assert_eq!(images.len(), LONG_TURN_CALLS.div_ceil(CALLS_PER_IMAGE) + 1);
        for image in [images[0], images[images.len() - 1]] {
            let path = image["data_ref"].as_str().expect("by reference");
            let key = path.strip_prefix(live_images::LIVE_IMAGE_PATH_PREFIX);
            let served = live_images::serve_live_image(axum::extract::Path(key.unwrap().into()));
            assert_eq!(served.await.status(), axum::http::StatusCode::OK);
        }

        // A caller that asks for a flag or the notes gets no live state at all.
        let small = read_snapshot(&state, json!({"connectionId": "c1", "omitLive": true})).await;
        let by_conversation = acp_get_session_snapshot_by_conversation(
            Extension(state.clone()),
            Json(serde_json::from_value(json!({"conversationId": 385, "omitLive": true})).unwrap()),
        );
        let by_conversation = body_text(by_conversation.await.unwrap()).await;
        for body in [small, by_conversation] {
            assert!(body.len() < 100_000, "got {} bytes", body.len());
            let small: Value = serde_json::from_str(&body).unwrap();
            assert_eq!(small["live_message"], Value::Null);
            assert_eq!(small["active_tool_calls"], json!([]));
            assert_eq!(small["pending_permission"], whole["pending_permission"]);
            assert_eq!(small["feedback"], snap["feedback"]);
        }

        // A connection that is gone reads as it always did.
        let gone = read_snapshot(&state, json!({"connectionId": "c2"})).await;
        assert_eq!(gone, "null");
    }

    /// The editor reopens what it just saved from this response, so the web
    /// endpoint must return the saved item as the desktop command does.
    #[cfg(not(windows))] // a home of its own: `skills::tests::with_hermetic_home`
    #[tokio::test]
    async fn skill_save_returns_the_item_the_web_editor_needs() {
        let tmp = tempfile::tempdir().unwrap();
        let params = serde_json::from_value(serde_json::json!({
            "agentType": "zcode",
            "scope": "project",
            "skillId": "web-skill",
            "content": "---\nname: web-skill\ndescription: Test\n---\nbody",
            "workspacePath": tmp.path().to_string_lossy(),
            "layout": "markdown_file"
        }))
        .unwrap();
        // The handler announces the change through the server's emitter, and
        // the save consults Codeg's skill store: under a home of the test's own.
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let state = Arc::new(AppState::new_for_test(db, tmp.path().join("data")));
        let home = tempfile::tempdir().unwrap();
        let response = crate::skills::tests::with_hermetic_home(
            home.path(),
            acp_save_agent_skill(Extension(state), Json(params)),
        )
        .await
        .unwrap();
        let value = serde_json::to_value(response.0).unwrap();
        assert_eq!(value["id"], "web-skill");
        assert_eq!(value["scope"], "project");
        assert_eq!(value["layout"], "skill_directory");
        assert_eq!(value["description"], "Test");
        let directory = tmp.path().join(".zcode/skills/web-skill");
        assert_eq!(
            std::path::Path::new(value["path"].as_str().unwrap()),
            directory
        );
        assert!(std::fs::read_to_string(directory.join("SKILL.md"))
            .unwrap()
            .ends_with("body"));
    }

    #[test]
    fn prompt_params_deserialize_camel_case_fields() {
        let params: AcpPromptParams = serde_json::from_value(serde_json::json!({
            "connectionId": "conn-1",
            "blocks": [{"type": "text", "text": "delegate this"}],
            "folderId": 7,
            "conversationId": 9,
            "clientMessageId": "optimistic-1"
        }))
        .unwrap();

        assert_eq!(params.connection_id, "conn-1");
        assert_eq!(params.folder_id, Some(7));
        assert_eq!(params.client_message_id.as_deref(), Some("optimistic-1"));
    }

    #[test]
    fn an_older_clients_agent_mentions_sidecar_is_ignored_not_rejected() {
        // The sidecar was removed; a client that still posts it must keep
        // working, since routing now comes from the prompt's own visible link.
        let params: AcpPromptParams = serde_json::from_value(serde_json::json!({
            "connectionId": "conn-1",
            "blocks": [{
                "type": "text",
                "text": "ask [@Antigravity](codeg://agent/antigravity)"
            }],
            "agentMentions": [{"agentType": "codex", "proof": "whatever"}]
        }))
        .expect("an unknown field must not fail the request");

        let mut blocks = params.blocks;
        append_agent_routes(&mut blocks, true);

        // The frame follows the VISIBLE link, so the stale sidecar's `codex`
        // has no effect either way.
        assert_eq!(blocks.len(), 2);
        let crate::acp::types::PromptInputBlock::Text { text } = &blocks[1] else {
            panic!("expected a routing text block");
        };
        assert!(text.contains(r#"{"agentType":"antigravity"}"#));
        assert!(!text.contains("codex"));
    }
}
