//! Reopening the workspace windows that were open when codeg last quit.
//!
//! A workspace window is the local `main` window or a remote workspace window
//! (`remote-workspace-{id}`, at most one per saved remote connection). The
//! window-state plugin puts each of them back where it was, but only once
//! something builds it again — and at launch the only thing that did was the
//! setup hook building `main`. Every launch therefore came back to the local
//! workspace alone, however many remote workspaces had been open.
//!
//! So this module keeps the list of open workspace windows, least recently
//! focused first, writes it to `app_metadata` whenever a window joins or leaves
//! it and once more at quit, and replays it at the next launch:
//!
//!   * `main` is always built — the tray, the dock, deep links and the close
//!     prompt all hang off it — but it starts hidden when it had been closed
//!     (hidden to the tray) at quit and something else is coming back instead.
//!   * Remote windows reopen even while their server is offline. Their
//!     transport reconnects in the background; network availability must not
//!     erase the window session. The remembered front window is raised last.
//!   * A remote workspace that cannot be reopened brings `main` up with a toast
//!     saying why ([`take_workspace_restore_failures`]), rather than leaving a
//!     window silently missing — or no window at all.
//!
//! "Open" means "not closed by the user": a minimized window is open, and so
//! is every window of an app hidden with ⌘H, while `main` hidden to the tray is
//! closed. `is_visible()` cannot tell those apart (it is false for all three),
//! which is why the list is kept from the hide / show / focus / destroy events
//! as they happen instead of being read back from the windows at quit.
//!
//! Two launch rules sit on top of that list. Someone who always works on
//! another machine can have a launch open a remote workspace (Settings ›
//! System, "When codeg starts, open"): it comes back with everything else, in
//! front when it had not been open at the quit; and `main` is built hidden
//! unless it had been open ([`Restore::lead_with_remote`]). And a windowless
//! launch (`crate::windowless`) builds no window at all and reopens nothing;
//! the Dock or the menu bar icon builds `main` when asked ([`plan_startup`],
//! [`activate_workspace`]).
//!
//! The list also keeps where each window sat — its frame, the display it was
//! on, maximized, fullscreen — and every window is built there again, brought
//! onto a display that is attached now when its own is gone
//! (`workspace_window_bounds`). The window-state plugin, which kept that
//! before, leaves workspace windows alone; what it stored is read once, for
//! windows the list has no frame for yet. Moves, resizes and focus changes
//! are written once they settle ([`SETTLE`]), so a crash or a force quit
//! brings back the windows as they last stood, not as the last clean quit
//! left them.
//!
//! And it keeps what the user called each window, and its color (Window ›
//! Name Window…, [`WindowAppearance`]): the page reads them back when its
//! window is built again, so a named window comes back named.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use sea_orm::DatabaseConnection;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_window_state::StateFlags;

use crate::app_error::AppCommandError;
use crate::commands::windows;
pub use crate::commands::workspace_window_appearance::WindowAppearance;
use crate::commands::workspace_window_bounds::{
    self as bounds, Display, LegacyWindowState, Observed, Rect, WindowBounds,
};
use crate::db::service::{app_metadata_service, remote_workspace_connection_service};
use crate::db::AppDatabase;
use crate::models::RemoteWorkspaceConnectionInfo;

/// Where the list is kept in `app_metadata`.
const SESSION_KEY: &str = "workspace_windows_session";

/// Format of the stored list.
///
/// * 1 — `{"version":1,"windows":[{"kind":"local"},{"kind":"remote","connection_id":1}]}`:
///   the open windows, least recently focused first.
/// * 2 — the same list (each entry also carries its `label`, which readers
///   ignore), and `bounds`: where each window sits, by label
///   ([`WindowBounds`]). Kept for every listed window, and for the primary
///   windows (`main`, `remote-workspace-{id}`) while they are closed, so one
///   reopened later comes back where it was. A version 1 list reads as a
///   version 2 list without bounds; a build that only knows version 1 reads
///   the windows of a version 2 list and ignores the rest.
/// * 3 — the same, and `appearance`: what the user called each window and its
///   color, by label ([`WindowAppearance`]), left out while no window has
///   either. Kept like the bounds: for every listed window, and for the
///   primary windows while they are closed. A version 1 or 2 list reads as one
///   without names; a build that knows version 2 ignores them.
const SESSION_VERSION: u32 = 3;

/// How long moves, resizes and focus changes settle before the list is
/// written: dragging a window moves it many times a second.
const SETTLE: Duration = Duration::from_millis(1000);

pub use crate::commands::workspace_window_kind::{
    WorkspaceWindow, LOCAL_EXTRA_LABEL_PREFIX, LOCAL_WORKSPACE_LABEL,
    REMOTE_WORKSPACE_LABEL_PREFIX, WINDOW_ID_PARAM,
};

/// Sent to `main` once a remote workspace that could not be reopened has been
/// parked for it. Carries nothing: the failures are taken with
/// [`take_workspace_restore_failures`], so one sent before the webview was
/// listening loses nothing. Mirrored by `WORKSPACE_RESTORE_FAILED_EVENT` in
/// `src/lib/workspace-restore.ts`.
pub const RESTORE_FAILED_EVENT: &str = "workspace://restore-failed";

/// A remote workspace that was open at the last quit and did not come back.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRestoreFailure {
    pub connection_id: i32,
    pub name: String,
    pub error: AppCommandError,
}

/// One entry of the stored list: the window, and its label for whoever reads
/// the row (decoding goes by `kind` and the ids alone).
#[derive(Serialize)]
struct StoredWindow {
    #[serde(flatten)]
    window: WorkspaceWindow,
    label: String,
}

#[derive(Serialize)]
struct StoredSession {
    version: u32,
    windows: Vec<StoredWindow>,
    bounds: std::collections::BTreeMap<String, WindowBounds>,
    #[serde(skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    appearance: std::collections::BTreeMap<String, WindowAppearance>,
}

/// What the stored list holds.
#[derive(Debug, Clone, Default, PartialEq)]
struct Remembered {
    /// The open windows, least recently focused first: the last one had
    /// focus.
    windows: Vec<WorkspaceWindow>,
    /// Where they sat, and where the closed primary windows did.
    bounds: HashMap<WorkspaceWindow, WindowBounds>,
    /// What they are called and their colors, and those of the closed
    /// primary windows. Never an empty entry.
    appearance: HashMap<WorkspaceWindow, WindowAppearance>,
}

fn encode_session(
    windows: &[WorkspaceWindow],
    bounds: &HashMap<WorkspaceWindow, WindowBounds>,
    appearance: &HashMap<WorkspaceWindow, WindowAppearance>,
) -> Option<String> {
    serde_json::to_string(&StoredSession {
        version: SESSION_VERSION,
        windows: windows
            .iter()
            .map(|window| StoredWindow {
                window: *window,
                label: window.label(),
            })
            .collect(),
        bounds: bounds
            .iter()
            .filter(|(_, bounds)| bounds.is_usable())
            .map(|(window, bounds)| (window.label(), bounds.clone()))
            .collect(),
        appearance: appearance
            .iter()
            .filter(|(_, appearance)| !appearance.is_empty())
            .map(|(window, appearance)| (window.label(), appearance.clone()))
            .collect(),
    })
    .ok()
}

/// The stored list, least recently focused first, the bounds and the names.
/// Entries this build does not recognise are skipped one by one rather than
/// costing the whole list, and a window listed twice keeps its later place.
/// Reads every version: one without bounds (version 1) has none, one without
/// names (versions 1 and 2) has none either.
fn decode_session(raw: &str) -> Remembered {
    #[derive(Deserialize)]
    struct Stored {
        #[serde(default)]
        windows: Vec<serde_json::Value>,
        #[serde(default)]
        bounds: HashMap<String, serde_json::Value>,
        #[serde(default)]
        appearance: HashMap<String, serde_json::Value>,
    }

    let stored: Stored = match serde_json::from_str(raw) {
        Ok(stored) => stored,
        Err(err) => {
            tracing::warn!("[workspace-windows] ignoring unreadable window list: {err}");
            return Remembered::default();
        }
    };
    let mut windows: Vec<WorkspaceWindow> = Vec::new();
    for value in stored.windows {
        if let Ok(window) = serde_json::from_value::<WorkspaceWindow>(value) {
            windows.retain(|w| *w != window);
            windows.push(window);
        }
    }
    let bounds = stored
        .bounds
        .into_iter()
        .filter_map(|(label, value)| {
            let window = WorkspaceWindow::from_label(&label)?;
            let bounds = serde_json::from_value::<WindowBounds>(value).ok()?;
            bounds.is_usable().then_some((window, bounds))
        })
        .collect();
    let appearance = stored
        .appearance
        .into_iter()
        .filter_map(|(label, value)| {
            let window = WorkspaceWindow::from_label(&label)?;
            let appearance = serde_json::from_value::<WindowAppearance>(value)
                .ok()?
                .cleaned();
            (!appearance.is_empty()).then_some((window, appearance))
        })
        .collect();
    Remembered {
        windows,
        bounds,
        appearance,
    }
}

/// The bounds a launch starts from: the stored ones, completed from what the
/// window-state plugin kept (`legacy`, by label) for the windows that have
/// none yet — every window, the first time this build runs. Only windows that
/// can come back take any: the remembered ones, and the primary windows
/// (reopened later, they come back where they were). A remote window of a
/// connection deleted since is dropped.
fn merge_bounds(
    remembered: &Remembered,
    legacy: &HashMap<String, LegacyWindowState>,
    displays: &[Display],
    connection_exists: impl Fn(i32) -> bool,
) -> HashMap<WorkspaceWindow, WindowBounds> {
    let mut merged = remembered.bounds.clone();
    for (label, state) in legacy {
        let Some(window) = WorkspaceWindow::from_label(label) else {
            continue;
        };
        if merged.contains_key(&window)
            || (window.window_id().is_some() && !remembered.windows.contains(&window))
        {
            continue;
        }
        if let Some(bounds) = bounds::from_legacy(state, displays) {
            merged.insert(window, bounds);
        }
    }
    merged.retain(|window, _| window.connection_id().is_none_or(&connection_exists));
    merged
}

/// The names a launch starts from: the stored ones of the windows that can
/// come back — the remembered ones, and the primary windows (reopened later,
/// they come back named). A window of a connection deleted since is dropped.
fn merge_appearance(
    remembered: &Remembered,
    connection_exists: impl Fn(i32) -> bool,
) -> HashMap<WorkspaceWindow, WindowAppearance> {
    remembered
        .appearance
        .iter()
        .filter(|(window, _)| window.window_id().is_none() || remembered.windows.contains(window))
        .filter(|(window, _)| window.connection_id().is_none_or(&connection_exists))
        .map(|(window, appearance)| (*window, appearance.clone()))
        .collect()
}

/// What a launch reopens.
#[derive(Debug, Clone, PartialEq, Eq)]
struct RestorePlan {
    /// Whether `main` is shown. It is built either way.
    show_local: bool,
    /// Whether `main` was open at the last quit.
    local_remembered: bool,
    /// Remote connections to reopen, least recently focused first.
    remotes: Vec<i32>,
    /// Extra windows to reopen (local ones, and those of remote connections
    /// that still exist), least recently focused first.
    extras: Vec<WorkspaceWindow>,
    /// The window to leave in front once everything is back.
    front: WorkspaceWindow,
}

/// `remembered` is the stored list; `connection_exists` weeds out the remote
/// connections deleted since. `local_requested` is a launch that asked for the
/// local workspace itself (a `codeg://` link on the command line), and
/// `local_can_hide` whether `main` can be hidden at all this launch — where it
/// cannot, a hidden `main` would have nothing to bring it back.
fn plan_restore(
    remembered: &[WorkspaceWindow],
    connection_exists: impl Fn(i32) -> bool,
    local_requested: bool,
    local_can_hide: bool,
) -> RestorePlan {
    let restorable: Vec<WorkspaceWindow> = remembered
        .iter()
        .copied()
        .filter(|window| match window.connection_id() {
            None => true,
            Some(connection_id) => connection_exists(connection_id),
        })
        .collect();
    let remotes: Vec<i32> = restorable
        .iter()
        .filter_map(|window| match window {
            WorkspaceWindow::Remote { connection_id } => Some(*connection_id),
            _ => None,
        })
        .collect();
    let extras: Vec<WorkspaceWindow> = restorable
        .iter()
        .copied()
        .filter(|window| window.window_id().is_some())
        .collect();
    let local_remembered = restorable.contains(&WorkspaceWindow::Local);
    let show_local = local_requested
        || !local_can_hide
        || (remotes.is_empty() && extras.is_empty())
        || local_remembered;
    let front = if local_requested {
        WorkspaceWindow::Local
    } else {
        restorable.last().copied().unwrap_or(WorkspaceWindow::Local)
    };
    RestorePlan {
        show_local,
        local_remembered,
        remotes,
        extras,
        front,
    }
}

/// How a recorded event changed the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Change {
    None,
    /// Same windows, another one in front. Kept in memory until the next
    /// write: focus moves far more often than windows open and close.
    Order,
    /// A window joined or left the list, which is written right away.
    Membership,
    /// A window was named or colored, which is written right away too.
    Appearance,
}

#[derive(Debug, Default)]
struct SessionState {
    /// Open workspace windows, least recently focused first.
    open: Vec<WorkspaceWindow>,
    /// Remembered windows this launch is still reopening. Listed ahead of the
    /// open ones, so a quit that lands before they settle keeps them.
    pending: Vec<WorkspaceWindow>,
    /// The launch is still reopening windows. The list is only kept in memory
    /// meanwhile, so a crash halfway through cannot replace the remembered
    /// list with the part of it that had come back.
    restoring: bool,
    /// The remembered front window, or a window explicitly raised by the user
    /// while restoration was running. Building a background window cannot
    /// override an explicit request to open the local workspace.
    restore_front: Option<WorkspaceWindow>,
    /// Quitting has begun: the windows going away now are not being closed by
    /// the user, and the list written at quit is final.
    frozen: bool,
    /// What the stored list holds, as far as this process knows.
    last_written: Option<String>,
    /// Reopening failures waiting for `main` to take them.
    failures: Vec<WorkspaceRestoreFailure>,
    /// Where each window sits ([`Remembered::bounds`]): read at launch, kept
    /// up to date from the windows ([`capture_bounds`]), and what a window is
    /// built with ([`remembered_bounds`]).
    bounds: HashMap<WorkspaceWindow, WindowBounds>,
    /// What each window is called and its color ([`Remembered::appearance`]):
    /// read at launch, set by the window's page
    /// ([`set_workspace_window_appearance`]), read back by it when it is
    /// built again.
    appearance: HashMap<WorkspaceWindow, WindowAppearance>,
}

impl SessionState {
    /// `window` is open and the most recently focused.
    fn mark_open(&mut self, window: WorkspaceWindow) -> Change {
        self.pending.retain(|w| *w != window);
        match self.open.iter().position(|w| *w == window) {
            Some(index) if index + 1 == self.open.len() => Change::None,
            Some(index) => {
                self.open.remove(index);
                self.open.push(window);
                Change::Order
            }
            None => {
                self.open.push(window);
                Change::Membership
            }
        }
    }

    fn mark_closed(&mut self, window: WorkspaceWindow) -> Change {
        let before = self.open.len() + self.pending.len();
        self.open.retain(|w| *w != window);
        self.pending.retain(|w| *w != window);
        // An extra window never comes back once closed (its id is not reused);
        // a primary one keeps its place and its name for when it is opened
        // again.
        if window.window_id().is_some() {
            self.bounds.remove(&window);
            self.appearance.remove(&window);
        }
        if self.restore_front == Some(window) {
            self.restore_front = self.open.last().or_else(|| self.pending.last()).copied();
        }
        if self.open.len() + self.pending.len() == before {
            Change::None
        } else {
            Change::Membership
        }
    }

    fn mark_shown(&mut self, window: WorkspaceWindow) -> Change {
        if self.restoring {
            self.restore_front = Some(window);
        }
        self.mark_open(window)
    }

    /// Dock / second-launch activation selects an existing workspace, never
    /// an auxiliary window or a local window closed to the tray. During startup
    /// it can wait for the remembered front window instead of opening `main`.
    fn activation_target(
        &self,
        exists: impl Fn(WorkspaceWindow) -> bool,
    ) -> Option<WorkspaceWindow> {
        if self.restoring {
            if let Some(front) = self.restore_front {
                if exists(front) {
                    return Some(front);
                }
                if self.pending.contains(&front) {
                    return None;
                }
            }
        }
        self.open
            .iter()
            .rev()
            .copied()
            .find(|window| exists(*window))
            .or_else(|| exists(WorkspaceWindow::Local).then_some(WorkspaceWindow::Local))
    }

