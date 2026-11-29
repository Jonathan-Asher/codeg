//! Composer drafts shared across a server's clients: what the user is writing
//! in a conversation's message box, kept on the server so the local window, a
//! remote window, a browser and the iPhone all show the same draft (see
//! `db::service::conversation_draft_service` for the revision rules).
//!
//! The `_core` functions are shared by the desktop commands below and the web
//! handlers in `web/handlers/conversation_drafts.rs`. Every stored change goes
//! out on [`CONVERSATION_DRAFT_CHANGED_EVENT`] with the whole draft, so the
//! other clients of the conversation can apply it without asking again.
//!
//! Whether a client takes part is the client's own setting: one that has
//! draft sync off never calls these, and ignores the event.

#[cfg(feature = "tauri-runtime")]
use tauri::State;

use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::db::error::DbError;
use crate::db::service::conversation_draft_service::{self, DraftSave, DraftWrite};
use crate::db::AppDatabase;
use crate::models::{ConversationDraftInfo, ConversationDraftSaveResult};
use crate::web::event_bridge::{emit_event, EventEmitter, CONVERSATION_DRAFT_CHANGED_EVENT};

/// What a client sends to save a draft. The web handler reads it as the JSON
/// body; the desktop command takes the same fields as its arguments.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetConversationDraftParams {
    pub conversation_id: i32,
    pub text: String,
    /// The desktop composer's document; other clients send none.
    #[serde(default)]
    pub doc: Option<serde_json::Value>,
    /// The revision the client last saw (0: none).
    #[serde(default)]
    pub base_rev: i64,
    /// Save whatever the revision: a send clearing the draft.
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub client_id: Option<String>,
    #[serde(default)]
    pub device_id: Option<String>,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub device_kind: Option<String>,
}

/// Service errors as the UI should read them: an oversized draft is the
/// request's fault, a missing conversation is not found.
fn map_db(e: DbError) -> AppCommandError {
    match e {
        DbError::NotFound(msg) => AppCommandError::not_found(msg),
        DbError::Validation(msg) => AppCommandError::invalid_input(msg),
        other => AppCommandError::from(other),
    }
}

/// The conversation's draft; `None` when nothing was ever saved for it.
pub async fn get_conversation_draft_core(
    db: &AppDatabase,
    conversation_id: i32,
) -> Result<Option<ConversationDraftInfo>, AppCommandError> {
    conversation_draft_service::get(&db.conn, conversation_id)
        .await
        .map(|row| row.map(ConversationDraftInfo::from))
        .map_err(map_db)
}

/// Save a draft against the revision the client last saw. A stored change
/// goes to every client; a refused one comes back with the newer draft.
pub async fn set_conversation_draft_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    params: SetConversationDraftParams,
) -> Result<ConversationDraftSaveResult, AppCommandError> {
    let doc = match params.doc {
        None | Some(serde_json::Value::Null) => None,
        Some(doc) => Some(
            serde_json::to_string(&doc)
                .map_err(|e| AppCommandError::invalid_input(e.to_string()))?,
        ),
    };
    let outcome = conversation_draft_service::save(
        &db.conn,
        params.conversation_id,
        DraftWrite {
            text: params.text,
            doc,
            base_rev: params.base_rev,
            force: params.force,
            client_id: params.client_id,
            device_id: params.device_id,
            device_name: params.device_name,
            device_kind: params.device_kind,
        },
    )
    .await
    .map_err(map_db)?;
    let stored = matches!(outcome, DraftSave::Saved(_));
    let result = ConversationDraftSaveResult::from(outcome);
    if stored {
        emit_event(emitter, CONVERSATION_DRAFT_CHANGED_EVENT, &result.draft);
    }
    Ok(result)
}

