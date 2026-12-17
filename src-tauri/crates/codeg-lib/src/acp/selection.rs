//! Per-conversation selector persistence (codeg#1179).
//!
//! Every conversation keeps its OWN model / options / mode on its row
//! (`conversation.selector_state`), written here from the connection's
//! authoritative `SessionState` — the one place that sees every change: the
//! user's picks from any client, agent-initiated mode switches, a fork's
//! re-application. On connect, a conversation with a stored selection
//! replays only that (`commands::acp::resolve_connect_selection`); the
//! client's new-conversation default never reaches it.
//!
//! Writes are serialized under one manager-wide mutex, and each write reads
//! the state AT THAT MOMENT, so whichever writer runs last leaves the row on
//! the latest state. A write is merged over what the row holds
//! (`conversation_service::set_selector_state`): a value for an option the
//! agent stops offering for a while is kept for when it comes back. A write
//! that changed the row moves the row's `model` along with the model selector
//! (`crate::session_model`) and is broadcast with the row, so every client's
//! copy of it — what a tab shows while its session is not attached — follows. Only one connection may write a row at a time (its WRITE
//! AUTHORITY, held in the same mutex): taken when a connection binds to the
//! row — `acp_connect` for an existing conversation, `ConversationLinked` for
//! a draft's new row — latest binder wins, and released by the connection's
//! driver once its loop has ended, after the final flush.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use sea_orm::DatabaseConnection;
use tokio::sync::{Mutex, MutexGuard, RwLock};

use crate::acp::error::AcpError;
use crate::acp::session_state::SessionState;
use crate::acp::types::AcpEvent;
use crate::db::service::conversation_service;
use crate::models::ConversationSelection;
use crate::web::event_bridge::{emit_with_state_gated, EventEmitter};

/// Row id → id of the connection that may write that row's selection.
pub(crate) type SelectionOwners = HashMap<i32, String>;

#[derive(Default)]
pub struct SelectionPersister {
    /// Installed once at bootstrap (`lifecycle_subscriber_task`). Tests that
    /// never install it simply persist nothing.
    db: OnceLock<DatabaseConnection>,
    /// THE persister mutex: serializes every selection write and every
    /// connect-time read, and guards the write-authority map.
    owners: Mutex<SelectionOwners>,
}

/// The mode a session currently runs with.
fn applied_mode(s: &SessionState) -> Option<String> {
    s.modes
        .as_ref()
        .map(|m| m.current_mode_id.clone())
        .or_else(|| s.current_mode.clone())
}

/// What the row stores for this state.
///
/// An option whose saved value the last attach could not put back for a
/// reason that may pass keeps that value, not the one the session runs
/// meanwhile (see `acp::config_restore`): an outage while reconnecting must
/// not become the conversation's choice.
///
/// Values pinned through the environment are left out: the agent refuses to
/// change them, so they are not the conversation's choice to remember. So is
/// Grok's permission mode until the conversation picks one: until then it is
/// the mode the Grok settings launch every session in, which a later change
/// to those settings must reach on the next reconnect, not a value to pin
/// (`SessionState::grok_permission_picked`).
pub(crate) fn selection_snapshot(s: &SessionState) -> ConversationSelection {
    let mut config_values = s
        .config_options
        .as_deref()
        .map(crate::acp::connection::current_config_option_values)
        .unwrap_or_default();
    crate::acp::config_restore::overlay_wanted_values(&mut config_values, &s.config_restores);
    config_values.retain(|id, _| !s.env_pinned_config_option_ids.contains(id));
    if s.agent_type == crate::models::AgentType::Grok && !s.grok_permission_picked {
        config_values.remove(crate::acp::grok_permission::GROK_PERMISSION_OPTION_ID);
    }
    // Google Antigravity's Bypass permissions: the conversation's own choice,
    // or, without one, the agent's mode under a bypass the settings launched
    // (see `acp::antigravity_bypass`).
    if s.agent_type == crate::models::AgentType::Antigravity {
        crate::acp::antigravity_bypass::record_values(
            &mut config_values,
            &s.antigravity_bypass,
            s.modes.as_ref().map(|m| m.current_mode_id.as_str()),
        );
    }
    ConversationSelection {
        mode_id: applied_mode(s),
        composer_mode_id: s.composer_mode_id.clone(),
        config_values,
    }
}

