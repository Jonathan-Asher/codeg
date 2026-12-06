//! The persisted open-tab sets, one per space.
//!
//! Every read and write here names the space it works on ([`TabScope`]). The
//! Default space is the tab set that existed before spaces: its rows have
//! `space_id IS NULL` and its version is the `opened_tabs_version` metadata
//! key, which is all that clients predating spaces (`list/save_opened_tabs`,
//! `tabs://changed`) ever see. Another space's rows carry its id, and its
//! version is `space.tabs_version`.
//!
//! The server-side invalidations (a conversation deleted or moved, a folder
//! removed) are the one exception: they change rows in EVERY space and bump
//! every space's version as a barrier.

use chrono::Utc;
use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ActiveValue::NotSet, ColumnTrait, Condition, ConnectionTrait,
    DatabaseConnection, EntityTrait, QueryFilter, QueryOrder, QuerySelect, Set, TransactionTrait,
};
use std::collections::{BTreeSet, HashSet};
use std::sync::OnceLock;
use tokio::sync::Mutex;

use crate::db::entities::{opened_tab, space};
use crate::db::error::DbError;
use crate::db::service::app_metadata_service;
use crate::models::agent::AgentType;
use crate::models::OpenedTab;

/// Serializes all version-mutating tab operations within the process so the
/// logical clock advances strictly sequentially. Two concurrent writers would
/// otherwise both read the version and then both try to bump it; under SQLite
/// WAL the loser fails with a snapshot/busy error instead of cleanly observing
/// the new version and returning `accepted: false`. Tab mutations are tiny and
/// client-side debounced, so serializing them costs nothing — this is a
/// correctness lock on a shared counter, not a throughput cap.
///
/// One lock for every space: the server-side invalidations touch all of them
/// at once, and deleting a space must not interleave with a save into it.
pub(crate) fn version_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

/// Logical clock for the Default space's tab set, stored in the
/// `app_metadata` KV table (survives restart, stays monotonic). Bumped on every
/// accepted mutation; used for compare-and-set (lost-update prevention) and for
/// client-side echo/ordering on the `tabs://changed` side-channel.
const OPENED_TABS_VERSION_KEY: &str = "opened_tabs_version";

/// Which space's tab set an operation works on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum TabScope {
    /// The Default space: rows with `space_id IS NULL`, versioned by the
    /// `opened_tabs_version` metadata key.
    Default,
    /// Any other space: rows with this `space_id`, versioned by its
    /// `space.tabs_version`.
    Space(i32),
}

impl TabScope {
    /// The `space_id` a row in this scope carries.
    pub fn space_id(self) -> Option<i32> {
        match self {
            TabScope::Default => None,
            TabScope::Space(id) => Some(id),
        }
    }

    fn from_space_id(space_id: Option<i32>) -> Self {
        space_id.map_or(TabScope::Default, TabScope::Space)
    }

    /// The rows of this scope, and no others.
    fn rows(self) -> Condition {
        match self {
            TabScope::Default => Condition::all().add(opened_tab::Column::SpaceId.is_null()),
            TabScope::Space(id) => Condition::all().add(opened_tab::Column::SpaceId.eq(id)),
        }
    }
}

/// Outcome of a compare-and-set tab save.
pub struct CasOutcome {
    /// Whether the write was applied (the version matched).
    pub accepted: bool,
    /// Authoritative version after the call (incremented iff `accepted`).
    pub version: i64,
    /// Canonical persisted tab set after the call.
    pub tabs: Vec<OpenedTab>,
}

fn parse_agent_type(s: &str) -> Option<AgentType> {
    serde_json::from_value(serde_json::Value::String(s.to_string())).ok()
}

fn to_opened_tab(r: opened_tab::Model) -> Option<OpenedTab> {
    let agent_type = parse_agent_type(&r.agent_type)?;
    Some(OpenedTab {
        id: r.id,
        folder_id: r.folder_id,
        conversation_id: r.conversation_id,
        agent_type,
        position: r.position,
        is_active: r.is_active,
        is_pinned: r.is_pinned,
        is_anchored: r.is_anchored,
    })
}

