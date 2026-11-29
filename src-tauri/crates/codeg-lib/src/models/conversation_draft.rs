use chrono::{DateTime, Utc};
use serde::Serialize;

use crate::db::entities::conversation_draft;
use crate::db::service::conversation_draft_service::DraftSave;

/// A conversation's shared composer draft as clients see it (see
/// `db::service::conversation_draft_service`). Also the payload of
/// `conversation-draft://changed`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationDraftInfo {
    pub conversation_id: i32,
    /// What every client shows; empty once the message was sent.
    pub text: String,
    /// The desktop composer's document, when a desktop wrote it (its badges
    /// survive the trip); other clients show `text`.
    pub doc: Option<serde_json::Value>,
    /// 0 for a conversation nothing was saved for yet.
    pub rev: i64,
    pub updated_at: DateTime<Utc>,
    /// The client that saved it (a per-window id), to tell its own echo.
    pub client_id: Option<String>,
    /// The device that saved it (stable per browser profile / app install).
    pub device_id: Option<String>,
    /// What to call that device ("Draft changed on <name>").
    pub device_name: Option<String>,
    /// `desktop`, `web` or `ios`.
    pub device_kind: Option<String>,
}

impl From<conversation_draft::Model> for ConversationDraftInfo {
    fn from(row: conversation_draft::Model) -> Self {
        Self {
            conversation_id: row.conversation_id,
            text: row.text,
            // Stored as the server serialized it; anything unreadable is
            // left out (the text still shows).
            doc: row.doc.and_then(|doc| serde_json::from_str(&doc).ok()),
            rev: row.rev,
            updated_at: row.updated_at,
            client_id: row.client_id,
            device_id: row.device_id,
            device_name: row.device_name,
            device_kind: row.device_kind,
        }
    }
}

/// How a save went.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationDraftSaveStatus {
    /// Stored as a new revision (and sent to the other clients).
    Saved,
    /// The draft already said this; nothing changed.
    Unchanged,
    /// Refused: another device changed the draft since the revision the
    /// save was written against. `draft` is the newer one.
    Conflict,
}

/// The answer to `set_conversation_draft`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationDraftSaveResult {
    pub status: ConversationDraftSaveStatus,
    /// The draft as stored now.
    pub draft: ConversationDraftInfo,
}

impl From<DraftSave> for ConversationDraftSaveResult {
    fn from(outcome: DraftSave) -> Self {
        let (status, row) = match outcome {
            DraftSave::Saved(row) => (ConversationDraftSaveStatus::Saved, row),
            DraftSave::Unchanged(row) => (ConversationDraftSaveStatus::Unchanged, row),
            DraftSave::Conflict(row) => (ConversationDraftSaveStatus::Conflict, row),
        };
        Self {
            status,
            draft: row.into(),
        }
    }
}
