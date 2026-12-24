//! Test scaffolding: fresh in-memory SQLite database + minimal seed helpers.
//! Used by manager + lifecycle tests that need a real DB without touching the
//! filesystem.

use std::path::Path;

use sea_orm::{ConnectionTrait, Database, DatabaseConnection, DbBackend, Statement};
use sea_orm_migration::MigratorTrait;

use crate::db::error::DbError;
use crate::db::migration::Migrator;
use crate::db::service::{conversation_service, folder_service};
use crate::db::AppDatabase;
use crate::models::agent::AgentType;

/// The fully migrated schema, built once per test process.
///
/// Running every migration takes seconds of CPU in a debug build, and about a
/// thousand tests each want a database of their own. Copying the finished pages
/// gives each test the same private database for a few milliseconds.
static MIGRATED: tokio::sync::OnceCell<std::sync::Mutex<rusqlite::Connection>> =
    tokio::sync::OnceCell::const_new();

/// Copy every page of `src` over `dst`.
fn copy_database(src: &rusqlite::Connection, dst: &mut rusqlite::Connection) {
    let backup = rusqlite::backup::Backup::new(src, dst).expect("start database copy");
    let step = backup.step(-1).expect("copy database");
    assert_eq!(step, rusqlite::backup::StepResult::Done, "copy database");
}

/// Run `f` on the one connection behind an in-memory `conn`, as rusqlite sees
/// it. Both crates link the same SQLite (see `rusqlite` in Cargo.toml), so the
/// handle can be shared while the pool's connection is held.
async fn with_raw_connection<R>(
    conn: &DatabaseConnection,
    f: impl FnOnce(&mut rusqlite::Connection) -> R,
) -> R {
    let mut pooled = conn
        .get_sqlite_connection_pool()
        .acquire()
        .await
        .expect("acquire in-memory connection");
    let mut handle = pooled.lock_handle().await.expect("lock sqlite handle");
    // SAFETY: the handle stays locked, and so valid and unused by the pool, for
    // as long as `raw` lives; `from_handle` does not take ownership of it.
    let mut raw = unsafe { rusqlite::Connection::from_handle(handle.as_raw_handle().as_ptr()) }
        .expect("wrap sqlite handle");
    f(&mut raw)
}

async fn open_in_memory() -> DatabaseConnection {
    let conn = Database::connect("sqlite::memory:")
        .await
        .expect("open in-memory sqlite");
    // Match the production pragma set as closely as needed for migrations.
    conn.execute(Statement::from_string(
        DbBackend::Sqlite,
        "PRAGMA foreign_keys=ON;".to_owned(),
    ))
    .await
    .expect("foreign_keys pragma");
    conn
}

async fn migrated_template() -> &'static std::sync::Mutex<rusqlite::Connection> {
    MIGRATED
        .get_or_init(|| async {
            let conn = open_in_memory().await;
            Migrator::up(&conn, None)
                .await
                .map_err(|e| DbError::Migration(e.to_string()))
                .expect("run migrations");
            let mut template =
                rusqlite::Connection::open_in_memory().expect("open template database");
            with_raw_connection(&conn, |raw| copy_database(raw, &mut template)).await;
            std::sync::Mutex::new(template)
        })
        .await
}

/// On-disk SQLite DB mirroring `init_database` essentials. Backup tests need a
/// real file because `VACUUM INTO` against a `sqlite::memory:` pool routes the
/// snapshot to a separate, empty connection. When `source.db` already exists in
/// `dir` (e.g. a restart test reopening the same file), its existing rows are
/// preserved instead of overwritten.
pub async fn fresh_disk_db(dir: &Path) -> AppDatabase {
    let path = dir.join("source.db");
    if !path.exists() {
        let migrated = migrated_template().await;
        let mut disk = rusqlite::Connection::open(&path).expect("open disk template target");
        let template = migrated.lock().unwrap_or_else(|e| e.into_inner());
        copy_database(&template, &mut disk);
    }
    let url = format!("sqlite:{}?mode=rwc", path.to_string_lossy());
    let conn = Database::connect(url).await.expect("open disk db");
    conn.execute(Statement::from_string(
        DbBackend::Sqlite,
        "PRAGMA journal_mode=WAL;".to_owned(),
    ))
    .await
    .expect("wal pragma");
    conn.execute(Statement::from_string(
        DbBackend::Sqlite,
        "PRAGMA foreign_keys=ON;".to_owned(),
    ))
    .await
    .expect("foreign_keys pragma");
    AppDatabase { conn }
}