/// Read the Default space's tab-set version (0 when never written).
pub async fn get_tabs_version<C: ConnectionTrait>(conn: &C) -> Result<i64, DbError> {
    let raw = app_metadata_service::get_value_conn(conn, OPENED_TABS_VERSION_KEY).await?;
    Ok(raw.and_then(|s| s.parse::<i64>().ok()).unwrap_or(0))
}

async fn set_default_version<C: ConnectionTrait>(conn: &C, version: i64) -> Result<(), DbError> {
    app_metadata_service::upsert_value(conn, OPENED_TABS_VERSION_KEY, &version.to_string()).await
}

/// Store `version` as the scope's tab-set version.
async fn set_scope_version<C: ConnectionTrait>(
    conn: &C,
    scope: TabScope,
    version: i64,
) -> Result<(), DbError> {
    match scope {
        TabScope::Default => set_default_version(conn, version).await,
        TabScope::Space(id) => {
            space::Entity::update_many()
                .col_expr(space::Column::TabsVersion, Expr::value(version))
                .filter(space::Column::Id.eq(id))
                .exec(conn)
                .await?;
            Ok(())
        }
    }
}

/// The scope a client's `space_id` names, with its current version, or `None`
/// when no such space exists. Read inside the caller's transaction, so a space
/// deleted concurrently is never written into.
pub async fn resolve_space<C: ConnectionTrait>(
    conn: &C,
    space_id: i32,
) -> Result<Option<(TabScope, i64)>, DbError> {
    let Some(row) = space::Entity::find_by_id(space_id).one(conn).await? else {
        return Ok(None);
    };
    if row.is_default {
        Ok(Some((TabScope::Default, get_tabs_version(conn).await?)))
    } else {
        Ok(Some((TabScope::Space(row.id), row.tabs_version)))
    }
}

/// The persisted tabs of one space, in position order.
pub async fn list_scope_tabs<C: ConnectionTrait>(
    conn: &C,
    scope: TabScope,
) -> Result<Vec<OpenedTab>, DbError> {
    let rows = opened_tab::Entity::find()
        .filter(scope.rows())
        .order_by_asc(opened_tab::Column::Position)
        .all(conn)
        .await?;
    Ok(rows.into_iter().filter_map(to_opened_tab).collect())
}

/// Read the Default space's tab set and its version in a single transaction so
/// a concurrent save can't tear the pair — returning old tabs stamped with the
/// new version, which a client could then CAS-save as if it were current,
/// dropping the concurrent change.
pub async fn snapshot_tabs(conn: &DatabaseConnection) -> Result<(Vec<OpenedTab>, i64), DbError> {
    let txn = conn.begin().await?;
    let tabs = list_scope_tabs(&txn, TabScope::Default).await?;
    let version = get_tabs_version(&txn).await?;
    txn.commit().await?;
    Ok((tabs, version))
}

/// [`snapshot_tabs`] for any space, named by its id (the Default space's id
/// reads the Default set). `None` when the space doesn't exist.
pub async fn snapshot_space_tabs(
    conn: &DatabaseConnection,
    space_id: i32,
) -> Result<Option<(TabScope, Vec<OpenedTab>, i64)>, DbError> {
    let txn = conn.begin().await?;
    let Some((scope, version)) = resolve_space(&txn, space_id).await? else {
        txn.commit().await?;
        return Ok(None);
    };
    let tabs = list_scope_tabs(&txn, scope).await?;
    txn.commit().await?;
    Ok(Some((scope, tabs, version)))
}

