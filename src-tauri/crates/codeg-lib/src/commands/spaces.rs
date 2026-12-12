//! Spaces: named, optionally colored sets of open tabs. A window shows one
//! space at a time; switching space swaps its whole tab strip. Spaces belong
//! to the server, so every window and device on it sees the same list.
//!
//! The `_core` functions are shared by the desktop commands below and the web
//! handlers in `web/handlers/spaces.rs`.
//!
//! Compatibility with clients that predate spaces (the iPhone app, older
//! desktops): they only know `list/save_opened_tabs` and `tabs://changed`, and
//! treat that set as their whole tab set. So the Default space's tabs stay
//! exactly there, and every other space's tabs travel only through
//! `list/save/append_space_tabs` and `space-tabs://changed`. A client detects
//! spaces support by calling `list_spaces`.

#[cfg(feature = "tauri-runtime")]
use tauri::State;

use crate::app_error::AppCommandError;
use crate::db::service::space_service::{self, DeleteSpaceOutcome, FieldPatch};
use crate::db::service::tab_service::{self, TabScope};
use crate::db::AppDatabase;
use crate::models::agent::AgentType;
use crate::models::{DeleteSpaceResult, OpenedTab, SaveTabsOutcome, SpaceInfo, SpaceTabsSnapshot};
use crate::web::event_bridge::{
    emit_event, EventEmitter, SpaceTabsChanged, SpacesChanged, SPACES_CHANGED_EVENT,
    SPACE_TABS_CHANGED_EVENT,
};

/// Longest space name kept. The bar shows far less; this only stops a pasted
/// novel from becoming a permanent row.
const MAX_SPACE_NAME_CHARS: usize = 120;
/// Longest icon kept: room for an emoji ZWJ sequence or a short word.
const MAX_SPACE_ICON_CHARS: usize = 32;
/// Longest color name kept (they are theme preset names).
const MAX_SPACE_COLOR_CHARS: usize = 64;

fn space_not_found() -> AppCommandError {
    AppCommandError::not_found("Space not found")
}

/// Trim and length-cap a space name; an all-whitespace name is refused.
fn normalize_name(name: &str) -> Result<String, AppCommandError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppCommandError::invalid_input("Space name cannot be empty"));
    }
    Ok(trimmed.chars().take(MAX_SPACE_NAME_CHARS).collect())
}

/// A color or icon as the client sent it: absent = leave alone, `""` = clear.
fn normalize_patch(value: Option<String>, max_chars: usize) -> FieldPatch {
    match value {
        None => FieldPatch::Keep,
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                FieldPatch::Clear
            } else {
                FieldPatch::Set(trimmed.chars().take(max_chars).collect())
            }
        }
    }
}

/// A color or icon for a new space: absent or `""` = none.
fn normalize_optional(value: Option<String>, max_chars: usize) -> Option<String> {
    match normalize_patch(value, max_chars) {
        FieldPatch::Set(value) => Some(value),
        FieldPatch::Keep | FieldPatch::Clear => None,
    }
}

/// Broadcast the whole list of spaces on `spaces://changed`. Best effort: the
/// edit itself already succeeded, so a failed re-read is only logged.
async fn emit_spaces_changed(emitter: &EventEmitter, db: &AppDatabase) {
    match space_service::list_spaces(&db.conn).await {
        Ok(spaces) => emit_spaces_list(emitter, spaces),
        Err(e) => tracing::error!("[spaces] list for the broadcast failed: {e}"),
    }
}

fn emit_spaces_list(emitter: &EventEmitter, spaces: Vec<SpaceInfo>) {
    emit_event(emitter, SPACES_CHANGED_EVENT, SpacesChanged { spaces });
}

/// Broadcast a non-Default space's tab set on `space-tabs://changed`.
pub(crate) fn emit_space_tabs_changed(
    emitter: &EventEmitter,
    space_id: i32,
    version: i64,
    tabs: Vec<OpenedTab>,
    origin: String,
) {
    emit_event(
        emitter,
        SPACE_TABS_CHANGED_EVENT,
        SpaceTabsChanged {
            space_id,
            version,
            origin,
            tabs,
        },
    );
}

/// Broadcast a space's new tab set on the channel its clients read: the
/// Default space on `tabs://changed` (exactly as `save_opened_tabs` does), any
/// other space on `space-tabs://changed`.
fn emit_scope_tabs(
    emitter: &EventEmitter,
    scope: TabScope,
    version: i64,
    tabs: Vec<OpenedTab>,
    origin: String,
) {
    match scope {
        TabScope::Default => {
            crate::commands::conversations::emit_tabs_changed(emitter, version, tabs, origin)
        }
        TabScope::Space(space_id) => {
            emit_space_tabs_changed(emitter, space_id, version, tabs, origin)
        }
    }
}

