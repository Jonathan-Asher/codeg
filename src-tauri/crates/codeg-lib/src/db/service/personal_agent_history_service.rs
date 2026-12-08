//! The time machine's store (8.2): the documents, the full-text index kept
//! in step with them by triggers, and how far each source has been read.
//! What goes in a document, and how hits are ranked, is the engine's
//! (`personal_agent::history`).
//!
//! Every write to the index is a short transaction. Each document in or out
//! is a trigram index update under SQLite's one write lock, so a whole
//! conversation, a source or a deleted conversation's documents go a few at
//! a time ([`Pace`]), and in the background each transaction first waits for
//! the foreground to go quiet (`db::foreground`).

use std::collections::HashMap;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use sea_orm::{
    ActiveValue::{NotSet, Set},
    ColumnTrait, ConnectionTrait, DatabaseConnection, DbBackend, DbErr, EntityTrait,
    FromQueryResult, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, Statement,
    TransactionTrait, Value,
};

use crate::db::entities::conversation::{self, ConversationKind};
use crate::db::entities::personal_agent_history_cursor as cursor;
use crate::db::entities::personal_agent_history_doc as doc;
use crate::db::error::DbError;
use crate::db::foreground;

pub const TIMELINE: &str = "timeline";
pub const MESSAGE: &str = "message";
pub const SESSION: &str = "session";
pub const TASK: &str = "task";

/// Every source, in the order a search names them.
pub const SOURCES: [&str; 4] = [TIMELINE, SESSION, TASK, MESSAGE];

const INSERT_CHUNK: usize = 200;

// ── writing a little at a time ──────────────────────────────────────────────

/// What a transaction should take at most; the documents per transaction
/// follow what the last ones took.
const TXN_TARGET: Duration = Duration::from_millis(40);
const ROOM_START: usize = 32;
const ROOM_MIN: usize = 4;
const ROOM_MAX: usize = 256;
/// A transaction's text at most, in bytes. A turn's pieces go together, so
/// a transaction holding one long turn can carry more.
pub const TEXT_MAX: usize = 100_000;
/// How long a background transaction waits while people are being served
/// (a request lately) before it goes anyway: busy all along, the index still
/// moves on, one short transaction at a time.
const DEFER_MAX: Duration = Duration::from_secs(2);
/// How long a transaction waits while another pooled connection is in use.
/// A writer waiting for the lock holds one, and gets the lock within this
/// (SQLite's busy handler looks again every few to 25 ms early in its wait);
/// so may a reader, or a caller's own future parked mid-query, which never
/// lets go while the pass runs — so not for long.
const IN_USE_MAX: Duration = Duration::from_millis(250);
const HURRIED_IN_USE_MAX: Duration = Duration::from_millis(50);
/// How often a waiting transaction looks again. The pool takes back the
/// connection of the pass's own last statement on a task of its own, so the
/// first looks come quickly.
const DEFER_STEPS_MS: [u64; 6] = [1, 2, 5, 10, 25, 50];

/// What an indexing pass wrote, for its one log line.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Tally {
    /// Conversations written.
    pub conversations: u32,
    /// Timeline rows, messages and tasks written.
    pub rows: u32,
    /// Documents in, and out.
    pub inserted: u64,
    pub removed: u64,
    pub txns: u32,
    /// The documents of the largest transaction.
    pub largest: u32,
    /// The transactions' time together: how long the pass held the write
    /// lock, as near as its caller can tell.
    pub held: Duration,
    pub longest: Duration,
    /// Time spent waiting for the foreground.
    pub waited: Duration,
}

/// How the index writes: in transactions short enough to stay under
/// [`TXN_TARGET`], each one after [`Pace::ready`] said so.
#[derive(Debug)]
pub struct Pace {
    background: bool,
    /// Documents one transaction takes now.
    room: usize,
    /// The room stays as it was set.
    fixed: bool,
    /// Transactions it may still write; none: no limit. A test stops a pass
    /// midway with it.
    budget: Option<u32>,
    started: Instant,
    pub tally: Tally,
}

impl Pace {
    /// Background work: gives way to the foreground before each transaction.
    pub fn background() -> Self {
        Self {
            background: true,
            room: ROOM_START,
            fixed: false,
            budget: None,
            started: Instant::now(),
            tally: Tally::default(),
        }
    }

    /// Work a person waits for (a search catching the timeline up), or done
    /// while holding what one waits for: short transactions all the same,
    /// letting a writer that waits for the lock through between them, but
    /// not waiting for the foreground to go quiet.
    pub fn foreground() -> Self {
        Self {
            background: false,
            ..Self::background()
        }
    }

    /// At most `room` documents a transaction, whatever the ones before took.
    pub fn with_room(mut self, room: usize) -> Self {
        self.room = room.max(1);
        self.fixed = true;
        self
    }

    /// At most `txns` transactions; after them [`Pace::ready`] says stop.
    pub fn with_budget(mut self, txns: u32) -> Self {
        self.budget = Some(txns);
        self
    }

    pub fn room(&self) -> usize {
        self.room
    }