    fn complete_restore(&mut self) {
        self.restoring = false;
        self.restore_front = None;
    }

    fn should_reopen(&self, window: WorkspaceWindow) -> bool {
        !self.frozen && (self.pending.contains(&window) || self.open.contains(&window))
    }

    /// The list to store, least recently focused first.
    fn snapshot(&self) -> Vec<WorkspaceWindow> {
        self.pending.iter().chain(&self.open).copied().collect()
    }

    /// The row to store: the list, the bounds and the names.
    fn encode(&self) -> Option<String> {
        encode_session(&self.snapshot(), &self.bounds, &self.appearance)
    }

    /// Name and color `window` (`appearance`, as normalized); an empty one
    /// clears them. An extra window that left the list meanwhile is not
    /// brought back into the names.
    fn set_appearance(&mut self, window: WorkspaceWindow, appearance: WindowAppearance) -> Change {
        if window.window_id().is_some() && !self.snapshot().contains(&window) {
            return Change::None;
        }
        let previous = if appearance.is_empty() {
            self.appearance.remove(&window)
        } else {
            self.appearance.insert(window, appearance.clone())
        };
        if previous.unwrap_or_default() == appearance {
            Change::None
        } else {
            Change::Appearance
        }
    }

    /// What `window` is called, and its color; empty when it was never named.
    fn appearance_of(&self, window: WorkspaceWindow) -> WindowAppearance {
        self.appearance.get(&window).cloned().unwrap_or_default()
    }

    /// Fold what `window` looks like now into its bounds. A window that left
    /// the list meanwhile is not brought back into them.
    fn note_bounds(&mut self, window: WorkspaceWindow, observed: Observed, displays: &[Display]) {
        if window.window_id().is_some() && !self.snapshot().contains(&window) {
            return;
        }
        if let Some(next) = bounds::observe(self.bounds.get(&window), observed, displays) {
            self.bounds.insert(window, next);
        }
    }
}

/// When the settled write is due, and whether a timer is waiting for it.
#[derive(Debug, Default)]
struct SettleTimer {
    due: Option<Instant>,
    running: bool,
}

/// The open workspace windows of this run. Managed state of the desktop app.
pub struct WorkspaceWindowSession {
    state: Mutex<SessionState>,
    /// Held across a whole write, so that an older list can never land after
    /// a newer one.
    write: tokio::sync::Mutex<()>,
    /// Moves, resizes and focus changes are written once they settle.
    settle: Mutex<SettleTimer>,
}

impl Default for WorkspaceWindowSession {
    fn default() -> Self {
        Self::new()
    }
}

impl WorkspaceWindowSession {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(SessionState::default()),
            write: tokio::sync::Mutex::new(()),
            settle: Mutex::new(SettleTimer::default()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, SessionState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Apply one event. `true` when the stored list should be rewritten now.
    #[cfg(test)]
    fn apply(&self, event: impl FnOnce(&mut SessionState) -> Change) -> bool {
        self.apply_change(event) == Change::Membership
    }

    /// Apply one event, and say what it changed — `Change::None` once
    /// quitting. A membership or appearance change during a restore reads as
    /// an order change: the list is not written until the restore is over.
    fn apply_change(&self, event: impl FnOnce(&mut SessionState) -> Change) -> Change {
        let mut state = self.lock();
        if state.frozen {
            return Change::None;
        }
        match event(&mut state) {
            Change::Membership | Change::Appearance if state.restoring => Change::Order,
            change => change,
        }
    }

    /// Stop recording, for the quit. `false` if a quit already did.
    fn freeze(&self) -> bool {
        let mut state = self.lock();
        !std::mem::replace(&mut state.frozen, true)
    }

    fn settle_timer(&self) -> MutexGuard<'_, SettleTimer> {
        self.settle
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Something moved: the settled write is pushed back to [`SETTLE`] from
    /// `now`. `true` when no timer is waiting for it yet, and the caller
    /// starts one.
    fn defer_settled_write(&self, now: Instant) -> bool {
        let mut timer = self.settle_timer();
        timer.due = Some(now + SETTLE);
        !std::mem::replace(&mut timer.running, true)
    }

    /// How much longer the waiting timer sleeps; `None` once the write is due,
    /// which also lets the next change start a new timer.
    fn settle_wait(&self, now: Instant) -> Option<Duration> {
        let mut timer = self.settle_timer();
        match timer.due {
            Some(due) if due > now => Some(due - now),
            _ => {
                timer.due = None;
                timer.running = false;
                None
            }
        }
    }

    /// Store the list as it is now, unless that is what is stored already.
    async fn write_latest(&self, conn: &DatabaseConnection) {
        let _serial = self.write.lock().await;
        let value = {
            let state = self.lock();
            match state.encode() {
                Some(value) if state.last_written.as_deref() != Some(value.as_str()) => value,
                _ => return,
            }
        };
        match app_metadata_service::upsert_value(conn, SESSION_KEY, &value).await {
            Ok(()) => self.lock().last_written = Some(value),
            Err(err) => {
                tracing::warn!("[workspace-windows] failed to remember the open windows: {err}")
            }
        }
    }
}

fn record(app: &AppHandle, event: impl FnOnce(&mut SessionState) -> Change) {
    let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
        return;
    };
    match session.apply_change(event) {
        Change::None => {}
        // Which window is in front: written once focus settles.
        Change::Order => schedule_settled_write(app),
        // A window opened or closed: written now, and its frame once it
        // settles.
        Change::Membership => {
            schedule_write(app);
            schedule_settled_write(app);
        }
        // A window named or colored: written now.
        Change::Appearance => schedule_write(app),
    }
}

/// Write the list — the bounds read off the windows first — once moves,
/// resizes and focus changes have stopped for [`SETTLE`]. Not while a restore
/// runs (its end writes) nor once quitting (the quit writes).
fn schedule_settled_write(app: &AppHandle) {
    let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
        return;
    };
    if session.lock().frozen || !session.defer_settled_write(Instant::now()) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
                return;
            };
            match session.settle_wait(Instant::now()) {
                Some(wait) => tokio::time::sleep(wait).await,
                None => break,
            }
        }
        capture_bounds(&app);
        let (Some(session), Some(db)) = (
            app.try_state::<WorkspaceWindowSession>(),
            app.try_state::<AppDatabase>(),
        ) else {
            return;
        };
        {
            let state = session.lock();
            if state.frozen || state.restoring {
                return;
            }
        }
        session.write_latest(&db.conn).await;
    });
}

/// Read where every open workspace window sits into the session. Hidden and
/// minimized windows keep what was read last; a maximized or fullscreen one
/// keeps the frame it goes back to.
///
/// No lock is held while the windows are asked: off the main thread each
/// answer is a round trip to it, and the main thread takes the session's lock
/// for every window event.
fn capture_bounds(app: &AppHandle) {
    let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
        return;
    };
    let open: Vec<WorkspaceWindow> = session.lock().open.clone();
    if open.is_empty() {
        return;
    }
    let displays = current_displays(app);
    let observed: Vec<(WorkspaceWindow, Observed)> = open
        .into_iter()
        .filter_map(|window| {
            let webview = app.get_webview_window(&window.label())?;
            observe_window(&webview).map(|observed| (window, observed))
        })
        .collect();
    let mut state = session.lock();
    for (window, observed) in observed {
        state.note_bounds(window, observed, &displays);
    }
}

/// What `window` looks like now; `None` while it is hidden or minimized.
fn observe_window(window: &tauri::WebviewWindow) -> Option<Observed> {
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return None;
    }
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let maximized = window.is_maximized().unwrap_or(false);
    let frame = if fullscreen || maximized {
        None
    } else {
        let scale = window
            .scale_factor()
            .ok()
            .filter(|s| s.is_finite() && *s > 0.0)?;
        let position = window.outer_position().ok()?;
        let size = window.inner_size().ok()?;
        Some(Rect {
            x: f64::from(position.x) / scale,
            y: f64::from(position.y) / scale,
            width: f64::from(size.width) / scale,
            height: f64::from(size.height) / scale,
        })
    };
    Some(Observed {
        frame,
        maximized,
        fullscreen,
    })
}

/// The displays attached now, in logical pixels.
pub(crate) fn current_displays(app: &AppHandle) -> Vec<Display> {
    let monitors = app.available_monitors().unwrap_or_default();
    let primary = app.primary_monitor().ok().flatten();
    monitors
        .iter()
        .map(|monitor| {
            let scale = Some(monitor.scale_factor())
                .filter(|s| s.is_finite() && *s > 0.0)
                .unwrap_or(1.0);
            let position = monitor.position();
            let size = monitor.size();
            let work = monitor.work_area();
            Display {
                name: monitor.name().cloned(),
                frame: Rect {
                    x: f64::from(position.x) / scale,
                    y: f64::from(position.y) / scale,
                    width: f64::from(size.width) / scale,
                    height: f64::from(size.height) / scale,
                },
                work_area: Rect {
                    x: f64::from(work.position.x) / scale,
                    y: f64::from(work.position.y) / scale,
                    width: f64::from(work.size.width) / scale,
                    height: f64::from(work.size.height) / scale,
                },
                scale,
                primary: primary.as_ref().is_some_and(|p| {
                    p.position() == monitor.position() && p.name() == monitor.name()
                }),
            }
        })
        .collect()
}

/// Where `window` is built: where it sat, brought onto a display attached
/// now. `None` for a window never seen before.
pub(crate) fn remembered_bounds(app: &AppHandle, window: WorkspaceWindow) -> Option<WindowBounds> {
    let saved = app
        .try_state::<WorkspaceWindowSession>()?
        .lock()
        .bounds
        .get(&window)
        .cloned()?;
    Some(bounds::place_on_screen(&saved, &current_displays(app)))
}

/// Build the window at `placement`'s frame: its outer top-left and inner size,
/// as they were read off it.
pub(crate) fn place_builder<'a, R, M>(
    builder: WebviewWindowBuilder<'a, R, M>,
    placement: &WindowBounds,
) -> WebviewWindowBuilder<'a, R, M>
where
    R: tauri::Runtime,
    M: Manager<R>,
{
    builder
        .inner_size(placement.width, placement.height)
        .position(placement.x, placement.y)
}

/// Maximize the window, or make it fullscreen, as it was. Once it is built,
/// as the window-state plugin did: a window is built at its normal frame, the
/// one it goes back to. Not on a hidden window: either would put it on screen
/// (a fullscreen window is a Space of its own on macOS).
pub(crate) fn apply_window_mode(window: &tauri::WebviewWindow, placement: &WindowBounds) {
    if placement.maximized {
        let _ = window.maximize();
    }
    if placement.fullscreen {
        let _ = window.set_fullscreen(true);
    }
}

fn schedule_write(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let (Some(session), Some(db)) = (
            app.try_state::<WorkspaceWindowSession>(),
            app.try_state::<AppDatabase>(),
        ) else {
            return;
        };
        session.write_latest(&db.conn).await;
    });
}

/// A workspace window was opened, or brought forward: it is open, and the
/// most recently focused.
pub fn note_opened(app: &AppHandle, window: WorkspaceWindow) {
    record(app, |state| state.mark_open(window));
}

/// `label` was shown (and focused). No-op unless it is a workspace window.
pub fn note_shown(app: &AppHandle, label: &str) {
    if let Some(window) = WorkspaceWindow::from_label(label) {
        record(app, |state| state.mark_shown(window));
    }
}

/// Activate the most recently used workspace: a Dock click (macOS), a second
/// launch (Windows, Linux). With no workspace window left at all — a
/// windowless launch never built one, a close destroyed `main` while remote
/// windows kept the app alive and those are gone too — `main` is built and
/// shown, so the gesture always lands on a window. While a restore is still
/// building the window it will raise, nothing is done here.
pub fn activate_workspace(app: &AppHandle) {
    let (target, restoring) = match app.try_state::<WorkspaceWindowSession>() {
        Some(session) => {
            let state = session.lock();
            (
                state.activation_target(|window| app.get_webview_window(&window.label()).is_some()),
                state.restoring,
            )
        }
        None => (Some(WorkspaceWindow::Local), false),
    };
    match target {
        Some(WorkspaceWindow::Local) => show_local_workspace_window(app),
        Some(remote) => windows::show_and_focus_window(app, &remote.label()),
        None if !restoring => show_local_workspace_window(app),
        None => {}
    }
}

/// `label` was hidden — the close button sending `main` to the tray — which
/// closes it as far as the next launch is concerned.
pub fn note_hidden(app: &AppHandle, label: &str) {
    if let Some(window) = WorkspaceWindow::from_label(label) {
        record(app, |state| state.mark_closed(window));
    }
}

/// Keep the list in step with the window events: focus orders it, a destroyed
/// window leaves it, and a moved or resized one is written where it is once
/// it settles.
pub fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    let Some(workspace) = WorkspaceWindow::from_label(window.label()) else {
        return;
    };
    match event {
        tauri::WindowEvent::Moved(_)
        | tauri::WindowEvent::Resized(_)
        | tauri::WindowEvent::ScaleFactorChanged { .. } => {
            schedule_settled_write(window.app_handle());
        }
        tauri::WindowEvent::Focused(true) => {
            // Focus means the window is open — unless it was hidden again
            // before the event got here, which is how a `main` that the
            // window-state plugin showed while it was built, and the launch
            // then hid, reports in.
            if window.is_visible().unwrap_or(false) {
                note_opened(window.app_handle(), workspace);
            }
            // A window shown again may have been put back into the Window
            // menu without its color dot.
            schedule_window_menu_marks(window.app_handle());
        }
        tauri::WindowEvent::Destroyed => {
            let app = window.app_handle();
            // Not a close once the quit has begun: the window comes back at the
            // next launch, its tabs with it.
            let closed_by_user = app
                .try_state::<WorkspaceWindowSession>()
                .map(|session| !session.lock().frozen)
                .unwrap_or(true);
            record(app, |state| state.mark_closed(workspace));
            if workspace.window_id().is_some() {
                take_handoff(&workspace.label());
            }
            let payload = WindowClosed {
                label: workspace.label(),
                closed_by_user,
            };
            if let Err(err) = app.emit(WINDOW_CLOSED_EVENT, payload) {
                tracing::warn!("[workspace-windows] failed to announce a closed window: {err}");
            }
        }
        _ => {}
    }
}

/// Sent to every webview when a workspace window is destroyed: the others
/// forget what it showed, and drop an extra window's device-local records when
/// the user closed it. Mirrored by `WINDOW_CLOSED_EVENT` in
/// `src/components/workspace/workspace-window-bridge.tsx`.
pub const WINDOW_CLOSED_EVENT: &str = "workspace://window-closed";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowClosed {
    label: String,
    /// False when the window went down with a quit (it comes back).
    closed_by_user: bool,
}

/// Write the final list, and stop recording: the windows about to go away are
/// torn down by the quit, not closed by the user.
///
/// The first thing a quit does (`shut_down` in `lib.rs`), whichever way it
/// arrives, while every window is still standing — so where each one sits is
/// read off it one last time. Calling it again does nothing.
pub fn remember_on_quit(app: &AppHandle) {
    let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
        return;
    };
    if !session.freeze() {
        return;
    }
    capture_bounds(app);
    let Some(db) = app.try_state::<AppDatabase>() else {
        return;
    };
    tauri::async_runtime::block_on(session.write_latest(&db.conn));
}

/// What this launch reopens, as read from the database.
pub struct Restore {
    plan: RestorePlan,
    /// The remote connections to reopen, in `plan.remotes` order.
    connections: Vec<RemoteWorkspaceConnectionInfo>,
    /// The connections the remote extra windows in `plan.extras` show.
    extra_connections: HashMap<i32, RemoteWorkspaceConnectionInfo>,
    /// Where the windows sat ([`merge_bounds`]); handed to the session by
    /// [`adopt_remembered_bounds`].
    bounds: HashMap<WorkspaceWindow, WindowBounds>,
    /// What the windows are called ([`merge_appearance`]); handed over with
    /// the bounds.
    appearance: HashMap<WorkspaceWindow, WindowAppearance>,
}

impl Restore {
    /// Whether `main` is shown at launch.
    pub fn show_local(&self) -> bool {
        self.plan.show_local
    }

