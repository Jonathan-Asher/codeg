//! Composer drafts shared across a server's clients (`conversation_draft`, see
//! `m20261129_000001_conversation_draft`): what the user is writing in one
//! conversation's message box, so a prompt started on the iPhone shows on the
//! desk and the other way round.
//!
//! A save names the revision it was written against (`base_rev`). When the
//! draft moved on since (another device saved), the save is refused and the
//! caller gets the newer draft to show the user, so nothing typed on one
//! device is overwritten unseen by another. A send clears the draft with
//! `force`, whatever the revision: the message went, the draft is done.
//!
//! Only the user writes drafts: the desktop commands and the web handlers are
//! the only callers, and no agent-facing tool reaches this module.

use chrono::Utc;
use sea_orm::{ActiveModelTrait, ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, Set};

use crate::db::entities::conversation_draft;
use crate::db::error::DbError;
use crate::db::service::conversation_service;

/// The longest draft text kept, in characters. Well past anything typed by
/// hand; it stops a paste of a whole file from going to every client on every
/// keystroke. A longer draft stays on the device it was written on.
pub const MAX_TEXT_CHARS: usize = 100_000;

/// The longest composer document kept, in bytes of JSON.
pub const MAX_DOC_BYTES: usize = 1_000_000;

/// The longest client id, device id, device name or device kind kept, in
/// characters (longer ones are cut).
const MAX_LABEL_CHARS: usize = 120;

/// One save, as a client asks for it.
#[derive(Debug, Clone, Default)]
pub struct DraftWrite {
    pub text: String,
    /// The desktop composer's document, serialized.
    pub doc: Option<String>,
    /// The revision the client last saw (0: none).
    pub base_rev: i64,
    /// Save whatever the revision (a send clearing the draft).
    pub force: bool,
    pub client_id: Option<String>,
    pub device_id: Option<String>,
    pub device_name: Option<String>,
    pub device_kind: Option<String>,
}

/// What a save did.
#[derive(Debug, Clone, PartialEq)]
pub enum DraftSave {
    /// Stored as a new revision.
    Saved(conversation_draft::Model),
    /// The draft already says this; nothing was written. The model is the
    /// stored draft (or an empty one at revision 0 when there is none).
    Unchanged(conversation_draft::Model),
    /// Refused: the draft changed since `base_rev`. The model is the newer
    /// draft.
    Conflict(conversation_draft::Model),
}

/// Saves are read-compare-write; one at a time in this process keeps two
/// clients saving against the same revision from both winning.
static WRITE_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn label(value: Option<String>) -> Option<String> {
    let value = value?;
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_LABEL_CHARS).collect())
}

fn checked(write: &DraftWrite) -> Result<(), DbError> {
    if write.text.chars().count() > MAX_TEXT_CHARS {
        return Err(DbError::Validation(format!(
            "A draft can be at most {MAX_TEXT_CHARS} characters"
        )));
    }
    if write
        .doc
        .as_ref()
        .is_some_and(|doc| doc.len() > MAX_DOC_BYTES)
    {
        return Err(DbError::Validation(format!(
            "A draft's document can be at most {MAX_DOC_BYTES} bytes"
        )));
    }
    Ok(())
}

/// The empty draft of a conversation nothing was ever written for.
fn empty(conversation_id: i32) -> conversation_draft::Model {
    conversation_draft::Model {
        conversation_id,
        text: String::new(),
        doc: None,
        rev: 0,
        client_id: None,
        device_id: None,
        device_name: None,
        device_kind: None,
        updated_at: Utc::now(),
    }
}

