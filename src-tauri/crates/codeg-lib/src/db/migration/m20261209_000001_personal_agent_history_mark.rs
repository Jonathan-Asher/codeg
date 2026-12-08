//! How far each conversation is in the time machine's index: the turns
//! written (`turns`) and a digest of what they were (`digest`), on the
//! conversation's row of `personal_agent_history_cursor`. With them a
//! conversation that only grew has just its new turns written; one whose
//! transcript was rewritten is written again from the start. Rows from
//! before have neither, and are written again once their conversation
//! changes.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .alter_table(
                Table::alter()
                    .table(PersonalAgentHistoryCursor::Table)
                    .add_column(
                        ColumnDef::new(PersonalAgentHistoryCursor::Turns)
                            .integer()
                            .null(),
                    )
                    .to_owned(),
            )
            .await?;
        manager
            .alter_table(
                Table::alter()
                    .table(PersonalAgentHistoryCursor::Table)
                    .add_column(
                        ColumnDef::new(PersonalAgentHistoryCursor::Digest)
                            .text()
                            .null(),
                    )
                    .to_owned(),
            )
            .await?;
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for column in [
            PersonalAgentHistoryCursor::Digest,
            PersonalAgentHistoryCursor::Turns,
        ] {
            manager
                .alter_table(
                    Table::alter()
                        .table(PersonalAgentHistoryCursor::Table)
                        .drop_column(column)
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden, Clone, Copy)]
enum PersonalAgentHistoryCursor {
    Table,
    Turns,
    Digest,
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, DbBackend, Statement};
    use sea_orm_migration::MigratorTrait;

    use crate::db::migration::Migrator;

    /// A conversation read before keeps its stamp and has no mark: it is
    /// written again once it changes.
    #[tokio::test]
    async fn rows_from_before_keep_their_stamp_without_a_mark() {
        let conn = Database::connect("sqlite::memory:").await.expect("db");
        let idx = <Migrator as MigratorTrait>::migrations()
            .iter()
            .position(|m| {
                m.name()
                    .contains("m20261209_000001_personal_agent_history_mark")
            })
            .expect("migration is registered");
        Migrator::up(&conn, Some(idx as u32))
            .await
            .expect("released");
        conn.execute_unprepared(
            "INSERT INTO personal_agent_history_cursor (source, ref_id, at, mark) \
             VALUES ('session', 7, '2026-12-01T10:00:00+00:00', NULL)",
        )
        .await
        .expect("a row from before");
        Migrator::up(&conn, None).await.expect("migrated");
        let row = conn
            .query_one(Statement::from_string(
                DbBackend::Sqlite,
                "SELECT at, turns, digest FROM personal_agent_history_cursor \
                 WHERE source = 'session' AND ref_id = 7",
            ))
            .await
            .expect("query")
            .expect("row");
        assert_eq!(
            row.try_get_by_index::<Option<String>>(0)
                .unwrap()
                .as_deref(),
            Some("2026-12-01T10:00:00+00:00")
        );
        assert_eq!(row.try_get_by_index::<Option<i32>>(1).unwrap(), None);
        assert_eq!(row.try_get_by_index::<Option<String>>(2).unwrap(), None);
    }
}