/// Deletion-funnel hook, called from
/// `conversations::delete_conversation_with_cleanup_core`: deleting a
/// conversation only marks its row, so no foreign key removes its draft.
/// Best effort, like the funnel's other cleanups: a failure is logged.
pub async fn cleanup_conversation_draft_for_deleted_conversation(
    conn: &sea_orm::DatabaseConnection,
    conversation_id: i32,
) {
    if let Err(e) = conversation_draft_service::delete_for_conversation(conn, conversation_id).await
    {
        tracing::error!(
            "[conversation_drafts] cleanup failed (conversation {conversation_id}): {e}"
        );
    }
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_conversation_draft(
    db: State<'_, AppDatabase>,
    conversation_id: i32,
) -> Result<Option<ConversationDraftInfo>, AppCommandError> {
    get_conversation_draft_core(&db, conversation_id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
#[allow(clippy::too_many_arguments)]
pub async fn set_conversation_draft(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    conversation_id: i32,
    text: String,
    doc: Option<serde_json::Value>,
    base_rev: Option<i64>,
    force: Option<bool>,
    client_id: Option<String>,
    device_id: Option<String>,
    device_name: Option<String>,
    device_kind: Option<String>,
) -> Result<ConversationDraftSaveResult, AppCommandError> {
    set_conversation_draft_core(
        &EventEmitter::from_app(&app),
        &db,
        SetConversationDraftParams {
            conversation_id,
            text,
            doc,
            base_rev: base_rev.unwrap_or(0),
            force: force.unwrap_or(false),
            client_id,
            device_id,
            device_name,
            device_kind,
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::app_error::AppErrorCode;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;
    use crate::models::ConversationDraftSaveStatus;
    use crate::web::event_bridge::WebEventBroadcaster;

    fn params(conversation_id: i32, text: &str, base_rev: i64) -> SetConversationDraftParams {
        SetConversationDraftParams {
            conversation_id,
            text: text.to_string(),
            base_rev,
            client_id: Some("window-1".into()),
            device_id: Some("mac-1".into()),
            device_name: Some("Studio".into()),
            device_kind: Some("desktop".into()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn a_stored_draft_goes_to_every_client_and_a_refused_one_does_not() {
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/conversation-draft-commands").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;

        assert_eq!(get_conversation_draft_core(&db, conv).await.unwrap(), None);

        let first = set_conversation_draft_core(
            &emitter,
            &db,
            SetConversationDraftParams {
                doc: Some(serde_json::json!({ "type": "doc", "content": [] })),
                ..params(conv, "refactor the", 0)
            },
        )
        .await
        .unwrap();
        assert_eq!(first.status, ConversationDraftSaveStatus::Saved);
        assert_eq!(first.draft.rev, 1);
        let evt = rx.try_recv().expect("broadcast");
        assert_eq!(evt.channel, CONVERSATION_DRAFT_CHANGED_EVENT);
        // The whole draft, in the shape every client reads.
        assert_eq!(evt.payload["conversationId"], conv);
        assert_eq!(evt.payload["text"], "refactor the");
        assert_eq!(evt.payload["rev"], 1);
        assert_eq!(evt.payload["clientId"], "window-1");
        assert_eq!(evt.payload["deviceId"], "mac-1");
        assert_eq!(evt.payload["deviceName"], "Studio");
        assert_eq!(evt.payload["deviceKind"], "desktop");
        assert_eq!(evt.payload["doc"]["type"], "doc");
        assert!(evt.payload["updatedAt"].is_string());

        // Another device saved against an older revision: refused, nothing sent.
        let stale = set_conversation_draft_core(&emitter, &db, params(conv, "something else", 0))
            .await
            .unwrap();
        assert_eq!(stale.status, ConversationDraftSaveStatus::Conflict);
        assert_eq!(stale.draft.text, "refactor the");
        assert!(rx.try_recv().is_err());

        // A send clears it everywhere.
        let cleared = set_conversation_draft_core(
            &emitter,
            &db,
            SetConversationDraftParams {
                force: true,
                doc: None,
                ..params(conv, "", 0)
            },
        )
        .await
        .unwrap();
        assert_eq!(cleared.status, ConversationDraftSaveStatus::Saved);
        assert_eq!(cleared.draft.rev, 2);
        assert_eq!(cleared.draft.doc, None);
        assert_eq!(rx.try_recv().unwrap().payload["text"], "");

        let stored = get_conversation_draft_core(&db, conv)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.rev, 2);
        assert_eq!(stored.text, "");
    }

    #[tokio::test]
    async fn refusals_read_as_bad_input_or_not_found() {
        let emitter = EventEmitter::Noop;
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/conversation-draft-refusals").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;

        let missing = set_conversation_draft_core(&emitter, &db, params(9_999, "x", 0))
            .await
            .unwrap_err();
        assert!(
            matches!(missing.code, AppErrorCode::NotFound),
            "{missing:?}"
        );
        let long = "x".repeat(conversation_draft_service::MAX_TEXT_CHARS + 1);
        let too_long = set_conversation_draft_core(&emitter, &db, params(conv, &long, 0))
            .await
            .unwrap_err();
        assert!(
            matches!(too_long.code, AppErrorCode::InvalidInput),
            "{too_long:?}"
        );
    }
}
