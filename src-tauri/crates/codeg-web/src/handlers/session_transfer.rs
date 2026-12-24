//! Web-mode handlers for moving a session to another computer
//! (`codeg_lib::session_transfer`): the target's two endpoints — the probe and
//! the import, which streams the bundle in — and the source's plan, run and
//! records, which reach the server's own saved connections.

use std::sync::Arc;

use axum::{body::Body, extract::Extension, Json};
use serde::Deserialize;

use codeg_lib::app_error::AppCommandError;
use codeg_lib::app_state::AppState;
use codeg_lib::session_transfer::bundle::{pump_body, ChannelReader};
use codeg_lib::session_transfer::record::{self, SessionMoveRecords};
use codeg_lib::session_transfer::source::{
    self, RunOptions, SourceEnv, TargetLink, TransferOutcome, TransferPlan,
};
use codeg_lib::session_transfer::target;
use codeg_lib::session_transfer::{ImportProbeRequest, ImportProbeResponse, ImportResult};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanSessionTransferParams {
    pub conversation_id: i32,
    pub connection_id: i32,
    #[serde(default)]
    pub target_folder: Option<String>,
}

pub async fn plan_session_transfer(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<PlanSessionTransferParams>,
) -> Result<Json<TransferPlan>, AppCommandError> {
    let env = SourceEnv::resolve(&state.db, &state.data_dir).await?;
    let target = TargetLink::from_connection(&state.db.conn, params.connection_id).await?;
    source::plan_transfer(
        &state.db,
        &state.connection_manager,
        &env,
        &target,
        params.conversation_id,
        params.target_folder.as_deref(),
    )
    .await
    .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSessionTransferParams {
    pub conversation_id: i32,
    pub connection_id: i32,
    #[serde(default)]
    pub target_folder: Option<String>,
    #[serde(default)]
    pub replace: bool,
    /// A folder missing there is made empty and only the history goes.
    #[serde(default)]
    pub history_only: bool,
}

pub async fn run_session_transfer(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<RunSessionTransferParams>,
) -> Result<Json<TransferOutcome>, AppCommandError> {
    let env = SourceEnv::resolve(&state.db, &state.data_dir).await?;
    let target = TargetLink::from_connection(&state.db.conn, params.connection_id).await?;
    source::run_transfer(
        &state.db,
        &state.emitter,
        &state.connection_manager,
        &env,
        &target,
        params.conversation_id,
        RunOptions {
            target_folder: params.target_folder,
            replace: params.replace,
            history_only: params.history_only,
        },
    )
    .await
    .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMoveRecordsParams {
    pub conversation_id: i32,
}

pub async fn get_session_move_records(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SessionMoveRecordsParams>,
) -> Json<SessionMoveRecords> {
    Json(record::records_of(&state.db.conn, params.conversation_id).await)
}

/// The target's probe: what a move of a session would do here.
pub async fn session_import_probe(
    Extension(state): Extension<Arc<AppState>>,
    Json(request): Json<ImportProbeRequest>,
) -> Result<Json<ImportProbeResponse>, AppCommandError> {
    target::probe_core(&state.db, &state.data_dir, request)
        .await
        .map(Json)
}

/// The target's import: the request body is the bundle (zstd tar), read as
/// it arrives and held to this server's limits.
pub async fn session_import(
    Extension(state): Extension<Arc<AppState>>,
    body: Body,
) -> Result<Json<ImportResult>, AppCommandError> {
    let limits = target::import_limits();
    let (tx, rx) = tokio::sync::mpsc::channel(16);
    tokio::spawn(pump_body(
        body,
        tx,
        target::max_body_bytes(&limits),
        target::DRAIN_BYTES,
    ));
    target::import_core(
        &state.db,
        &state.emitter,
        &state.data_dir,
        ChannelReader::new(rx),
    )
    .await
    .map(Json)
}
