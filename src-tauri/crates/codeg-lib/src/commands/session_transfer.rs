//! Desktop commands for moving a session to another computer
//! (`crate::session_transfer`): to a server saved as a remote workspace. The
//! web handlers in `web/handlers/session_transfer.rs` call the same functions
//! with the server's own saved connections.

use std::path::PathBuf;

use tauri::{Manager, State};

use crate::acp::manager::ConnectionManager;
use crate::app_error::AppCommandError;
use crate::db::AppDatabase;
use crate::session_transfer::record::{self, SessionMoveRecords};
use crate::session_transfer::source::{
    self, RunOptions, SourceEnv, TargetLink, TransferOutcome, TransferPlan,
};
use crate::web::event_bridge::EventEmitter;

/// The data dir the agents' launch environment is resolved through, as
/// `acp_connect` resolves it.
fn data_dir(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .map(|p| crate::paths::resolve_effective_data_dir(&p))
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// What moving `conversation_id` to the saved server `connection_id` would
/// do (the review dialog). Changes nothing on either side.
#[tauri::command]
pub async fn plan_session_transfer(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    manager: State<'_, ConnectionManager>,
    conversation_id: i32,
    connection_id: i32,
    target_folder: Option<String>,
) -> Result<TransferPlan, AppCommandError> {
    let env = SourceEnv::resolve(&db, &data_dir(&app)).await?;
    let target = TargetLink::from_connection(&db.conn, connection_id).await?;
    source::plan_transfer(
        &db,
        &manager,
        &env,
        &target,
        conversation_id,
        target_folder.as_deref(),
    )
    .await
}

/// Move `conversation_id` to the saved server `connection_id`, then archive
/// it here (codeg only). `history_only`: a folder missing there is made
/// empty and only the history goes.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn run_session_transfer(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    manager: State<'_, ConnectionManager>,
    conversation_id: i32,
    connection_id: i32,
    target_folder: Option<String>,
    replace: Option<bool>,
    history_only: Option<bool>,
) -> Result<TransferOutcome, AppCommandError> {
    let env = SourceEnv::resolve(&db, &data_dir(&app)).await?;
    let target = TargetLink::from_connection(&db.conn, connection_id).await?;
    source::run_transfer(
        &db,
        &EventEmitter::from_app(&app),
        &manager,
        &env,
        &target,
        conversation_id,
        RunOptions {
            target_folder,
            replace: replace.unwrap_or(false),
            history_only: history_only.unwrap_or(false),
        },
    )
    .await
}

/// Where a conversation moved to, or came from (its banner).
#[tauri::command]
pub async fn get_session_move_records(
    db: State<'_, AppDatabase>,
    conversation_id: i32,
) -> Result<SessionMoveRecords, AppCommandError> {
    Ok(record::records_of(&db.conn, conversation_id).await)
}
