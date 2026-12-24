//! "Same on all my servers" (`commands::settings_sync`): the endpoint another
//! codeg's desktop app saves personal settings through. Behind the same token
//! auth as every other `/api` route; each section is saved by the same `_core`
//! function its own settings endpoint runs.

use std::sync::Arc;

use axum::{extract::Extension, Json};

use codeg_lib::app_error::AppCommandError;
use codeg_lib::app_state::AppState;
use codeg_lib::commands::settings_sync::{
    apply_synced_settings_core, ApplySyncedSettingsRequest, ApplySyncedSettingsResult,
    SyncApplyTargets,
};
use codeg_lib::dictation_refine::KeyringKeys;

pub async fn apply_synced_settings(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ApplySyncedSettingsRequest>,
) -> Result<Json<ApplySyncedSettingsResult>, AppCommandError> {
    let targets = SyncApplyTargets {
        conn: &state.db.conn,
        emitter: &state.emitter,
        feedback: &state.feedback_config,
        question: &state.question_config,
        session_info: &state.session_info_config,
        keys: &KeyringKeys,
    };
    Ok(Json(
        apply_synced_settings_core(&targets, params.sections).await,
    ))
}
