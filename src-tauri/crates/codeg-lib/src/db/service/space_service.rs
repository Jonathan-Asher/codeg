//! Spaces: named, optionally colored sets of open tabs, one shown per window.
//! This module keeps the `space` rows; the tabs themselves are in
//! `tab_service`, scoped by space.
//!
//! Edits are last-writer-wins: the client re-reads the whole list from
//! `spaces://changed` after any change.

use chrono::Utc;
use sea_orm::sea_query::Expr;
use sea_orm::{
    ActiveModelTrait, ActiveValue::NotSet, ColumnTrait, ConnectionTrait, DatabaseConnection,
    EntityTrait, IntoActiveModel, QueryFilter, QueryOrder, Set, TransactionTrait,
};

use crate::db::entities::{opened_tab, space};
use crate::db::error::DbError;
use crate::db::service::tab_service;
use crate::models::SpaceInfo;

/// Name given to the Default space when it has to be recreated.
const DEFAULT_SPACE_NAME: &str = "Default";

fn to_info(row: space::Model, default_version: i64) -> SpaceInfo {
    SpaceInfo {
        id: row.id,
        name: row.name,
        color: row.color,
        icon: row.icon,
        sort_order: row.sort_order,
        tabs_version: if row.is_default {
            default_version
        } else {
            row.tabs_version
        },
        is_default: row.is_default,
    }
}

async fn ordered_rows<C: ConnectionTrait>(conn: &C) -> Result<Vec<space::Model>, DbError> {
    Ok(space::Entity::find()
        .order_by_asc(space::Column::SortOrder)
        .order_by_asc(space::Column::Id)
        .all(conn)
        .await?)
}

/// Every space in bar order. Ties break on `id`, so the order is stable even
/// when two rows share a `sort_order`. The Default space is always in the
/// list: the migration seeds it, and it is recreated here should the row ever
/// be missing.
pub async fn list_spaces(conn: &DatabaseConnection) -> Result<Vec<SpaceInfo>, DbError> {
    let mut rows = ordered_rows(conn).await?;
    if !rows.iter().any(|r| r.is_default) {
        let now = Utc::now();
        space::ActiveModel {
            id: NotSet,
            name: Set(DEFAULT_SPACE_NAME.to_string()),
            color: Set(None),
            icon: Set(None),
            sort_order: Set(rows.iter().map(|r| r.sort_order).min().unwrap_or(0) - 1),
            is_default: Set(true),
            tabs_version: Set(0),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(conn)
        .await?;
        rows = ordered_rows(conn).await?;
    }
    let default_version = tab_service::get_tabs_version(conn).await?;
    Ok(rows
        .into_iter()
        .map(|row| to_info(row, default_version))
        .collect())
}

/// One space, or `None` when it doesn't exist.
pub async fn get_space(conn: &DatabaseConnection, id: i32) -> Result<Option<SpaceInfo>, DbError> {
    let Some(row) = space::Entity::find_by_id(id).one(conn).await? else {
        return Ok(None);
    };
    let default_version = tab_service::get_tabs_version(conn).await?;
    Ok(Some(to_info(row, default_version)))
}

/// Create a space at the end of the bar.
///
/// The max-order read happens before the insert and outside a transaction on
/// purpose (see `folder_group_service::create_folder_group`): a lost race only
/// means two spaces share a `sort_order`, which the id tie-break absorbs.
pub async fn create_space(
    conn: &DatabaseConnection,
    name: String,
    color: Option<String>,
    icon: Option<String>,
) -> Result<SpaceInfo, DbError> {
    let next_order = space::Entity::find()
        .order_by_desc(space::Column::SortOrder)
        .one(conn)
        .await?
        .map_or(0, |row| row.sort_order + 1);
    let now = Utc::now();
    let row = space::ActiveModel {
        id: NotSet,
        name: Set(name),
        color: Set(color),
        icon: Set(icon),
        sort_order: Set(next_order),
        is_default: Set(false),
        tabs_version: Set(0),
        created_at: Set(now),
        updated_at: Set(now),
    }
    .insert(conn)
    .await?;
    Ok(to_info(row, 0))
}

/// A field of [`update_space`]: left alone, cleared, or set.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FieldPatch {
    Keep,
    Clear,
    Set(String),
}

