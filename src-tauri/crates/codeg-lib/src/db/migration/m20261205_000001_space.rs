use sea_orm::Statement;
use sea_orm_migration::prelude::*;

#[derive(DeriveMigrationName)]
pub struct Migration;

/// Name of the seeded space. The client may show its own localized label for
/// the row with `is_default`, but the stored name is what a rename replaces.
const DEFAULT_SPACE_NAME: &str = "Default";

#[async_trait::async_trait]
impl MigrationTrait for Migration {
    async fn up(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        // space: a named, optionally colored set of open tabs. Every window
        // shows one space at a time, and switching space swaps the whole tab
        // strip. Spaces belong to this server: each codeg server keeps its
        // own list.
        //
        // HARD-deleted (no `deleted_at`): deleting a space closes its tabs in
        // the same transaction, and nothing else points at a space.
        //
        // The Default space is the tab set that existed before spaces: its
        // tabs are the `opened_tab` rows with `space_id IS NULL`, and its
        // version stays in `app_metadata["opened_tabs_version"]`, so clients
        // that only know `list/save_opened_tabs` keep reading and writing it
        // unchanged. Its own `tabs_version` column is never used.
        manager
            .create_table(
                Table::create()
                    .table(Space::Table)
                    .if_not_exists()
                    .col(
                        ColumnDef::new(Space::Id)
                            .integer()
                            .not_null()
                            .auto_increment()
                            .primary_key(),
                    )
                    .col(ColumnDef::new(Space::Name).text().not_null())
                    // A theme color preset name (the client's THEME_COLORS),
                    // kept as text so a newer preset never fails to decode on
                    // an older build. NULL = the app theme.
                    .col(ColumnDef::new(Space::Color).text().null())
                    // An emoji or a short string. NULL = none.
                    .col(ColumnDef::new(Space::Icon).text().null())
                    .col(
                        ColumnDef::new(Space::SortOrder)
                            .integer()
                            .not_null()
                            .default(0),
                    )
                    .col(
                        ColumnDef::new(Space::IsDefault)
                            .boolean()
                            .not_null()
                            .default(false),
                    )
                    // Logical clock for this space's tab set: compare-and-set
                    // for saves, ordering for `space-tabs://changed`.
                    .col(
                        ColumnDef::new(Space::TabsVersion)
                            .big_integer()
                            .not_null()
                            .default(0),
                    )
                    .col(
                        ColumnDef::new(Space::CreatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .col(
                        ColumnDef::new(Space::UpdatedAt)
                            .timestamp_with_time_zone()
                            .not_null(),
                    )
                    .to_owned(),
            )
            .await?;

        // The Default space always exists. Seeded only when missing, so a
        // re-run (a database restored from a backup taken between the two
        // halves of this migration) never makes a second one.
        let db = manager.get_connection();
        let backend = manager.get_database_backend();
        let defaults = db
            .query_one(Statement::from_string(
                backend,
                "SELECT COUNT(*) AS n FROM space WHERE is_default = 1".to_owned(),
            ))
            .await?
            .map(|row| row.try_get::<i64>("", "n"))
            .transpose()?
            .unwrap_or(0);
        if defaults == 0 {
            let now = chrono::Utc::now();
            db.execute(
                backend.build(
                    Query::insert()
                        .into_table(Space::Table)
                        .columns([
                            Space::Name,
                            Space::SortOrder,
                            Space::IsDefault,
                            Space::TabsVersion,
                            Space::CreatedAt,
                            Space::UpdatedAt,
                        ])
                        .values_panic([
                            DEFAULT_SPACE_NAME.into(),
                            0.into(),
                            true.into(),
                            0i64.into(),
                            now.into(),
                            now.into(),
                        ]),
                ),
            )
            .await?;
        }

        // Which space a tab is in; NULL = the Default space, so every existing
        // row stays where it was. No FK: SQLite cannot add one with ALTER
        // TABLE, and `delete_space` removes the space's rows itself in the
        // same transaction as the space.
        manager
            .alter_table(
                Table::alter()
                    .table(OpenedTab::Table)
                    .add_column(ColumnDef::new(OpenedTab::SpaceId).integer().null())
                    .to_owned(),
            )
            .await?;

        // Every tab read and write names one space and orders by position.
        manager
            .create_index(
                Index::create()
                    .if_not_exists()
                    .name("idx_opened_tab_space_position")
                    .table(OpenedTab::Table)
                    .col(OpenedTab::SpaceId)
                    .col(OpenedTab::Position)
                    .to_owned(),
            )
            .await?;

        Ok(())
    }

    async fn down(&self, manager: &SchemaManager) -> Result<(), DbErr> {
        manager
            .drop_index(
                Index::drop()
                    .name("idx_opened_tab_space_position")
                    .table(OpenedTab::Table)
                    .to_owned(),
            )
            .await?;

        // Tabs of the other spaces would land in the Default set once the
        // column is gone; they close instead.
        manager
            .get_connection()
            .execute_unprepared("DELETE FROM opened_tab WHERE space_id IS NOT NULL")
            .await?;

        manager
            .alter_table(
                Table::alter()
                    .table(OpenedTab::Table)
                    .drop_column(OpenedTab::SpaceId)
                    .to_owned(),
            )
            .await?;

        manager
            .drop_table(Table::drop().table(Space::Table).to_owned())
            .await
    }
}

#[derive(DeriveIden)]
enum Space {
    Table,
    Id,
    Name,
    Color,
    Icon,
    SortOrder,
    IsDefault,
    TabsVersion,
    CreatedAt,
    UpdatedAt,
}

#[derive(DeriveIden)]
enum OpenedTab {
    Table,
    SpaceId,
    Position,
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, DbBackend, EntityTrait, Statement};
    use sea_orm_migration::MigratorTrait;

    use super::*;
    use crate::db::entities::{opened_tab, space};
    use crate::db::migration::Migrator;

    fn sql(s: &str) -> Statement {
        Statement::from_string(DbBackend::Sqlite, s.to_owned())
    }

    /// Every migration BEFORE this one, located by name so a later migration
    /// can't make the setup run this one too.
    async fn legacy_db() -> sea_orm::DatabaseConnection {
        let conn = Database::connect("sqlite::memory:").await.expect("db");
        let idx = Migrator::migrations()
            .iter()
            .position(|m| m.name() == "m20261205_000001_space")
            .expect("space migration is registered");
        Migrator::up(&conn, Some(idx as u32))
            .await
            .expect("legacy migrations");
        conn
    }

    async fn index_columns(conn: &sea_orm::DatabaseConnection) -> Vec<String> {
        conn.query_all(sql(
            "SELECT name FROM pragma_index_info('idx_opened_tab_space_position') ORDER BY seqno",
        ))
        .await
        .expect("index info")
        .iter()
        .map(|row| row.try_get::<String>("", "name").expect("column name"))
        .collect()
    }

    /// A fresh database gets exactly one Default space, readable through the
    /// entity (timestamps included), and the indexed `space_id` column.
    #[tokio::test]
    async fn a_fresh_database_has_the_default_space() {
        let conn = Database::connect("sqlite::memory:").await.expect("db");
        Migrator::up(&conn, None).await.expect("all migrations");

        let spaces = space::Entity::find().all(&conn).await.expect("decode");
        assert_eq!(spaces.len(), 1);
        let default = &spaces[0];
        assert_eq!(default.name, DEFAULT_SPACE_NAME);
        assert!(default.is_default);
        assert_eq!(default.color, None);
        assert_eq!(default.icon, None);
        assert_eq!(default.tabs_version, 0);
        assert_eq!(index_columns(&conn).await, ["space_id", "position"]);
    }

    /// Tabs saved before spaces existed stay in the Default set (NULL), still
    /// decode through the entity, and `down` takes everything back out.
    #[tokio::test]
    async fn existing_tabs_land_in_the_default_space_and_down_reverts() {
        let conn = legacy_db().await;
        conn.execute(sql(
            "INSERT INTO folder (id, name, path, last_opened_at, created_at, updated_at) \
             VALUES (1, 'f', '/tmp/space-migration', '2026-12-01 00:00:00', \
             '2026-12-01 00:00:00', '2026-12-01 00:00:00')",
        ))
        .await
        .expect("folder");
        conn.execute(sql(
            "INSERT INTO opened_tab (folder_id, conversation_id, agent_type, position, \
             is_active, is_pinned, is_anchored, created_at, updated_at) VALUES \
             (1, NULL, 'claude_code', 0, 1, 1, 0, '2026-12-01 00:00:00', '2026-12-01 00:00:00')",
        ))
        .await
        .expect("legacy tab");

        Migrator::up(&conn, None).await.expect("space migration");

        let tabs = opened_tab::Entity::find().all(&conn).await.expect("decode");
        assert_eq!(tabs.len(), 1);
        assert_eq!(tabs[0].space_id, None, "an existing tab is in Default");
        assert_eq!(space::Entity::find().all(&conn).await.unwrap().len(), 1);

        // Running `up` again (a partial earlier run) seeds no second Default.
        Migration
            .up(&SchemaManager::new(&conn))
            .await
            .expect_err("the column already exists");
        assert_eq!(space::Entity::find().all(&conn).await.unwrap().len(), 1);

        conn.execute(sql(
            "INSERT INTO opened_tab (folder_id, conversation_id, agent_type, position, \
             is_active, is_pinned, is_anchored, created_at, updated_at, space_id) VALUES \
             (1, NULL, 'claude_code', 1, 0, 1, 0, '2026-12-01 00:00:00', '2026-12-01 00:00:00', 7)",
        ))
        .await
        .expect("tab in another space");
        Migration
            .down(&SchemaManager::new(&conn))
            .await
            .expect("down");
        let left = conn
            .query_all(sql("SELECT position FROM opened_tab"))
            .await
            .expect("rows");
        assert_eq!(left.len(), 1, "only the Default tab survives down");
        let spaces_table = conn
            .query_all(sql(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'space'",
            ))
            .await
            .expect("tables");
        assert!(spaces_table.is_empty());
        assert!(index_columns(&conn).await.is_empty());
    }

    /// The migration on a copy of a real codeg database, when one is given:
    /// `CODEG_SPACES_REAL_DB=/path/to/codeg.db cargo test ... -- --ignored`.
    /// The file is copied to a temp dir first; the original is never opened
    /// for writing.
    #[tokio::test]
    #[ignore = "needs CODEG_SPACES_REAL_DB pointing at a copy of a real database"]
    async fn the_migration_applies_to_a_real_database_copy() {
        let Ok(source) = std::env::var("CODEG_SPACES_REAL_DB") else {
            panic!("set CODEG_SPACES_REAL_DB to a codeg.db copy");
        };
        let dir = tempfile::tempdir().expect("temp dir");
        let copy = dir.path().join("codeg.db");
        std::fs::copy(&source, &copy).expect("copy the database");
        let url = format!("sqlite:{}?mode=rwc", copy.to_string_lossy());
        let conn = Database::connect(url).await.expect("open the copy");

        let count = |table: &'static str| {
            let conn = conn.clone();
            async move {
                conn.query_one(sql(&format!("SELECT COUNT(*) AS n FROM {table}")))
                    .await
                    .expect("count")
                    .expect("row")
                    .try_get::<i64>("", "n")
                    .expect("n")
            }
        };
        let tabs_before = count("opened_tab").await;
        let version_before = conn
            .query_one(sql(
                "SELECT value FROM app_metadata WHERE key = 'opened_tabs_version'",
            ))
            .await
            .expect("version")
            .map(|row| row.try_get::<String>("", "value").expect("value"));

        Migrator::up(&conn, None).await.expect("pending migrations");

        let spaces = space::Entity::find().all(&conn).await.expect("decode");
        assert_eq!(spaces.len(), 1);
        assert!(spaces[0].is_default);
        let tabs = opened_tab::Entity::find().all(&conn).await.expect("decode");
        assert_eq!(tabs.len() as i64, tabs_before, "no tab lost");
        assert!(tabs.iter().all(|t| t.space_id.is_none()), "all in Default");
        let version_after = conn
            .query_one(sql(
                "SELECT value FROM app_metadata WHERE key = 'opened_tabs_version'",
            ))
            .await
            .expect("version")
            .map(|row| row.try_get::<String>("", "value").expect("value"));
        assert_eq!(version_after, version_before, "the Default version is kept");
        assert_eq!(index_columns(&conn).await, ["space_id", "position"]);

        let (snapshot, _) = crate::db::service::tab_service::snapshot_tabs(&conn)
            .await
            .expect("snapshot");
        eprintln!(
            "real database: {} tab rows, {} decoded into the Default set, version {:?}",
            tabs_before,
            snapshot.len(),
            version_after
        );
    }
}