    /// Open `connection`, the remote workspace the launch preference names
    /// (Settings › System, "When codeg starts, open"), with whatever else
    /// comes back; see [`plan_lead_with_remote`].
    pub fn lead_with_remote(
        &mut self,
        connection: RemoteWorkspaceConnectionInfo,
        local_requested: bool,
        local_can_hide: bool,
    ) {
        let id = connection.id;
        let plan = std::mem::replace(
            &mut self.plan,
            RestorePlan {
                show_local: true,
                local_remembered: false,
                remotes: Vec::new(),
                extras: Vec::new(),
                front: WorkspaceWindow::Local,
            },
        );
        self.plan = plan_lead_with_remote(plan, id, local_requested, local_can_hide);
        if self.plan.remotes.contains(&id) && !self.connections.iter().any(|c| c.id == id) {
            self.connections.push(connection);
        }
        // In the plan's order, which is the order they are built and raised.
        let order = &self.plan.remotes;
        self.connections
            .sort_by_key(|c| order.iter().position(|id| *id == c.id));
    }
}

/// The launch preference names the remote workspace `connection_id`.
///
/// * It opens whatever else does: when it had not been open at the last quit,
///   it is added last, so it comes up in front; when it had, the remembered
///   order stands, front window included — a launch brings back what the
///   last quit left.
/// * `main` is shown when it had been open at the last quit, and is built
///   hidden otherwise: it still hosts the local workspace, and the tray, the
///   Dock and the remote window's quick actions bring it back.
///
/// Two things keep `main` on screen and in front regardless: a `codeg://`
/// link that named the local workspace (`local_requested`, which then leaves
/// the plan alone), and a tray that cannot bring a hidden `main` back
/// (`local_can_hide` false).
fn plan_lead_with_remote(
    mut plan: RestorePlan,
    connection_id: i32,
    local_requested: bool,
    local_can_hide: bool,
) -> RestorePlan {
    if local_requested {
        return plan;
    }
    if !plan.remotes.contains(&connection_id) {
        plan.remotes.push(connection_id);
        plan.front = WorkspaceWindow::Remote { connection_id };
    }
    plan.show_local = plan.local_remembered || !local_can_hide;
    plan
}

/// Read the remembered list and work out what this launch reopens. See
/// [`plan_restore`] for `local_requested` and `local_can_hide`. `legacy` is
/// what the window-state plugin kept, by label, and `displays` the displays
/// attached now: see [`merge_bounds`].
pub async fn load_restore(
    conn: &DatabaseConnection,
    local_requested: bool,
    local_can_hide: bool,
    legacy: &HashMap<String, LegacyWindowState>,
    displays: &[Display],
) -> Restore {
    let remembered = match app_metadata_service::get_value(conn, SESSION_KEY).await {
        Ok(Some(raw)) => decode_session(&raw),
        Ok(None) => Remembered::default(),
        Err(err) => {
            tracing::warn!("[workspace-windows] failed to read the remembered windows: {err}");
            Remembered::default()
        }
    };
    let mut connections: HashMap<i32, RemoteWorkspaceConnectionInfo> = HashMap::new();
    let mut connections_known = false;
    let mentions_remote = remembered
        .windows
        .iter()
        .chain(remembered.bounds.keys())
        .any(|window| window.connection_id().is_some())
        || legacy
            .keys()
            .filter_map(|label| WorkspaceWindow::from_label(label))
            .any(|window| window.connection_id().is_some());
    if mentions_remote {
        match remote_workspace_connection_service::list(conn).await {
            Ok(list) => {
                connections = list.into_iter().map(|c| (c.id, c)).collect();
                connections_known = true;
            }
            Err(err) => {
                tracing::warn!("[workspace-windows] failed to load remote connections: {err}")
            }
        }
    }
    let plan = plan_restore(
        &remembered.windows,
        |id| connections.contains_key(&id),
        local_requested,
        local_can_hide,
    );
    // Bounds of connections deleted since are dropped — unless the list could
    // not be read, which says nothing about them.
    let bounds = merge_bounds(&remembered, legacy, displays, |id| {
        !connections_known || connections.contains_key(&id)
    });
    let appearance = merge_appearance(&remembered, |id| {
        !connections_known || connections.contains_key(&id)
    });
    let extra_connections = plan
        .extras
        .iter()
        .filter_map(|window| window.connection_id())
        .filter_map(|id| connections.get(&id).map(|c| (id, c.clone())))
        .collect();
    let connections = plan
        .remotes
        .iter()
        .filter_map(|id| connections.remove(id))
        .collect();
    Restore {
        plan,
        connections,
        extra_connections,
        bounds,
        appearance,
    }
}

/// What the window-state plugin kept, by label (`.window-state.json` in the
/// app's config directory). Read for the windows the remembered list has no
/// bounds for yet; empty when there is no such file or it cannot be read.
pub fn read_legacy_bounds(app: &AppHandle) -> HashMap<String, LegacyWindowState> {
    let Ok(dir) = app.path().app_config_dir() else {
        return HashMap::new();
    };
    let path = dir.join(tauri_plugin_window_state::DEFAULT_FILENAME);
    let Ok(raw) = std::fs::read(&path) else {
        return HashMap::new();
    };
    // Entry by entry, like the window list: one odd entry costs only itself.
    match serde_json::from_slice::<HashMap<String, serde_json::Value>>(&raw) {
        Ok(entries) => entries
            .into_iter()
            .filter(|(label, _)| WorkspaceWindow::from_label(label).is_some())
            .filter_map(|(label, value)| Some((label, serde_json::from_value(value).ok()?)))
            .collect(),
        Err(err) => {
            tracing::warn!(
                "[workspace-windows] ignoring unreadable {}: {err}",
                path.display()
            );
            HashMap::new()
        }
    }
}

/// Hand the remembered bounds and names to the session, before any workspace
/// window is built: every one is built where it sat ([`remembered_bounds`]),
/// `main` included, and its page finds its name
/// ([`get_workspace_window_appearance`]). Also on a windowless launch, for the
/// `main` a Dock click builds later.
pub fn adopt_remembered_bounds(app: &AppHandle, restore: &mut Restore) {
    let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
        return;
    };
    let bounds = std::mem::take(&mut restore.bounds);
    let appearance = std::mem::take(&mut restore.appearance);
    let mut state = session.lock();
    state.bounds = bounds;
    state.appearance = appearance;
}

/// Start reopening what `restore` lists. Called by the setup hook once `main`
/// is built — shown or not, as [`Restore::show_local`] said.
pub fn begin_restore(app: &AppHandle, restore: Restore) {
    let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
        return;
    };
    let Restore {
        plan,
        connections,
        extra_connections,
        bounds,
        appearance,
    } = restore;
    if !bounds.is_empty() {
        session.lock().bounds = bounds;
    }
    if !appearance.is_empty() {
        session.lock().appearance = appearance;
    }
    let extras = plan.extras.clone();
    {
        let mut state = session.lock();
        if plan.show_local {
            state.mark_open(WorkspaceWindow::Local);
        }
        state.pending = connections
            .iter()
            .map(|connection| WorkspaceWindow::Remote {
                connection_id: connection.id,
            })
            .chain(extras.iter().copied())
            .collect();
        state.restoring = !state.pending.is_empty();
        state.restore_front = Some(plan.front);
    }
    if connections.is_empty() && extras.is_empty() {
        session.lock().complete_restore();
        schedule_write(app);
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        reopen_remote_windows(&app, connections, extras, extra_connections, plan.front).await;
    });
}

async fn reopen_remote_windows(
    app: &AppHandle,
    connections: Vec<RemoteWorkspaceConnectionInfo>,
    extras: Vec<WorkspaceWindow>,
    extra_connections: HashMap<i32, RemoteWorkspaceConnectionInfo>,
    front: WorkspaceWindow,
) {
    let mut failures = Vec::new();
    for connection in connections {
        // The saved connection already passed validation when it was created.
        // Build its window without a network preflight; its transport owns
        // recovery and authentication, including an offline cold start.
        if let Err(error) = reopen_remote_window(app, &connection) {
            let window = WorkspaceWindow::Remote {
                connection_id: connection.id,
            };
            // A manual open may have raced the background build.
            if app.get_webview_window(&window.label()).is_some() {
                continue;
            }
            tracing::warn!(
                "[workspace-windows] could not reopen remote workspace {}: {} {}",
                connection.id,
                error.message,
                error.detail.as_deref().unwrap_or_default()
            );
            // Keep the pending entry for the next launch if even the native
            // window could not be built. A failed restore never erases it.
            failures.push(WorkspaceRestoreFailure {
                connection_id: connection.id,
                name: connection.name,
                error,
            });
        }
    }
    // The extra windows, after the primaries they belong with. Like a remote
    // primary, a remote extra is built without asking its server first.
    for window in extras {
        let connection = window
            .connection_id()
            .and_then(|id| extra_connections.get(&id));
        if let Err(error) = reopen_extra_window(app, window, connection) {
            if app.get_webview_window(&window.label()).is_some() {
                continue;
            }
            tracing::warn!(
                "[workspace-windows] could not reopen {}: {} {}",
                window.label(),
                error.message,
                error.detail.as_deref().unwrap_or_default()
            );
            if let Some(connection) = connection {
                failures.push(WorkspaceRestoreFailure {
                    connection_id: connection.id,
                    name: connection.name.clone(),
                    error,
                });
            }
        }
    }
    finish_restore(app, front, failures);
}

fn reopen_extra_window(
    app: &AppHandle,
    window: WorkspaceWindow,
    connection: Option<&RemoteWorkspaceConnectionInfo>,
) -> Result<(), AppCommandError> {
    if let Some(session) = app.try_state::<WorkspaceWindowSession>() {
        if !session.lock().should_reopen(window) {
            return Ok(());
        }
    }
    if app.get_webview_window(&window.label()).is_some() {
        return Ok(());
    }
    if window.connection_id().is_some() && connection.is_none() {
        return Err(AppCommandError::not_found(format!(
            "Remote connection for {} not found",
            window.label()
        )));
    }
    build_extra_window(app, window, connection, ExtraPlacement::Remembered, false)
}

fn reopen_remote_window(
    app: &AppHandle,
    connection: &RemoteWorkspaceConnectionInfo,
) -> Result<(), AppCommandError> {
    let window = WorkspaceWindow::Remote {
        connection_id: connection.id,
    };
    if let Some(session) = app.try_state::<WorkspaceWindowSession>() {
        // A quit or a user close during restoration cancels this build.
        if !session.lock().should_reopen(window) {
            return Ok(());
        }
    }
    // Opened by hand while restoration was still running. Building it
    // recorded it, and the user may have moved on to another window since, so
    // it is not brought forward in the list again here.
    if app.get_webview_window(&window.label()).is_some() {
        return Ok(());
    }
    crate::commands::remote_workspace::build_remote_workspace_window(app, connection, false)
}

fn finish_restore(app: &AppHandle, front: WorkspaceWindow, failures: Vec<WorkspaceRestoreFailure>) {
    let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
        return;
    };
    let (nothing_open, front) = {
        let state = session.lock();
        if state.frozen {
            return;
        }
        let front = state.restore_front.unwrap_or(front);
        let front = if app.get_webview_window(&front.label()).is_some() {
            front
        } else {
            state
                .activation_target(|window| app.get_webview_window(&window.label()).is_some())
                .unwrap_or(WorkspaceWindow::Local)
        };
        (state.open.is_empty(), front)
    };
    if !failures.is_empty() || nothing_open {
        // The toast saying why a window did not come back is shown in `main`;
        // and with nothing reopened, `main` is all there is.
        crate::commands::windows::show_main_window(app);
    } else if app.get_webview_window(&front.label()).is_some() {
        crate::commands::windows::show_and_focus_window(app, &front.label());
    }
    if !failures.is_empty() {
        session.lock().failures.extend(failures);
        if let Err(err) = app.emit_to(LOCAL_WORKSPACE_LABEL, RESTORE_FAILED_EVENT, ()) {
            tracing::warn!("[workspace-windows] failed to signal the local workspace: {err}");
        }
    }
    session.lock().complete_restore();
    schedule_write(app);
}

/// Take the remote workspaces this launch could not reopen, for the local
/// workspace to report. Each is handed out once.
#[tauri::command]
pub fn take_workspace_restore_failures(
    session: tauri::State<'_, WorkspaceWindowSession>,
) -> Vec<WorkspaceRestoreFailure> {
    std::mem::take(&mut session.lock().failures)
}

// ---------------------------------------------------------------------------
// Building `main`, the launch plan, and keeping `main` reachable.
// ---------------------------------------------------------------------------

/// Route `main` loads when no `codeg://` link picked a conversation for it.
pub(crate) const MAIN_WORKSPACE_PATH: &str = "workspace";

/// Every window flag the window-state plugin persists and restores, except
/// decorations. Decorations are a per-platform decision made by
/// `apply_platform_window_style` (undecorated on Windows/Linux so the app
/// draws its own chrome), not a user preference. Restoring a stale
/// `decorated: true` saved by an older build would call `set_decorations(true)`
/// after the window is built and re-add the native title bar on top of the
/// app's own toolbar — the Linux "double title bar".
pub(crate) const WINDOW_STATE_FLAGS: StateFlags =
    StateFlags::all().difference(StateFlags::DECORATIONS);

/// What a launch builds by itself, besides the workspace windows the
/// remembered list brings back.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StartupPlan {
    /// Whether `main` is built (and the remembered workspace windows
    /// reopened) at all. False only for a windowless launch
    /// (`crate::windowless`): a Dock click or the menu bar icon builds `main`
    /// on demand instead.
    pub build_main: bool,
    /// Whether Quick Ask's hidden window is pre-built a few seconds after
    /// launch, so the first shortcut press opens it instantly.
    pub prebuild_quick_ask: bool,
    /// Whether the global shortcuts (Quick Ask, Talk on this Mac) are
    /// registered. Each opens a window or acts on one.
    pub register_shortcuts: bool,
}

impl StartupPlan {
    /// Whether the launch builds any window by itself. Quick Ask's pre-built
    /// window counts: it is a webview like any other, hidden or not.
    pub(crate) fn builds_any_window(&self) -> bool {
        self.build_main || self.prebuild_quick_ask
    }
}

/// Decide what a launch builds by itself. A windowless launch
/// (`crate::windowless`) builds nothing, pre-builds nothing and registers no
/// shortcut; every other launch builds `main` (shown or hidden, as the
/// [`Restore`] says) with Quick Ask and the shortcuts.
pub(crate) fn plan_startup(windowless: bool) -> StartupPlan {
    StartupPlan {
        build_main: !windowless,
        prebuild_quick_ask: !windowless,
        register_shortcuts: !windowless,
    }
}

/// How a workspace window sits on screen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WindowPresence {
    Visible,
    Minimized,
    /// Hidden with `hide()`, or built hidden.
    Hidden,
}

/// Whether closing a remote workspace window stranded `main`: hidden, with no
/// other workspace window left to come back through. The app would then keep
/// running with nothing on screen and no obvious way back, so `main` is shown.
///
/// A minimized `main` already has its way back (the dock, the taskbar), and a
/// destroyed one was closed on purpose, so neither is brought back.
pub(crate) fn main_needs_resurfacing(
    remaining_remote_windows: usize,
    main: Option<WindowPresence>,
) -> bool {
    remaining_remote_windows == 0 && main == Some(WindowPresence::Hidden)
}

/// Whether a window built with `visible` takes the remembered maximized and
/// fullscreen states. A hidden one does not: maximizing is a
/// `ShowWindow(SW_MAXIMIZE)` on Windows, and fullscreen is a native Space of
/// its own on macOS — either would put on screen a window meant to stay
/// hidden. Its frame is safe on a window nobody can see, and it is what it
/// comes back with.
pub(crate) fn takes_window_mode(visible: bool) -> bool {
    visible
}