    /// Whether the next transaction may go, and when (`db::foreground`):
    /// in the background, once no request was served lately (or after
    /// [`DEFER_MAX`]) and no other connection is in use (or after
    /// [`IN_USE_MAX`]); hurried, only the second, and for less. `false` once
    /// the budget is spent. Called between transactions, never inside one:
    /// a connection the caller held would count as someone else's.
    pub async fn ready(&mut self, conn: &DatabaseConnection) -> bool {
        if self.budget == Some(0) {
            return false;
        }
        tokio::task::yield_now().await;
        let in_use_max = if self.background {
            IN_USE_MAX
        } else {
            HURRIED_IN_USE_MAX
        };
        let start = Instant::now();
        let mut step = 0;
        loop {
            let waited = start.elapsed();
            let serving = self.background && foreground::served_lately() && waited < DEFER_MAX;
            let in_use = foreground::connections_in_use(conn) > 0 && waited < in_use_max;
            if !serving && !in_use {
                break;
            }
            let ms = DEFER_STEPS_MS[step.min(DEFER_STEPS_MS.len() - 1)];
            step += 1;
            tokio::time::sleep(Duration::from_millis(ms)).await;
        }
        self.tally.waited += start.elapsed();
        true
    }

    /// `other`'s writes counted in this one's (a pass that hurried part of
    /// its work).
    pub fn absorb(&mut self, other: &Pace) {
        let (t, o) = (&mut self.tally, &other.tally);
        t.conversations += o.conversations;
        t.rows += o.rows;
        t.inserted += o.inserted;
        t.removed += o.removed;
        t.txns += o.txns;
        t.largest = t.largest.max(o.largest);
        t.held += o.held;
        t.longest = t.longest.max(o.longest);
        t.waited += o.waited;
    }

    /// A transaction that put `inserted` documents in and took `removed` out
    /// in `took`: counted, and the next one sized to stay short.
    fn wrote(&mut self, inserted: usize, removed: usize, took: Duration) {
        let t = &mut self.tally;
        t.txns += 1;
        t.inserted += inserted as u64;
        t.removed += removed as u64;
        t.largest = t.largest.max((inserted + removed) as u32);
        t.held += took;
        t.longest = t.longest.max(took);
        if let Some(b) = self.budget.as_mut() {
            *b = b.saturating_sub(1);
        }
        if self.fixed {
            return;
        }
        if took > TXN_TARGET * 2 {
            self.room = (self.room / 2).max(ROOM_MIN);
        } else if took < TXN_TARGET / 2 && inserted + removed >= self.room {
            self.room = (self.room * 2).min(ROOM_MAX);
        }
    }

    /// The pass's one line: what it wrote and how long it held the lock.
    pub fn log(&self, pass: &str) {
        let t = &self.tally;
        let took = self.started.elapsed();
        let line = format!(
            "[personal_agent] history {pass}: {} conversation(s), {} row(s), \
             +{} -{} document(s) in {} transaction(s), lock held {} ms (longest {} ms), \
             gave way {} ms, took {} ms",
            t.conversations,
            t.rows,
            t.inserted,
            t.removed,
            t.txns,
            t.held.as_millis(),
            t.longest.as_millis(),
            t.waited.as_millis(),
            took.as_millis()
        );
        if t.txns > 0 {
            tracing::info!(
                pass,
                conversations = t.conversations,
                rows = t.rows,
                inserted = t.inserted,
                removed = t.removed,
                txns = t.txns,
                held_ms = t.held.as_millis() as u64,
                longest_ms = t.longest.as_millis() as u64,
                waited_ms = t.waited.as_millis() as u64,
                took_ms = took.as_millis() as u64,
                "{line}"
            );
        } else {
            tracing::debug!("{line}");
        }
    }
}

/// Documents out by id, in transactions of [`Pace::room`], each when the
/// pace says so. Whether all went (`false`: the pace stopped it).
async fn remove_ids(
    conn: &DatabaseConnection,
    ids: &[i32],
    pace: &mut Pace,
) -> Result<bool, DbError> {
    let mut rest = ids;
    while !rest.is_empty() {
        if !pace.ready(conn).await {
            return Ok(false);
        }
        let (now, later) = rest.split_at(pace.room().min(rest.len()));
        let started = Instant::now();
        doc::Entity::delete_many()
            .filter(doc::Column::Id.is_in(now.iter().copied()))
            .exec(conn)
            .await?;
        pace.wrote(0, now.len(), started.elapsed());
        rest = later;
    }
    Ok(true)
}

/// The ids a query of one `id` column reads.
async fn ids_of(
    conn: &DatabaseConnection,
    sql: &str,
    values: Vec<Value>,
) -> Result<Vec<i32>, DbError> {
    let rows = conn
        .query_all(Statement::from_sql_and_values(
            DbBackend::Sqlite,
            sql,
            values,
        ))
        .await?;
    Ok(rows
        .iter()
        .map(|r| r.try_get_by_index::<i32>(0).map_err(DbErr::from))
        .collect::<Result<Vec<_>, _>>()?)
}

/// A document to write.
#[derive(Debug, Clone, PartialEq)]
pub struct NewDoc {
    pub source: &'static str,
    pub ref_id: i32,
    pub part: String,
    pub role: &'static str,
    pub bot_id: Option<i32>,
    pub peer_bot_id: Option<i32>,
    pub folder_id: Option<i32>,
    pub agent_type: Option<String>,
    pub title: Option<String>,
    pub body: String,
    pub weight: i32,
    pub at: DateTime<Utc>,
    pub row_id: Option<i32>,
    pub conversation_id: Option<i32>,
}

