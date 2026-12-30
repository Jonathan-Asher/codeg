//! The numbers the phone's widget shows while nothing waits (`crate::work_status`).

use std::sync::Arc;

use axum::{Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::work_status::{self, WorkStatusAnswer};

pub async fn get_work_status(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<WorkStatusAnswer>, AppCommandError> {
    Ok(Json(
        work_status::answer(&state.db.conn, &state.data_dir).await,
    ))
}

#[derive(Deserialize)]
pub struct SetWorkStatusSourceParams {
    /// The full path of an executable file; null or blank for none.
    #[serde(default)]
    pub path: Option<String>,
}

pub async fn set_work_status_source(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetWorkStatusSourceParams>,
) -> Result<Json<()>, AppCommandError> {
    work_status::set_source(&state.db.conn, params.path)
        .await
        .map(Json)
}
