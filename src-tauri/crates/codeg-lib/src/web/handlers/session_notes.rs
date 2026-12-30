//! Notes between sessions (see `crate::session_notes`). Over HTTP only: a
//! session leaves one with a command-line tool, on this machine or another.

use std::sync::Arc;

use axum::{Extension, Json};
use serde::{Deserialize, Serialize};

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::db::error::DbError;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaveSessionNoteParams {
    pub conversation_id: i32,
    pub text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionNoteLeft {
    /// How many notes wait for the conversation's next prompt, this one included.
    pub waiting: u64,
}

pub async fn leave_session_note(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<LeaveSessionNoteParams>,
) -> Result<Json<SessionNoteLeft>, AppCommandError> {
    let waiting = crate::session_notes::leave(&state.db.conn, params.conversation_id, &params.text)
        .await
        .map_err(|e| match e {
            DbError::NotFound(msg) => AppCommandError::not_found(msg),
            DbError::Validation(msg) => AppCommandError::invalid_input(msg),
            other => AppCommandError::from(other),
        })?;
    Ok(Json(SessionNoteLeft { waiting }))
}