impl NewDoc {
    fn into_active(self) -> doc::ActiveModel {
        doc::ActiveModel {
            id: NotSet,
            source: Set(self.source.to_string()),
            ref_id: Set(self.ref_id),
            part: Set(self.part),
            role: Set(self.role.to_string()),
            bot_id: Set(self.bot_id),
            peer_bot_id: Set(self.peer_bot_id),
            folder_id: Set(self.folder_id),
            agent_type: Set(self.agent_type),
            title: Set(self.title),
            body: Set(self.body),
            weight: Set(self.weight),
            at: Set(self.at),
            row_id: Set(self.row_id),
            conversation_id: Set(self.conversation_id),
        }
    }
}

/// `source`'s `ref_id` as `docs` say: how many documents went out.
async fn put<C: ConnectionTrait>(
    conn: &C,
    source: &str,
    ref_id: i32,
    docs: Vec<NewDoc>,
) -> Result<u64, DbError> {
    let removed = doc::Entity::delete_many()
        .filter(doc::Column::Source.eq(source))
        .filter(doc::Column::RefId.eq(ref_id))
        .exec(conn)
        .await?
        .rows_affected;
    let mut docs = docs.into_iter().peekable();
    while docs.peek().is_some() {
        let chunk: Vec<doc::ActiveModel> = docs
            .by_ref()
            .take(INSERT_CHUNK)
            .map(NewDoc::into_active)
            .collect();
        doc::Entity::insert_many(chunk).exec(conn).await?;
    }
    Ok(removed)
}

/// What `source`'s `ref_id` reads as now: its documents, none when there is
/// nothing to find in it.
pub async fn replace(
    conn: &DatabaseConnection,
    source: &str,
    ref_id: i32,
    docs: Vec<NewDoc>,
) -> Result<(), DbError> {
    let txn = conn.begin().await?;
    put(&txn, source, ref_id, docs).await?;
    txn.commit().await?;
    Ok(())
}

/// [`replace`], counted in `pace` — called once [`Pace::ready`] said so. A
/// row is one text (its pieces at most a few hundred KB), so one
/// transaction each.
pub async fn replace_counted(
    conn: &DatabaseConnection,
    source: &str,
    ref_id: i32,
    docs: Vec<NewDoc>,
    pace: &mut Pace,
) -> Result<(), DbError> {
    let started = Instant::now();
    let inserted = docs.len();
    let txn = conn.begin().await?;
    let removed = put(&txn, source, ref_id, docs).await?;
    txn.commit().await?;
    pace.wrote(inserted, removed as usize, started.elapsed());
    pace.tally.rows += 1;
    Ok(())
}

/// A conversation as read when it was as of `updated_at`: its documents and
/// the stamp that says so, together, in one transaction — for a small one.
/// The index proper writes a conversation a few turns at a time
/// ([`put_session`]); this leaves it no mark, so the next of those writes it
/// all again.
pub async fn replace_session(
    conn: &DatabaseConnection,
    conversation_id: i32,
    updated_at: DateTime<Utc>,
    docs: Vec<NewDoc>,
) -> Result<(), DbError> {
    let txn = conn.begin().await?;
    put(&txn, SESSION, conversation_id, docs).await?;
    stamp(&txn, SESSION, conversation_id, Some(updated_at), None).await?;
    set_session_mark(&txn, conversation_id, None, None).await?;
    txn.commit().await?;
    Ok(())
}

async fn stamp<C: ConnectionTrait>(
    conn: &C,
    source: &str,
    ref_id: i32,
    at: Option<DateTime<Utc>>,
    mark: Option<i32>,
) -> Result<(), DbError> {
    cursor::Entity::insert(cursor::ActiveModel {
        source: Set(source.to_string()),
        ref_id: Set(ref_id),
        at: Set(at),
        mark: Set(mark),
        turns: NotSet,
        digest: NotSet,
    })
    .on_conflict(
        sea_orm::sea_query::OnConflict::columns([cursor::Column::Source, cursor::Column::RefId])
            .update_columns([cursor::Column::At, cursor::Column::Mark])
            .to_owned(),
    )
    .exec(conn)
    .await?;
    Ok(())
}

/// How far a conversation is in the index: its first `turns` turns, and a
/// digest of what they were (`personal_agent::history` reads it to tell a
/// transcript that only grew from one that was rewritten).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionMark {
    pub turns: i32,
    pub digest: String,
}

/// The conversation's mark, when it has one.
pub async fn session_mark(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<Option<SessionMark>, DbError> {
    Ok(
        cursor::Entity::find_by_id((SESSION.to_string(), conversation_id))
            .one(conn)
            .await?
            .and_then(|c| {
                Some(SessionMark {
                    turns: c.turns?,
                    digest: c.digest?,
                })
            }),
    )
}

/// The conversation's mark, and with `at` its stamp; a conversation without
/// a stamp yet stays unread ([`stale_sessions`]) until the last write gives
/// it one.
async fn set_session_mark<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
    mark: Option<&SessionMark>,
    at: Option<DateTime<Utc>>,
) -> Result<(), DbError> {
    let mut columns = vec![cursor::Column::Turns, cursor::Column::Digest];
    if at.is_some() {
        columns.push(cursor::Column::At);
    }
    cursor::Entity::insert(cursor::ActiveModel {
        source: Set(SESSION.to_string()),
        ref_id: Set(conversation_id),
        at: Set(at),
        mark: Set(None),
        turns: Set(mark.map(|m| m.turns)),
        digest: Set(mark.map(|m| m.digest.clone())),
    })
    .on_conflict(
        sea_orm::sea_query::OnConflict::columns([cursor::Column::Source, cursor::Column::RefId])
            .update_columns(columns)
            .to_owned(),
    )
    .exec(conn)
    .await?;
    Ok(())
}

