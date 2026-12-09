//! Where a moved session went, and where a moved-in one came from: kept in
//! `app_metadata` beside the conversation (no column of its own), read by the
//! conversation view's banner.

use chrono::{DateTime, Utc};
use sea_orm::{ConnectionTrait, DatabaseConnection};
use serde::{Deserialize, Serialize};

use crate::db::error::DbError;
use crate::db::service::app_metadata_service;

const MOVED_TO_PREFIX: &str = "session_move_to:";
const MOVED_FROM_PREFIX: &str = "session_move_from:";

/// One side of a move, as the other side named it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveRecord {
    /// The other computer, for people: the saved connection's name (moved
    /// to), or the name the source gives itself (moved from).
    #[serde(default)]
    pub server_name: Option<String>,
    #[serde(default)]
    pub instance_id: Option<String>,
    /// The conversation on the other computer.
    #[serde(default)]
    pub conversation_id: Option<i32>,
    /// `codeg://session/<id>?server=<instance>` of that conversation.
    #[serde(default)]
    pub link: Option<String>,
    /// The folder on the other computer (moved to).
    #[serde(default)]
    pub folder_path: Option<String>,
    /// The saved connection the move went through (moved to).
    #[serde(default)]
    pub connection_id: Option<i32>,
    pub moved_at: DateTime<Utc>,
}

/// What the banner shows for one conversation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMoveRecords {
    pub moved_to: Option<MoveRecord>,
    pub moved_from: Option<MoveRecord>,
}

fn key(prefix: &str, conversation_id: i32) -> String {
    format!("{prefix}{conversation_id}")
}

async fn save(
    conn: &DatabaseConnection,
    prefix: &str,
    conversation_id: i32,
    record: &MoveRecord,
) -> Result<(), DbError> {
    let value = serde_json::to_string(record)
        .map_err(|e| DbError::Validation(format!("move record: {e}")))?;
    app_metadata_service::upsert_value(conn, &key(prefix, conversation_id), &value).await
}

async fn load(conn: &DatabaseConnection, prefix: &str, conversation_id: i32) -> Option<MoveRecord> {
    let raw = app_metadata_service::get_value(conn, &key(prefix, conversation_id))
        .await
        .ok()??;
    serde_json::from_str(&raw).ok()
}

/// The session moved away: where to.
pub async fn save_moved_to(
    conn: &DatabaseConnection,
    conversation_id: i32,
    record: &MoveRecord,
) -> Result<(), DbError> {
    save(conn, MOVED_TO_PREFIX, conversation_id, record).await
}

/// The session moved in: where from.
pub async fn save_moved_from(
    conn: &DatabaseConnection,
    conversation_id: i32,
    record: &MoveRecord,
) -> Result<(), DbError> {
    save(conn, MOVED_FROM_PREFIX, conversation_id, record).await
}

/// The session is back (a move returned it here): it went nowhere. Takes
/// any connection, so it can be part of the import's transaction.
pub async fn clear_moved_to<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
) -> Result<(), DbError> {
    app_metadata_service::delete_value_conn(conn, &key(MOVED_TO_PREFIX, conversation_id)).await
}

/// Both records of one conversation (each absent when it never moved that
/// way, or the record cannot be read).
pub async fn records_of(conn: &DatabaseConnection, conversation_id: i32) -> SessionMoveRecords {
    SessionMoveRecords {
        moved_to: load(conn, MOVED_TO_PREFIX, conversation_id).await,
        moved_from: load(conn, MOVED_FROM_PREFIX, conversation_id).await,
    }
}