/// Every space in bar order, the Default space included.
pub async fn list_spaces_core(db: &AppDatabase) -> Result<Vec<SpaceInfo>, AppCommandError> {
    space_service::list_spaces(&db.conn)
        .await
        .map_err(AppCommandError::from)
}

/// Create a space at the end of the bar. `color` / `icon` absent or `""` =
/// none.
pub async fn create_space_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    name: String,
    color: Option<String>,
    icon: Option<String>,
) -> Result<SpaceInfo, AppCommandError> {
    let name = normalize_name(&name)?;
    let space = space_service::create_space(
        &db.conn,
        name,
        normalize_optional(color, MAX_SPACE_COLOR_CHARS),
        normalize_optional(icon, MAX_SPACE_ICON_CHARS),
    )
    .await
    .map_err(AppCommandError::from)?;
    emit_spaces_changed(emitter, db).await;
    Ok(space)
}

/// Patch a space. An absent field is left alone; `""` clears `color` or
/// `icon`. The Default space can be renamed and colored like any other.
pub async fn update_space_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    id: i32,
    name: Option<String>,
    color: Option<String>,
    icon: Option<String>,
) -> Result<SpaceInfo, AppCommandError> {
    let name = name.map(|n| normalize_name(&n)).transpose()?;
    let space = space_service::update_space(
        &db.conn,
        id,
        name,
        normalize_patch(color, MAX_SPACE_COLOR_CHARS),
        normalize_patch(icon, MAX_SPACE_ICON_CHARS),
    )
    .await
    .map_err(AppCommandError::from)?
    .ok_or_else(space_not_found)?;
    emit_spaces_changed(emitter, db).await;
    Ok(space)
}

/// Store the bar order after a drag and return every space as stored.
pub async fn reorder_spaces_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    ordered_ids: Vec<i32>,
) -> Result<Vec<SpaceInfo>, AppCommandError> {
    let spaces = space_service::reorder_spaces(&db.conn, &ordered_ids)
        .await
        .map_err(AppCommandError::from)?;
    emit_spaces_list(emitter, spaces.clone());
    Ok(spaces)
}

/// Delete a space and close its tabs, atomically. The Default space can't be
/// deleted. The sessions of the closed tabs stay where they are.
pub async fn delete_space_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    id: i32,
) -> Result<DeleteSpaceResult, AppCommandError> {
    match space_service::delete_space(&db.conn, id)
        .await
        .map_err(AppCommandError::from)?
    {
        DeleteSpaceOutcome::NotFound => Err(space_not_found()),
        DeleteSpaceOutcome::IsDefault => Err(AppCommandError::invalid_input(
            "The Default space can't be deleted",
        )),
        DeleteSpaceOutcome::Deleted { closed_tabs } => {
            emit_spaces_changed(emitter, db).await;
            Ok(DeleteSpaceResult { closed_tabs })
        }
    }
}

/// A space's persisted tabs and their version. The Default space's id reads
/// the same set and version as `list_opened_tabs`.
pub async fn list_space_tabs_core(
    db: &AppDatabase,
    space_id: i32,
) -> Result<SpaceTabsSnapshot, AppCommandError> {
    let (_, tabs, version) = tab_service::snapshot_space_tabs(&db.conn, space_id)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(space_not_found)?;
    Ok(SpaceTabsSnapshot { version, tabs })
}

/// `save_opened_tabs` for any space: compare-and-set on the space's version,
/// then broadcast the new set (echoing `origin` so the originating client
/// ignores its own change). A stale save is rejected without writing or
/// broadcasting; the caller gets `accepted: false` and the current truth. Only
/// this space's rows are replaced. The Default space's id behaves exactly like
/// `save_opened_tabs`, `tabs://changed` included.
pub async fn save_space_tabs_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    space_id: i32,
    tabs: Vec<OpenedTab>,
    expected_version: i64,
    origin: String,
) -> Result<SaveTabsOutcome, AppCommandError> {
    let (scope, outcome) =
        tab_service::save_space_tabs_cas(&db.conn, space_id, tabs, expected_version)
            .await
            .map_err(AppCommandError::from)?
            .ok_or_else(space_not_found)?;
    if outcome.accepted {
        emit_scope_tabs(
            emitter,
            scope,
            outcome.version,
            outcome.tabs.clone(),
            origin,
        );
    }
    Ok(SaveTabsOutcome {
        accepted: outcome.accepted,
        version: outcome.version,
        tabs: outcome.tabs,
    })
}