/// The model selector's option id and the model it holds (see
/// `connection::current_model_id_from_opts`), for the row's `model` — the
/// conversation's own model while a restore of it is pending, as the
/// selection itself records (see [`selection_snapshot`]).
fn model_selector(s: &SessionState) -> Option<(String, String)> {
    let opts = s.config_options.as_deref()?;
    let id = opts
        .iter()
        .find(|o| o.category.as_deref() == Some("model"))?
        .id
        .clone();
    if let Some(restore) = s.config_restores.iter().find(|r| r.config_id == id) {
        let wanted = restore.wanted_value.clone();
        return Some((id, wanted));
    }
    Some((
        id,
        crate::acp::connection::current_model_id_from_opts(opts)?,
    ))
}

/// After a write that changed `row`: move the row's `model` to the model
/// selector's new value when the write changed the model (the user picked
/// another, or the agent reported one it switched to itself, as a `/model`
/// does) and the row names another model (see `crate::session_model`); then
/// broadcast the row. Best effort: a failed model write costs the sidebar its
/// model chip until the next transcript read, never the selection.
async fn after_selection_write(
    db: &DatabaseConnection,
    row: i32,
    written: &ConversationSelection,
    previous: Option<&ConversationSelection>,
    model_selector: Option<(String, String)>,
    emitter: Option<&EventEmitter>,
) {
    if let Some((option_id, model)) = model_selector {
        // A model pinned through the environment is left out of the
        // selection: the agent refuses to change it, so it never moves here.
        let now = written.config_values.get(&option_id);
        let before = previous.and_then(|p| p.config_values.get(&option_id));
        if now.is_some() && now != before {
            follow_selector_model(db, row, &model).await;
        }
    }
    if let Some(emitter) = emitter {
        crate::commands::conversations::emit_conversation_upsert(emitter, db, row).await;
    }
}

async fn follow_selector_model(db: &DatabaseConnection, row: i32, model: &str) {
    let stored = match conversation_service::get_by_id(db, row).await {
        Ok(r) => r.model,
        Err(e) => {
            tracing::warn!("[selection] could not read conversation {row}'s model: {e}");
            return;
        }
    };
    let Some(next) = crate::session_model::model_from_selector(stored.as_deref(), Some(model))
    else {
        return;
    };
    match conversation_service::update_model(db, row, &next).await {
        Ok(true) => {
            crate::session_model::note_selector_change(row, chrono::Utc::now());
            tracing::debug!(row, model = %next, "[selection] the conversation's model follows its selector");
        }
        Ok(false) => {}
        Err(e) => {
            tracing::warn!("[selection] could not record conversation {row}'s model: {e}");
        }
    }
}

/// Whether the composer's pending pick has been reached by the agent and can
/// be cleared: only outside an establishment, so a fork's handshake default
/// that happens to equal the pick never clears it.
fn composer_pick_reached(s: &SessionState) -> bool {
    s.selectors_ready
        && !s.selectors_settling
        && s.composer_mode_id.is_some()
        && s.composer_mode_id == applied_mode(s)
}

impl SelectionPersister {
    pub fn install_db(&self, db: DatabaseConnection) {
        let _ = self.db.set(db);
    }

    /// The database [`Self::install_db`] installed, if bootstrap has run.
    pub(crate) fn db(&self) -> Option<&DatabaseConnection> {
        self.db.get()
    }