/// Create `main` if it is gone — at launch, or after a close destroyed it
/// while remote workspace windows kept the app alive. Workspace state (open
/// folders, opened tabs, active tab) is restored by the frontend inside the
/// window via `list_open_folder_details` / `list_opened_tabs`.
///
/// It is built where it sat ([`remembered_bounds`]). `visible: false` builds
/// it hidden, for a launch that leads with a remote workspace; see
/// [`takes_window_mode`].
pub(crate) fn ensure_main_window(app: &AppHandle, workspace_path: &Path, visible: bool) {
    if app.get_webview_window("main").is_some() {
        return;
    }
    let placement = remembered_bounds(app, WorkspaceWindow::Local);
    let url = WebviewUrl::App(workspace_path.to_path_buf());
    let builder = WebviewWindowBuilder::new(app, "main", url)
        .title("Codeg")
        .inner_size(WORKSPACE_WINDOW_SIZE.0, WORKSPACE_WINDOW_SIZE.1)
        .min_inner_size(400.0, 600.0)
        .visible(visible)
        .on_document_title_changed(follow_document_title);
    let builder = match &placement {
        Some(placement) => place_builder(builder, placement),
        None => builder,
    };
    let builder = windows::apply_platform_window_style(builder);
    // The workspace title bar is taller than the shared default (it hosts
    // the tab strips), so nudge the native macOS traffic lights down to
    // stay vertically centred.
    #[cfg(target_os = "macos")]
    let builder =
        builder.traffic_light_position(windows::workspace_window_traffic_light_position());
    let window = match builder.build() {
        Ok(window) => window,
        Err(err) => {
            tracing::error!("[window] failed to create the main window: {err}");
            return;
        }
    };
    if let Some(placement) = placement.filter(|_| takes_window_mode(visible)) {
        apply_window_mode(&window, &placement);
    }
    windows::post_window_setup(&window);
}

/// Bring the local workspace forward, rebuilding `main` first if a close
/// destroyed it. What the tray's "Show Workspace" does, what a remote window's
/// "Local workspace" action asks for, and where a reopen lands on `main`.
pub(crate) fn show_local_workspace_window(app: &AppHandle) {
    ensure_main_window(app, Path::new(MAIN_WORKSPACE_PATH), true);
    windows::show_main_window(app);
}

/// Runs once the remote workspace window `closed` is gone: shows `main` when
/// [`main_needs_resurfacing`] finds it stranded. `closed` is left out of the
/// count by name rather than trusting it to have left the window registry
/// already.
pub(crate) fn resurface_main_if_stranded(app: &AppHandle, closed: &str) {
    let remaining = other_workspace_windows(app)
        .iter()
        .filter(|(label, _)| label != closed)
        .count();
    let main = app
        .get_webview_window("main")
        .map(|window| presence(&window));
    if main_needs_resurfacing(remaining, main) {
        windows::show_main_window(app);
    }
}

/// Bring the local workspace forward from a remote workspace window — the way
/// back to `main` once a launch opened a remote workspace and kept `main`
/// hidden, or after a close destroyed it. Always the LOCAL app's command: a
/// remote window reaches it through the shell transport.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn show_local_workspace(app: AppHandle) -> Result<(), AppCommandError> {
    show_local_workspace_window(&app);
    Ok(())
}

/// The open workspace windows other than `main` — remote ones and extra
/// ones — ordered by label.
fn other_workspace_windows(app: &AppHandle) -> Vec<(String, tauri::WebviewWindow)> {
    let mut open: Vec<_> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| {
            WorkspaceWindow::from_label(label).is_some_and(WorkspaceWindow::is_other_than_main)
        })
        .collect();
    open.sort_by(|(a, _), (b, _)| a.cmp(b));
    open
}

/// Whether any workspace window other than `main` is open: closing `main`
/// then closes only `main`, and the app keeps running for the others.
pub(crate) fn other_workspace_windows_open(app: &AppHandle) -> bool {
    app.webview_windows().keys().any(|label| {
        WorkspaceWindow::from_label(label).is_some_and(WorkspaceWindow::is_other_than_main)
    })
}

fn presence(window: &tauri::WebviewWindow) -> WindowPresence {
    // Minimized first: Windows reports a minimized window as visible.
    if window.is_minimized().unwrap_or(false) {
        WindowPresence::Minimized
    } else if window.is_visible().unwrap_or(true) {
        WindowPresence::Visible
    } else {
        WindowPresence::Hidden
    }
}

// ---------------------------------------------------------------------------
// Extra windows: several windows of one workspace, each with its own tabs.
// ---------------------------------------------------------------------------

/// Where a new extra window goes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum ExtraPlacement {
    /// Back where it was at the last quit ([`remembered_bounds`]); centred at
    /// the default size when nothing is remembered of it.
    Remembered,
    /// At this spot (logical screen coordinates, top-left origin), with this
    /// size: a tab dropped outside every window, or one cascaded from the
    /// window it was opened from.
    At {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
    },
}

/// The default size of a workspace window, as `main` and the remote windows
/// are built.
const WORKSPACE_WINDOW_SIZE: (f64, f64) = (1260.0, 860.0);

/// How far a new window sits from the one it was opened from, so both stay
/// visible and the new one reads as its child.
const CASCADE_OFFSET: f64 = 28.0;

/// Where a window lands relative to a tab dropped at the cursor: the cursor
/// over its tab strip, a little in from the left.
const DROP_OFFSET: (f64, f64) = (160.0, 18.0);

/// Copy a workspace page's `document.title` into the native title — what the
/// Window menu, ⌘`, Mission Control and the Dock list. The page names the tab
/// in front, its folder and its server (`src/lib/workspace-window-title.ts`),
/// so two windows of the same workspace read apart.
pub(crate) fn follow_document_title(window: tauri::WebviewWindow, title: String) {
    if !title.trim().is_empty() {
        let _ = window.set_title(&title);
        schedule_window_menu_marks(window.app_handle());
    }
}

/// Put each named window's color dot on its entry in the Window menu (macOS:
/// the system keeps that list, by window title). Shortly, on the main thread:
/// a title is set asynchronously, and the system may rebuild an entry when it
/// changes, so the dots are put back once it has.
#[cfg(target_os = "macos")]
fn schedule_window_menu_marks(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(60)).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || crate::app_menu::paint_window_marks(&handle));
    });
}

#[cfg(not(target_os = "macos"))]
fn schedule_window_menu_marks(_app: &AppHandle) {}

/// The color of each workspace window that has one, by label: for the Window
/// menu's dots.
pub(crate) fn window_colors(app: &AppHandle) -> HashMap<String, String> {
    let Some(session) = app.try_state::<WorkspaceWindowSession>() else {
        return HashMap::new();
    };
    let state = session.lock();
    state
        .appearance
        .iter()
        .filter_map(|(window, appearance)| Some((window.label(), appearance.color.clone()?)))
        .collect()
}

/// Build the extra window `window` (an extra window of the local workspace or
/// of `connection`). No health check for a remote one: its transport recovers
/// and reports an unreachable server itself, as the primary window's does.
pub(crate) fn build_extra_window(
    app: &AppHandle,
    window: WorkspaceWindow,
    connection: Option<&RemoteWorkspaceConnectionInfo>,
    placement: ExtraPlacement,
    focus: bool,
) -> Result<(), AppCommandError> {
    debug_assert!(window.window_id().is_some());
    let label = window.label();
    let mut route = window.route();
    let instance_id =
        connection.map(|_| crate::commands::remote_workspace::new_remote_window_instance_id());
    if let Some(id) = &instance_id {
        route.push_str(&format!("&remoteWindowId={id}"));
    }
    let title = match connection {
        Some(connection) => format!("Codeg - {}", connection.name),
        None => "Codeg".to_string(),
    };
    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App(route.into()))
        .title(title)
        .min_inner_size(400.0, 600.0)
        .focused(focus)
        .on_document_title_changed(follow_document_title);
    let remembered = match placement {
        ExtraPlacement::Remembered => remembered_bounds(app, window),
        ExtraPlacement::At { .. } => None,
    };
    let builder = match (placement, &remembered) {
        (ExtraPlacement::Remembered, Some(remembered)) => place_builder(builder, remembered),
        (ExtraPlacement::Remembered, None) => builder
            .inner_size(WORKSPACE_WINDOW_SIZE.0, WORKSPACE_WINDOW_SIZE.1)
            .center(),
        (
            ExtraPlacement::At {
                x,
                y,
                width,
                height,
            },
            _,
        ) => builder.inner_size(width, height).position(x, y),
    };
    let builder = windows::apply_platform_window_style(builder);
    #[cfg(target_os = "macos")]
    let builder =
        builder.traffic_light_position(windows::workspace_window_traffic_light_position());
    let built = builder
        .build()
        .map_err(|e| AppCommandError::window("Failed to open a workspace window", e.to_string()))?;
    if let Some(remembered) = &remembered {
        apply_window_mode(&built, remembered);
    }
    if let Some(instance_id) = instance_id {
        if let Some(proxy) =
            app.try_state::<std::sync::Arc<crate::commands::remote_proxy::RemoteProxyState>>()
        {
            proxy
                .inner()
                .register_window_instance_cleanup(&built, instance_id);
        }
    }
    windows::post_window_setup(&built);
    if focus {
        note_shown(app, &label);
    } else {
        note_opened(app, window);
    }
    Ok(())
}

/// Tabs parked for a window that is being built to hold them, by its label,
/// until its page takes them ([`take_workspace_window_handoff`]). Opaque here:
/// the pages agree on the shape (`TabTransfer`, `src/lib/window-handoff.ts`).
static HANDOFFS: Mutex<Option<HashMap<String, serde_json::Value>>> = Mutex::new(None);

fn park_handoff(label: &str, handoff: serde_json::Value) {
    let mut parked = HANDOFFS.lock().unwrap_or_else(|e| e.into_inner());
    parked
        .get_or_insert_with(HashMap::new)
        .insert(label.to_string(), handoff);
}

fn take_handoff(label: &str) -> Option<serde_json::Value> {
    let mut parked = HANDOFFS.lock().unwrap_or_else(|e| e.into_inner());
    parked.as_mut().and_then(|map| map.remove(label))
}

/// Draw an id for a new extra window: never 0, never one a window or the
/// remembered list already uses.
fn draw_window_id(taken: impl Fn(u32) -> bool) -> u32 {
    loop {
        let id: u32 = rand::random();
        if id != 0 && !taken(id) {
            return id;
        }
    }
}

/// A point on screen, in logical pixels from the top-left of the primary
/// display.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, Serialize)]
pub struct ScreenPoint {
    pub x: f64,
    pub y: f64,
}

/// Where a new window opened from `source` goes: at `at` (a tab dropped
/// there) with the cursor over its tab strip, else cascaded from `source`;
/// the size of `source` either way. Positions never go above or left of the
/// screen's origin.
fn placement_from(
    source_origin: Option<(f64, f64)>,
    source_size: Option<(f64, f64)>,
    at: Option<ScreenPoint>,
) -> ExtraPlacement {
    let (width, height) = source_size.unwrap_or(WORKSPACE_WINDOW_SIZE);
    let (x, y) = match (at, source_origin) {
        (Some(at), _) => (at.x - DROP_OFFSET.0, at.y - DROP_OFFSET.1),
        (None, Some((x, y))) => (x + CASCADE_OFFSET, y + CASCADE_OFFSET),
        (None, None) => return ExtraPlacement::Remembered,
    };
    ExtraPlacement::At {
        x: x.max(0.0),
        y: y.max(0.0),
        width,
        height,
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenedWorkspaceWindow {
    pub label: String,
    pub window_id: u32,
}

/// Open a new workspace window of the local workspace (`remote_connection_id`
/// `None`) or of a saved remote connection, holding `handoff` — the tabs being
/// moved into it, taken by its page with [`take_workspace_window_handoff`] —
/// or nothing (Window › New Window). `at`: where a tab was dropped; the window
/// cascades from the calling window otherwise.
#[tauri::command]
pub async fn open_workspace_window(
    app: AppHandle,
    window: tauri::WebviewWindow,
    remote_connection_id: Option<i32>,
    handoff: Option<serde_json::Value>,
    at: Option<ScreenPoint>,
) -> Result<OpenedWorkspaceWindow, AppCommandError> {
    let connection = match remote_connection_id {
        None => None,
        Some(id) => {
            let db = app
                .try_state::<AppDatabase>()
                .ok_or_else(|| AppCommandError::not_found("Database is not ready"))?;
            let connection = remote_workspace_connection_service::get(&db.conn, id)
                .await
                .map_err(AppCommandError::db)?
                .ok_or_else(|| {
                    AppCommandError::not_found(format!("Remote connection {id} not found"))
                })?;
            Some(connection)
        }
    };
    let scale = window.scale_factor().unwrap_or(1.0);
    let source_origin = window
        .outer_position()
        .ok()
        .map(|p| (p.x as f64 / scale, p.y as f64 / scale));
    let source_size = window
        .inner_size()
        .ok()
        .map(|s| (s.width as f64 / scale, s.height as f64 / scale));
    let placement = placement_from(source_origin, source_size, at);
    open_extra_window(&app, connection.as_ref(), handoff, placement)
}

/// Draw an id, park the handoff, build the window in front.
pub(crate) fn open_extra_window(
    app: &AppHandle,
    connection: Option<&RemoteWorkspaceConnectionInfo>,
    handoff: Option<serde_json::Value>,
    placement: ExtraPlacement,
) -> Result<OpenedWorkspaceWindow, AppCommandError> {
    let remembered: Vec<WorkspaceWindow> = app
        .try_state::<WorkspaceWindowSession>()
        .map(|session| session.lock().snapshot())
        .unwrap_or_default();
    let window_id = draw_window_id(|id| {
        remembered.iter().any(|w| w.window_id() == Some(id))
            || app
                .get_webview_window(&WorkspaceWindow::extra(connection.map(|c| c.id), id).label())
                .is_some()
    });
    let window = WorkspaceWindow::extra(connection.map(|c| c.id), window_id);
    let label = window.label();
    if let Some(handoff) = handoff {
        park_handoff(&label, handoff);
    }
    if let Err(err) = build_extra_window(app, window, connection, placement, true) {
        take_handoff(&label);
        return Err(err);
    }
    Ok(OpenedWorkspaceWindow { label, window_id })
}

/// Take the tabs the calling window was opened to hold (once). `None` for a
/// window opened empty, or reopened at launch.
#[tauri::command]
pub fn take_workspace_window_handoff(window: tauri::WebviewWindow) -> Option<serde_json::Value> {
    take_handoff(window.label())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedWorkspaceWindow {
    pub label: String,
    pub remote_connection_id: Option<i32>,
    pub window_id: Option<u32>,
    /// What the user called it; empty when unnamed.
    pub name: String,
    /// Its color, one of the tab groups' palette; `None` when it has none.
    pub color: Option<String>,
}

/// The workspace windows that exist — open, or remembered and still being
/// reopened by this launch. A page drops the device-local records of extra
/// windows that are not listed.
#[tauri::command]
pub fn list_workspace_windows(app: AppHandle) -> Vec<ListedWorkspaceWindow> {
    let session = app.try_state::<WorkspaceWindowSession>();
    let mut windows: Vec<WorkspaceWindow> = session
        .as_ref()
        .map(|session| session.lock().snapshot())
        .unwrap_or_default();
    for label in app.webview_windows().keys() {
        if let Some(window) = WorkspaceWindow::from_label(label) {
            if !windows.contains(&window) {
                windows.push(window);
            }
        }
    }
    windows
        .into_iter()
        .map(|window| {
            let appearance = session
                .as_ref()
                .map(|session| session.lock().appearance_of(window))
                .unwrap_or_default();
            ListedWorkspaceWindow {
                label: window.label(),
                remote_connection_id: window.connection_id(),
                window_id: window.window_id(),
                name: appearance.name,
                color: appearance.color,
            }
        })
        .collect()
}

/// What the calling workspace window is called, and its color: read by its
/// page when it starts, to title and tint the window.
#[tauri::command]
pub fn get_workspace_window_appearance(
    window: tauri::WebviewWindow,
    session: tauri::State<'_, WorkspaceWindowSession>,
) -> Result<WindowAppearance, AppCommandError> {
    let workspace = WorkspaceWindow::from_label(window.label()).ok_or_else(|| {
        AppCommandError::invalid_input(format!("{} is not a workspace window", window.label()))
    })?;
    Ok(session.lock().appearance_of(workspace))
}

/// Name and color the calling workspace window (Window › Name Window…): kept
/// with the window in the remembered list, so it comes back with them. An
/// empty name and no color clear both. Returns what is kept: the name on one
/// line, at most 60 characters; the color only when it is one of the palette.
#[tauri::command]
pub fn set_workspace_window_appearance(
    app: AppHandle,
    window: tauri::WebviewWindow,
    name: String,
    color: Option<String>,
) -> Result<WindowAppearance, AppCommandError> {
    let workspace = WorkspaceWindow::from_label(window.label()).ok_or_else(|| {
        AppCommandError::invalid_input(format!("{} is not a workspace window", window.label()))
    })?;
    let appearance = WindowAppearance::normalized(&name, color.as_deref());
    let kept = appearance.clone();
    record(&app, move |state| state.set_appearance(workspace, appearance));
    schedule_window_menu_marks(&app);
    Ok(kept)
}

/// Sent to a workspace window to open its Name Window… dialog: the Window
/// menu's item, for the key window. Mirrored by `NAME_WINDOW_EVENT` in
/// `src/lib/window-appearance.ts`.
pub const NAME_WINDOW_EVENT: &str = "workspace://name-window";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NameWindowRequest {
    /// The window whose dialog opens. Every webview hears the event; this
    /// is what each one checks.
    window: String,
}

/// Window › Name Window…: the key window's dialog, or — when the key window
/// is no workspace (Settings, a commit window) — the most recently used
/// workspace window's, brought forward first.
pub(crate) fn name_window_from_menu(app: &AppHandle, key_label: Option<String>) {
    let from_key = key_label.as_deref().and_then(WorkspaceWindow::from_label);
    let target = from_key.or_else(|| {
        app.try_state::<WorkspaceWindowSession>().and_then(|session| {
            session
                .lock()
                .open
                .iter()
                .rev()
                .copied()
                .find(|w| app.get_webview_window(&w.label()).is_some())
        })
    });
    let Some(target) = target else {
        return;
    };
    let label = target.label();
    if from_key.is_none() {
        windows::show_and_focus_window(app, &label);
    }
    if let Err(err) = app.emit_to(
        label.as_str(),
        NAME_WINDOW_EVENT,
        NameWindowRequest {
            window: label.clone(),
        },
    ) {
        tracing::warn!("[workspace-windows] Name Window… could not reach {label}: {err}");
    }
}

/// Bring the workspace window `label` forward: the window that already shows
/// a session someone opened elsewhere, or the one a tab was moved into.
#[tauri::command]
pub fn focus_workspace_window(app: AppHandle, label: String) -> Result<(), AppCommandError> {
    if WorkspaceWindow::from_label(&label).is_none() {
        return Err(AppCommandError::invalid_input(format!(
            "{label} is not a workspace window"
        )));
    }
    if app.get_webview_window(&label).is_none() {
        return Err(AppCommandError::not_found(format!("{label} is not open")));
    }
    windows::show_and_focus_window(&app, &label);
    Ok(())
}

/// What is under the cursor where a tab was released outside its window.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TabDropTarget {
    /// A workspace window of the same server: it takes the tab. The point is
    /// in its client coordinates, logical pixels; the page scales them by its
    /// zoom with `scale_factor`.
    #[serde(rename_all = "camelCase")]
    Window {
        label: String,
        client_x: f64,
        client_y: f64,
        scale_factor: f64,
    },
    /// No window of ours: a new one opens here (logical screen coordinates).
    #[serde(rename_all = "camelCase")]
    Outside { screen_x: f64, screen_y: f64 },
    /// A workspace window of another server, which cannot show the tab.
    #[serde(rename_all = "camelCase")]
    OtherServer { label: String },
    /// Back over the window it came from.
    #[serde(rename = "self")]
    Source,
}

/// A rectangle in logical screen pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct ScreenRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl ScreenRect {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.width && y < self.y + self.height
    }
}