/// The ids of a conversation's documents for its turns from `from` on (a
/// turn's part starts with its place, `"{i}:…"`); from 0, all of them, the
/// title's too. Read off the `(source, ref_id, part)` index alone, without
/// the write lock.
pub async fn session_doc_ids(
    conn: &DatabaseConnection,
    conversation_id: i32,
    from: usize,
) -> Result<Vec<i32>, DbError> {
    let from = from as i64;
    ids_of(
        conn,
        "SELECT id FROM personal_agent_history_doc WHERE source = ? AND ref_id = ? \
         AND (? = 0 OR (part GLOB '[0-9]*' AND CAST(part AS INTEGER) >= ?)) ORDER BY id",
        vec![
            SESSION.into(),
            conversation_id.into(),
            from.into(),
            from.into(),
        ],
    )
    .await
}

/// One transaction taking `ids` out of the index (a conversation's
/// documents to write again), counted in `pace` — called once
/// [`Pace::ready`] said so, with at most [`Pace::room`] of them.
pub async fn remove_docs(
    conn: &DatabaseConnection,
    ids: &[i32],
    pace: &mut Pace,
) -> Result<(), DbError> {
    let started = Instant::now();
    doc::Entity::delete_many()
        .filter(doc::Column::Id.is_in(ids.iter().copied()))
        .exec(conn)
        .await?;
    pace.wrote(0, ids.len(), started.elapsed());
    Ok(())
}

/// One transaction of a conversation's index, called once [`Pace::ready`]
/// said so: `remove` out, `docs` in, and the mark they bring it to — with
/// `at` (the last one) the stamp that the conversation is read as of then.
pub async fn put_session(
    conn: &DatabaseConnection,
    conversation_id: i32,
    remove: &[i32],
    docs: Vec<NewDoc>,
    mark: &SessionMark,
    at: Option<DateTime<Utc>>,
    pace: &mut Pace,
) -> Result<(), DbError> {
    let started = Instant::now();
    let inserted = docs.len();
    let txn = conn.begin().await?;
    if !remove.is_empty() {
        doc::Entity::delete_many()
            .filter(doc::Column::Id.is_in(remove.iter().copied()))
            .exec(&txn)
            .await?;
    }
    let mut docs = docs.into_iter().peekable();
    while docs.peek().is_some() {
        let chunk: Vec<doc::ActiveModel> = docs
            .by_ref()
            .take(INSERT_CHUNK)
            .map(NewDoc::into_active)
            .collect();
        doc::Entity::insert_many(chunk).exec(&txn).await?;
    }
    set_session_mark(&txn, conversation_id, Some(mark), at).await?;
    txn.commit().await?;
    pace.wrote(inserted, remove.len(), started.elapsed());
    Ok(())
}

/// The conversation read as of `updated_at`, its documents as they were.
pub async fn stamp_session(
    conn: &DatabaseConnection,
    conversation_id: i32,
    updated_at: DateTime<Utc>,
) -> Result<(), DbError> {
    stamp(conn, SESSION, conversation_id, Some(updated_at), None).await
}

/// Whether `source`'s `ref_id` has documents.
pub async fn has_docs(
    conn: &DatabaseConnection,
    source: &str,
    ref_id: i32,
) -> Result<bool, DbError> {
    Ok(doc::Entity::find()
        .filter(doc::Column::Source.eq(source))
        .filter(doc::Column::RefId.eq(ref_id))
        .count(conn)
        .await?
        > 0)
}

/// How far `source` (timeline, messages, tasks) has been read: the last
/// change, by its time and id.
pub async fn cursor_of(
    conn: &DatabaseConnection,
    source: &str,
) -> Result<Option<(DateTime<Utc>, i32)>, DbError> {
    Ok(cursor::Entity::find_by_id((source.to_string(), 0))
        .one(conn)
        .await?
        .and_then(|c| Some((c.at?, c.mark?))))
}

pub async fn set_cursor(
    conn: &DatabaseConnection,
    source: &str,
    at: DateTime<Utc>,
    id: i32,
) -> Result<(), DbError> {
    stamp(conn, source, 0, Some(at), Some(id)).await
}

/// Forget `source`: its documents and how far it was read.
pub async fn clear_source(conn: &DatabaseConnection, source: &str) -> Result<(), DbError> {
    clear_source_paced(conn, source, &mut Pace::foreground()).await
}

/// [`clear_source`] a few documents at a time. How far it was read goes
/// first, so a clearing cut short leaves documents a later one finds
/// ([`has_source`]) and nothing that says they are read.
pub async fn clear_source_paced(
    conn: &DatabaseConnection,
    source: &str,
    pace: &mut Pace,
) -> Result<(), DbError> {
    cursor::Entity::delete_many()
        .filter(cursor::Column::Source.eq(source))
        .exec(conn)
        .await?;
    clear_docs(conn, Some(source), pace).await
}