    /// Hold the persister mutex, e.g. while reading a row's selection at
    /// connect, so a reconnect never reads mid-write.
    pub(crate) async fn lock(&self) -> MutexGuard<'_, SelectionOwners> {
        self.owners.lock().await
    }

    /// Whether `conn_id` currently holds the write authority for `row_id`.
    pub async fn owns(&self, row_id: i32, conn_id: &str) -> bool {
        self.owners
            .lock()
            .await
            .get(&row_id)
            .is_some_and(|owner| owner == conn_id)
    }

    /// Bind a connection to an existing conversation's row before its first
    /// prompt links it (`acp_connect`, chat-channel resume, task rerun): take
    /// the row's write authority (latest binder wins; idempotent for the
    /// current owner), restore the stored composer intent when this
    /// connection has none yet, then persist once as a catch-up — the
    /// connection's `SelectorsReady` may already have been processed, or a
    /// reused connection may emit no further selector event.
    ///
    /// Refused (`ConnectionNotFound`) once the connection's loop has ended.
    pub async fn bind(
        &self,
        conn_id: &str,
        state: &Arc<RwLock<SessionState>>,
        emitter: &EventEmitter,
        row_id: i32,
        stored_composer_mode_id: Option<String>,
    ) -> Result<(), AcpError> {
        {
            let mut owners = self.owners.lock().await;
            {
                let mut s = state.write().await;
                if s.selection_finalized {
                    return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
                }
                if s.conversation_id.is_none() {
                    s.selection_conversation_id = Some(row_id);
                }
            }
            owners.insert(row_id, conn_id.to_string());
        }
        if let Some(mode) = stored_composer_mode_id {
            // One-time initialization: never overwrites a pick made on this
            // connection (any surface), nor a pending one.
            emit_with_state_gated(
                state,
                emitter,
                AcpEvent::ComposerModeChanged {
                    mode_id: Some(mode),
                    explicit: false,
                },
                |s| {
                    !s.selection_finalized
                        && !s.composer_mode_touched
                        && s.composer_mode_id.is_none()
                },
            )
            .await;
        }
        self.persist(conn_id, state, Some(emitter)).await;
        Ok(())
    }

    /// `ConversationLinked`: the connection now runs `row_id` (a draft's
    /// first prompt created it, or a resumed conversation's first prompt
    /// linked it). Takes the row's write authority unless the connection's
    /// loop has already ended. Called at the link itself, before the event
    /// is emitted.
    pub async fn take_authority_on_link(
        &self,
        conn_id: &str,
        state: &Arc<RwLock<SessionState>>,
        row_id: i32,
    ) {
        let mut owners = self.owners.lock().await;
        let (finalized, snapshot) = {
            let s = state.read().await;
            let settled = s.selectors_ready && !s.selectors_settling;
            (
                s.selection_finalized,
                settled.then(|| selection_snapshot(&s)),
            )
        };
        if !finalized {
            owners.insert(row_id, conn_id.to_string());
            return;
        }
        // The loop already ended (its final flush ran before this link, so it
        // had no row to write): record the selection the connection ended
        // with — but only into a row that has none yet and no live writer,
        // so it can never overwrite anyone's newer selection.
        if owners.contains_key(&row_id) {
            return;
        }
        if let (Some(db), Some(snapshot)) = (self.db.get(), snapshot) {
            if let Err(e) =
                conversation_service::set_selector_state_if_absent(db, row_id, &snapshot).await
            {
                tracing::warn!("[selection] late link of conversation {row_id} failed: {e}");
            }
        }
    }

    /// Persist the connection's current selection to its row, if it has one,
    /// its selectors are settled, and it holds the row's write authority.
    /// With an emitter, first clears a composer pick the agent has reached
    /// (gated under the state lock, so a newer pick landing in between vetoes
    /// the clear instead of being erased).
    pub async fn persist(
        &self,
        conn_id: &str,
        state: &Arc<RwLock<SessionState>>,
        emitter: Option<&EventEmitter>,
    ) {
        let Some(db) = self.db.get() else {
            return;
        };
        let owners = self.owners.lock().await;
        let (row, should_clear) = {
            let s = state.read().await;
            let row = s.conversation_id.or(s.selection_conversation_id);
            if !s.selectors_ready || s.selectors_settling {
                return;
            }
            (row, composer_pick_reached(&s))
        };
        let Some(row) = row else {
            return;
        };
        if owners.get(&row).map(String::as_str) != Some(conn_id) {
            return;
        }
        if should_clear {
            if let Some(emitter) = emitter {
                emit_with_state_gated(
                    state,
                    emitter,
                    AcpEvent::ComposerModeChanged {
                        mode_id: None,
                        explicit: false,
                    },
                    composer_pick_reached,
                )
                .await;
            }
        }
        // Fresh read AFTER the reconciliation.
        let (snapshot, selector_model) = {
            let s = state.read().await;
            if !s.selectors_ready || s.selectors_settling {
                return;
            }
            if s.conversation_id.or(s.selection_conversation_id) != Some(row) {
                return;
            }
            (selection_snapshot(&s), model_selector(&s))
        };
        let previous = conversation_service::get_selector_state(db, row)
            .await
            .ok()
            .flatten();
        let written = match conversation_service::set_selector_state(db, row, &snapshot).await {
            Ok(written) => written,
            Err(e) => {
                tracing::warn!("[selection] persist conversation {row} failed: {e}");
                false
            }
        };
        drop(owners);
        if written {
            tracing::debug!(
                conn_id,
                row,
                mode = ?snapshot.mode_id,
                values = ?snapshot.config_values,
                "[selection] recorded the conversation's selection"
            );
            after_selection_write(
                db,
                row,
                &snapshot,
                previous.as_ref(),
                selector_model,
                emitter,
            )
            .await;
        }
    }

    /// The driver's final flush, run once the connection's loop has ended
    /// (queued commands drained): close the admission barrier, flush with the
    /// state it now holds, and release the row's authority — only if this
    /// connection still owns it.
    pub async fn finalize(&self, conn_id: &str, state: &Arc<RwLock<SessionState>>) {
        state.write().await.selection_finalized = true;
        let mut owners = self.owners.lock().await;
        let (row, snapshot) = {
            let s = state.read().await;
            let row = s.conversation_id.or(s.selection_conversation_id);
            let settled = s.selectors_ready && !s.selectors_settling;
            (row, settled.then(|| selection_snapshot(&s)))
        };
        let Some(row) = row else {
            return;
        };
        if owners.get(&row).map(String::as_str) != Some(conn_id) {
            return;
        }
        if let (Some(db), Some(snapshot)) = (self.db.get(), snapshot) {
            if let Err(e) = conversation_service::set_selector_state(db, row, &snapshot).await {
                tracing::warn!("[selection] final flush of conversation {row} failed: {e}");
            }
        }
        owners.remove(&row);
    }
}