/// Replace one space's tabs with the given list (full replacement). The other
/// spaces' rows are never touched: a client that predates spaces saves the
/// Default set and must not wipe anything else.
///
/// Draft tabs (`conversation_id == None`) are **never persisted** — a draft is a
/// device-local working surface (volatile id, provisional agent, live ACP
/// connection) and must not leak across clients via this shared table. This is
/// the single persistence chokepoint, so the invariant holds for every caller.
///
/// Ensures at most one `is_active = true` (first active wins; others forced
/// false). `is_active` marks the focused tab and is mirrored across clients
/// (see `tab-context.tsx`).
pub async fn save_all_tabs<C: ConnectionTrait>(
    conn: &C,
    scope: TabScope,
    items: Vec<OpenedTab>,
) -> Result<(), DbError> {
    opened_tab::Entity::delete_many()
        .filter(scope.rows())
        .exec(conn)
        .await?;

    let now = Utc::now();
    let mut active_seen = false;
    // One INSERT for all the rows: each statement is a round trip while the
    // caller's transaction holds the write lock (one row at a time was two:
    // the insert and a read-back of the row).
    let mut rows = Vec::with_capacity(items.len());

    for item in items {
        // Skip drafts — never persist a conversation-less tab.
        if item.conversation_id.is_none() {
            continue;
        }

        let is_active = if item.is_active && !active_seen {
            active_seen = true;
            true
        } else {
            false
        };
        rows.push(new_row(scope, &item, item.position, is_active, now));
    }
    if !rows.is_empty() {
        opened_tab::Entity::insert_many(rows).exec(conn).await?;
    }

    Ok(())
}

/// An agent type as the `opened_tab.agent_type` column holds it: its wire
/// name (`claude_code`, `custom:goose`).
fn agent_type_column(agent_type: AgentType) -> String {
    serde_json::to_value(agent_type)
        .ok()
        .and_then(|v| v.as_str().map(|s| s.to_string()))
        .unwrap_or_default()
}

/// The spaces with a persisted tab on the conversation `conversation_id` of
/// `agent_type`, each once. A tab's identity on every client includes its
/// agent, so a row of another agent does not count.
pub async fn conversation_scopes<C: ConnectionTrait>(
    conn: &C,
    conversation_id: i32,
    agent_type: AgentType,
) -> Result<BTreeSet<TabScope>, DbError> {
    let space_ids: Vec<Option<i32>> = opened_tab::Entity::find()
        .select_only()
        .column(opened_tab::Column::SpaceId)
        .filter(opened_tab::Column::ConversationId.eq(conversation_id))
        .filter(opened_tab::Column::AgentType.eq(agent_type_column(agent_type)))
        .distinct()
        .into_tuple::<Option<i32>>()
        .all(conn)
        .await?;
    Ok(space_ids.into_iter().map(TabScope::from_space_id).collect())
}

fn new_row(
    scope: TabScope,
    item: &OpenedTab,
    position: i32,
    is_active: bool,
    now: chrono::DateTime<Utc>,
) -> opened_tab::ActiveModel {
    let agent_str = agent_type_column(item.agent_type);
    opened_tab::ActiveModel {
        id: NotSet,
        folder_id: Set(item.folder_id),
        conversation_id: Set(item.conversation_id),
        agent_type: Set(agent_str),
        position: Set(position),
        is_active: Set(is_active),
        is_pinned: Set(item.is_pinned),
        is_anchored: Set(item.is_anchored),
        space_id: Set(scope.space_id()),
        created_at: Set(now),
        updated_at: Set(now),
    }
}

/// The compare-and-set itself, inside the caller's transaction: write only when
/// `expected_version` matches `current`, then bump it.
async fn cas_in_txn<C: ConnectionTrait>(
    txn: &C,
    scope: TabScope,
    current: i64,
    items: Vec<OpenedTab>,
    expected_version: i64,
) -> Result<CasOutcome, DbError> {
    if current != expected_version {
        return Ok(CasOutcome {
            accepted: false,
            version: current,
            tabs: list_scope_tabs(txn, scope).await?,
        });
    }
    save_all_tabs(txn, scope, items).await?;
    let next = current + 1;
    set_scope_version(txn, scope, next).await?;
    Ok(CasOutcome {
        accepted: true,
        version: next,
        tabs: list_scope_tabs(txn, scope).await?,
    })
}

