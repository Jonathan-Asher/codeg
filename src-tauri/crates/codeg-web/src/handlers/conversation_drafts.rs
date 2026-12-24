//! Web-mode handlers for shared composer drafts: the same `_core` functions
//! as the desktop commands in `commands/conversation_drafts.rs`. A remote
//! window, a browser and the iPhone read and write their server's drafts
//! through these.

use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use codeg_lib::app_error::AppCommandError;
use codeg_lib::app_state::AppState;
use codeg_lib::commands::conversation_drafts::{self as draft_commands, SetConversationDraftParams};
use codeg_lib::models::{ConversationDraftInfo, ConversationDraftSaveResult};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationDraftParams {
    pub conversation_id: i32,
}

pub async fn get_conversation_draft(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ConversationDraftParams>,
) -> Result<Json<Option<ConversationDraftInfo>>, AppCommandError> {
    Ok(Json(
        draft_commands::get_conversation_draft_core(&state.db, params.conversation_id).await?,
    ))
}

pub async fn set_conversation_draft(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetConversationDraftParams>,
) -> Result<Json<ConversationDraftSaveResult>, AppCommandError> {
    Ok(Json(
        draft_commands::set_conversation_draft_core(&state.emitter, &state.db, params).await?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use codeg_lib::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use codeg_lib::models::agent::AgentType;
    use codeg_lib::models::ConversationDraftSaveStatus;

    fn body<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> Json<T> {
        Json(serde_json::from_value(value).expect("the client's JSON body"))
    }

    /// The round trip the iPhone and a remote window make, with the JSON
    /// bodies they send (`src/lib/api.ts`, `CodegClient+Drafts.swift`).
    #[tokio::test]
    async fn a_client_reads_and_writes_its_servers_draft() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/conversation-draft-handlers").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let dir = tempfile::tempdir().unwrap();
        let state = Arc::new(AppState::new_for_test(db, dir.path().to_path_buf()));
        let ext = || Extension(state.clone());

        let Json(none) =
            get_conversation_draft(ext(), body(serde_json::json!({ "conversationId": conv })))
                .await
                .unwrap();
        assert_eq!(none, None);

        // The iPhone: text only, no document, no force.
        let Json(saved) = set_conversation_draft(
            ext(),
            body(serde_json::json!({
                "conversationId": conv,
                "text": "check the logs",
                "baseRev": 0,
                "clientId": "ios-1",
                "deviceId": "phone",
                "deviceName": "iPhone",
                "deviceKind": "ios",
            })),
        )
        .await
        .unwrap();
        assert_eq!(saved.status, ConversationDraftSaveStatus::Saved);
        let wire = serde_json::to_value(&saved).unwrap();
        assert_eq!(wire["status"], "saved");
        assert_eq!(wire["draft"]["rev"], 1);
        assert_eq!(wire["draft"]["deviceName"], "iPhone");
        assert!(wire["draft"]["doc"].is_null());

        // A desktop that last saw nothing: refused with the iPhone's draft.
        let Json(conflict) = set_conversation_draft(
            ext(),
            body(serde_json::json!({
                "conversationId": conv,
                "text": "check the build",
                "doc": { "type": "doc" },
            })),
        )
        .await
        .unwrap();
        assert_eq!(
            serde_json::to_value(&conflict).unwrap()["status"],
            "conflict"
        );
        assert_eq!(conflict.draft.text, "check the logs");

        let Json(read) =
            get_conversation_draft(ext(), body(serde_json::json!({ "conversationId": conv })))
                .await
                .unwrap();
        assert_eq!(read.unwrap().text, "check the logs");
    }
}