/// Record the composer's pending mode pick on a connection (never sent to
/// the agent). `initial` = a draft's one-time hand-over of its pick at its
/// first send: applied only while no surface has picked on this connection
/// and nothing is pending. Returns whether it applied.
pub async fn set_composer_mode(
    conn_id: &str,
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
    mode_id: Option<String>,
    initial: bool,
) -> Result<bool, AcpError> {
    if state.read().await.selection_finalized {
        return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
    }
    let mut finalized = false;
    let applied = emit_with_state_gated(
        state,
        emitter,
        AcpEvent::ComposerModeChanged {
            mode_id,
            explicit: !initial,
        },
        |s| {
            if s.selection_finalized {
                finalized = true;
                return false;
            }
            !initial || (!s.composer_mode_touched && s.composer_mode_id.is_none())
        },
    )
    .await;
    if finalized {
        return Err(AcpError::ConnectionNotFound(conn_id.to_string()));
    }
    Ok(applied)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::types::{SessionModeInfo, SessionModeStateInfo};
    use crate::db::test_helpers::{fresh_in_memory_db, seed_folder};
    use crate::models::AgentType;

    fn ready_state(conn: &str, mode: &str) -> Arc<RwLock<SessionState>> {
        let mut s = SessionState::new(conn.into(), AgentType::Codex, None, "w".into(), None);
        s.apply_event(&AcpEvent::SessionStarted {
            session_id: "S".into(),
        });
        s.apply_event(&AcpEvent::SessionModes {
            modes: SessionModeStateInfo {
                current_mode_id: mode.into(),
                available_modes: vec![
                    SessionModeInfo {
                        id: "a".into(),
                        name: "A".into(),
                        description: None,
                    },
                    SessionModeInfo {
                        id: "b".into(),
                        name: "B".into(),
                        description: None,
                    },
                ],
            },
        });
        s.apply_event(&AcpEvent::SelectorsReady);
        Arc::new(RwLock::new(s))
    }

    async fn row(db: &crate::db::AppDatabase) -> i32 {
        let folder = seed_folder(db, "/tmp/codeg-selection").await;
        conversation_service::create(&db.conn, folder, AgentType::Codex, None, None)
            .await
            .expect("row")
            .id
    }

    fn emitter() -> EventEmitter {
        EventEmitter::Noop
    }

    #[tokio::test]
    async fn bind_persists_and_only_the_owner_writes() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());

        let a = ready_state("A", "a");
        p.bind("A", &a, &emitter(), id, None).await.unwrap();
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("a"));

        // A newer connection binds; the retiring one can no longer write.
        let b = ready_state("B", "b");
        p.bind("B", &b, &emitter(), id, None).await.unwrap();
        a.write().await.apply_event(&AcpEvent::ModeChanged {
            mode_id: "a".into(),
        });
        p.persist("A", &a, None).await;
        p.finalize("A", &a).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("b"));
        assert!(p.owns(id, "B").await);
    }

    #[tokio::test]
    async fn nothing_is_written_while_selectors_settle() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let a = ready_state("A", "a");
        p.bind("A", &a, &emitter(), id, None).await.unwrap();
        // A new establishment starts (resume / fork): its defaults are
        // transitional.
        a.write().await.apply_event(&AcpEvent::SessionStarted {
            session_id: "S2".into(),
        });
        a.write().await.apply_event(&AcpEvent::ModeChanged {
            mode_id: "b".into(),
        });
        p.persist("A", &a, None).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("a"));
        a.write().await.apply_event(&AcpEvent::SelectorsReady);
        p.persist("A", &a, None).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("b"));
    }

    #[tokio::test]
    async fn composer_pick_is_stored_apart_and_cleared_once_reached() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let a = ready_state("A", "a");
        let em = emitter();
        p.bind("A", &a, &em, id, None).await.unwrap();
        assert!(set_composer_mode("A", &a, &em, Some("b".into()), false)
            .await
            .unwrap());
        p.persist("A", &a, Some(&em)).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("a"));
        assert_eq!(stored.composer_mode_id.as_deref(), Some("b"));

        // The tab's send applied it.
        a.write().await.apply_event(&AcpEvent::ModeChanged {
            mode_id: "b".into(),
        });
        p.persist("A", &a, Some(&em)).await;
        assert_eq!(a.read().await.composer_mode_id, None);
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.mode_id.as_deref(), Some("b"));
        assert_eq!(stored.composer_mode_id, None);
    }

    #[tokio::test]
    async fn an_initial_hand_over_never_overwrites_an_explicit_pick() {
        let a = ready_state("A", "a");
        let em = emitter();
        assert!(set_composer_mode("A", &a, &em, Some("b".into()), false)
            .await
            .unwrap());
        // Cleared since — still touched.
        a.write().await.apply_event(&AcpEvent::ComposerModeChanged {
            mode_id: None,
            explicit: false,
        });
        assert!(!set_composer_mode("A", &a, &em, Some("a".into()), true)
            .await
            .unwrap());
        assert_eq!(a.read().await.composer_mode_id, None);
    }

    #[tokio::test]
    async fn after_finalization_picks_are_refused_and_the_flush_has_the_last_one() {
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let a = ready_state("A", "a");
        let em = emitter();
        p.bind("A", &a, &em, id, None).await.unwrap();
        set_composer_mode("A", &a, &em, Some("b".into()), false)
            .await
            .unwrap();
        p.finalize("A", &a).await;
        let stored = conversation_service::get_selector_state(&db.conn, id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.composer_mode_id.as_deref(), Some("b"));
        assert!(set_composer_mode("A", &a, &em, Some("a".into()), false)
            .await
            .is_err());
        assert!(p.bind("A", &a, &em, id, None).await.is_err());
        assert!(!p.owns(id, "A").await);
    }

    /// A model the attach could not put back (see `acp::config_restore`) stays
    /// the conversation's choice while the session runs another, until it is
    /// kept or the user picks one; a pick the user makes is stored as ever.
    #[tokio::test]
    async fn a_pending_config_restore_keeps_the_stored_choice() {
        use crate::acp::types::{
            ConfigRestoreInfo, SessionConfigKindInfo, SessionConfigOptionInfo,
            SessionConfigSelectInfo, SessionConfigSelectOptionInfo,
        };
        let model = |current: &str| SessionConfigOptionInfo {
            id: "model".into(),
            name: "Model".into(),
            description: None,
            category: Some("model".into()),
            kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                current_value: current.into(),
                options: ["sonnet", "opus", "claude-fable-5-2"]
                    .into_iter()
                    .map(|value| SessionConfigSelectOptionInfo {
                        value: value.into(),
                        name: value.into(),
                        description: None,
                        reasoning_efforts: None,
                    })
                    .collect(),
                groups: Vec::new(),
            }),
            recommended_value: None,
        };
        let stored_model = |db: &crate::db::AppDatabase, id: i32| {
            let conn = db.conn.clone();
            async move {
                conversation_service::get_selector_state(&conn, id)
                    .await
                    .unwrap()
                    .unwrap()
                    .config_values
                    .get("model")
                    .cloned()
            }
        };
        let db = fresh_in_memory_db().await;
        let id = row(&db).await;
        let p = SelectionPersister::default();
        p.install_db(db.conn.clone());
        let a = ready_state("A", "a");
        a.write().await.apply_event(&AcpEvent::SessionConfigOptions {
            config_options: vec![model("claude-fable-5-2")],
        });
        p.bind("A", &a, &emitter(), id, None).await.unwrap();
        assert_eq!(stored_model(&db, id).await.as_deref(), Some("claude-fable-5-2"));

        // The agent runs Sonnet; putting Fable back failed for a while.
        a.write().await.apply_event(&AcpEvent::ConfigRestoreChanged {
            restores: vec![ConfigRestoreInfo {
                config_id: "model".into(),
                option_name: "Model".into(),
                wanted_value: "claude-fable-5-2".into(),
                wanted: "Fable 5.2".into(),
                actual_value: "sonnet".into(),
                actual: "Sonnet 5.5".into(),
                retrying: true,
                error: None,
                since_turn: 0,
            }],
        });
        a.write().await.apply_event(&AcpEvent::SessionConfigOptions {
            config_options: vec![model("sonnet")],
        });
        p.persist("A", &a, None).await;
        assert_eq!(
            stored_model(&db, id).await.as_deref(),
            Some("claude-fable-5-2"),
            "the agent's fallback is not the conversation's choice"
        );

        // Keep: the session's model becomes the choice.
        a.write().await.apply_event(&AcpEvent::ConfigRestoreChanged {
            restores: Vec::new(),
        });
        p.persist("A", &a, None).await;
        assert_eq!(stored_model(&db, id).await.as_deref(), Some("sonnet"));

        // A pick the user makes is stored as ever.
        a.write().await.apply_event(&AcpEvent::SessionConfigOptions {
            config_options: vec![model("opus")],
        });
        p.persist("A", &a, None).await;
        assert_eq!(stored_model(&db, id).await.as_deref(), Some("opus"));
    }

    /// Google Antigravity's Bypass permissions is recorded as the
    /// conversation's own choice, and a bypass only the settings launched is
    /// recorded as the agent's own mode (see `acp::antigravity_bypass`).
    #[test]
    fn an_antigravity_record_keeps_only_its_own_bypass_choice() {
        use crate::acp::antigravity_bypass::{SessionBypass, BYPASS, MODE_OPTION_ID, PICK_KEY};
        use crate::acp::types::{
            SessionConfigKindInfo, SessionConfigOptionInfo, SessionConfigSelectInfo,
            SessionConfigSelectOptionInfo,
        };
        let row = |value: &str| SessionConfigSelectOptionInfo {
            value: value.into(),
            name: value.into(),
            description: None,
            reasoning_efforts: None,
        };
        let mut s = SessionState::new("A".into(), AgentType::Antigravity, None, "w".into(), None);
        s.apply_event(&AcpEvent::SessionModes {
            modes: SessionModeStateInfo {
                current_mode_id: "default".into(),
                available_modes: vec![SessionModeInfo {
                    id: "default".into(),
                    name: "Default".into(),
                    description: None,
                }],
            },
        });
        s.apply_event(&AcpEvent::SessionConfigOptions {
            config_options: vec![SessionConfigOptionInfo {
                id: MODE_OPTION_ID.into(),
                name: "Mode".into(),
                description: None,
                category: Some("mode".into()),
                kind: SessionConfigKindInfo::Select(SessionConfigSelectInfo {
                    current_value: BYPASS.into(),
                    options: vec![row("default"), row(BYPASS)],
                    groups: Vec::new(),
                }),
                recommended_value: None,
            }],
        });
        s.antigravity_bypass = SessionBypass {
            launched: true,
            pick: Some(true),
            ..SessionBypass::default()
        };
        let snap = selection_snapshot(&s);
        assert_eq!(snap.config_values.get(MODE_OPTION_ID).map(String::as_str), Some(BYPASS));
        assert_eq!(snap.config_values.get(PICK_KEY).map(String::as_str), Some("on"));
        assert_eq!(snap.mode_id.as_deref(), Some("default"), "the agent's own mode");

        s.antigravity_bypass.pick = None;
        let snap = selection_snapshot(&s);
        assert_eq!(snap.config_values.get(MODE_OPTION_ID).map(String::as_str), Some("default"));
        assert!(!snap.config_values.contains_key(PICK_KEY));

        // Another agent's `mode` is its own business.
        s.agent_type = AgentType::ClaudeCode;
        let snap = selection_snapshot(&s);
        assert_eq!(snap.config_values.get(MODE_OPTION_ID).map(String::as_str), Some(BYPASS));
    }
}