/// Add the given tabs to a space unless it already has a tab on the same
/// conversation, at the end of its strip. Not compare-and-set: this is how a
/// tab moves into a space that isn't open on the moving device. When a tab was
/// added the space's version is bumped and every client is told, with the
/// sentinel origin `"server"` so the open windows of that space apply it.
pub async fn append_space_tabs_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    space_id: i32,
    tabs: Vec<OpenedTab>,
) -> Result<SpaceTabsSnapshot, AppCommandError> {
    let outcome = tab_service::append_space_tabs(&db.conn, space_id, tabs)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(space_not_found)?;
    if outcome.added > 0 {
        emit_scope_tabs(
            emitter,
            outcome.scope,
            outcome.version,
            outcome.tabs.clone(),
            "server".to_string(),
        );
    }
    Ok(SpaceTabsSnapshot {
        version: outcome.version,
        tabs: outcome.tabs,
    })
}

/// The spaces with a tab on the conversation `conversation_id` of
/// `agent_type`, by id, each once, in bar order. A tab of the Default space
/// (`space_id` NULL) answers with the Default space's real id. Empty when no
/// space holds it: an untitled window's tabs live on its device, not here.
/// What ⌘K and a `codeg://` link use to show a session in its space.
pub async fn find_conversation_spaces_core(
    db: &AppDatabase,
    conversation_id: i32,
    agent_type: AgentType,
) -> Result<Vec<i32>, AppCommandError> {
    let scopes = tab_service::conversation_scopes(&db.conn, conversation_id, agent_type)
        .await
        .map_err(AppCommandError::from)?;
    if scopes.is_empty() {
        return Ok(Vec::new());
    }
    let spaces = space_service::list_spaces(&db.conn)
        .await
        .map_err(AppCommandError::from)?;
    Ok(spaces
        .into_iter()
        .filter(|space| {
            scopes.contains(&TabScope::Space(space.id))
                || (space.is_default && scopes.contains(&TabScope::Default))
        })
        .map(|space| space.id)
        .collect())
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_spaces(db: State<'_, AppDatabase>) -> Result<Vec<SpaceInfo>, AppCommandError> {
    list_spaces_core(&db).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn find_conversation_spaces(
    db: State<'_, AppDatabase>,
    conversation_id: i32,
    agent_type: AgentType,
) -> Result<Vec<i32>, AppCommandError> {
    find_conversation_spaces_core(&db, conversation_id, agent_type).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn create_space(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    name: String,
    color: Option<String>,
    icon: Option<String>,
) -> Result<SpaceInfo, AppCommandError> {
    create_space_core(&EventEmitter::from_app(&app), &db, name, color, icon).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn update_space(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    id: i32,
    name: Option<String>,
    color: Option<String>,
    icon: Option<String>,
) -> Result<SpaceInfo, AppCommandError> {
    update_space_core(&EventEmitter::from_app(&app), &db, id, name, color, icon).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn reorder_spaces(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    ordered_ids: Vec<i32>,
) -> Result<Vec<SpaceInfo>, AppCommandError> {
    reorder_spaces_core(&EventEmitter::from_app(&app), &db, ordered_ids).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn delete_space(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    id: i32,
) -> Result<DeleteSpaceResult, AppCommandError> {
    delete_space_core(&EventEmitter::from_app(&app), &db, id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_space_tabs(
    db: State<'_, AppDatabase>,
    space_id: i32,
) -> Result<SpaceTabsSnapshot, AppCommandError> {
    list_space_tabs_core(&db, space_id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn save_space_tabs(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    space_id: i32,
    tabs: Vec<OpenedTab>,
    expected_version: i64,
    origin: String,
) -> Result<SaveTabsOutcome, AppCommandError> {
    save_space_tabs_core(
        &EventEmitter::from_app(&app),
        &db,
        space_id,
        tabs,
        expected_version,
        origin,
    )
    .await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn append_space_tabs(
    app: tauri::AppHandle,
    db: State<'_, AppDatabase>,
    space_id: i32,
    tabs: Vec<OpenedTab>,
) -> Result<SpaceTabsSnapshot, AppCommandError> {
    append_space_tabs_core(&EventEmitter::from_app(&app), &db, space_id, tabs).await
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

    use super::*;
    use crate::app_error::AppErrorCode;
    use crate::commands::conversations::{
        cleanup_tabs_for_deleted_conversation, emit_tab_invalidation, list_opened_tabs_core,
        save_opened_tabs_core, update_conversation_archived_with_cleanup_core,
    };
    use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
    use crate::models::agent::AgentType;
    use crate::web::event_bridge::{
        WebEvent, WebEventBroadcaster, CONVERSATION_CHANGED_EVENT, TABS_CHANGED_EVENT,
    };

    struct Fixture {
        db: AppDatabase,
        emitter: EventEmitter,
        events: tokio::sync::broadcast::Receiver<WebEvent>,
        folder: i32,
        default_id: i32,
    }

    impl Fixture {
        async fn new() -> Self {
            let db = fresh_in_memory_db().await;
            let folder = seed_folder(&db, "/tmp/codeg-spaces").await;
            let broadcaster = Arc::new(WebEventBroadcaster::new());
            let events = broadcaster.subscribe();
            let default_id = list_spaces_core(&db)
                .await
                .unwrap()
                .into_iter()
                .find(|s| s.is_default)
                .expect("the Default space exists")
                .id;
            Self {
                db,
                emitter: EventEmitter::test_web_only(broadcaster),
                events,
                folder,
                default_id,
            }
        }

        async fn conversation(&self) -> i32 {
            seed_conversation(&self.db, self.folder, AgentType::ClaudeCode).await
        }

        fn tab(&self, conversation_id: i32, position: i32) -> OpenedTab {
            OpenedTab {
                id: 0,
                folder_id: self.folder,
                conversation_id: Some(conversation_id),
                agent_type: AgentType::ClaudeCode,
                position,
                is_active: position == 0,
                is_pinned: true,
                is_anchored: false,
            }
        }

        async fn space(&mut self, name: &str) -> SpaceInfo {
            let space = create_space_core(&self.emitter, &self.db, name.into(), None, None)
                .await
                .unwrap();
            self.drain();
            space
        }

        async fn save(
            &self,
            space_id: i32,
            tabs: Vec<OpenedTab>,
            expected: i64,
        ) -> SaveTabsOutcome {
            save_space_tabs_core(
                &self.emitter,
                &self.db,
                space_id,
                tabs,
                expected,
                "win-a".into(),
            )
            .await
            .unwrap()
        }

        async fn tabs_of(&self, space_id: i32) -> SpaceTabsSnapshot {
            list_space_tabs_core(&self.db, space_id).await.unwrap()
        }

        async fn version_of(&self, space_id: i32) -> i64 {
            list_spaces_core(&self.db)
                .await
                .unwrap()
                .into_iter()
                .find(|s| s.id == space_id)
                .expect("space listed")
                .tabs_version
        }

        fn drain(&mut self) -> Vec<WebEvent> {
            let mut out = Vec::new();
            while let Ok(event) = self.events.try_recv() {
                out.push(event);
            }
            out
        }
    }

    fn conversations(tabs: &[OpenedTab]) -> Vec<Option<i32>> {
        tabs.iter().map(|t| t.conversation_id).collect()
    }

    fn channels(events: &[WebEvent]) -> Vec<&str> {
        events.iter().map(|e| e.channel.as_str()).collect()
    }

    async fn spaces_of(db: &AppDatabase, conversation_id: i32, agent_type: AgentType) -> Vec<i32> {
        find_conversation_spaces_core(db, conversation_id, agent_type)
            .await
            .unwrap()
    }

    /// The single most dangerous line in the feature: a client that predates
    /// spaces saves the Default set as its whole tab set, and that must not
    /// wipe, or even see, any other space's tabs.
    #[tokio::test]
    async fn an_old_client_save_leaves_other_spaces_untouched() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let (a, b, c) = (
            fx.conversation().await,
            fx.conversation().await,
            fx.conversation().await,
        );
        assert!(
            fx.save(work.id, vec![fx.tab(a, 0), fx.tab(b, 1)], 0)
                .await
                .accepted
        );

        // The old client's whole set is one tab, then none at all.
        let saved = save_opened_tabs_core(
            &fx.db.conn,
            &fx.emitter,
            vec![fx.tab(c, 0)],
            0,
            "phone".into(),
        )
        .await
        .unwrap();
        assert!(saved.accepted);
        assert_eq!(
            conversations(&saved.tabs),
            [Some(c)],
            "only Default comes back"
        );
        let saved = save_opened_tabs_core(
            &fx.db.conn,
            &fx.emitter,
            vec![],
            saved.version,
            "phone".into(),
        )
        .await
        .unwrap();
        assert!(saved.accepted);

        let work_tabs = fx.tabs_of(work.id).await;
        assert_eq!(conversations(&work_tabs.tabs), [Some(a), Some(b)]);
        assert_eq!(
            work_tabs.version, 1,
            "the old client never touched its clock"
        );
        let old_view = list_opened_tabs_core(&fx.db.conn).await.unwrap();
        assert!(
            old_view.items.is_empty(),
            "the old client sees Default only"
        );
        assert_eq!(old_view.version, 2);
    }

    /// `tabs://changed` stays the Default space's channel: a named space's
    /// save goes out on `space-tabs://changed` only, and a save through the
    /// Default space's id is indistinguishable from `save_opened_tabs`.
    #[tokio::test]
    async fn tabs_changed_carries_the_default_space_only() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let (a, b) = (fx.conversation().await, fx.conversation().await);

        fx.save(work.id, vec![fx.tab(a, 0)], 0).await;
        let events = fx.drain();
        assert_eq!(channels(&events), [SPACE_TABS_CHANGED_EVENT]);
        let payload = &events[0].payload;
        assert_eq!(payload["spaceId"], work.id);
        assert_eq!(payload["version"], 1);
        assert_eq!(payload["origin"], "win-a");
        assert_eq!(payload["tabs"][0]["conversation_id"], a);

        let default_id = fx.default_id;
        fx.save(default_id, vec![fx.tab(b, 0)], 0).await;
        let events = fx.drain();
        assert_eq!(channels(&events), [TABS_CHANGED_EVENT]);
        let payload = &events[0].payload;
        assert!(
            payload.get("spaceId").is_none(),
            "the old payload, unchanged"
        );
        assert_eq!(payload["version"], 1);
        assert_eq!(payload["tabs"].as_array().unwrap().len(), 1);
        assert_eq!(payload["tabs"][0]["conversation_id"], b);

        // The old command reads what the Default id wrote, and vice versa.
        let old_view = list_opened_tabs_core(&fx.db.conn).await.unwrap();
        assert_eq!(conversations(&old_view.items), [Some(b)]);
        assert_eq!(old_view.version, 1);
        assert_eq!(fx.version_of(default_id).await, 1);
    }

    /// Each space has its own compare-and-set clock: a stale save is refused
    /// with the space's current set, writes nothing and tells nobody, and it
    /// never collides with another space's version.
    #[tokio::test]
    async fn compare_and_set_runs_per_space() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let home = fx.space("Home").await;
        let (a, b) = (fx.conversation().await, fx.conversation().await);

        assert!(fx.save(work.id, vec![fx.tab(a, 0)], 0).await.accepted);
        // Home is still at 0 although Work moved on.
        assert!(fx.save(home.id, vec![fx.tab(b, 0)], 0).await.accepted);
        fx.drain();

        let stale = fx.save(work.id, vec![fx.tab(b, 0)], 0).await;
        assert!(!stale.accepted);
        assert_eq!(stale.version, 1);
        assert_eq!(conversations(&stale.tabs), [Some(a)], "the current truth");
        assert!(fx.drain().is_empty(), "a refused save broadcasts nothing");
        assert_eq!(conversations(&fx.tabs_of(work.id).await.tabs), [Some(a)]);
        assert_eq!(fx.version_of(work.id).await, 1);

        let missing = save_space_tabs_core(&fx.emitter, &fx.db, 9_999, vec![], 0, "x".into())
            .await
            .unwrap_err();
        assert!(
            matches!(missing.code, AppErrorCode::NotFound),
            "{missing:?}"
        );
    }

    /// A server-side invalidation removes the conversation's tabs in every
    /// space, bumps every space's clock (so a stale save anywhere is refused)
    /// and broadcasts only the spaces whose rows changed.
    #[tokio::test]
    async fn the_invalidation_barrier_bumps_every_space() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let home = fx.space("Home").await;
        let (gone, kept, other) = (
            fx.conversation().await,
            fx.conversation().await,
            fx.conversation().await,
        );
        let default_id = fx.default_id;
        fx.save(default_id, vec![fx.tab(gone, 0), fx.tab(kept, 1)], 0)
            .await;
        fx.save(work.id, vec![fx.tab(gone, 0)], 0).await;
        fx.save(home.id, vec![fx.tab(other, 0)], 0).await;
        fx.drain();

        cleanup_tabs_for_deleted_conversation(&fx.emitter, &fx.db.conn, gone).await;

        for (id, name) in [
            (default_id, "Default"),
            (work.id, "Work"),
            (home.id, "Home"),
        ] {
            assert_eq!(fx.version_of(id).await, 2, "{name}'s clock moved on");
        }
        assert_eq!(
            conversations(&fx.tabs_of(default_id).await.tabs),
            [Some(kept)]
        );
        assert!(fx.tabs_of(work.id).await.tabs.is_empty());
        assert_eq!(
            conversations(&fx.tabs_of(home.id).await.tabs),
            [Some(other)]
        );

        let events = fx.drain();
        assert_eq!(
            channels(&events),
            [TABS_CHANGED_EVENT, SPACE_TABS_CHANGED_EVENT]
        );
        assert_eq!(events[0].payload["origin"], "server");
        assert_eq!(
            events[1].payload["spaceId"], work.id,
            "Home had nothing to change"
        );
        assert_eq!(events[1].payload["origin"], "server");
        assert_eq!(events[1].payload["version"], 2);

        // Home's save built before the barrier can't land.
        let stale = fx.save(home.id, vec![fx.tab(gone, 0)], 1).await;
        assert!(!stale.accepted);
        assert_eq!(conversations(&stale.tabs), [Some(other)]);
    }

    /// Folder removal and a conversation move reach every space the same way.
    #[tokio::test]
    async fn folder_removal_and_moves_reach_every_space() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let other_folder = seed_folder(&fx.db, "/tmp/codeg-spaces-other").await;
        let (moved, stays) = (fx.conversation().await, fx.conversation().await);
        fx.save(work.id, vec![fx.tab(moved, 0), fx.tab(stays, 1)], 0)
            .await;
        fx.drain();

        let inv = tab_service::move_conversation_tabs_and_bump(&fx.db.conn, &[moved], other_folder)
            .await
            .unwrap();
        assert!(inv.emit.is_none(), "no Default row changed");
        emit_tab_invalidation(&fx.emitter, inv);
        let events = fx.drain();
        assert_eq!(channels(&events), [SPACE_TABS_CHANGED_EVENT]);
        let tabs = fx.tabs_of(work.id).await.tabs;
        assert_eq!(tabs[0].folder_id, other_folder);
        assert_eq!(tabs[1].folder_id, fx.folder);

        let inv = tab_service::delete_folder_tabs_and_bump(&fx.db.conn, other_folder)
            .await
            .unwrap();
        assert_eq!(inv.spaces.len(), 1);
        assert_eq!(conversations(&inv.spaces[0].tabs), [Some(stays)]);
        assert_eq!(fx.version_of(work.id).await, 3);
    }

    /// Deleting a space closes its tabs with it and leaves every other set
    /// alone; the Default space can't be deleted.
    #[tokio::test]
    async fn delete_space_closes_its_tabs_and_refuses_default() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let home = fx.space("Home").await;
        let (a, b, c) = (
            fx.conversation().await,
            fx.conversation().await,
            fx.conversation().await,
        );
        let default_id = fx.default_id;
        fx.save(default_id, vec![fx.tab(a, 0)], 0).await;
        fx.save(work.id, vec![fx.tab(a, 0), fx.tab(b, 1)], 0).await;
        fx.save(home.id, vec![fx.tab(c, 0)], 0).await;
        fx.drain();

        let result = delete_space_core(&fx.emitter, &fx.db, work.id)
            .await
            .unwrap();
        assert_eq!(result.closed_tabs, 2);
        let events = fx.drain();
        assert_eq!(channels(&events), [SPACES_CHANGED_EVENT]);
        let listed: Vec<i64> = events[0].payload["spaces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["id"].as_i64().unwrap())
            .collect();
        assert_eq!(listed, [i64::from(default_id), i64::from(home.id)]);

        assert_eq!(conversations(&fx.tabs_of(default_id).await.tabs), [Some(a)]);
        assert_eq!(conversations(&fx.tabs_of(home.id).await.tabs), [Some(c)]);
        let orphans = crate::db::entities::opened_tab::Entity::find()
            .filter(crate::db::entities::opened_tab::Column::SpaceId.eq(work.id))
            .all(&fx.db.conn)
            .await
            .unwrap();
        assert!(orphans.is_empty(), "no row of the deleted space is left");
        let gone = list_space_tabs_core(&fx.db, work.id).await.unwrap_err();
        assert!(matches!(gone.code, AppErrorCode::NotFound));
        let kept = fx.save(home.id, vec![], 1).await;
        assert!(kept.accepted, "the other spaces keep working");

        let refused = delete_space_core(&fx.emitter, &fx.db, default_id)
            .await
            .unwrap_err();
        assert!(
            matches!(refused.code, AppErrorCode::InvalidInput),
            "{refused:?}"
        );
        assert!(refused.message.contains("Default"));
        let missing = delete_space_core(&fx.emitter, &fx.db, work.id)
            .await
            .unwrap_err();
        assert!(matches!(missing.code, AppErrorCode::NotFound));
        fx.drain();
        assert_eq!(conversations(&fx.tabs_of(default_id).await.tabs), [Some(a)]);
    }

    /// Appending adds only what the space doesn't hold, at the end, without
    /// stealing the focus; a no-op append changes nothing and tells nobody.
    #[tokio::test]
    async fn append_space_tabs_deduplicates() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let (a, b, c) = (
            fx.conversation().await,
            fx.conversation().await,
            fx.conversation().await,
        );
        fx.save(work.id, vec![fx.tab(a, 0), fx.tab(b, 4)], 0).await;
        fx.drain();

        let mut draft = fx.tab(a, 0);
        draft.conversation_id = None;
        let incoming = vec![fx.tab(b, 0), fx.tab(c, 0), fx.tab(c, 1), draft];
        let after = append_space_tabs_core(&fx.emitter, &fx.db, work.id, incoming)
            .await
            .unwrap();
        assert_eq!(after.version, 2);
        assert_eq!(conversations(&after.tabs), [Some(a), Some(b), Some(c)]);
        let added = &after.tabs[2];
        assert_eq!(added.position, 5, "after the last tab");
        assert!(!added.is_active, "the space's focused tab keeps the focus");
        assert_eq!(after.tabs.iter().filter(|t| t.is_active).count(), 1);
        let events = fx.drain();
        assert_eq!(channels(&events), [SPACE_TABS_CHANGED_EVENT]);
        assert_eq!(events[0].payload["origin"], "server");
        assert_eq!(events[0].payload["version"], 2);

        let again = append_space_tabs_core(&fx.emitter, &fx.db, work.id, vec![fx.tab(c, 0)])
            .await
            .unwrap();
        assert_eq!(again.version, 2, "nothing added, no bump");
        assert_eq!(again.tabs.len(), 3);
        assert!(fx.drain().is_empty());

        // Into Default: the old channel, so older clients see the new tab.
        let default_id = fx.default_id;
        let into_default =
            append_space_tabs_core(&fx.emitter, &fx.db, default_id, vec![fx.tab(a, 0)])
                .await
                .unwrap();
        assert_eq!(into_default.version, 1);
        assert!(
            into_default.tabs[0].is_active,
            "an empty space takes the focus"
        );
        assert_eq!(channels(&fx.drain()), [TABS_CHANGED_EVENT]);
        assert_eq!(
            list_opened_tabs_core(&fx.db.conn)
                .await
                .unwrap()
                .items
                .len(),
            1
        );
    }

    /// The spaces a session is open in, for ⌘K and links: each once, in bar
    /// order (not creation order), the Default space by its real id, and
    /// only tabs of the same agent.
    #[tokio::test]
    async fn find_conversation_spaces_lists_its_spaces_in_bar_order() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let home = fx.space("Home").await;
        let (a, b, c) = (
            fx.conversation().await,
            fx.conversation().await,
            fx.conversation().await,
        );
        let default_id = fx.default_id;
        fx.save(default_id, vec![fx.tab(a, 0), fx.tab(b, 1)], 0)
            .await;
        fx.save(work.id, vec![fx.tab(a, 0)], 0).await;
        fx.save(home.id, vec![fx.tab(b, 0), fx.tab(a, 1)], 0).await;
        reorder_spaces_core(&fx.emitter, &fx.db, vec![home.id, default_id, work.id])
            .await
            .unwrap();
        fx.drain();

        assert_eq!(
            spaces_of(&fx.db, a, AgentType::ClaudeCode).await,
            [home.id, default_id, work.id]
        );
        assert_eq!(
            spaces_of(&fx.db, b, AgentType::ClaudeCode).await,
            [home.id, default_id]
        );
        assert!(
            spaces_of(&fx.db, c, AgentType::ClaudeCode).await.is_empty(),
            "open in no space"
        );
        assert!(
            spaces_of(&fx.db, a, AgentType::Codex).await.is_empty(),
            "another agent's session of the same id is another tab"
        );
        assert!(spaces_of(&fx.db, 9_999, AgentType::ClaudeCode)
            .await
            .is_empty());

        // A space deleted takes its tabs, and drops out of the answer.
        delete_space_core(&fx.emitter, &fx.db, home.id)
            .await
            .unwrap();
        assert_eq!(
            spaces_of(&fx.db, a, AgentType::ClaudeCode).await,
            [default_id, work.id]
        );
        assert_eq!(
            spaces_of(&fx.db, b, AgentType::ClaudeCode).await,
            [default_id]
        );
        assert!(fx.drain().iter().all(|e| e.channel == SPACES_CHANGED_EVENT));
    }

    #[tokio::test]
    async fn reorder_and_edit_spaces() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let home = fx.space("Home").await;
        let default_id = fx.default_id;

        let order =
            reorder_spaces_core(&fx.emitter, &fx.db, vec![home.id, 9_999, home.id, work.id])
                .await
                .unwrap();
        let ids: Vec<i32> = order.iter().map(|s| s.id).collect();
        assert_eq!(
            ids,
            [home.id, work.id, default_id],
            "the rest keep their order"
        );
        assert_eq!(
            order.iter().map(|s| s.sort_order).collect::<Vec<_>>(),
            [0, 1, 2]
        );
        let events = fx.drain();
        assert_eq!(channels(&events), [SPACES_CHANGED_EVENT]);
        assert_eq!(events[0].payload["spaces"][0]["id"], home.id);
        assert_eq!(
            list_spaces_core(&fx.db)
                .await
                .unwrap()
                .iter()
                .map(|s| s.id)
                .collect::<Vec<_>>(),
            ids
        );

        // A new space goes to the end of the bar.
        let late = fx.space("Late").await;
        assert_eq!(late.sort_order, 3);

        let styled = update_space_core(
            &fx.emitter,
            &fx.db,
            work.id,
            Some("  Work stuff ".into()),
            Some("blue".into()),
            Some("💼".into()),
        )
        .await
        .unwrap();
        assert_eq!(styled.name, "Work stuff");
        assert_eq!(styled.color.as_deref(), Some("blue"));
        assert_eq!(styled.icon.as_deref(), Some("💼"));
        let cleared = update_space_core(
            &fx.emitter,
            &fx.db,
            work.id,
            None,
            Some(String::new()),
            None,
        )
        .await
        .unwrap();
        assert_eq!(cleared.color, None, "\"\" clears the color");
        assert_eq!(
            cleared.icon.as_deref(),
            Some("💼"),
            "an absent field is kept"
        );
        assert_eq!(cleared.name, "Work stuff");
        let cleared = update_space_core(
            &fx.emitter,
            &fx.db,
            work.id,
            None,
            None,
            Some(String::new()),
        )
        .await
        .unwrap();
        assert_eq!(cleared.icon, None);

        let renamed = update_space_core(
            &fx.emitter,
            &fx.db,
            default_id,
            Some("Main".into()),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(renamed.name, "Main");
        assert!(renamed.is_default);

        let blank = update_space_core(&fx.emitter, &fx.db, work.id, Some("  ".into()), None, None)
            .await
            .unwrap_err();
        assert!(matches!(blank.code, AppErrorCode::InvalidInput));
        let blank = create_space_core(&fx.emitter, &fx.db, "".into(), None, None)
            .await
            .unwrap_err();
        assert!(matches!(blank.code, AppErrorCode::InvalidInput));
        let missing = update_space_core(&fx.emitter, &fx.db, 9_999, Some("x".into()), None, None)
            .await
            .unwrap_err();
        assert!(matches!(missing.code, AppErrorCode::NotFound));
        let created = create_space_core(
            &fx.emitter,
            &fx.db,
            "Bare".into(),
            Some("".into()),
            Some(" ".into()),
        )
        .await
        .unwrap();
        assert_eq!((created.color, created.icon), (None, None));
    }

    /// Archiving a session closes its tabs in every space, the Default one
    /// included, and tells every window (origin "server"). Archiving it again
    /// — say after it was reopened from search — and unarchiving it leave the
    /// tab sets alone: unarchiving reopens nothing.
    #[tokio::test]
    async fn archiving_a_session_closes_its_tabs_in_every_space() {
        let mut fx = Fixture::new().await;
        let work = fx.space("Work").await;
        let home = fx.space("Home").await;
        let (archived, other) = (fx.conversation().await, fx.conversation().await);
        let default_id = fx.default_id;
        fx.save(default_id, vec![fx.tab(archived, 0), fx.tab(other, 1)], 0)
            .await;
        fx.save(work.id, vec![fx.tab(archived, 0)], 0).await;
        fx.save(home.id, vec![fx.tab(other, 0)], 0).await;
        fx.drain();

        update_conversation_archived_with_cleanup_core(&fx.emitter, &fx.db.conn, archived, true)
            .await
            .unwrap();
        let events = fx.drain();
        assert_eq!(
            channels(&events),
            [
                CONVERSATION_CHANGED_EVENT,
                TABS_CHANGED_EVENT,
                SPACE_TABS_CHANGED_EVENT
            ]
        );
        assert_eq!(events[0].payload["kind"], "upsert");
        assert_eq!(events[0].payload["summary"]["id"], archived);
        assert!(events[0].payload["summary"]["archived_at"].is_string());
        assert_eq!(events[1].payload["origin"], "server");
        assert_eq!(events[2].payload["spaceId"], work.id, "Home had none");
        assert_eq!(events[2].payload["origin"], "server");
        assert_eq!(
            conversations(&fx.tabs_of(default_id).await.tabs),
            [Some(other)]
        );
        assert!(fx.tabs_of(work.id).await.tabs.is_empty());
        assert_eq!(
            conversations(&fx.tabs_of(home.id).await.tabs),
            [Some(other)]
        );
        assert!(spaces_of(&fx.db, archived, AgentType::ClaudeCode)
            .await
            .is_empty());

        // Reopened in Work (from search), then archived again: a no-op that
        // closes nothing.
        let version = fx.version_of(work.id).await;
        assert!(
            fx.save(work.id, vec![fx.tab(archived, 0)], version)
                .await
                .accepted
        );
        fx.drain();
        update_conversation_archived_with_cleanup_core(&fx.emitter, &fx.db.conn, archived, true)
            .await
            .unwrap();
        assert_eq!(channels(&fx.drain()), [CONVERSATION_CHANGED_EVENT]);
        assert_eq!(
            conversations(&fx.tabs_of(work.id).await.tabs),
            [Some(archived)]
        );

        // Unarchived: the row goes back, and no tab comes back or goes.
        update_conversation_archived_with_cleanup_core(&fx.emitter, &fx.db.conn, archived, false)
            .await
            .unwrap();
        let events = fx.drain();
        assert_eq!(channels(&events), [CONVERSATION_CHANGED_EVENT]);
        assert!(events[0].payload["summary"]["archived_at"].is_null());
        assert_eq!(
            conversations(&fx.tabs_of(default_id).await.tabs),
            [Some(other)]
        );
        assert_eq!(
            conversations(&fx.tabs_of(work.id).await.tabs),
            [Some(archived)]
        );
    }
}
