use sea_orm::entity::prelude::*;

/// A named, optionally colored set of open tabs. A window shows one space at a
/// time. Exactly one row has `is_default`: the tab set that existed before
/// spaces, whose tabs are the `opened_tab` rows with `space_id IS NULL` and
/// whose version stays in `app_metadata["opened_tabs_version"]`.
///
/// Hard-deleted, together with its tabs. See `m20261205_000001_space`.
#[derive(Clone, Debug, PartialEq, DeriveEntityModel)]
#[sea_orm(table_name = "space")]
pub struct Model {
    #[sea_orm(primary_key)]
    pub id: i32,
    #[sea_orm(column_type = "Text")]
    pub name: String,
    /// A theme color preset name, or NULL for the app theme. Text, so a preset
    /// added later never fails to decode here.
    #[sea_orm(column_type = "Text", nullable)]
    pub color: Option<String>,
    /// An emoji or a short string, or NULL.
    #[sea_orm(column_type = "Text", nullable)]
    pub icon: Option<String>,
    pub sort_order: i32,
    pub is_default: bool,
    /// Compare-and-set clock of this space's tab set. Unused on the Default
    /// row (its clock is the `opened_tabs_version` metadata key).
    pub tabs_version: i64,
    pub created_at: DateTimeUtc,
    pub updated_at: DateTimeUtc,
}

#[derive(Copy, Clone, Debug, EnumIter, DeriveRelation)]
pub enum Relation {}

impl ActiveModelBehavior for ActiveModel {}