/// A visible workspace window a dropped tab could land in.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct DropCandidate {
    pub window: WorkspaceWindow,
    /// The whole window, frame included.
    pub frame: ScreenRect,
    /// Where its page's (0, 0) is.
    pub content_origin: (f64, f64),
    pub scale_factor: f64,
}

/// Decide where a tab released at `cursor` goes. Windows overlap, and the
/// topmost one under the cursor wins: ranked by focus (`focus_order`, least
/// recent first, the remembered list's order), a window never focused last.
pub(crate) fn pick_drop_target(
    source: WorkspaceWindow,
    cursor: (f64, f64),
    candidates: &[DropCandidate],
    focus_order: &[WorkspaceWindow],
) -> TabDropTarget {
    let rank = |window: WorkspaceWindow| {
        focus_order
            .iter()
            .position(|w| *w == window)
            .map_or(-1, |i| i as i64)
    };
    let hit = candidates
        .iter()
        .filter(|c| c.frame.contains(cursor.0, cursor.1))
        .max_by_key(|c| rank(c.window));
    let Some(hit) = hit else {
        return TabDropTarget::Outside {
            screen_x: cursor.0,
            screen_y: cursor.1,
        };
    };
    if hit.window == source {
        return TabDropTarget::Source;
    }
    if hit.window.connection_id() != source.connection_id() {
        return TabDropTarget::OtherServer {
            label: hit.window.label(),
        };
    }
    TabDropTarget::Window {
        label: hit.window.label(),
        client_x: cursor.0 - hit.content_origin.0,
        client_y: cursor.1 - hit.content_origin.1,
        scale_factor: hit.scale_factor,
    }
}

/// Where a tab the calling window's strip let go of outside the window lands:
/// read from the cursor as the drag ends.
///
/// Positions are compared in logical pixels. That is the space the platform
/// reports both in on macOS before scaling them to physical pixels — the
/// cursor by the primary display's scale factor, a window by its own — so
/// each is scaled back by the factor it was scaled with.
#[tauri::command]
pub fn resolve_tab_drop(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<TabDropTarget, AppCommandError> {
    let source = WorkspaceWindow::from_label(window.label()).ok_or_else(|| {
        AppCommandError::invalid_input(format!("{} is not a workspace window", window.label()))
    })?;
    let cursor = app
        .cursor_position()
        .map_err(|e| AppCommandError::window("Failed to read the cursor", e.to_string()))?;
    let primary_scale = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| monitor.scale_factor())
        .unwrap_or(1.0);
    let cursor = (cursor.x / primary_scale, cursor.y / primary_scale);
    let candidates: Vec<DropCandidate> = app
        .webview_windows()
        .into_iter()
        .filter_map(|(label, w)| {
            let workspace = WorkspaceWindow::from_label(&label)?;
            if !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
                return None;
            }
            let scale = w.scale_factor().ok()?;
            let outer = w.outer_position().ok()?;
            let size = w.outer_size().ok()?;
            let inner = w.inner_position().ok()?;
            Some(DropCandidate {
                window: workspace,
                frame: ScreenRect {
                    x: outer.x as f64 / scale,
                    y: outer.y as f64 / scale,
                    width: size.width as f64 / scale,
                    height: size.height as f64 / scale,
                },
                content_origin: (inner.x as f64 / scale, inner.y as f64 / scale),
                scale_factor: scale,
            })
        })
        .collect();
    let focus_order = app
        .try_state::<WorkspaceWindowSession>()
        .map(|session| session.lock().open.clone())
        .unwrap_or_default();
    Ok(pick_drop_target(source, cursor, &candidates, &focus_order))
}