/// Every document of `source` (none: of all) out, a few at a time.
async fn clear_docs(
    conn: &DatabaseConnection,
    source: Option<&str>,
    pace: &mut Pace,
) -> Result<(), DbError> {
    loop {
        let limit = pace.room() as i64 * 8;
        let ids = match source {
            Some(s) => {
                ids_of(
                    conn,
                    "SELECT id FROM personal_agent_history_doc WHERE source = ? LIMIT ?",
                    vec![s.into(), limit.into()],
                )
                .await?
            }
            None => {
                ids_of(
                    conn,
                    "SELECT id FROM personal_agent_history_doc LIMIT ?",
                    vec![limit.into()],
                )
                .await?
            }
        };
        if ids.is_empty() || !remove_ids(conn, &ids, pace).await? {
            return Ok(());
        }
    }
}

/// Whether anything of `source` is kept.
pub async fn has_source(conn: &DatabaseConnection, source: &str) -> Result<bool, DbError> {
    let docs = doc::Entity::find()
        .filter(doc::Column::Source.eq(source))
        .count(conn)
        .await?;
    let read = cursor::Entity::find()
        .filter(cursor::Column::Source.eq(source))
        .count(conn)
        .await?;
    Ok(docs + read > 0)
}

/// Forget everything: the index is built again from the start.
pub async fn clear_all(conn: &DatabaseConnection) -> Result<(), DbError> {
    clear_all_paced(conn, &mut Pace::foreground()).await
}

/// [`clear_all`] a few documents at a time, how far each source was read
/// first.
pub async fn clear_all_paced(conn: &DatabaseConnection, pace: &mut Pace) -> Result<(), DbError> {
    cursor::Entity::delete_many().exec(conn).await?;
    clear_docs(conn, None, pace).await
}

/// What is no longer there leaves the index: rows and messages gone (or
/// their assistant deleted), tasks and conversations deleted.
pub async fn prune(conn: &DatabaseConnection) -> Result<u64, DbError> {
    prune_paced(conn, &mut Pace::foreground()).await
}

/// [`prune`]: what is gone is looked for first, without the write lock (a
/// pass that finds nothing writes nothing), then taken out a few documents
/// at a time.
pub async fn prune_paced(conn: &DatabaseConnection, pace: &mut Pace) -> Result<u64, DbError> {
    let mut gone = 0;
    for sql in [
        "SELECT id FROM personal_agent_history_doc WHERE source = 'timeline' AND (\
            ref_id NOT IN (SELECT id FROM personal_agent_timeline) \
            OR bot_id IN (SELECT id FROM personal_agent WHERE deleted_at IS NOT NULL))",
        "SELECT id FROM personal_agent_history_doc WHERE source = 'message' AND (\
            ref_id NOT IN (SELECT id FROM personal_agent_message) \
            OR bot_id IN (SELECT id FROM personal_agent WHERE deleted_at IS NOT NULL))",
        "SELECT id FROM personal_agent_history_doc WHERE source = 'task' AND \
            ref_id NOT IN (SELECT id FROM work_task WHERE deleted_at IS NULL)",
        "SELECT id FROM personal_agent_history_doc WHERE source = 'session' AND \
            ref_id NOT IN (SELECT id FROM conversation WHERE deleted_at IS NULL \
            AND kind != 'personal')",
    ] {
        let ids = ids_of(conn, sql, Vec::new()).await?;
        if !remove_ids(conn, &ids, pace).await? {
            return Ok(gone);
        }
        gone += ids.len() as u64;
    }
    let read = ids_of(
        conn,
        "SELECT ref_id FROM personal_agent_history_cursor WHERE source = 'session' AND \
            ref_id NOT IN (SELECT id FROM conversation WHERE deleted_at IS NULL \
            AND kind != 'personal')",
        Vec::new(),
    )
    .await?;
    if !read.is_empty() {
        gone += cursor::Entity::delete_many()
            .filter(cursor::Column::Source.eq(SESSION))
            .filter(cursor::Column::RefId.is_in(read))
            .exec(conn)
            .await?
            .rows_affected;
    }
    Ok(gone)
}

/// The conversations searched (not deleted; the assistants' own sessions
/// are their timelines), newest first, with when each last changed.
async fn sessions(conn: &DatabaseConnection) -> Result<Vec<(i32, DateTime<Utc>)>, DbError> {
    Ok(conversation::Entity::find()
        .select_only()
        .column(conversation::Column::Id)
        .column(conversation::Column::UpdatedAt)
        .filter(conversation::Column::DeletedAt.is_null())
        .filter(conversation::Column::Kind.ne(ConversationKind::Personal))
        .order_by_desc(conversation::Column::UpdatedAt)
        .order_by_desc(conversation::Column::Id)
        .into_tuple()
        .all(conn)
        .await?)
}

async fn session_stamps(conn: &DatabaseConnection) -> Result<HashMap<i32, DateTime<Utc>>, DbError> {
    Ok(cursor::Entity::find()
        .filter(cursor::Column::Source.eq(SESSION))
        .all(conn)
        .await?
        .into_iter()
        .filter_map(|c| Some((c.ref_id, c.at?)))
        .collect())
}