/// Patch a space's name, color and/or icon. `None` / [`FieldPatch::Keep`]
/// leaves a field alone, so the editor's fields never clobber each other.
/// Returns `None` when the space doesn't exist.
pub async fn update_space(
    conn: &DatabaseConnection,
    id: i32,
    name: Option<String>,
    color: FieldPatch,
    icon: FieldPatch,
) -> Result<Option<SpaceInfo>, DbError> {
    let Some(row) = space::Entity::find_by_id(id).one(conn).await? else {
        return Ok(None);
    };
    if name.is_none() && color == FieldPatch::Keep && icon == FieldPatch::Keep {
        return get_space(conn, id).await;
    }
    let mut active = row.into_active_model();
    if let Some(name) = name {
        active.name = Set(name);
    }
    match color {
        FieldPatch::Keep => {}
        FieldPatch::Clear => active.color = Set(None),
        FieldPatch::Set(value) => active.color = Set(Some(value)),
    }
    match icon {
        FieldPatch::Keep => {}
        FieldPatch::Clear => active.icon = Set(None),
        FieldPatch::Set(value) => active.icon = Set(Some(value)),
    }
    active.updated_at = Set(Utc::now());
    active.update(conn).await?;
    get_space(conn, id).await
}

/// Store the bar order after a drag: `ordered_ids` first, in that order
/// (unknown and repeated ids are ignored), then any space the list left out,
/// in its current order. Returns every space as stored.
pub async fn reorder_spaces(
    conn: &DatabaseConnection,
    ordered_ids: &[i32],
) -> Result<Vec<SpaceInfo>, DbError> {
    let txn = conn.begin().await?;
    let current = ordered_rows(&txn).await?;
    let mut order: Vec<i32> = Vec::with_capacity(current.len());
    for id in ordered_ids {
        if !order.contains(id) && current.iter().any(|row| row.id == *id) {
            order.push(*id);
        }
    }
    for row in &current {
        if !order.contains(&row.id) {
            order.push(row.id);
        }
    }
    for row in current {
        let position = order
            .iter()
            .position(|id| *id == row.id)
            .unwrap_or_default() as i32;
        if row.sort_order != position {
            let mut active = row.into_active_model();
            active.sort_order = Set(position);
            active.update(&txn).await?;
        }
    }
    txn.commit().await?;
    list_spaces(conn).await
}

/// Outcome of [`delete_space`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DeleteSpaceOutcome {
    NotFound,
    /// The Default space can't be deleted.
    IsDefault,
    /// Deleted, with this many of its tabs closed.
    Deleted {
        closed_tabs: u64,
    },
}

/// Delete a space and close its tabs, in ONE transaction under the tab version
/// lock, so a save into the space either lands before (and its rows are
/// deleted here) or finds the space gone. There is no foreign key from
/// `opened_tab.space_id` (SQLite can't add one with ALTER TABLE), so the rows
/// are deleted here. The conversations themselves are untouched.
pub async fn delete_space(
    conn: &DatabaseConnection,
    id: i32,
) -> Result<DeleteSpaceOutcome, DbError> {
    let _guard = tab_service::version_lock().lock().await;
    let txn = conn.begin().await?;
    // Lead with a (self-assigning) write so SQLite takes the writer lock now,
    // not a read snapshot it may fail to upgrade at the first real write.
    space::Entity::update_many()
        .col_expr(
            space::Column::UpdatedAt,
            Expr::col(space::Column::UpdatedAt).into(),
        )
        .filter(space::Column::Id.eq(id))
        .exec(&txn)
        .await?;
    let Some(row) = space::Entity::find_by_id(id).one(&txn).await? else {
        txn.commit().await?;
        return Ok(DeleteSpaceOutcome::NotFound);
    };
    if row.is_default {
        txn.commit().await?;
        return Ok(DeleteSpaceOutcome::IsDefault);
    }
    let closed_tabs = opened_tab::Entity::delete_many()
        .filter(opened_tab::Column::SpaceId.eq(id))
        .exec(&txn)
        .await?
        .rows_affected;
    space::Entity::delete_by_id(id).exec(&txn).await?;
    txn.commit().await?;
    Ok(DeleteSpaceOutcome::Deleted { closed_tabs })
}
