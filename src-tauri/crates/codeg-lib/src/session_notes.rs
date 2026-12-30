//! Notes between sessions that need no answer.
//!
//! A message put into another session as a prompt starts a turn there, and a
//! turn reads the session's whole context again: half a million tokens for "the
//! build is done". A note costs nothing until the session runs anyway. It waits
//! in `session_note`, and the conversation's next prompt, whoever sends it,
//! takes every waiting note along as its last text block, so the agent reads
//! them together and the transcript shows them with that message.
//!
//! * The sender wraps a note in the tag that names it (`<codeg-peer …>`, see
//!   `src/lib/peer-message.ts`); here it is only text.
//! * Notes ride on ordinary messages only: not on a slash command, whose
//!   arguments they would become, not on a message without text, not on a
//!   sub-agent's task and not on an edited message (its text is compared).
//! * They are deleted once the prompt has reached the agent. One that didn't
//!   leaves them waiting.

use chrono::Utc;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseConnection, EntityTrait, PaginatorTrait, QueryFilter,
    QueryOrder, Set,
};

use crate::db::entities::session_note;
use crate::db::error::DbError;
use crate::db::service::conversation_service;

/// The longest note, in characters. A note points at files and commits.
pub const MAX_NOTE_CHARS: usize = 8_000;
/// The most that wait for one conversation; the next one is refused.
pub const MAX_WAITING: u64 = 30;

/// Notes on their way into a prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitingNotes {
    ids: Vec<i32>,
    /// All of them, oldest first: the text block to append.
    pub text: String,
}

/// Leave a note for a live conversation. How many wait there now.
pub async fn leave(
    conn: &DatabaseConnection,
    conversation_id: i32,
    text: &str,
) -> Result<u64, DbError> {
    let text = text.trim();
    if text.is_empty() {
        return Err(DbError::Validation("A note can't be empty".to_string()));
    }
    if text.chars().count() > MAX_NOTE_CHARS {
        return Err(DbError::Validation(format!(
            "A note can be at most {MAX_NOTE_CHARS} characters"
        )));
    }
    if conversation_service::find_live_row(conn, conversation_id)
        .await?
        .is_none()
    {
        return Err(DbError::NotFound(format!(
            "Conversation {conversation_id} not found"
        )));
    }
    let waiting = session_note::Entity::find()
        .filter(session_note::Column::ConversationId.eq(conversation_id))
        .count(conn)
        .await?;
    if waiting >= MAX_WAITING {
        return Err(DbError::Validation(format!(
            "{waiting} notes already wait for conversation {conversation_id}"
        )));
    }
    session_note::ActiveModel {
        conversation_id: Set(conversation_id),
        content: Set(text.to_string()),
        created_at: Set(Utc::now()),
        ..Default::default()
    }
    .insert(conn)
    .await?;
    Ok(waiting + 1)
}

/// What waits for a conversation, for the prompt about to go out. Best-effort:
/// a database error sends the prompt without them and they keep waiting.
pub async fn waiting(conn: &DatabaseConnection, conversation_id: i32) -> Option<WaitingNotes> {
    let rows = session_note::Entity::find()
        .filter(session_note::Column::ConversationId.eq(conversation_id))
        .order_by_asc(session_note::Column::Id)
        .all(conn)
        .await
        .map_err(|e| {
            tracing::warn!(
                conversation_id,
                "[session-notes] failed to read the notes: {e}"
            );
        })
        .ok()?;
    if rows.is_empty() {
        return None;
    }
    Some(WaitingNotes {
        ids: rows.iter().map(|row| row.id).collect(),
        text: rows
            .into_iter()
            .map(|row| row.content)
            .collect::<Vec<_>>()
            .join("\n\n"),
    })
}

/// They reached the agent. Only these: one left meanwhile waits for the next.
pub async fn delivered(conn: &DatabaseConnection, notes: &WaitingNotes) {
    if let Err(e) = session_note::Entity::delete_many()
        .filter(session_note::Column::Id.is_in(notes.ids.clone()))
        .exec(conn)
        .await
    {
        tracing::warn!("[session-notes] failed to clear delivered notes: {e}");
    }
}

/// A deleted conversation takes its notes with it.
pub async fn delete_for_conversation(conn: &DatabaseConnection, conversation_id: i32) {
    if let Err(e) = session_note::Entity::delete_many()
        .filter(session_note::Column::ConversationId.eq(conversation_id))
        .exec(conn)
        .await
    {
        tracing::error!("[session-notes] cleanup failed (conversation {conversation_id}): {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;

    #[tokio::test]
    async fn notes_wait_together_and_leave_once() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/session-notes").await;
        let garden = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let kitchen = seed_conversation(&db, folder, AgentType::Codex).await;
        assert!(waiting(&db.conn, garden).await.is_none());

        assert_eq!(
            leave(&db.conn, garden, " Beds watered. \n").await.unwrap(),
            1
        );
        assert_eq!(leave(&db.conn, garden, "Roses pruned.").await.unwrap(), 2);
        assert_eq!(leave(&db.conn, kitchen, "Bread is out.").await.unwrap(), 1);

        let notes = waiting(&db.conn, garden).await.unwrap();
        assert_eq!(notes.text, "Beds watered.\n\nRoses pruned.");
        // One that comes in while those are on their way waits for the next.
        leave(&db.conn, garden, "Fence painted.").await.unwrap();
        delivered(&db.conn, &notes).await;
        assert_eq!(
            waiting(&db.conn, garden).await.unwrap().text,
            "Fence painted."
        );
        assert_eq!(
            waiting(&db.conn, kitchen).await.unwrap().text,
            "Bread is out."
        );

        delete_for_conversation(&db.conn, garden).await;
        assert!(waiting(&db.conn, garden).await.is_none());
        assert!(waiting(&db.conn, kitchen).await.is_some());
    }

    #[tokio::test]
    async fn refuses_what_it_cannot_keep() {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/session-notes-refused").await;
        let garden = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        assert!(matches!(
            leave(&db.conn, garden, " \n").await,
            Err(DbError::Validation(_))
        ));
        assert!(matches!(
            leave(&db.conn, garden, &"x".repeat(MAX_NOTE_CHARS + 1)).await,
            Err(DbError::Validation(_))
        ));
        assert!(matches!(
            leave(&db.conn, 999_999, "Hello").await,
            Err(DbError::NotFound(_))
        ));
        for _ in 0..MAX_WAITING {
            leave(&db.conn, garden, "Again").await.unwrap();
        }
        assert!(matches!(
            leave(&db.conn, garden, "One too many").await,
            Err(DbError::Validation(_))
        ));
    }
}