/// The conversations changed since they were last read (or never read),
/// newest first, with when each last changed.
pub async fn stale_sessions(
    conn: &DatabaseConnection,
) -> Result<Vec<(i32, DateTime<Utc>)>, DbError> {
    let stamps = session_stamps(conn).await?;
    Ok(sessions(conn)
        .await?
        .into_iter()
        .filter(|(id, at)| stamps.get(id) != Some(at))
        .collect())
}

/// How many of the conversations searched are read as they are now, and
/// how many there are.
pub async fn session_counts(conn: &DatabaseConnection) -> Result<(u32, u32), DbError> {
    let stamps = session_stamps(conn).await?;
    let all = sessions(conn).await?;
    let done = all
        .iter()
        .filter(|(id, at)| stamps.get(id) == Some(at))
        .count();
    Ok((done as u32, all.len() as u32))
}

pub async fn doc_count(conn: &DatabaseConnection) -> Result<u64, DbError> {
    Ok(doc::Entity::find().count(conn).await?)
}

/// What a search is limited to.
#[derive(Debug, Clone, Default)]
pub struct Filter {
    /// The sources searched; all when empty.
    pub sources: Vec<&'static str>,
    pub since: Option<DateTime<Utc>>,
    /// Only documents of these folders.
    pub folders: Option<Vec<i32>>,
}

/// A document a search found.
#[derive(Debug, Clone, FromQueryResult)]
pub struct Found {
    pub id: i32,
    pub source: String,
    pub ref_id: i32,
    pub part: String,
    pub role: String,
    pub bot_id: Option<i32>,
    pub peer_bot_id: Option<i32>,
    pub folder_id: Option<i32>,
    pub agent_type: Option<String>,
    pub title: Option<String>,
    pub body: String,
    pub weight: i32,
    pub at: DateTime<Utc>,
    pub row_id: Option<i32>,
    pub conversation_id: Option<i32>,
    /// The index's excerpt, the match between `\u{2}` and `\u{3}`; none
    /// from a scan.
    pub excerpt: Option<String>,
    /// The index's rank (lower is better); 0 from a scan.
    pub rank: f64,
}

/// `%`, `_` and the escape itself, escaped for `LIKE … ESCAPE '\'`.
fn like(term: &str) -> String {
    let mut out = String::with_capacity(term.len() + 2);
    out.push('%');
    for c in term.chars() {
        if matches!(c, '%' | '_' | '\\') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('%');
    out
}

/// The `AND …` the filter and the short terms add, and their values.
fn conditions(filter: &Filter, contains: &[String], values: &mut Vec<Value>) -> String {
    let mut sql = String::new();
    if !filter.sources.is_empty() {
        sql.push_str(" AND d.source IN (");
        for (i, s) in filter.sources.iter().enumerate() {
            if i > 0 {
                sql.push_str(", ");
            }
            sql.push('?');
            values.push((*s).into());
        }
        sql.push(')');
    }
    if let Some(since) = filter.since {
        sql.push_str(" AND d.at >= ?");
        values.push(since.into());
    }
    if let Some(folders) = &filter.folders {
        if folders.is_empty() {
            sql.push_str(" AND 0");
        } else {
            sql.push_str(" AND d.folder_id IN (");
            for (i, f) in folders.iter().enumerate() {
                if i > 0 {
                    sql.push_str(", ");
                }
                sql.push('?');
                values.push((*f).into());
            }
            sql.push(')');
        }
    }
    for term in contains {
        sql.push_str(" AND d.body LIKE ? ESCAPE '\\'");
        values.push(like(term).into());
    }
    sql
}

const COLUMNS: &str = "d.id, d.source, d.ref_id, d.part, d.role, d.bot_id, d.peer_bot_id, \
    d.folder_id, d.agent_type, d.title, d.weight, d.at, d.row_id, d.conversation_id";

/// Through the index: documents matching every one of `terms` (each three
/// characters or more), and containing each of `contains`, best first.
pub async fn search_index(
    conn: &DatabaseConnection,
    terms: &[String],
    contains: &[String],
    filter: &Filter,
    limit: u64,
) -> Result<Vec<Found>, DbError> {
    let expr = terms
        .iter()
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ");
    let mut values: Vec<Value> = vec![expr.into()];
    let more = conditions(filter, contains, &mut values);
    values.push((limit as i64).into());
    let sql = format!(
        "SELECT {COLUMNS}, '' AS body, \
         snippet(personal_agent_history_fts, 0, char(2), char(3), '…', 40) AS excerpt, \
         bm25(personal_agent_history_fts) AS rank \
         FROM personal_agent_history_fts \
         JOIN personal_agent_history_doc d ON d.id = personal_agent_history_fts.rowid \
         WHERE personal_agent_history_fts MATCH ?{more} \
         ORDER BY rank * (CASE WHEN d.weight >= 3 THEN 1.5 WHEN d.weight = 2 THEN 1.0 \
         ELSE 0.5 END) LIMIT ?"
    );
    Ok(Found::find_by_statement(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        sql,
        values,
    ))
    .all(conn)
    .await?)
}