/// Compare-and-set save of the Default space: only writes when
/// `expected_version` matches the stored version, then bumps it. A stale save
/// (built from an older version because another client committed first) is
/// rejected without touching the table — the caller is handed the current
/// truth (`accepted: false`) to reconcile against. The read-check-write runs in
/// a single transaction so it is atomic.
pub async fn save_all_tabs_cas(
    conn: &DatabaseConnection,
    items: Vec<OpenedTab>,
    expected_version: i64,
) -> Result<CasOutcome, DbError> {
    let _guard = version_lock().lock().await;
    let txn = conn.begin().await?;
    let current = get_tabs_version(&txn).await?;
    let outcome = cas_in_txn(&txn, TabScope::Default, current, items, expected_version).await?;
    txn.commit().await?;
    Ok(outcome)
}

/// [`save_all_tabs_cas`] for any space, named by its id (the Default space's
/// id saves the Default set). `None` when the space doesn't exist; nothing is
/// written then.
pub async fn save_space_tabs_cas(
    conn: &DatabaseConnection,
    space_id: i32,
    items: Vec<OpenedTab>,
    expected_version: i64,
) -> Result<Option<(TabScope, CasOutcome)>, DbError> {
    let _guard = version_lock().lock().await;
    let txn = conn.begin().await?;
    let Some((scope, current)) = resolve_space(&txn, space_id).await? else {
        txn.commit().await?;
        return Ok(None);
    };
    let outcome = cas_in_txn(&txn, scope, current, items, expected_version).await?;
    txn.commit().await?;
    Ok(Some((scope, outcome)))
}

/// Outcome of [`append_space_tabs`].
pub struct AppendOutcome {
    pub scope: TabScope,
    /// How many tabs were added; 0 means nothing changed (no version bump).
    pub added: usize,
    pub version: i64,
    pub tabs: Vec<OpenedTab>,
}

/// Add the tabs a space doesn't hold yet at the end of its strip, without
/// compare-and-set: the way a tab moves into a space that isn't open on the
/// moving device. A tab is already there when the space has a tab on the same
/// conversation; drafts are never persisted. An appended tab takes the focus
/// only when the space has no focused tab. The version is bumped only when a
/// tab was added. `None` when the space doesn't exist.
pub async fn append_space_tabs(
    conn: &DatabaseConnection,
    space_id: i32,
    items: Vec<OpenedTab>,
) -> Result<Option<AppendOutcome>, DbError> {
    let _guard = version_lock().lock().await;
    let txn = conn.begin().await?;
    let Some((scope, current)) = resolve_space(&txn, space_id).await? else {
        txn.commit().await?;
        return Ok(None);
    };
    let existing = list_scope_tabs(&txn, scope).await?;
    let mut held: HashSet<i32> = existing.iter().filter_map(|t| t.conversation_id).collect();
    let mut position = existing
        .iter()
        .map(|t| t.position)
        .max()
        .map_or(0, |p| p + 1);
    let mut has_active = existing.iter().any(|t| t.is_active);
    let now = Utc::now();
    let mut rows = Vec::new();
    for item in &items {
        let Some(conversation_id) = item.conversation_id else {
            continue;
        };
        if !held.insert(conversation_id) {
            continue;
        }
        let is_active = item.is_active && !has_active;
        has_active |= is_active;
        rows.push(new_row(scope, item, position, is_active, now));
        position += 1;
    }
    let added = rows.len();
    let version = if added == 0 {
        current
    } else {
        opened_tab::Entity::insert_many(rows).exec(&txn).await?;
        set_scope_version(&txn, scope, current + 1).await?;
        current + 1
    };
    let tabs = list_scope_tabs(&txn, scope).await?;
    txn.commit().await?;
    Ok(Some(AppendOutcome {
        scope,
        added,
        version,
        tabs,
    }))
}