pub async fn fresh_in_memory_db() -> AppDatabase {
    let migrated = migrated_template().await;
    let conn = open_in_memory().await;
    with_raw_connection(&conn, |raw| {
        let template = migrated.lock().unwrap_or_else(|e| e.into_inner());
        copy_database(&template, raw);
    })
    .await;
    AppDatabase { conn }
}

pub async fn seed_folder(db: &AppDatabase, path: &str) -> i32 {
    folder_service::add_folder(&db.conn, path)
        .await
        .expect("seed folder")
        .id
}

pub async fn seed_conversation(db: &AppDatabase, folder_id: i32, agent_type: AgentType) -> i32 {
    conversation_service::create(&db.conn, folder_id, agent_type, None, None)
        .await
        .expect("seed conversation")
        .id
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn dump(conn: &DatabaseConnection, sql: &str) -> Vec<String> {
        conn.query_all(Statement::from_string(DbBackend::Sqlite, sql.to_owned()))
            .await
            .expect("query")
            .iter()
            .map(|row| row.try_get_by_index::<String>(0).expect("text column"))
            .collect()
    }

    #[tokio::test]
    async fn a_copied_database_has_the_schema_the_migrations_make() {
        let migrated = open_in_memory().await;
        Migrator::up(&migrated, None).await.expect("run migrations");
        let copied = fresh_in_memory_db().await.conn;
        for sql in [
            "SELECT type || ' ' || name || ' ' || COALESCE(sql, '') FROM sqlite_master ORDER BY 1",
            "SELECT version FROM seaql_migrations ORDER BY 1",
        ] {
            let expected = dump(&migrated, sql).await;
            assert!(!expected.is_empty());
            assert_eq!(dump(&copied, sql).await, expected);
        }
        assert_eq!(
            dump(&copied, "SELECT CAST(foreign_keys AS TEXT) FROM pragma_foreign_keys").await,
            ["1"]
        );
    }

    #[tokio::test]
    async fn copied_databases_do_not_share_rows() {
        let (one, two) = (fresh_in_memory_db().await, fresh_in_memory_db().await);
        seed_folder(&one, "/only/in/one").await;
        let count = "SELECT CAST(COUNT(*) AS TEXT) FROM folder WHERE path = '/only/in/one'";
        assert_eq!(dump(&one.conn, count).await, ["1"]);
        assert_eq!(dump(&two.conn, count).await, ["0"]);
        assert_eq!(dump(&fresh_in_memory_db().await.conn, count).await, ["0"]);
    }

    #[tokio::test]
    async fn fresh_disk_db_copies_schema_and_sets_wal() {
        let dir = tempfile::tempdir().expect("tempdir");
        let disk = fresh_disk_db(dir.path()).await;
        let mem = fresh_in_memory_db().await;
        for sql in [
            "SELECT type || ' ' || name || ' ' || COALESCE(sql, '') FROM sqlite_master ORDER BY 1",
            "SELECT version FROM seaql_migrations ORDER BY 1",
        ] {
            assert_eq!(dump(&disk.conn, sql).await, dump(&mem.conn, sql).await);
        }
        assert_eq!(
            dump(&disk.conn, "PRAGMA journal_mode").await,
            ["wal"]
        );
        assert_eq!(
            dump(&disk.conn, "SELECT CAST(foreign_keys AS TEXT) FROM pragma_foreign_keys").await,
            ["1"]
        );
        // Reopening the same directory must preserve existing rows (restart tests).
        seed_folder(&disk, "/persisted/across/reopen").await;
        drop(disk);
        let reopened = fresh_disk_db(dir.path()).await;
        assert_eq!(
            dump(
                &reopened.conn,
                "SELECT CAST(COUNT(*) AS TEXT) FROM folder WHERE path = '/persisted/across/reopen'"
            )
            .await,
            ["1"]
        );
    }
}
