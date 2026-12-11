//! Who asked a side question, when it was not the user: another agent session
//! asking this one (`askedBy` on the side-question request, see
//! `crate::acp::side_question::AskedBy`). Three nullable columns on
//! `side_question`: the asking session's name, its address (e.g. `334@box`)
//! and its machine. NULL on all of them is the user's own `/btw`, which is
//! every row from before. A row with an asker is listed apart in the `/btw`
//! panel and never goes back to the agent as `history`.

use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for column in [
            SideQuestion::AskedByName,
            SideQuestion::AskedByAddress,
            SideQuestion::AskedByMachine,
        ] {
            manager
                .alter_table(
                    Table::alter()
                        .table(SideQuestion::Table)
                        .add_column(ColumnDef::new(column).text().null())
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        for column in [
            SideQuestion::AskedByMachine,
            SideQuestion::AskedByAddress,
            SideQuestion::AskedByName,
        ] {
            manager
                .alter_table(
                    Table::alter()
                        .table(SideQuestion::Table)
                        .drop_column(column)
                        .to_owned(),
                )
                .await?;
        }
        Ok(())
    }
}

#[derive(DeriveIden)]
enum SideQuestion {
    Table,
    AskedByName,
    AskedByAddress,
    AskedByMachine,
}
