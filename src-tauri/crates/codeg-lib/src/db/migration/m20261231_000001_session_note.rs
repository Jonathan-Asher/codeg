use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // session_note: what other sessions left for a conversation that needs
        // no answer. It waits here until the conversation's next prompt, takes
        // the ride and is deleted (see `crate::session_notes`). Hard-deleted
        // with the conversation too: by an explicit scrub, since deleting one
        // only marks it, and through the foreign key when a row is ever removed.
        manager
            .create_table(
                Table::create()
                    .table(SessionNote::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(SessionNote::Id)
                            .integer()
                            .not_null()
                            .auto_increment()
                            .primary_key(),
                    )
                    .col(
                        ColumnDef::new(SessionNote::ConversationId)
                            .integer()
                            .not_null(),
                    )
                    .col(ColumnDef::new(SessionNote::Content).text().not_null())
                    .col(
                        ColumnDef::new(SessionNote::CreatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .foreign_key(
                        ForeignKey::create()
                            .name("fk_session_note_conversation")
                            .from(SessionNote::Table, SessionNote::ConversationId)
                            .to(Conversation::Table, Conversation::Id)
                            .on_delete(ForeignKeyAction::Cascade)
                            .on_update(ForeignKeyAction::Cascade),
                    )
                    .to_owned(),
            )
            .await?;

        manager
            .create_index(
                Index::create()
                    .if_not_exists()
                    .name("idx_session_note_conversation")
                    .table(SessionNote::Table)
                    .col(SessionNote::ConversationId)
                    .to_owned(),
            )
            .await
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_table(Table::drop().table(SessionNote::Table).to_owned())
            .await
    }
}

#[derive(DeriveIden)]
enum SessionNote {
    Table,
    Id,
    ConversationId,
    Content,
    CreatedAt,
}

#[derive(DeriveIden)]
enum Conversation {
    Table,
    Id,
}
