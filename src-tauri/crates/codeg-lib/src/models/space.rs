use serde::{Deserialize, Serialize};

use super::OpenedTab;

/// One space as clients see it (`list_spaces`, `spaces://changed`).
///
/// `tabs_version` is the space's tab-set clock. For the Default space it is
/// the `opened_tabs_version` the old `list/save_opened_tabs` commands use.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceInfo {
    pub id: i32,
    pub name: String,
    /// A theme color preset name, or `None` for the app theme.
    pub color: Option<String>,
    /// An emoji or a short string.
    pub icon: Option<String>,
    pub sort_order: i32,
    pub is_default: bool,
    pub tabs_version: i64,
}

/// A space's persisted tab set and its version (`list_space_tabs`,
/// `append_space_tabs`).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTabsSnapshot {
    pub version: i64,
    pub tabs: Vec<OpenedTab>,
}

/// Result of `delete_space`: how many of its tabs were closed with it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteSpaceResult {
    pub closed_tabs: u64,
}