/// A non-Default space whose rows a server-side invalidation changed: its new
/// version and tab set, for `space-tabs://changed`.
pub struct SpaceTabsEmit {
    pub space_id: i32,
    pub version: i64,
    pub tabs: Vec<OpenedTab>,
}

/// Outcome of a server-side tab invalidation (conversation/folder deletion,
/// conversations moved).
///
/// Every space's version is ALWAYS advanced — it acts as a *barrier*: a
/// concurrent stale compare-and-set save built before the change (and possibly
/// re-adding a tab for the now-deleted entity) no longer matches its space's
/// version and is rejected, forcing it to reconcile. A snapshot to broadcast is
/// carried ONLY for the spaces whose persisted rows actually changed; a space
/// with no changed row needs no broadcast — any client still holding that tab
/// is mid-debounce and reconciles via its rejected save.
pub struct TabInvalidation {
    /// The Default space's version after the call.
    pub version: i64,
    /// The Default space's tab set, when one of its rows changed
    /// (`tabs://changed`).
    pub emit: Option<Vec<OpenedTab>>,
    /// The other spaces whose rows changed (`space-tabs://changed`), by id.
    pub spaces: Vec<SpaceTabsEmit>,
}

/// The server-side tab mutations that run under [`mutate_tabs_and_bump`]. They
/// apply to every space.
enum TabMutation<'a> {
    DeleteConversation(i32),
    DeleteFolder(i32),
    MoveConversations(&'a [i32], i32),
    RetargetConversations(&'a [i32]),
}

/// The distinct scopes of the rows matching `filter`.
async fn scopes_of<C: ConnectionTrait>(
    conn: &C,
    filter: Condition,
) -> Result<BTreeSet<TabScope>, DbError> {
    let ids = opened_tab::Entity::find()
        .select_only()
        .column(opened_tab::Column::SpaceId)
        .distinct()
        .filter(filter)
        .into_tuple::<Option<i32>>()
        .all(conn)
        .await?;
    Ok(ids.into_iter().map(TabScope::from_space_id).collect())
}

/// Bump every non-Default space's version by one (the barrier), in ONE
/// statement.
async fn bump_every_space_version<C: ConnectionTrait>(conn: &C) -> Result<(), DbError> {
    space::Entity::update_many()
        .col_expr(
            space::Column::TabsVersion,
            Expr::col(space::Column::TabsVersion).add(1),
        )
        .filter(space::Column::IsDefault.eq(false))
        .exec(conn)
        .await?;
    Ok(())
}

/// The skeleton every server-side tab invalidation shares: take
/// [`version_lock`], open ONE transaction, apply `mutation` to the rows of
/// every space, ALWAYS bump every space's version (the barrier that rejects a
/// concurrent stale compare-and-set save in any space), and snapshot only the
/// spaces whose rows actually changed.
async fn mutate_tabs_and_bump(
    conn: &DatabaseConnection,
    mutation: TabMutation<'_>,
) -> Result<TabInvalidation, DbError> {
    let _guard = version_lock().lock().await;
    let txn = conn.begin().await?;
    // The barrier goes first: it is a write, so SQLite takes the writer lock
    // now rather than a read snapshot it may fail to upgrade later.
    bump_every_space_version(&txn).await?;
    let changed: BTreeSet<TabScope> = match mutation {
        TabMutation::DeleteConversation(conversation_id) => {
<<<<<<< ours
            let rows = Condition::all().add(opened_tab::Column::ConversationId.eq(conversation_id));
            let scopes = scopes_of(&txn, rows.clone()).await?;
            opened_tab::Entity::delete_many()
                .filter(rows)
                .exec(&txn)
                .await?;
            scopes
=======
            delete_conversations_tab_rows(&txn, &[conversation_id]).await?
>>>>>>> theirs
        }
        TabMutation::DeleteFolder(folder_id) => {
            let rows = Condition::all().add(opened_tab::Column::FolderId.eq(folder_id));
            let scopes = scopes_of(&txn, rows.clone()).await?;
            opened_tab::Entity::delete_many()
                .filter(rows)
                .exec(&txn)
                .await?;
            scopes
        }
        TabMutation::MoveConversations(conversation_ids, folder_id) => {
            if conversation_ids.is_empty() {
                BTreeSet::new()
            } else {
                let rows = Condition::all()
                    .add(opened_tab::Column::ConversationId.is_in(conversation_ids.iter().copied()))
                    .add(opened_tab::Column::FolderId.ne(folder_id));
                let scopes = scopes_of(&txn, rows.clone()).await?;
                opened_tab::Entity::update_many()
                    .col_expr(opened_tab::Column::FolderId, Expr::value(folder_id))
                    .col_expr(opened_tab::Column::UpdatedAt, Expr::value(Utc::now()))
                    .filter(rows)
                    .exec(&txn)
                    .await?;
                scopes
            }
        }
        TabMutation::RetargetConversations(conversation_ids) => {
            retarget_rows(&txn, conversation_ids).await?
        }
    };
    let next = get_tabs_version(&txn).await? + 1;
    set_default_version(&txn, next).await?;
    let mut emit = None;
    let mut spaces = Vec::new();
    for scope in changed {
        match scope {
            TabScope::Default => emit = Some(list_scope_tabs(&txn, scope).await?),
            TabScope::Space(space_id) => {
                // A row left behind by a space that no longer exists has no
                // one to tell.
                let Some(row) = space::Entity::find_by_id(space_id).one(&txn).await? else {
                    continue;
                };
                spaces.push(SpaceTabsEmit {
                    space_id,
                    version: row.tabs_version,
                    tabs: list_scope_tabs(&txn, scope).await?,
                });
            }
        }
    }
    txn.commit().await?;
    Ok(TabInvalidation {
        version: next,
        emit,
        spaces,
    })
}

<<<<<<< ours
/// Point every persisted tab of `conversation_ids`, in every space, at the
/// folder its conversation row is in NOW (read inside the same transaction, so
/// a move that lands after another one still leaves the tab on the final
/// folder). Returns the scopes whose rows changed.
=======
async fn delete_conversations_tab_rows<C: ConnectionTrait>(
    conn: &C,
    conversation_ids: &[i32],
) -> Result<u64, DbError> {
    Ok(opened_tab::Entity::delete_many()
        .filter(opened_tab::Column::ConversationId.is_in(conversation_ids.to_vec()))
        .exec(conn)
        .await?
        .rows_affected)
}

/// [`delete_conversation_tabs_and_bump`] for several conversations, inside a
/// transaction the caller holds and commits, with no event to send: for a
/// caller that runs before anything listens (a migration). Bumps the version
/// all the same.
pub async fn delete_conversations_tabs_in<C: ConnectionTrait>(
    conn: &C,
    conversation_ids: &[i32],
) -> Result<(), DbError> {
    if conversation_ids.is_empty() {
        return Ok(());
    }
    delete_conversations_tab_rows(conn, conversation_ids).await?;
    let next = get_tabs_version(conn).await? + 1;
    app_metadata_service::upsert_value(conn, OPENED_TABS_VERSION_KEY, &next.to_string()).await?;
    Ok(())
}

/// Point every persisted tab of `conversation_ids` at the folder its
/// conversation row is in NOW (read inside the same transaction, so a move
/// that lands after another one still leaves the tab on the final folder).
/// Returns how many rows changed.
>>>>>>> theirs
async fn retarget_rows<C: ConnectionTrait>(
    conn: &C,
    conversation_ids: &[i32],
) -> Result<BTreeSet<TabScope>, DbError> {
    use crate::db::entities::conversation;

    let mut changed = BTreeSet::new();
    if conversation_ids.is_empty() {
        return Ok(changed);
    }
    let current: std::collections::HashMap<i32, i32> = conversation::Entity::find()
        .select_only()
        .column(conversation::Column::Id)
        .column(conversation::Column::FolderId)
        .filter(conversation::Column::Id.is_in(conversation_ids.to_vec()))
        .into_tuple::<(i32, i32)>()
        .all(conn)
        .await?
        .into_iter()
        .collect();
    let tabs = opened_tab::Entity::find()
        .filter(opened_tab::Column::ConversationId.is_in(conversation_ids.to_vec()))
        .all(conn)
        .await?;
    let now = Utc::now();
    for tab in tabs {
        let Some(folder_id) = tab.conversation_id.and_then(|id| current.get(&id).copied()) else {
            continue;
        };
        if tab.folder_id == folder_id {
            continue;
        }
        changed.insert(TabScope::from_space_id(tab.space_id));
        let mut active: opened_tab::ActiveModel = tab.into();
        active.folder_id = Set(folder_id);
        active.updated_at = Set(now);
        active.update(conn).await?;
    }
    Ok(changed)
}

/// Atomically invalidate every tab pointing at a conversation, in every space:
/// delete the rows, ALWAYS bump every space's version (barrier), and snapshot —
/// all in ONE transaction under [`version_lock`]. Conversation deletion is a
/// SOFT delete (sets `deleted_at`), so the FK `ON DELETE CASCADE` never fires;
/// without explicit cleanup the tab row survives and resurrects as a ghost.
/// Doing delete + bump + snapshot atomically AND serialized means a concurrent
/// stale compare-and-set save either ran first (its row is deleted here) or is
/// rejected by the bumped version — it can never persist a tab for the deleted
/// conversation.
pub async fn delete_conversation_tabs_and_bump(
    conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<TabInvalidation, DbError> {
    mutate_tabs_and_bump(conn, TabMutation::DeleteConversation(conversation_id)).await
}

/// Atomically re-file every tab pointing at `conversation_ids`, in every
/// space, under `folder_id` (the conversations moved to another project):
/// rewrite the rows, ALWAYS bump every space's version (barrier), snapshot —
/// one transaction under [`version_lock`], same race-free guarantee as
/// [`delete_conversation_tabs_and_bump`]. A tab's identity on every client is
/// `(folder, agent, conversation)`, so without this an open tab keeps the old
/// folder and the next open adds a second one. A snapshot is carried only for
/// the spaces where a persisted row changed.
pub async fn move_conversation_tabs_and_bump(
    conn: &DatabaseConnection,
    conversation_ids: &[i32],
    folder_id: i32,
) -> Result<TabInvalidation, DbError> {
    mutate_tabs_and_bump(
        conn,
        TabMutation::MoveConversations(conversation_ids, folder_id),
    )
    .await
}

/// Atomically invalidate every tab belonging to a folder (folder removed from
/// the workspace), in every space: delete the rows, ALWAYS bump every space's
/// version (barrier), snapshot — one transaction under [`version_lock`], same
/// race-free guarantee as [`delete_conversation_tabs_and_bump`].
pub async fn delete_folder_tabs_and_bump(
    conn: &DatabaseConnection,
    folder_id: i32,
) -> Result<TabInvalidation, DbError> {
    mutate_tabs_and_bump(conn, TabMutation::DeleteFolder(folder_id)).await
}

/// Re-point every persisted tab of `conversation_ids`, in every space, at its
/// conversation's current folder (conversations the user moved to another
/// project): the tab id embeds the folder, so a tab left on the old folder
/// would open the conversation in the directory it just left. Same barrier and
/// snapshot rules as [`delete_conversation_tabs_and_bump`]. Client-submitted
/// saves are not rewritten — each client re-points its own tabs from the
/// conversation rows.
pub async fn retarget_conversation_tabs_and_bump(
    conn: &DatabaseConnection,
    conversation_ids: &[i32],
) -> Result<TabInvalidation, DbError> {
    mutate_tabs_and_bump(conn, TabMutation::RetargetConversations(conversation_ids)).await
}
