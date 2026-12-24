use std::sync::Arc;

use axum::{extract::Extension, Json};

use codeg_lib::app_error::AppCommandError;
use codeg_lib::app_state::AppState;
use codeg_lib::commands::assistants as assistant_commands;
use codeg_lib::models::AssistantInfo;

pub async fn assistant_list(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<AssistantInfo>>, AppCommandError> {
    Ok(Json(
        assistant_commands::assistant_list_core(&state.db).await?,
    ))
}
