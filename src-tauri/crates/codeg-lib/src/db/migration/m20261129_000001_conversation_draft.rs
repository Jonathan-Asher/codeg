use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // conversation_draft: the message the user is writing in a
        // conversation's composer, shared by every client of this server (the
        // local window, a remote window, a browser, the iPhone) so a prompt
        // started on one device can be finished on another. One row per
        // conversation, replaced on every save. `rev` only grows: a client
        // saves against the revision it last saw, and a save against an older
        // one is refused, so a draft changed on another device is never
        // overwritten unseen. Sending clears the text (the row stays, so the
        // revision keeps counting). `doc` is the desktop composer's own
        // document (JSON), opaque here; `text` is what every client can show.
        // Hard-deleted with the conversation (an explicit scrub, since deleting
        // a conversation only marks it, and the foreign key for a row that is
        // ever really removed).
        manager
            .create_table(
                Table::create()
                    .table(ConversationDraft::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(ConversationDraft::ConversationId)
                            .integer()
                            .not_null()
                            .primary_key(),
                    )
                    .col(ColumnDef::new(ConversationDraft::Text).text().not_null())
                    .col(ColumnDef::new(ConversationDraft::Doc).text().null())
                    .col(
                        ColumnDef::new(ConversationDraft::Rev)
                            .big_integer()
                            .not_null()
                            .default(0),
                    )
                    // Which client saved it last (a per-window id), and what
                    // to call that device: shown as "Draft changed on <name>".
                    .col(ColumnDef::new(ConversationDraft::ClientId).text().null())
                    .col(ColumnDef::new(ConversationDraft::DeviceId).text().null())
                    .col(ColumnDef::new(ConversationDraft::DeviceName).text().null())
                    .col(ColumnDef::new(ConversationDraft::DeviceKind).text().null())
                    .col(
                        ColumnDef::new(ConversationDraft::UpdatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .foreign_key(
                        ForeignKey::create()
                            .name("fk_conversation_draft_conversation")
                            .from(ConversationDraft::Table, ConversationDraft::ConversationId)
                            .to(Conversation::Table, Conversation::Id)
                            .on_delete(ForeignKeyAction::Cascade)
                            .on_update(ForeignKeyAction::Cascade),
                    )
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(Table::drop().table(ConversationDraft::Table).to_owned())
            .await
    }
}

#[derive(DeriveIden)]
enum ConversationDraft {
    Table,
    ConversationId,
    Text,
    Doc,
    Rev,
    ClientId,
    DeviceId,
    DeviceName,
    DeviceKind,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum Conversation {
    Table,
    Id,
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, DbBackend, Statement};
    use sea_orm_migration::{MigrationTrait, SchemaManager};

    use super::Migration;
    use crate::db::entities::conversation;
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;

    fn sql(s: &str) -> Statement {
        Statement::from_string(DbBackend::Sqlite, s.to_owned())
    }

    async fn columns(conn: &sea_orm::DatabaseConnection) -> Vec<String> {
        conn.query_all(sql("PRAGMA table_info(conversation_draft)"))
            .await
            .expect("table_info")
            .iter()
            .map(|row| row.try_get::<String>("", "name").expect("name"))
            .collect()
    }

    async fn count(conn: &sea_orm::DatabaseConnection) -> i64 {
        conn.query_one(sql("SELECT COUNT(*) AS n FROM conversation_draft"))
            .await
            .expect("count")
            .expect("row")
            .try_get::<i64>("", "n")
            .expect("n")
    }

    #[tokio::test]
    async fn creates_the_table_and_rolls_back() {
        let db = fresh_in_memory_db().await;
        assert_eq!(
            columns(&db.conn).await,
            [
                "conversation_id",
                "text",
                "doc",
                "rev",
                "client_id",
                "device_id",
                "device_name",
                "device_kind",
                "updated_at"
            ]
        );

        let manager = SchemaManager::new(&db.conn);
        Migration.down(&manager).await.expect("down");
        assert!(columns(&db.conn).await.is_empty(), "table dropped");
        Migration.up(&manager).await.expect("up again");
        assert_eq!(columns(&db.conn).await.len(), 9);
    }

    /// A conversation row that is ever really removed takes its draft with it.
    #[tokio::test]
    async fn removing_a_conversation_row_removes_its_draft() {
        use sea_orm::EntityTrait;

        let db = fresh_in_memory_db().await;
        let folder = seed_folder(&db, "/tmp/conversation-draft-migration").await;
        let gone = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        let kept = seed_conversation(&db, folder, AgentType::ClaudeCode).await;
        for conversation_id in [gone, kept] {
            db.conn
                .execute(sql(&format!(
                    "INSERT INTO conversation_draft \
                     (conversation_id, text, rev, updated_at) \
                     VALUES ({conversation_id}, 'half a thought', 1, '2026-11-29 00:00:00')"
                )))
                .await
                .expect("insert draft");
        }
        assert_eq!(count(&db.conn).await, 2);

        conversation::Entity::delete_by_id(gone)
            .exec(&db.conn)
            .await
            .expect("delete conversation row");
        assert_eq!(count(&db.conn).await, 1, "only the kept one's draft");
    }
}