/// Without the index (terms too short for it): documents since `since`
/// containing each of `contains`, newest first, with their text.
pub async fn search_scan(
    conn: &DatabaseConnection,
    contains: &[String],
    filter: &Filter,
    limit: u64,
) -> Result<Vec<Found>, DbError> {
    let mut values: Vec<Value> = Vec::new();
    let more = conditions(filter, contains, &mut values);
    values.push((limit as i64).into());
    let sql = format!(
        "SELECT {COLUMNS}, d.body, NULL AS excerpt, 0.0 AS rank \
         FROM personal_agent_history_doc d WHERE 1{more} \
         ORDER BY d.at DESC, d.id DESC LIMIT ?"
    );
    Ok(Found::find_by_statement(Statement::from_sql_and_values(
        DbBackend::Sqlite,
        sql,
        values,
    ))
    .all(conn)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::fresh_in_memory_db;

    fn new_doc(
        source: &'static str,
        ref_id: i32,
        part: &str,
        body: &str,
        at: DateTime<Utc>,
    ) -> NewDoc {
        NewDoc {
            source,
            ref_id,
            part: part.into(),
            role: "owner",
            bot_id: Some(1),
            peer_bot_id: None,
            folder_id: Some(7),
            agent_type: None,
            title: None,
            body: body.into(),
            weight: 2,
            at,
            row_id: None,
            conversation_id: None,
        }
    }

    #[tokio::test]
    async fn the_index_finds_any_three_characters_and_keeps_in_step_with_the_documents() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let now = Utc::now();
        replace(
            conn,
            TIMELINE,
            1,
            vec![new_doc(
                TIMELINE,
                1,
                "",
                "为什么把打包脚本改成 PowerShell 了",
                now,
            )],
        )
        .await
        .unwrap();
        replace(
            conn,
            TASK,
            2,
            vec![new_doc(TASK, 2, "", "Bump the Windows installer", now)],
        )
        .await
        .unwrap();
        let all = Filter::default();
        let found = search_index(conn, &["打包脚本".into()], &[], &all, 10)
            .await
            .unwrap();
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].ref_id, 1);
        let excerpt = found[0].excerpt.as_deref().unwrap();
        assert!(excerpt.contains("\u{2}打包脚本\u{3}"), "{excerpt}");
        // Case does not matter; every term must be there.
        assert_eq!(
            search_index(conn, &["windows".into()], &[], &all, 10)
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(
            search_index(conn, &["windows".into()], &["打包".into()], &all, 10)
                .await
                .unwrap()
                .is_empty()
        );
        // A short term is looked for in the text.
        let found = search_index(conn, &["installer".into()], &["Bu".into()], &all, 10)
            .await
            .unwrap();
        assert_eq!(found.len(), 1);
        // Quotes in a term are the term's.
        assert!(search_index(conn, &["a\"b OR c".into()], &[], &all, 10)
            .await
            .unwrap()
            .is_empty());
        // Replaced, the old text is no longer found; removed, nothing is.
        replace(
            conn,
            TASK,
            2,
            vec![new_doc(TASK, 2, "", "Bump the macOS installer", now)],
        )
        .await
        .unwrap();
        assert!(search_index(conn, &["windows".into()], &[], &all, 10)
            .await
            .unwrap()
            .is_empty());
        assert_eq!(
            search_index(conn, &["macos".into()], &[], &all, 10)
                .await
                .unwrap()
                .len(),
            1
        );
        replace(conn, TASK, 2, Vec::new()).await.unwrap();
        assert!(search_index(conn, &["macos".into()], &[], &all, 10)
            .await
            .unwrap()
            .is_empty());
        // The filter: sources, time, folders.
        let only_tasks = Filter {
            sources: vec![TASK],
            ..Default::default()
        };
        assert!(
            search_index(conn, &["打包脚本".into()], &[], &only_tasks, 10)
                .await
                .unwrap()
                .is_empty()
        );
        let later = Filter {
            since: Some(now + chrono::Duration::seconds(1)),
            ..Default::default()
        };
        assert!(search_index(conn, &["打包脚本".into()], &[], &later, 10)
            .await
            .unwrap()
            .is_empty());
        let elsewhere = Filter {
            folders: Some(vec![8]),
            ..Default::default()
        };
        assert!(
            search_index(conn, &["打包脚本".into()], &[], &elsewhere, 10)
                .await
                .unwrap()
                .is_empty()
        );
        let here = Filter {
            folders: Some(vec![7]),
            ..Default::default()
        };
        assert_eq!(
            search_index(conn, &["打包脚本".into()], &[], &here, 10)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn a_scan_finds_one_or_two_characters_newest_first_and_escapes_like() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let now = Utc::now();
        replace(
            conn,
            TIMELINE,
            1,
            vec![new_doc(
                TIMELINE,
                1,
                "",
                "改了 UI 的颜色",
                now - chrono::Duration::days(1),
            )],
        )
        .await
        .unwrap();
        replace(
            conn,
            TIMELINE,
            2,
            vec![new_doc(TIMELINE, 2, "", "颜色 100% 对了", now)],
        )
        .await
        .unwrap();
        let all = Filter::default();
        let found = search_scan(conn, &["颜色".into()], &all, 10).await.unwrap();
        assert_eq!(
            found.iter().map(|f| f.ref_id).collect::<Vec<_>>(),
            vec![2, 1]
        );
        assert_eq!(found[0].body, "颜色 100% 对了");
        assert_eq!(
            search_scan(conn, &["ui".into()], &all, 10)
                .await
                .unwrap()
                .len(),
            1
        );
        let found = search_scan(conn, &["0%".into()], &all, 10).await.unwrap();
        assert_eq!(found.len(), 1, "% is the text's, not a wildcard");
        assert!(search_scan(conn, &["_".into()], &all, 10)
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn a_conversation_is_read_again_only_once_it_changed() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = crate::db::service::folder_service::add_folder(conn, "/tmp/p")
            .await
            .unwrap();
        let c = crate::db::service::conversation_service::create(
            conn,
            folder.id,
            crate::models::AgentType::ClaudeCode,
            Some("t".into()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(stale_sessions(conn).await.unwrap().len(), 1);
        assert_eq!(session_counts(conn).await.unwrap(), (0, 1));
        let at = stale_sessions(conn).await.unwrap()[0].1;
        replace_session(
            conn,
            c.id,
            at,
            vec![new_doc(SESSION, c.id, "turn-0", "hello world", at)],
        )
        .await
        .unwrap();
        assert!(stale_sessions(conn).await.unwrap().is_empty());
        assert_eq!(session_counts(conn).await.unwrap(), (1, 1));
        // Deleted, it leaves the index.
        conversation::Entity::update_many()
            .col_expr(
                conversation::Column::DeletedAt,
                sea_orm::sea_query::Expr::value(Utc::now()),
            )
            .exec(conn)
            .await
            .unwrap();
        assert!(prune(conn).await.unwrap() >= 2);
        assert_eq!(doc_count(conn).await.unwrap(), 0);
        assert_eq!(session_counts(conn).await.unwrap(), (0, 0));
    }

    #[tokio::test]
    async fn a_conversations_turns_are_found_by_place_and_a_deleted_one_leaves_a_few_at_a_time() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let folder = crate::db::service::folder_service::add_folder(conn, "/tmp/p")
            .await
            .unwrap();
        let c = crate::db::service::conversation_service::create(
            conn,
            folder.id,
            crate::models::AgentType::ClaudeCode,
            Some("t".into()),
            None,
        )
        .await
        .unwrap();
        let at = stale_sessions(conn).await.unwrap()[0].1;
        let mut docs = vec![new_doc(SESSION, c.id, "title", "t", at)];
        docs.extend((0..10).map(|i| new_doc(SESSION, c.id, &format!("{i}:t{i}"), "words", at)));
        docs.push(new_doc(SESSION, c.id, "9:t9#1", "more words", at));
        let mark = SessionMark {
            turns: 10,
            digest: "00000000000000aa".into(),
        };
        let mut pace = Pace::foreground();
        put_session(conn, c.id, &[], docs, &mark, Some(at), &mut pace)
            .await
            .unwrap();
        assert_eq!((pace.tally.txns, pace.tally.inserted), (1, 12));
        assert_eq!(session_mark(conn, c.id).await.unwrap(), Some(mark));
        assert!(stale_sessions(conn).await.unwrap().is_empty());
        // From turn 7 on: 7, 8, 9 and 9's second piece, never the title.
        assert_eq!(session_doc_ids(conn, c.id, 7).await.unwrap().len(), 4);
        assert_eq!(session_doc_ids(conn, c.id, 0).await.unwrap().len(), 12);
        assert!(session_doc_ids(conn, c.id, 10).await.unwrap().is_empty());

        // Deleted: out three at a time, the mark with them.
        conversation::Entity::update_many()
            .col_expr(
                conversation::Column::DeletedAt,
                sea_orm::sea_query::Expr::value(Utc::now()),
            )
            .exec(conn)
            .await
            .unwrap();
        let mut pace = Pace::foreground().with_room(3);
        assert_eq!(prune_paced(conn, &mut pace).await.unwrap(), 13);
        assert_eq!((pace.tally.txns, pace.tally.largest), (4, 3));
        assert_eq!(doc_count(conn).await.unwrap(), 0);
        assert_eq!(session_mark(conn, c.id).await.unwrap(), None);
        // Nothing gone: nothing written.
        let mut pace = Pace::foreground();
        assert_eq!(prune_paced(conn, &mut pace).await.unwrap(), 0);
        assert_eq!(pace.tally.txns, 0);
    }

    #[tokio::test]
    async fn a_source_is_cleared_a_few_documents_at_a_time() {
        let db = fresh_in_memory_db().await;
        let conn = &db.conn;
        let now = Utc::now();
        for id in 1..=7 {
            replace(conn, TASK, id, vec![new_doc(TASK, id, "", "a task", now)])
                .await
                .unwrap();
        }
        replace(
            conn,
            TIMELINE,
            1,
            vec![new_doc(TIMELINE, 1, "", "kept", now)],
        )
        .await
        .unwrap();
        set_cursor(conn, TASK, now, 7).await.unwrap();
        let mut pace = Pace::foreground().with_room(2);
        clear_source_paced(conn, TASK, &mut pace).await.unwrap();
        assert_eq!((pace.tally.txns, pace.tally.removed), (4, 7));
        assert!(!has_source(conn, TASK).await.unwrap());
        assert_eq!(doc_count(conn).await.unwrap(), 1, "the timeline's stays");
        clear_all(conn).await.unwrap();
        assert_eq!(doc_count(conn).await.unwrap(), 0);
    }
}