/// Window › New Window (⇧⌘N): an empty extra window of the key window's
/// server, or of the most recently used workspace's when the key window is no
/// workspace (Settings, a commit window).
pub(crate) fn open_new_window_from_menu(app: &AppHandle, key_label: Option<String>) {
    let from_key = key_label.as_deref().and_then(WorkspaceWindow::from_label);
    let source = from_key.or_else(|| {
        app.try_state::<WorkspaceWindowSession>()
            .and_then(|session| {
                session
                    .lock()
                    .open
                    .iter()
                    .rev()
                    .copied()
                    .find(|w| app.get_webview_window(&w.label()).is_some())
            })
    });
    let source = source.unwrap_or(WorkspaceWindow::Local);
    let source_window = app.get_webview_window(&source.label());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let connection = match source.connection_id() {
            None => None,
            Some(id) => {
                let Some(db) = app.try_state::<AppDatabase>() else {
                    return;
                };
                match remote_workspace_connection_service::get(&db.conn, id).await {
                    Ok(Some(connection)) => Some(connection),
                    _ => return,
                }
            }
        };
        let placement = match &source_window {
            Some(w) => {
                let scale = w.scale_factor().unwrap_or(1.0);
                placement_from(
                    w.outer_position()
                        .ok()
                        .map(|p| (p.x as f64 / scale, p.y as f64 / scale)),
                    w.inner_size()
                        .ok()
                        .map(|s| (s.width as f64 / scale, s.height as f64 / scale)),
                    None,
                )
            }
            None => ExtraPlacement::Remembered,
        };
        if let Err(err) = open_extra_window(&app, connection.as_ref(), None, placement) {
            tracing::warn!("[workspace-windows] New Window failed: {}", err.message);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::test_helpers::fresh_in_memory_db;

    const LOCAL: WorkspaceWindow = WorkspaceWindow::Local;

    fn remote(connection_id: i32) -> WorkspaceWindow {
        WorkspaceWindow::Remote { connection_id }
    }

    #[test]
    fn labels_name_the_workspace_windows() {
        assert_eq!(WorkspaceWindow::from_label("main"), Some(LOCAL));
        assert_eq!(
            WorkspaceWindow::from_label("remote-workspace-3"),
            Some(remote(3))
        );
        assert_eq!(LOCAL.label(), "main");
        assert_eq!(remote(12).label(), "remote-workspace-12");
        assert_eq!(
            WorkspaceWindow::from_label(&remote(12).label()),
            Some(remote(12))
        );

        for other in [
            "settings",
            "remote-settings-3",
            "remote-workspace-",
            "remote-workspace-x",
            "remote-workspace-+3",
            "remote-workspace-03",
            "commit-1",
            "pet",
        ] {
            assert_eq!(WorkspaceWindow::from_label(other), None, "{other}");
        }
    }

    #[test]
    fn activation_prefers_the_most_recent_existing_workspace() {
        let mut state = SessionState::default();
        state.mark_open(LOCAL);
        state.mark_open(remote(1));
        state.mark_open(remote(2));
        assert_eq!(state.activation_target(|_| true), Some(remote(2)));
        assert_eq!(
            state.activation_target(|window| window != remote(2)),
            Some(remote(1))
        );
        state.mark_open(LOCAL);
        assert_eq!(state.activation_target(|_| true), Some(LOCAL));
    }

    #[test]
    fn activation_does_not_reopen_a_closed_local_workspace() {
        let mut state = SessionState::default();
        state.mark_open(LOCAL);
        state.mark_open(remote(1));
        state.mark_closed(LOCAL);
        // main still physically exists, hidden to tray; it must stay hidden.
        assert_eq!(state.activation_target(|_| true), Some(remote(1)));
        state.mark_closed(remote(1));
        assert_eq!(state.activation_target(|_| true), Some(LOCAL));
    }

    #[test]
    fn activation_waits_for_a_remote_only_restore() {
        // As `begin_restore` leaves it: the remembered front is still pending.
        let mut state = SessionState {
            pending: vec![remote(1)],
            restoring: true,
            restore_front: Some(remote(1)),
            ..SessionState::default()
        };
        assert_eq!(state.activation_target(|window| window == LOCAL), None);
        state.mark_open(remote(1));
        assert_eq!(state.activation_target(|_| true), Some(remote(1)));
        assert_eq!(state.snapshot(), vec![remote(1)]);
        // Still restoring, but nothing is left pending to wait for: with the
        // restored window closed again, local is the only workspace left.
        state.mark_closed(remote(1));
        assert_eq!(state.activation_target(|_| true), Some(LOCAL));
    }

    #[test]
    fn stored_list_round_trips() {
        let windows = [remote(4), LOCAL, remote(2)];
        let raw = encode_session(&windows, &HashMap::new(), &HashMap::new()).unwrap();
        assert_eq!(
            raw,
            r#"{"version":3,"windows":[{"kind":"remote","connection_id":4,"label":"remote-workspace-4"},{"kind":"local","label":"main"},{"kind":"remote","connection_id":2,"label":"remote-workspace-2"}],"bounds":{}}"#
        );
        assert_eq!(decode_session(&raw).windows, windows);
    }

    #[test]
    fn stored_list_skips_what_it_cannot_read() {
        assert_eq!(decode_session("not json"), Remembered::default());
        assert_eq!(decode_session("{}"), Remembered::default());
        let raw = r#"{"version":7,"windows":[
            {"kind":"remote","connection_id":1},
            {"kind":"hologram","id":9},
            {"kind":"remote"},
            "main",
            {"kind":"local"},
            {"kind":"remote","connection_id":1}
        ]}"#;
        // A window listed twice keeps its later place.
        assert_eq!(decode_session(raw).windows, vec![LOCAL, remote(1)]);
    }

    #[test]
    fn nothing_remembered_opens_the_local_workspace() {
        let plan = plan_restore(&[], |_| true, false, true);
        assert_eq!(
            plan,
            RestorePlan {
                show_local: true,
                local_remembered: false,
                remotes: vec![],
                extras: vec![],
                front: LOCAL,
            }
        );
    }

    #[test]
    fn remote_windows_come_back_with_the_local_one() {
        let plan = plan_restore(&[LOCAL, remote(1), remote(2)], |_| true, false, true);
        assert_eq!(
            plan,
            RestorePlan {
                show_local: true,
                local_remembered: true,
                remotes: vec![1, 2],
                extras: vec![],
                front: remote(2),
            }
        );

        let plan = plan_restore(&[remote(1), remote(2), LOCAL], |_| true, false, true);
        assert_eq!(plan.remotes, vec![1, 2]);
        assert_eq!(plan.front, LOCAL);
    }

    #[test]
    fn a_local_workspace_closed_at_quit_stays_closed() {
        let plan = plan_restore(&[remote(1), remote(2)], |_| true, false, true);
        assert_eq!(
            plan,
            RestorePlan {
                show_local: false,
                local_remembered: false,
                remotes: vec![1, 2],
                extras: vec![],
                front: remote(2),
            }
        );
    }

    #[test]
    fn deleted_connections_are_not_reopened() {
        let plan = plan_restore(&[remote(1), remote(2)], |id| id == 1, false, true);
        assert_eq!(plan.remotes, vec![1]);
        assert_eq!(plan.front, remote(1));

        // With nothing left to reopen, the local workspace opens after all.
        let plan = plan_restore(&[remote(1)], |_| false, false, true);
        assert_eq!(
            plan,
            RestorePlan {
                show_local: true,
                local_remembered: false,
                remotes: vec![],
                extras: vec![],
                front: LOCAL,
            }
        );
    }

    #[test]
    fn a_link_on_the_command_line_opens_the_local_workspace_in_front() {
        let plan = plan_restore(&[remote(1)], |_| true, true, true);
        assert_eq!(
            plan,
            RestorePlan {
                show_local: true,
                local_remembered: false,
                remotes: vec![1],
                extras: vec![],
                front: LOCAL,
            }
        );
    }

    #[test]
    fn the_local_workspace_opens_where_it_could_not_be_brought_back() {
        let plan = plan_restore(&[remote(1)], |_| true, false, false);
        assert_eq!(
            plan,
            RestorePlan {
                show_local: true,
                local_remembered: false,
                remotes: vec![1],
                extras: vec![],
                front: remote(1),
            }
        );
    }

    #[test]
    fn the_list_follows_focus_and_membership() {
        let mut state = SessionState::default();
        assert_eq!(state.mark_open(LOCAL), Change::Membership);
        assert_eq!(state.mark_open(remote(1)), Change::Membership);
        assert_eq!(state.mark_open(remote(1)), Change::None);
        assert_eq!(state.mark_open(LOCAL), Change::Order);
        assert_eq!(state.snapshot(), vec![remote(1), LOCAL]);
        assert_eq!(state.mark_closed(remote(1)), Change::Membership);
        assert_eq!(state.mark_closed(remote(1)), Change::None);
        assert_eq!(state.snapshot(), vec![LOCAL]);
    }

    #[test]
    fn windows_still_being_reopened_are_kept() {
        let mut state = SessionState {
            pending: vec![remote(1), remote(2)],
            ..SessionState::default()
        };
        state.mark_open(LOCAL);
        assert_eq!(state.snapshot(), vec![remote(1), remote(2), LOCAL]);

        state.mark_open(remote(1));
        assert_eq!(state.snapshot(), vec![remote(2), LOCAL, remote(1)]);

        // A user close removes a pending window from the list.
        assert_eq!(state.mark_closed(remote(2)), Change::Membership);
        assert_eq!(state.snapshot(), vec![LOCAL, remote(1)]);
    }

    #[test]
    fn a_failed_reopen_keeps_pending_and_manually_opened_windows() {
        let mut state = SessionState {
            pending: vec![remote(1), remote(2)],
            ..SessionState::default()
        };
        // Remote 2 is opened by hand before its build failure is processed.
        state.mark_open(remote(2));
        state.complete_restore();
        assert_eq!(state.snapshot(), vec![remote(1), remote(2)]);
    }

    #[test]
    fn only_membership_changes_outside_a_restore_are_written() {
        let session = WorkspaceWindowSession::new();
        assert!(session.apply(|state| state.mark_open(LOCAL)));
        assert!(!session.apply(|state| state.mark_open(LOCAL)));
        assert!(session.apply(|state| state.mark_open(remote(1))));
        // Focus alone waits for the next write.
        assert!(!session.apply(|state| state.mark_open(LOCAL)));

        session.lock().restoring = true;
        assert!(!session.apply(|state| state.mark_open(remote(2))));
        assert_eq!(session.lock().snapshot(), vec![remote(1), LOCAL, remote(2)]);
    }

    #[test]
    fn nothing_is_recorded_once_quitting() {
        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(LOCAL));
        session.apply(|state| state.mark_open(remote(1)));

        assert!(session.freeze());
        assert!(!session.freeze(), "the first quit event writes, not both");
        assert!(!session.apply(|state| state.mark_closed(remote(1))));
        assert!(!session.apply(|state| state.mark_closed(LOCAL)));
        assert_eq!(session.lock().snapshot(), vec![LOCAL, remote(1)]);
    }

    #[tokio::test]
    async fn the_list_written_is_the_list_read_back() {
        let db = fresh_in_memory_db().await;
        let one = remote_workspace_connection_service::create(
            &db.conn,
            "one",
            "http://one.example:3080",
            "t1",
            &[],
        )
        .await
        .unwrap();
        let two = remote_workspace_connection_service::create(
            &db.conn,
            "two",
            "http://two.example:3080",
            "t2",
            &[],
        )
        .await
        .unwrap();

        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(remote(two.id)));
        session.apply(|state| state.mark_open(remote(one.id)));
        session.write_latest(&db.conn).await;

        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert!(!restore.show_local());
        assert_eq!(restore.plan.remotes, vec![two.id, one.id]);
        assert_eq!(restore.plan.front, remote(one.id));
        let names: Vec<&str> = restore
            .connections
            .iter()
            .map(|c| c.name.as_str())
            .collect();
        assert_eq!(names, vec!["two", "one"]);

        // A connection deleted before the next launch is not reopened.
        remote_workspace_connection_service::delete(&db.conn, one.id)
            .await
            .unwrap();
        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert_eq!(restore.plan.remotes, vec![two.id]);
        assert_eq!(restore.plan.front, remote(two.id));
    }

    /// The user opens B while A is still being restored. Completing the
    /// background restore keeps B in front and remembers both for the next run.
    #[tokio::test]
    async fn a_window_opened_by_hand_during_the_restore_is_remembered() {
        let db = fresh_in_memory_db().await;
        let a = remote_workspace_connection_service::create(
            &db.conn,
            "a",
            "http://a.example:3080",
            "ta",
            &[],
        )
        .await
        .unwrap();
        let b = remote_workspace_connection_service::create(
            &db.conn,
            "b",
            "http://b.example:3080",
            "tb",
            &[],
        )
        .await
        .unwrap();

        let session = WorkspaceWindowSession::new();
        {
            let mut state = session.lock();
            state.pending = vec![remote(a.id), remote(b.id)];
            state.restoring = true;
            state.restore_front = Some(remote(a.id));
        }
        // B, opened by hand; then A, reopened. A late failed build cannot
        // remove the successfully opened B.
        session.apply(|state| state.mark_shown(remote(b.id)));
        session.apply(|state| state.mark_open(remote(a.id)));
        let front = session.lock().activation_target(|_| true).unwrap();
        assert_eq!(front, remote(b.id));
        session.apply(|state| state.mark_shown(front));
        session.lock().complete_restore();

        assert!(session.freeze());
        session.write_latest(&db.conn).await;

        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert_eq!(restore.plan.remotes, vec![a.id, b.id]);
        assert_eq!(restore.plan.front, remote(b.id));
    }

    #[tokio::test]
    async fn an_offline_remote_shell_survives_quit_but_an_explicit_close_does_not() {
        let db = fresh_in_memory_db().await;
        // Restoring a saved shell must not contact this unreachable host.
        let connection = remote_workspace_connection_service::create(
            &db.conn,
            "offline",
            "http://127.0.0.1:1",
            "token",
            &[],
        )
        .await
        .unwrap();
        let window = remote(connection.id);
        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(window));
        session.freeze();
        session.write_latest(&db.conn).await;
        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert!(!restore.show_local());
        assert_eq!(restore.plan.remotes, vec![connection.id]);

        // A shell closing deliberately while the server remains unavailable
        // still leaves the session. We do not revive every saved connection.
        let closed_session = WorkspaceWindowSession::new();
        closed_session.apply(|state| state.mark_open(window));
        closed_session.apply(|state| state.mark_closed(window));
        closed_session.freeze();
        closed_session.write_latest(&db.conn).await;
        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert!(restore.show_local());
        assert!(restore.plan.remotes.is_empty());
    }

    #[tokio::test]
    async fn an_unchanged_list_is_not_written_again() {
        let db = fresh_in_memory_db().await;
        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(LOCAL));
        session.write_latest(&db.conn).await;
        let written = session.lock().last_written.clone();
        assert!(written.is_some());

        // Overwrite behind the session's back: a write of the same list
        // would put it back, so finding it untouched proves none happened.
        app_metadata_service::upsert_value(&db.conn, SESSION_KEY, "sentinel")
            .await
            .unwrap();
        session.write_latest(&db.conn).await;
        assert_eq!(
            app_metadata_service::get_value(&db.conn, SESSION_KEY)
                .await
                .unwrap()
                .as_deref(),
            Some("sentinel")
        );

        session.apply(|state| state.mark_open(remote(5)));
        session.write_latest(&db.conn).await;
        let stored = app_metadata_service::get_value(&db.conn, SESSION_KEY)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(decode_session(&stored).windows, vec![LOCAL, remote(5)]);
    }

    #[tokio::test]
    async fn a_first_launch_opens_the_local_workspace() {
        let db = fresh_in_memory_db().await;
        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert!(restore.show_local());
        assert!(restore.connections.is_empty());
    }

    #[test]
    fn activation_raises_the_last_existing_workspace() {
        let mut state = SessionState::default();
        state.mark_open(LOCAL);
        state.mark_open(remote(1));
        state.mark_open(remote(2));
        assert_eq!(state.activation_target(|_| true), Some(remote(2)));
        // A close event may still be queued for a window that is already gone.
        assert_eq!(
            state.activation_target(|window| window != remote(2)),
            Some(remote(1))
        );
        state.mark_closed(LOCAL);
        assert_eq!(state.activation_target(|_| true), Some(remote(2)));
        state.mark_shown(LOCAL);
        assert_eq!(state.activation_target(|_| true), Some(LOCAL));
        state.mark_closed(remote(1));
        state.mark_closed(remote(2));
        state.mark_closed(LOCAL);
        assert_eq!(state.activation_target(|_| true), Some(LOCAL));
        assert_eq!(state.activation_target(|_| false), None);
    }

    #[test]
    fn activation_during_restore_waits_for_remote_but_honors_explicit_local_open() {
        let mut state = SessionState {
            open: vec![LOCAL],
            pending: vec![remote(1)],
            restoring: true,
            restore_front: Some(remote(1)),
            ..SessionState::default()
        };
        for _ in 0..3 {
            assert_eq!(state.activation_target(|window| window == LOCAL), None);
        }
        state.mark_shown(LOCAL);
        state.mark_open(remote(1)); // background build completes
        assert_eq!(state.activation_target(|_| true), Some(LOCAL));
        state.complete_restore();
    }

    #[test]
    fn closing_local_during_restore_cancels_its_front_window_request() {
        let mut state = SessionState {
            pending: vec![remote(1)],
            restoring: true,
            restore_front: Some(remote(1)),
            ..SessionState::default()
        };
        state.mark_shown(LOCAL);
        state.mark_closed(LOCAL);
        // `main` is still a native window, hidden to the tray. Its previous
        // explicit-open request must not show it again at the end of restore.
        assert_eq!(state.activation_target(|window| window == LOCAL), None);
        state.mark_open(remote(1));
        assert_eq!(state.activation_target(|_| true), Some(remote(1)));
    }

    #[test]
    fn closing_a_window_during_restore_does_not_resurrect_it() {
        let mut state = SessionState {
            pending: vec![remote(1)],
            restoring: true,
            ..SessionState::default()
        };
        assert!(state.should_reopen(remote(1)));
        state.mark_open(remote(1));
        state.mark_closed(remote(1));
        assert!(!state.should_reopen(remote(1)));
        state.pending.push(remote(2));
        state.frozen = true;
        assert!(!state.should_reopen(remote(2)));
    }

    #[tokio::test]
    async fn a_failed_restore_is_retried_after_quit_without_storing_credentials() {
        let db = fresh_in_memory_db().await;
        let remote = remote_workspace_connection_service::create(
            &db.conn,
            "offline",
            "http://offline.example:3080",
            "private-token-sentinel",
            &[],
        )
        .await
        .unwrap();
        let session = WorkspaceWindowSession::new();
        session.lock().pending = vec![WorkspaceWindow::Remote {
            connection_id: remote.id,
        }];
        session.lock().restoring = true;
        session.apply(|state| state.mark_shown(LOCAL)); // native build failed
        session.lock().complete_restore();
        session.freeze();
        session.write_latest(&db.conn).await;
        let raw = app_metadata_service::get_value(&db.conn, SESSION_KEY)
            .await
            .unwrap()
            .unwrap();
        assert!(!raw.contains("private-token-sentinel"));
        assert!(!raw.contains("offline.example"));
        let restored = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert_eq!(restored.plan.remotes, vec![remote.id]);
    }

    // --- the launch plan, `main`'s restore flags, and resurfacing ---------

    use super::WindowPresence::{Hidden, Minimized, Visible};

    #[test]
    fn a_windowed_launch_builds_main_quick_ask_and_the_shortcuts() {
        let plan = plan_startup(false);
        assert!(plan.build_main && plan.builds_any_window(), "{plan:?}");
        assert!(plan.prebuild_quick_ask);
        assert!(plan.register_shortcuts);
    }

    /// A windowless launch builds no window of any kind and registers no
    /// shortcut.
    #[test]
    fn a_windowless_launch_builds_no_window_at_all() {
        let plan = plan_startup(true);
        assert!(!plan.builds_any_window(), "{plan:?}");
        assert!(!plan.build_main);
        assert!(!plan.prebuild_quick_ask);
        assert!(!plan.register_shortcuts);
    }

    fn plan(show_local: bool, remotes: &[i32], front: WorkspaceWindow) -> RestorePlan {
        RestorePlan {
            show_local,
            local_remembered: false,
            remotes: remotes.to_vec(),
            extras: vec![],
            front,
        }
    }

    /// The launch with the startup workspace set, as `load_restore` and
    /// `Restore::lead_with_remote` plan it.
    fn plan_launch(
        remembered: &[WorkspaceWindow],
        startup: i32,
        local_can_hide: bool,
    ) -> RestorePlan {
        plan_lead_with_remote(
            plan_restore(remembered, |_| true, false, local_can_hide),
            startup,
            false,
            local_can_hide,
        )
    }

    #[test]
    fn a_startup_workspace_opens_in_front_with_main_hidden_behind_it() {
        assert_eq!(
            plan_lead_with_remote(plan(true, &[], LOCAL), 7, false, true),
            plan(false, &[7], remote(7))
        );
        // The same from an empty list: a first launch, or every window closed.
        assert_eq!(plan_launch(&[], 7, true), plan(false, &[7], remote(7)));
    }

    /// Both the local window and the startup workspace were open at the quit:
    /// both come back, with the one that had focus in front. Before, the
    /// startup workspace hid `main` whatever the last quit left.
    #[test]
    fn a_local_window_open_at_quit_comes_back_with_the_startup_workspace() {
        let launch = plan_launch(&[LOCAL, remote(1)], 1, true);
        assert!(launch.show_local, "{launch:?}");
        assert_eq!(launch.remotes, vec![1]);
        assert_eq!(launch.front, remote(1));

        let launch = plan_launch(&[remote(1), LOCAL], 1, true);
        assert!(launch.show_local, "{launch:?}");
        assert_eq!(launch.front, LOCAL);
    }

    /// The startup workspace was closed before the quit: it opens anyway (it
    /// is what the preference asks for), in front, next to what was open.
    #[test]
    fn a_startup_workspace_closed_at_quit_opens_in_front_of_the_rest() {
        let launch = plan_launch(&[LOCAL, remote(3)], 7, true);
        assert!(launch.show_local, "{launch:?}");
        assert_eq!(launch.remotes, vec![3, 7]);
        assert_eq!(launch.front, remote(7));
    }

    /// The remembered windows come back in their order, the one that had
    /// focus in front; the startup workspace is one of them already.
    #[test]
    fn a_startup_workspace_open_at_quit_keeps_the_remembered_order() {
        assert_eq!(
            plan_lead_with_remote(plan(true, &[7, 3], remote(3)), 7, false, true),
            plan(false, &[7, 3], remote(3))
        );
        // `main` closed to the tray at the quit stays closed.
        let launch = plan_launch(&[remote(7), remote(3)], 7, true);
        assert!(!launch.show_local, "{launch:?}");
        assert_eq!(launch.front, remote(3));
    }

    /// A `codeg://` link to a local conversation names the local workspace;
    /// opening a remote window over it would bury what the link asked for.
    #[test]
    fn a_link_to_a_local_conversation_wins_over_the_startup_workspace() {
        let restored = plan(true, &[3], LOCAL);
        assert_eq!(
            plan_lead_with_remote(restored.clone(), 7, true, true),
            restored
        );
    }

    /// Linux, or a tray that failed to install: nothing could bring a hidden
    /// `main` back, so it stays on screen under the remote window.
    #[test]
    fn without_a_usable_tray_main_stays_on_screen() {
        assert_eq!(
            plan_lead_with_remote(plan(true, &[], LOCAL), 7, false, false),
            plan(true, &[7], remote(7))
        );
    }

    #[test]
    fn closing_the_last_remote_window_shows_a_hidden_main() {
        assert!(main_needs_resurfacing(0, Some(Hidden)));
    }

    #[test]
    fn main_is_left_alone_while_it_has_another_way_back() {
        // Another remote workspace window is still open.
        assert!(!main_needs_resurfacing(1, Some(Hidden)));
        // Already on screen, or in the dock / taskbar.
        assert!(!main_needs_resurfacing(0, Some(Visible)));
        assert!(!main_needs_resurfacing(0, Some(Minimized)));
        // Closed on purpose.
        assert!(!main_needs_resurfacing(0, None));
    }

    #[test]
    fn a_visible_main_takes_its_maximized_and_fullscreen_states() {
        assert!(takes_window_mode(true));
    }

    /// Maximizing or going fullscreen would put a hidden `main` on screen.
    #[test]
    fn a_hidden_main_comes_back_at_its_frame_only() {
        assert!(!takes_window_mode(false));
    }

    /// The plugin keeps every window flag but decorations, which are a
    /// per-platform decision, for the windows it still restores.
    #[test]
    fn the_window_state_plugin_restores_everything_but_decorations() {
        assert!(WINDOW_STATE_FLAGS.contains(StateFlags::VISIBLE));
        assert!(WINDOW_STATE_FLAGS.contains(StateFlags::SIZE.union(StateFlags::POSITION)));
        assert!(!WINDOW_STATE_FLAGS.contains(StateFlags::DECORATIONS));
    }

    // --- extra windows ------------------------------------------------------

    fn local_extra(window_id: u32) -> WorkspaceWindow {
        WorkspaceWindow::LocalExtra { window_id }
    }

    fn remote_extra(connection_id: i32, window_id: u32) -> WorkspaceWindow {
        WorkspaceWindow::RemoteExtra {
            connection_id,
            window_id,
        }
    }

    #[test]
    fn extra_windows_come_back_with_their_workspaces() {
        let remembered = [LOCAL, local_extra(5), remote(1), remote_extra(1, 9)];
        let plan = plan_restore(&remembered, |_| true, false, true);
        assert_eq!(
            plan,
            RestorePlan {
                show_local: true,
                local_remembered: true,
                remotes: vec![1],
                extras: vec![local_extra(5), remote_extra(1, 9)],
                front: remote_extra(1, 9),
            }
        );
    }

    #[test]
    fn a_deleted_connection_takes_its_extra_windows_with_it() {
        let remembered = [remote(1), remote_extra(1, 9), remote_extra(2, 4)];
        let plan = plan_restore(&remembered, |id| id == 2, false, true);
        assert!(plan.remotes.is_empty());
        assert_eq!(plan.extras, vec![remote_extra(2, 4)]);
        assert_eq!(plan.front, remote_extra(2, 4));
        assert!(!plan.show_local);
    }

    /// `main` closed to the tray at quit while an extra local window stayed
    /// open: the extra window comes back, `main` stays hidden behind it.
    #[test]
    fn an_extra_window_alone_keeps_a_closed_main_hidden() {
        let plan = plan_restore(&[local_extra(5)], |_| true, false, true);
        assert_eq!(
            plan,
            RestorePlan {
                show_local: false,
                local_remembered: false,
                remotes: vec![],
                extras: vec![local_extra(5)],
                front: local_extra(5),
            }
        );
        // Nothing could bring `main` back: it stays on screen.
        assert!(plan_restore(&[local_extra(5)], |_| true, false, false).show_local);
    }

    #[test]
    fn the_stored_list_keeps_extra_windows() {
        let windows = [LOCAL, local_extra(5), remote(1), remote_extra(1, 9)];
        let raw = encode_session(&windows, &HashMap::new(), &HashMap::new()).unwrap();
        assert_eq!(decode_session(&raw).windows, windows);
        assert!(raw.contains(r#"{"kind":"local_extra","window_id":5,"label":"workspace-5"}"#));
    }

    #[test]
    fn closing_an_extra_window_drops_it_from_the_list() {
        let mut state = SessionState::default();
        state.mark_open(LOCAL);
        assert_eq!(state.mark_open(local_extra(5)), Change::Membership);
        assert_eq!(state.activation_target(|_| true), Some(local_extra(5)));
        assert_eq!(state.mark_closed(local_extra(5)), Change::Membership);
        assert_eq!(state.snapshot(), vec![LOCAL]);
    }

    #[tokio::test]
    async fn extra_windows_of_a_saved_connection_are_reopened_with_it() {
        let db = fresh_in_memory_db().await;
        let box_ = remote_workspace_connection_service::create(
            &db.conn,
            "box",
            "http://box.example:3080",
            "t",
            &[],
        )
        .await
        .unwrap();
        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(remote(box_.id)));
        session.apply(|state| state.mark_open(remote_extra(box_.id, 77)));
        session.apply(|state| state.mark_open(local_extra(3)));
        session.write_latest(&db.conn).await;

        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert!(!restore.show_local());
        assert_eq!(restore.plan.remotes, vec![box_.id]);
        assert_eq!(
            restore.plan.extras,
            vec![remote_extra(box_.id, 77), local_extra(3)]
        );
        assert_eq!(restore.plan.front, local_extra(3));
        assert_eq!(
            restore
                .extra_connections
                .get(&box_.id)
                .map(|c| c.name.as_str()),
            Some("box")
        );
    }

    #[test]
    fn a_handoff_is_taken_once() {
        park_handoff("workspace-123456", serde_json::json!({"transferId": "t"}));
        assert_eq!(
            take_handoff("workspace-123456"),
            Some(serde_json::json!({"transferId": "t"}))
        );
        assert_eq!(take_handoff("workspace-123456"), None);
        assert_eq!(take_handoff("workspace-654321"), None);
    }

    #[test]
    fn a_window_id_is_never_zero_or_taken() {
        // Every id below 2^31 is in use: what is drawn has to come above.
        let taken = |id: u32| id < 0x8000_0000;
        for _ in 0..64 {
            let id = draw_window_id(taken);
            assert_ne!(id, 0);
            assert!(!taken(id));
        }
    }

    #[test]
    fn a_new_window_cascades_from_its_source_or_lands_at_the_drop() {
        assert_eq!(
            placement_from(Some((100.0, 80.0)), Some((1000.0, 700.0)), None),
            ExtraPlacement::At {
                x: 128.0,
                y: 108.0,
                width: 1000.0,
                height: 700.0
            }
        );
        assert_eq!(
            placement_from(
                Some((100.0, 80.0)),
                Some((1000.0, 700.0)),
                Some(ScreenPoint { x: 900.0, y: 500.0 })
            ),
            ExtraPlacement::At {
                x: 900.0 - DROP_OFFSET.0,
                y: 500.0 - DROP_OFFSET.1,
                width: 1000.0,
                height: 700.0
            }
        );
        // Never off the top-left of the screen.
        assert_eq!(
            placement_from(None, None, Some(ScreenPoint { x: 10.0, y: 5.0 })),
            ExtraPlacement::At {
                x: 0.0,
                y: 0.0,
                width: WORKSPACE_WINDOW_SIZE.0,
                height: WORKSPACE_WINDOW_SIZE.1
            }
        );
        assert_eq!(placement_from(None, None, None), ExtraPlacement::Remembered);
    }

    fn candidate(window: WorkspaceWindow, x: f64, y: f64) -> DropCandidate {
        DropCandidate {
            window,
            frame: ScreenRect {
                x,
                y,
                width: 800.0,
                height: 600.0,
            },
            content_origin: (x, y),
            scale_factor: 2.0,
        }
    }

    #[test]
    fn a_tab_dropped_on_a_window_of_its_server_goes_there() {
        let candidates = [
            candidate(LOCAL, 0.0, 0.0),
            candidate(local_extra(5), 1000.0, 0.0),
        ];
        assert_eq!(
            pick_drop_target(LOCAL, (1100.0, 40.0), &candidates, &[local_extra(5), LOCAL]),
            TabDropTarget::Window {
                label: "workspace-5".to_string(),
                client_x: 100.0,
                client_y: 40.0,
                scale_factor: 2.0,
            }
        );
    }

    #[test]
    fn a_tab_dropped_on_nothing_of_ours_opens_a_window_there() {
        let candidates = [candidate(LOCAL, 0.0, 0.0)];
        assert_eq!(
            pick_drop_target(LOCAL, (2000.0, 900.0), &candidates, &[LOCAL]),
            TabDropTarget::Outside {
                screen_x: 2000.0,
                screen_y: 900.0
            }
        );
    }

    #[test]
    fn overlapping_windows_go_to_the_one_focused_last() {
        let candidates = [
            candidate(local_extra(5), 0.0, 0.0),
            candidate(local_extra(6), 100.0, 100.0),
        ];
        let order = [local_extra(6), local_extra(5), LOCAL];
        let target = pick_drop_target(LOCAL, (300.0, 300.0), &candidates, &order);
        assert!(
            matches!(&target, TabDropTarget::Window { label, .. } if label == "workspace-5"),
            "{target:?}"
        );
    }

    #[test]
    fn another_servers_window_or_the_source_itself_takes_nothing() {
        let candidates = [
            candidate(remote(1), 0.0, 0.0),
            candidate(local_extra(5), 1000.0, 0.0),
        ];
        assert_eq!(
            pick_drop_target(local_extra(5), (100.0, 100.0), &candidates, &[]),
            TabDropTarget::OtherServer {
                label: "remote-workspace-1".to_string()
            }
        );
        assert_eq!(
            pick_drop_target(local_extra(5), (1100.0, 100.0), &candidates, &[]),
            TabDropTarget::Source
        );
        // A remote window's extra window is the same server.
        let remote_candidates = [candidate(remote_extra(1, 2), 0.0, 0.0)];
        assert!(matches!(
            pick_drop_target(remote(1), (10.0, 10.0), &remote_candidates, &[]),
            TabDropTarget::Window { .. }
        ));
    }

    #[test]
    fn a_drop_target_reads_as_the_page_expects() {
        let json = serde_json::to_value(TabDropTarget::Window {
            label: "workspace-5".to_string(),
            client_x: 1.0,
            client_y: 2.0,
            scale_factor: 2.0,
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({"kind": "window", "label": "workspace-5",
                "clientX": 1.0, "clientY": 2.0, "scaleFactor": 2.0})
        );
        assert_eq!(
            serde_json::to_value(TabDropTarget::Source).unwrap(),
            serde_json::json!({"kind": "self"})
        );
        assert_eq!(
            serde_json::to_value(TabDropTarget::OtherServer {
                label: "x".to_string()
            })
            .unwrap(),
            serde_json::json!({"kind": "otherServer", "label": "x"})
        );
        assert_eq!(
            serde_json::to_value(TabDropTarget::Outside {
                screen_x: 3.0,
                screen_y: 4.0
            })
            .unwrap(),
            serde_json::json!({"kind": "outside", "screenX": 3.0, "screenY": 4.0})
        );
    }

    // --- where the windows sit -------------------------------------------

    use crate::commands::workspace_window_bounds::DisplayRef;

    fn laptop() -> Display {
        Display {
            name: Some("Built-in Retina Display".into()),
            frame: Rect {
                x: 0.0,
                y: 0.0,
                width: 1728.0,
                height: 1117.0,
            },
            work_area: Rect {
                x: 0.0,
                y: 37.0,
                width: 1728.0,
                height: 1080.0,
            },
            scale: 2.0,
            primary: true,
        }
    }

    fn at(x: f64, y: f64, width: f64, height: f64) -> WindowBounds {
        WindowBounds {
            x,
            y,
            width,
            height,
            maximized: false,
            fullscreen: false,
            display: Some(laptop().to_ref()),
        }
    }

    fn legacy(x: i32, y: i32, width: u32, height: u32) -> LegacyWindowState {
        LegacyWindowState {
            width,
            height,
            x,
            y,
            prev_x: x,
            prev_y: y,
            ..LegacyWindowState::default()
        }
    }

    fn observed(x: f64, y: f64, width: f64, height: f64) -> Observed {
        Observed {
            frame: Some(Rect {
                x,
                y,
                width,
                height,
            }),
            maximized: false,
            fullscreen: false,
        }
    }

    #[test]
    fn the_stored_list_keeps_where_each_window_sits() {
        let windows = [LOCAL, remote(1), remote_extra(1, 9)];
        let bounds: HashMap<WorkspaceWindow, WindowBounds> = [
            (LOCAL, at(100.0, 60.0, 1200.0, 800.0)),
            (remote(1), at(300.0, 80.0, 1400.0, 900.0)),
            (
                remote_extra(1, 9),
                WindowBounds {
                    maximized: true,
                    ..at(10.0, 40.0, 1000.0, 700.0)
                },
            ),
        ]
        .into_iter()
        .collect();
        let raw = encode_session(&windows, &bounds, &HashMap::new()).unwrap();
        assert!(raw.starts_with(r#"{"version":3,"#), "{raw}");
        assert!(
            raw.contains(r#""remote-workspace-1-9":{"x":10.0,"y":40.0,"width":1000.0,"height":700.0,"maximized":true"#),
            "{raw}"
        );
        assert_eq!(
            decode_session(&raw),
            Remembered {
                windows: windows.to_vec(),
                bounds,
                ..Remembered::default()
            }
        );
    }

    /// The list a build before this one wrote: the windows, no bounds.
    #[test]
    fn a_version_1_list_reads_as_windows_without_bounds() {
        let raw =
            r#"{"version":1,"windows":[{"kind":"local"},{"kind":"remote","connection_id":1}]}"#;
        assert_eq!(
            decode_session(raw),
            Remembered {
                windows: vec![LOCAL, remote(1)],
                ..Remembered::default()
            }
        );
    }

    /// What a build that only knows version 1 does with a version 2 entry:
    /// it reads the window by its kind and ids, and ignores the label.
    #[test]
    fn a_version_2_entry_still_reads_as_a_window_for_an_older_build() {
        let raw = encode_session(&[remote_extra(3, 7)], &HashMap::new(), &HashMap::new()).unwrap();
        let value: serde_json::Value = serde_json::from_str(&raw).unwrap();
        let entry = value["windows"][0].clone();
        assert_eq!(
            serde_json::from_value::<WorkspaceWindow>(entry).unwrap(),
            remote_extra(3, 7)
        );
    }

    #[test]
    fn bounds_that_cannot_be_read_or_built_with_are_skipped() {
        let raw = r#"{"version":2,"windows":[{"kind":"local","label":"main"}],"bounds":{
            "main":{"x":1,"y":2,"width":300,"height":400},
            "settings":{"x":1,"y":2,"width":300,"height":400},
            "remote-workspace-2":{"x":"left"},
            "workspace-5":{"x":1,"y":2,"width":0,"height":400}
        }}"#;
        let remembered = decode_session(raw);
        assert_eq!(remembered.windows, vec![LOCAL]);
        assert_eq!(remembered.bounds.len(), 1);
        assert_eq!(remembered.bounds[&LOCAL].width, 300.0);

        let empty: HashMap<WorkspaceWindow, WindowBounds> =
            [(LOCAL, at(0.0, 0.0, 0.0, 0.0))].into_iter().collect();
        let raw = encode_session(&[LOCAL], &empty, &HashMap::new()).unwrap();
        assert!(raw.ends_with(r#""bounds":{}}"#), "{raw}");
    }

    /// The first launch of this build: the windows come from the version 1
    /// list, where they sat from the window-state plugin's file.
    #[tokio::test]
    async fn a_version_1_list_takes_its_bounds_from_the_window_state_plugin() {
        let db = fresh_in_memory_db().await;
        let box_ = remote_workspace_connection_service::create(
            &db.conn,
            "box",
            "http://box.example:3080",
            "t",
            &[],
        )
        .await
        .unwrap();
        let raw = format!(
            r#"{{"version":1,"windows":[{{"kind":"local"}},{{"kind":"remote","connection_id":{id}}},{{"kind":"remote_extra","connection_id":{id},"window_id":9}}]}}"#,
            id = box_.id
        );
        app_metadata_service::upsert_value(&db.conn, SESSION_KEY, &raw)
            .await
            .unwrap();
        let plugin: HashMap<String, LegacyWindowState> = [
            ("main".to_string(), legacy(436, 100, 2584, 2100)),
            (remote(box_.id).label(), legacy(16, 66, 3424, 2168)),
            (
                remote_extra(box_.id, 9).label(),
                legacy(200, 200, 2000, 1400),
            ),
            // Closed before the quit: never comes back, so takes nothing.
            ("workspace-44".to_string(), legacy(0, 0, 2000, 1400)),
            // Not a workspace window.
            ("settings".to_string(), legacy(648, 450, 2160, 1400)),
            // A connection deleted since.
            ("remote-workspace-999".to_string(), legacy(0, 0, 2000, 1400)),
        ]
        .into_iter()
        .collect();

        let restore = load_restore(&db.conn, false, true, &plugin, &[laptop()]).await;
        assert_eq!(restore.plan.remotes, vec![box_.id]);
        assert_eq!(restore.plan.extras, vec![remote_extra(box_.id, 9)]);
        let mut labels: Vec<String> = restore.bounds.keys().map(|w| w.label()).collect();
        labels.sort();
        assert_eq!(
            labels,
            vec![
                "main".to_string(),
                remote(box_.id).label(),
                remote_extra(box_.id, 9).label()
            ]
        );
        let main = &restore.bounds[&LOCAL];
        assert_eq!(
            (main.x, main.y, main.width, main.height),
            (218.0, 50.0, 1292.0, 1050.0)
        );
        assert_eq!(restore.bounds[&remote(box_.id)].width, 1712.0);
    }

    /// Once the list has bounds of its own, the plugin's are not read over
    /// them.
    #[test]
    fn the_lists_own_bounds_win_over_the_plugins() {
        let remembered = Remembered {
            windows: vec![LOCAL],
            bounds: [(LOCAL, at(100.0, 60.0, 1200.0, 800.0))]
                .into_iter()
                .collect(),
            ..Remembered::default()
        };
        let plugin: HashMap<String, LegacyWindowState> =
            [("main".to_string(), legacy(0, 0, 3000, 2000))]
                .into_iter()
                .collect();
        let merged = merge_bounds(&remembered, &plugin, &[laptop()], |_| true);
        assert_eq!(merged[&LOCAL], at(100.0, 60.0, 1200.0, 800.0));
    }

    /// A primary window keeps its place while closed (`main` hidden to the
    /// tray, a remote window closed), so it comes back there when opened
    /// again; an extra window never comes back, so its place goes.
    #[test]
    fn a_closed_primary_window_keeps_its_place_and_an_extra_one_does_not() {
        let mut state = SessionState::default();
        for window in [LOCAL, remote(1), local_extra(5)] {
            state.mark_open(window);
            state.note_bounds(window, observed(100.0, 60.0, 1200.0, 800.0), &[laptop()]);
        }
        state.mark_closed(LOCAL);
        state.mark_closed(remote(1));
        state.mark_closed(local_extra(5));
        assert!(state.bounds.contains_key(&LOCAL));
        assert!(state.bounds.contains_key(&remote(1)));
        assert!(!state.bounds.contains_key(&local_extra(5)));

        // A late read of a window closed meanwhile does not bring it back.
        state.note_bounds(
            local_extra(5),
            observed(1.0, 2.0, 500.0, 600.0),
            &[laptop()],
        );
        assert!(!state.bounds.contains_key(&local_extra(5)));
    }

    #[test]
    fn a_maximized_window_keeps_its_normal_frame_and_display() {
        let mut state = SessionState::default();
        state.mark_open(local_extra(5));
        state.note_bounds(
            local_extra(5),
            observed(100.0, 60.0, 1200.0, 800.0),
            &[laptop()],
        );
        let maximized = Observed {
            frame: None,
            maximized: true,
            fullscreen: false,
        };
        state.note_bounds(local_extra(5), maximized, &[laptop()]);
        assert_eq!(
            state.bounds[&local_extra(5)],
            WindowBounds {
                maximized: true,
                ..at(100.0, 60.0, 1200.0, 800.0)
            }
        );
        assert_eq!(
            state.bounds[&local_extra(5)].display,
            Some(DisplayRef {
                name: Some("Built-in Retina Display".into()),
                x: 0.0,
                y: 0.0,
                width: 1728.0,
                height: 1117.0,
                scale: 2.0,
            })
        );
    }

    /// A crash or a force quit keeps what was last written: membership at
    /// once, focus and frames once they settle.
    #[test]
    fn focus_and_moves_are_written_once_they_settle() {
        let session = WorkspaceWindowSession::new();
        assert_eq!(
            session.apply_change(|state| state.mark_open(LOCAL)),
            Change::Membership
        );
        assert_eq!(
            session.apply_change(|state| state.mark_open(remote(1))),
            Change::Membership
        );
        // Focus back on `main`: written once it settles, not dropped.
        assert_eq!(
            session.apply_change(|state| state.mark_open(LOCAL)),
            Change::Order
        );
        // While restoring, even a window opening waits for the restore's end.
        session.lock().restoring = true;
        assert_eq!(
            session.apply_change(|state| state.mark_open(remote(2))),
            Change::Order
        );
        session.lock().restoring = false;
        // Once quitting, nothing is recorded.
        session.freeze();
        assert_eq!(
            session.apply_change(|state| state.mark_closed(remote(1))),
            Change::None
        );
    }

    #[test]
    fn the_settled_write_waits_for_the_last_change() {
        let session = WorkspaceWindowSession::new();
        let start = Instant::now();
        assert!(
            session.defer_settled_write(start),
            "the first change starts a timer"
        );
        assert!(!session.defer_settled_write(start + Duration::from_millis(400)));
        // Due a full settle after the last change, not the first.
        assert_eq!(
            session.settle_wait(start + Duration::from_millis(1000)),
            Some(Duration::from_millis(400))
        );
        assert_eq!(
            session.settle_wait(start + Duration::from_millis(1400)),
            None
        );
        // The timer is done: the next change starts another.
        assert!(session.defer_settled_write(start + Duration::from_millis(2000)));
    }

    #[tokio::test]
    async fn moving_a_window_rewrites_the_list() {
        let db = fresh_in_memory_db().await;
        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(LOCAL));
        session
            .lock()
            .note_bounds(LOCAL, observed(100.0, 60.0, 1200.0, 800.0), &[laptop()]);
        session.write_latest(&db.conn).await;
        session
            .lock()
            .note_bounds(LOCAL, observed(400.0, 90.0, 1200.0, 800.0), &[laptop()]);
        session.write_latest(&db.conn).await;

        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[laptop()]).await;
        assert!(restore.show_local());
        assert_eq!(restore.bounds[&LOCAL].x, 400.0);
    }

    /// An extra window of a remote server comes back by itself: its server's
    /// primary window had been closed before the quit.
    #[tokio::test]
    async fn an_extra_remote_window_comes_back_without_its_primary() {
        let db = fresh_in_memory_db().await;
        let box_ = remote_workspace_connection_service::create(
            &db.conn,
            "box",
            "http://box.example:3080",
            "t",
            &[],
        )
        .await
        .unwrap();
        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(LOCAL));
        session.apply(|state| state.mark_open(remote(box_.id)));
        session.apply(|state| state.mark_open(remote_extra(box_.id, 9)));
        session.apply(|state| state.mark_closed(remote(box_.id)));
        session.freeze();
        session.write_latest(&db.conn).await;

        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert!(restore.show_local());
        assert!(restore.plan.remotes.is_empty());
        assert_eq!(restore.plan.extras, vec![remote_extra(box_.id, 9)]);
        assert_eq!(restore.plan.front, remote_extra(box_.id, 9));
        assert!(restore.extra_connections.contains_key(&box_.id));
    }

    /// The launch preference's connection joins the connections to reopen in
    /// the plan's order, once.
    #[tokio::test]
    async fn the_startup_workspace_is_reopened_once_in_the_plans_order() {
        let db = fresh_in_memory_db().await;
        let one = remote_workspace_connection_service::create(
            &db.conn,
            "one",
            "http://one.example:3080",
            "t1",
            &[],
        )
        .await
        .unwrap();
        let two = remote_workspace_connection_service::create(
            &db.conn,
            "two",
            "http://two.example:3080",
            "t2",
            &[],
        )
        .await
        .unwrap();
        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(remote(one.id)));
        session.apply(|state| state.mark_open(LOCAL));
        session.apply(|state| state.mark_open(remote(two.id)));
        session.write_latest(&db.conn).await;

        // Open at the quit: the remembered order stands, `main` shows.
        let mut restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        restore.lead_with_remote(one.clone(), false, true);
        let ids: Vec<i32> = restore.connections.iter().map(|c| c.id).collect();
        assert_eq!(ids, vec![one.id, two.id]);
        assert!(restore.show_local());
        assert_eq!(restore.plan.front, remote(two.id));

        // Closed before the quit: it opens, last, in front.
        session.apply(|state| state.mark_closed(remote(one.id)));
        session.write_latest(&db.conn).await;
        let mut restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        restore.lead_with_remote(one.clone(), false, true);
        let ids: Vec<i32> = restore.connections.iter().map(|c| c.id).collect();
        assert_eq!(ids, vec![two.id, one.id]);
        assert_eq!(restore.plan.front, remote(one.id));
        assert!(restore.show_local());
    }

    // --- what the windows are called ---------------------------------------

    fn named(name: &str, color: Option<&str>) -> WindowAppearance {
        WindowAppearance::normalized(name, color)
    }

    #[test]
    fn the_stored_list_keeps_what_each_window_is_called() {
        let windows = [LOCAL, remote(1), local_extra(5)];
        let appearance: HashMap<WorkspaceWindow, WindowAppearance> = [
            (LOCAL, named("Projects A", Some("blue"))),
            (local_extra(5), named("Needs C", None)),
            (remote(1), named("", Some("orange"))),
        ]
        .into_iter()
        .collect();
        let raw = encode_session(&windows, &HashMap::new(), &appearance).unwrap();
        assert!(raw.starts_with(r#"{"version":3,"#), "{raw}");
        assert!(
            raw.contains(r#""appearance":{"main":{"name":"Projects A","color":"blue"},"remote-workspace-1":{"name":"","color":"orange"},"workspace-5":{"name":"Needs C","color":null}}"#),
            "{raw}"
        );
        assert_eq!(
            decode_session(&raw),
            Remembered {
                windows: windows.to_vec(),
                appearance,
                ..Remembered::default()
            }
        );
    }

    /// Nobody named a window: the row reads as it did before names existed.
    #[test]
    fn no_names_leave_no_trace_in_the_stored_list() {
        let empty: HashMap<WorkspaceWindow, WindowAppearance> =
            [(LOCAL, WindowAppearance::default())].into_iter().collect();
        let raw = encode_session(&[LOCAL], &HashMap::new(), &empty).unwrap();
        assert!(!raw.contains("appearance"), "{raw}");
        assert!(raw.ends_with(r#""bounds":{}}"#), "{raw}");
    }

    /// The list fork.263 wrote (version 2, no names) loads as before: every
    /// window, every frame, no names.
    #[test]
    fn a_version_2_list_reads_as_windows_without_names() {
        let raw = r#"{"version":2,"windows":[{"kind":"local","label":"main"},{"kind":"local_extra","window_id":5,"label":"workspace-5"}],"bounds":{
            "main":{"x":1,"y":2,"width":300,"height":400}
        }}"#;
        let remembered = decode_session(raw);
        assert_eq!(remembered.windows, vec![LOCAL, local_extra(5)]);
        assert_eq!(remembered.bounds.len(), 1);
        assert!(remembered.appearance.is_empty());
    }

    /// What a build that knows only version 2 does with a version 3 row: the
    /// windows and their frames, the names ignored.
    #[test]
    fn a_version_3_list_still_reads_for_a_version_2_build() {
        #[derive(Deserialize)]
        struct Version2 {
            windows: Vec<WorkspaceWindow>,
            bounds: HashMap<String, WindowBounds>,
        }
        let appearance: HashMap<WorkspaceWindow, WindowAppearance> =
            [(LOCAL, named("Projects A", Some("red")))].into_iter().collect();
        let bounds: HashMap<WorkspaceWindow, WindowBounds> =
            [(LOCAL, at(100.0, 60.0, 1200.0, 800.0))].into_iter().collect();
        let raw = encode_session(&[LOCAL], &bounds, &appearance).unwrap();
        let old: Version2 = serde_json::from_str(&raw).unwrap();
        assert_eq!(old.windows, vec![LOCAL]);
        assert_eq!(old.bounds["main"], at(100.0, 60.0, 1200.0, 800.0));
    }

    #[test]
    fn names_that_cannot_be_read_are_skipped_and_the_rest_cleaned() {
        let raw = r#"{"version":3,"windows":[{"kind":"local","label":"main"}],"bounds":{},"appearance":{
            "main":{"name":"  Projects\nA ","color":"chartreuse"},
            "settings":{"name":"Not a workspace"},
            "remote-workspace-2":"blue",
            "workspace-5":{"name":"   ","color":null}
        }}"#;
        let remembered = decode_session(raw);
        assert_eq!(remembered.appearance.len(), 1);
        assert_eq!(remembered.appearance[&LOCAL], named("Projects A", None));
    }

    #[test]
    fn naming_a_window_is_written_and_clearing_it_forgets_it() {
        let mut state = SessionState::default();
        state.mark_open(LOCAL);
        assert_eq!(
            state.set_appearance(LOCAL, named("Projects A", Some("blue"))),
            Change::Appearance
        );
        // The same again changes nothing, so nothing is written.
        assert_eq!(
            state.set_appearance(LOCAL, named("Projects A", Some("blue"))),
            Change::None
        );
        assert_eq!(state.appearance_of(LOCAL), named("Projects A", Some("blue")));
        assert_eq!(
            state.set_appearance(LOCAL, named("Projects A", Some("green"))),
            Change::Appearance
        );
        assert_eq!(
            state.set_appearance(LOCAL, WindowAppearance::default()),
            Change::Appearance
        );
        assert!(state.appearance.is_empty());
        assert_eq!(state.appearance_of(LOCAL), WindowAppearance::default());
        assert_eq!(
            state.set_appearance(LOCAL, WindowAppearance::default()),
            Change::None
        );
    }

    /// Like its place: a primary window keeps its name while closed, so it
    /// comes back named when opened again; an extra window never comes back,
    /// so its name goes — and a late write cannot bring it back.
    #[test]
    fn a_closed_primary_window_keeps_its_name_and_an_extra_one_does_not() {
        let mut state = SessionState::default();
        for window in [LOCAL, remote(1), local_extra(5)] {
            state.mark_open(window);
            state.set_appearance(window, named("Named", Some("cyan")));
        }
        state.mark_closed(LOCAL);
        state.mark_closed(remote(1));
        state.mark_closed(local_extra(5));
        assert_eq!(state.appearance_of(LOCAL), named("Named", Some("cyan")));
        assert_eq!(state.appearance_of(remote(1)), named("Named", Some("cyan")));
        assert_eq!(state.appearance_of(local_extra(5)), WindowAppearance::default());
        assert_eq!(
            state.set_appearance(local_extra(5), named("Late", None)),
            Change::None
        );
        assert!(!state.appearance.contains_key(&local_extra(5)));
    }

    #[test]
    fn naming_waits_for_a_restore_and_stops_at_quit() {
        let session = WorkspaceWindowSession::new();
        session.lock().restoring = true;
        session.apply(|state| state.mark_open(LOCAL));
        assert_eq!(
            session.apply_change(|state| state.set_appearance(LOCAL, named("A", None))),
            Change::Order
        );
        session.lock().complete_restore();
        assert_eq!(
            session.apply_change(|state| state.set_appearance(LOCAL, named("B", None))),
            Change::Appearance
        );
        assert!(session.freeze());
        assert_eq!(
            session.apply_change(|state| state.set_appearance(LOCAL, named("C", None))),
            Change::None
        );
        // At quit the windows go away, but not their names: they come back.
        session.apply(|state| state.mark_closed(LOCAL));
        assert_eq!(session.lock().appearance_of(LOCAL), named("B", None));
    }

    /// A launch starts from the names of the windows that come back, and of
    /// the closed primary windows; not from those of extra windows that are
    /// gone, nor of connections deleted since.
    #[test]
    fn a_launch_keeps_the_names_of_windows_that_can_come_back() {
        let remembered = Remembered {
            windows: vec![LOCAL, local_extra(5), remote_extra(1, 9)],
            appearance: [
                (LOCAL, named("Projects A", Some("blue"))),
                (remote(1), named("Box", None)),
                (remote(2), named("Deleted box", None)),
                (local_extra(5), named("Needs C", Some("green"))),
                (local_extra(6), named("Closed before", None)),
                (remote_extra(1, 9), named("Box B", None)),
            ]
            .into_iter()
            .collect(),
            ..Remembered::default()
        };
        let merged = merge_appearance(&remembered, |id| id == 1);
        let mut kept: Vec<String> = merged.keys().map(|w| w.label()).collect();
        kept.sort();
        assert_eq!(
            kept,
            vec![
                "main",
                "remote-workspace-1",
                "remote-workspace-1-9",
                "workspace-5"
            ]
        );
    }

    /// Named windows come back named after a quit and a launch, through the
    /// database.
    #[tokio::test]
    async fn names_come_back_with_their_windows() {
        let db = fresh_in_memory_db().await;
        let box_ = remote_workspace_connection_service::create(
            &db.conn,
            "box",
            "http://box.example:3080",
            "t",
            &[],
        )
        .await
        .unwrap();
        let session = WorkspaceWindowSession::new();
        session.apply(|state| state.mark_open(LOCAL));
        session.apply(|state| state.mark_open(remote_extra(box_.id, 77)));
        session.apply(|state| state.mark_open(local_extra(3)));
        session.apply_change(|state| state.set_appearance(LOCAL, named("Projects A", Some("blue"))));
        session.apply_change(|state| {
            state.set_appearance(remote_extra(box_.id, 77), named("Projects B", Some("purple")))
        });
        session.apply_change(|state| state.set_appearance(local_extra(3), named("Needs C", None)));
        session.write_latest(&db.conn).await;

        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert_eq!(restore.appearance.len(), 3);
        assert_eq!(restore.appearance[&LOCAL], named("Projects A", Some("blue")));
        assert_eq!(
            restore.appearance[&remote_extra(box_.id, 77)],
            named("Projects B", Some("purple"))
        );
        assert_eq!(restore.appearance[&local_extra(3)], named("Needs C", None));

        // The connection deleted: its windows' names go with it.
        remote_workspace_connection_service::delete(&db.conn, box_.id)
            .await
            .unwrap();
        let restore = load_restore(&db.conn, false, true, &HashMap::new(), &[]).await;
        assert_eq!(restore.appearance.len(), 2);
        assert!(!restore.appearance.contains_key(&remote_extra(box_.id, 77)));
    }
}