/// The conversation's draft, if anything was ever saved for it.
pub async fn get(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<conversation_draft::Model>, DbError> {
    Ok(conversation_draft::Entity::find_by_id(conversation_id)
        .one(conn)
        .await?)
}

/// Save a live conversation's draft (see the module docs for the rules).
pub async fn save(
    conn: &DatabaseConnection,
    conversation_id: i32,
    write: DraftWrite,
) -> Result<DraftSave, DbError> {
    checked(&write)?;
    let _guard = WRITE_LOCK.lock().await;
    if conversation_service::find_live_row(conn, conversation_id)
        .await?
        .is_none()
    {
        return Err(DbError::NotFound(format!(
            "Conversation {conversation_id} not found"
        )));
    }
    let current = get(conn, conversation_id).await?;
    let shown = current.clone().unwrap_or_else(|| empty(conversation_id));
    // A text-only client (the iPhone) saying what the draft already says
    // leaves the desktop's document alone.
    let same = shown.text == write.text && (write.doc.is_none() || shown.doc == write.doc);
    if same {
        return Ok(DraftSave::Unchanged(shown));
    }
    if !write.force && write.base_rev != shown.rev {
        return Ok(DraftSave::Conflict(shown));
    }

    let now = Utc::now();
    let rev = shown.rev + 1;
    let row = conversation_draft::ActiveModel {
        conversation_id: Set(conversation_id),
        text: Set(write.text),
        doc: Set(write.doc),
        rev: Set(rev),
        client_id: Set(label(write.client_id)),
        device_id: Set(label(write.device_id)),
        device_name: Set(label(write.device_name)),
        device_kind: Set(label(write.device_kind)),
        updated_at: Set(now),
    };
    let saved = if current.is_some() {
        row.update(conn).await?
    } else {
        row.insert(conn).await?
    };
    Ok(DraftSave::Saved(saved))
}

/// Remove the conversation's draft (it was deleted). Returns how many rows
/// went (0 or 1).
pub async fn delete_for_conversation(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<u64, DbError> {
    let result = conversation_draft::Entity::delete_many()
        .filter(conversation_draft::Column::ConversationId.eq(conversation_id))
        .exec(conn)
        .await?;
    Ok(result.rows_affected)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;

    fn typed(text: &str, base_rev: i64, client: &str) -> DraftWrite {
        DraftWrite {
            text: text.to_string(),
            base_rev,
            client_id: Some(client.to_string()),
            device_name: Some(format!("{client}'s device")),
            ..Default::default()
        }
    }

    fn saved(outcome: DraftSave) -> conversation_draft::Model {
        match outcome {
            DraftSave::Saved(row) => row,
            other => panic!("expected a save, got {other:?}"),
        }
    }

    async fn conversation() -> (crate::db::AppDatabase, i32) {
        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/conversation-draft-service").await;
        let conv = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        (db, conv)
    }

    #[tokio::test]
    async fn saves_grow_the_revision_and_keep_who_wrote_it() {
        let (db, conv) = conversation().await;
        assert!(get(&db.conn, conv).await.unwrap().is_none());

        let first = saved(
            save(&db.conn, conv, typed("fix the", 0, "desk"))
                .await
                .unwrap(),
        );
        assert_eq!(first.rev, 1);
        assert_eq!(first.text, "fix the");
        assert_eq!(first.client_id.as_deref(), Some("desk"));
        assert_eq!(first.device_name.as_deref(), Some("desk's device"));

        let second = saved(
            save(&db.conn, conv, typed("fix the build", 1, "desk"))
                .await
                .unwrap(),
        );
        assert_eq!(second.rev, 2);
        assert_eq!(get(&db.conn, conv).await.unwrap(), Some(second));
    }

    #[tokio::test]
    async fn a_save_against_an_older_revision_is_refused_with_the_newer_draft() {
        let (db, conv) = conversation().await;
        saved(save(&db.conn, conv, typed("one", 0, "desk")).await.unwrap());
        let phone = saved(
            save(&db.conn, conv, typed("one two", 1, "phone"))
                .await
                .unwrap(),
        );

        // The desk still thinks the draft is at 1.
        match save(&db.conn, conv, typed("one three", 1, "desk"))
            .await
            .unwrap()
        {
            DraftSave::Conflict(newer) => assert_eq!(newer, phone),
            other => panic!("expected a conflict, got {other:?}"),
        }
        assert_eq!(get(&db.conn, conv).await.unwrap().unwrap().text, "one two");

        // Saying what the draft already says is never a conflict.
        match save(&db.conn, conv, typed("one two", 1, "desk"))
            .await
            .unwrap()
        {
            DraftSave::Unchanged(row) => assert_eq!(row.rev, 2),
            other => panic!("expected no change, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_send_clears_the_draft_whatever_the_revision() {
        let (db, conv) = conversation().await;
        saved(
            save(&db.conn, conv, typed("ship it", 0, "phone"))
                .await
                .unwrap(),
        );
        saved(
            save(&db.conn, conv, typed("ship it now", 1, "phone"))
                .await
                .unwrap(),
        );

        let cleared = saved(
            save(
                &db.conn,
                conv,
                DraftWrite {
                    force: true,
                    ..typed("", 0, "desk")
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(cleared.text, "");
        assert_eq!(cleared.rev, 3, "the revision keeps counting");

        // Clearing what is already empty writes nothing.
        match save(
            &db.conn,
            conv,
            DraftWrite {
                force: true,
                ..typed("", 0, "desk")
            },
        )
        .await
        .unwrap()
        {
            DraftSave::Unchanged(row) => assert_eq!(row.rev, 3),
            other => panic!("expected no change, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn the_document_counts_as_a_change() {
        let (db, conv) = conversation().await;
        saved(save(&db.conn, conv, typed("see", 0, "desk")).await.unwrap());
        let with_doc = saved(
            save(
                &db.conn,
                conv,
                DraftWrite {
                    doc: Some(r#"{"type":"doc"}"#.to_string()),
                    ..typed("see", 1, "desk")
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(with_doc.rev, 2);
        assert_eq!(with_doc.doc.as_deref(), Some(r#"{"type":"doc"}"#));

        // The same text from a client that has no document: nothing changes,
        // whatever revision it last saw.
        match save(&db.conn, conv, typed("see", 0, "phone"))
            .await
            .unwrap()
        {
            DraftSave::Unchanged(row) => {
                assert_eq!(row.rev, 2);
                assert_eq!(row.doc.as_deref(), Some(r#"{"type":"doc"}"#));
            }
            other => panic!("expected no change, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn refusals() {
        let (db, conv) = conversation().await;
        let missing = save(&db.conn, 9_999, typed("x", 0, "desk"))
            .await
            .unwrap_err();
        assert!(matches!(missing, DbError::NotFound(_)), "{missing:?}");

        let long = "x".repeat(MAX_TEXT_CHARS + 1);
        let too_long = save(&db.conn, conv, typed(&long, 0, "desk"))
            .await
            .unwrap_err();
        assert!(matches!(too_long, DbError::Validation(_)), "{too_long:?}");
        assert!(get(&db.conn, conv).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn labels_are_trimmed_cut_and_blank_ones_dropped() {
        let (db, conv) = conversation().await;
        let row = saved(
            save(
                &db.conn,
                conv,
                DraftWrite {
                    text: "hi".into(),
                    client_id: Some("  ".into()),
                    device_name: Some(format!("  {}  ", "n".repeat(300))),
                    device_kind: Some(" ios ".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap(),
        );
        assert_eq!(row.client_id, None);
        assert_eq!(row.device_name.unwrap().chars().count(), MAX_LABEL_CHARS);
        assert_eq!(row.device_kind.as_deref(), Some("ios"));
    }

    #[tokio::test]
    async fn delete_for_conversation_removes_only_that_draft() {
        let (db, a) = conversation().await;
        let folder = seed_folder(&db, "/tmp/conversation-draft-service-b").await;
        let b = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        saved(save(&db.conn, a, typed("a", 0, "desk")).await.unwrap());
        saved(save(&db.conn, b, typed("b", 0, "desk")).await.unwrap());

        assert_eq!(delete_for_conversation(&db.conn, a).await.unwrap(), 1);
        assert_eq!(delete_for_conversation(&db.conn, a).await.unwrap(), 0);
        assert!(get(&db.conn, a).await.unwrap().is_none());
        assert_eq!(get(&db.conn, b).await.unwrap().unwrap().text, "b");
    }
}
