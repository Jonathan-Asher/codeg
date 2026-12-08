//! How busy the foreground is, for background work that gives way to it (the
//! history index writes a little at a time and waits while people are being
//! served).
//!
//! Two cheap signals, read without touching the database:
//!
//!   * an HTTP API request started or ended in the last [`QUIET`] — the router
//!     notes each one ([`note_request`]);
//!   * a pooled database connection in use. A request reading or writing holds
//!     one, and so does a writer waiting out another's write lock. Background
//!     work asks between its transactions, when it holds none itself, so any
//!     connection in use is someone else's — though not always someone being
//!     served (a future parked mid-query keeps its connection), so this one
//!     is waited on only briefly.
//!
//! A long request that does not touch the database (an upload, a model call)
//! counts only as it starts and ends, so it never holds background work back.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use sea_orm::DatabaseConnection;

/// A request noted this recently keeps the foreground busy.
pub const QUIET: Duration = Duration::from_millis(250);

fn origin() -> Instant {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    *ORIGIN.get_or_init(Instant::now)
}

/// When the last request was noted, in milliseconds after [`origin`] plus one
/// (0: none yet).
static LAST_REQUEST: AtomicU64 = AtomicU64::new(0);

fn now_ms() -> u64 {
    origin().elapsed().as_millis() as u64 + 1
}

/// A request starts or ends.
pub fn note_request() {
    LAST_REQUEST.fetch_max(now_ms(), Ordering::Relaxed);
}

/// Whether a request was noted in the last [`QUIET`].
pub fn served_lately() -> bool {
    let last = LAST_REQUEST.load(Ordering::Relaxed);
    last != 0 && now_ms().saturating_sub(last) < QUIET.as_millis() as u64
}

/// The pool's connections in use now.
pub fn connections_in_use(conn: &DatabaseConnection) -> u32 {
    match conn {
        DatabaseConnection::SqlxSqlitePoolConnection(_) => {
            let pool = conn.get_sqlite_connection_pool();
            pool.size().saturating_sub(pool.num_idle() as u32)
        }
        _ => 0,
    }
}

/// Whether someone is being served: background work waits before its next
/// transaction.
pub fn busy(conn: &DatabaseConnection) -> bool {
    served_lately() || connections_in_use(conn) > 0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The pool takes a connection back on a task of its own: wait for it.
    async fn settled(conn: &DatabaseConnection) -> u32 {
        for _ in 0..200 {
            if connections_in_use(conn) == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        connections_in_use(conn)
    }

    #[tokio::test]
    async fn a_request_keeps_the_foreground_busy_and_so_does_a_held_connection() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let conn = &db.conn;
        note_request();
        assert!(served_lately() && busy(conn));
        // Nothing held between statements; a transaction holds its connection
        // until it ends.
        assert_eq!(settled(conn).await, 0);
        let txn = sea_orm::TransactionTrait::begin(conn).await.unwrap();
        assert_eq!(connections_in_use(conn), 1);
        assert!(busy(conn));
        txn.rollback().await.unwrap();
        assert_eq!(settled(conn).await, 0);
    }
}
