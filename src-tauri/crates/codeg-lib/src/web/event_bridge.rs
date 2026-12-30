use std::collections::VecDeque;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use serde::{ser::SerializeStruct, Serialize, Serializer};
use tokio::sync::{broadcast, RwLock};

use crate::acp::event_stream::json_value_size;
use crate::acp::session_state::AttentionKind;
use crate::acp::{AcpEvent, EventBusMetrics, EventEnvelope, InternalEventBus, SessionState};

/// Broadcast-delivered event.
///
/// `payload` is wrapped in `Arc` so cloning across broadcast receivers is
/// refcount-only — avoids copying multi-MB JSON trees per subscriber.
#[derive(Clone, Debug)]
pub struct WebEvent {
    pub channel: String,
    pub payload: Arc<serde_json::Value>,
    /// Its place in this server run's events (see [`WebEventBroadcaster`]).
    pub seq: u64,
}

impl Serialize for WebEvent {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("WebEvent", 3)?;
        state.serialize_field("channel", &self.channel)?;
        state.serialize_field("payload", self.payload.as_ref())?;
        state.serialize_field("seq", &self.seq)?;
        state.end()
    }
}

/// How many of the latest events are kept for a client that comes back, and
/// how many bytes of them. A window gets a few events a minute while nothing
/// happens and some tens a second at worst, so this covers a dropped line, a
/// lid closed for a while, and the restart of a client.
const RECENT_WEB_EVENTS: usize = 2000;
const RECENT_WEB_BYTES: usize = 1024 * 1024;
/// An event larger than this is not kept, and nothing before it either: a
/// client that missed it reloads.
const RECENT_WEB_EVENT_BYTES: usize = 128 * 1024;

/// Sends the events every window gets (lists, statuses, settings), numbers
/// them, and keeps the latest.
///
/// A client that lost its connection used to reload everything those events
/// keep current, some twenty requests, because it could not know what it had
/// missed. With the number of the last event it saw it now gets exactly those
/// ([`Self::subscribe_from`]).
pub struct WebEventBroadcaster {
    sender: broadcast::Sender<WebEvent>,
    /// Names this run of the server: numbers of another run mean nothing here.
    instance: String,
    recent: Mutex<RecentWebEvents>,
}

#[derive(Default)]
struct RecentWebEvents {
    /// The number of the last event sent; 0 before the first.
    last_seq: u64,
    /// The latest events, each with its size, without a gap up to `last_seq`.
    events: VecDeque<(usize, WebEvent)>,
    bytes: usize,
}

impl RecentWebEvents {
    fn keep(&mut self, event: WebEvent) {
        let size = event.channel.len() + json_value_size(&event.payload);
        if size > RECENT_WEB_EVENT_BYTES {
            self.events.clear();
            self.bytes = 0;
            return;
        }
        self.bytes += size;
        self.events.push_back((size, event));
        while self.events.len() > RECENT_WEB_EVENTS || self.bytes > RECENT_WEB_BYTES {
            match self.events.pop_front() {
                Some((size, _)) => self.bytes -= size,
                None => break,
            }
        }
    }

    /// Every event after `seq`, or `None` when some of them are gone.
    fn after(&self, seq: u64) -> Option<Vec<WebEvent>> {
        if seq > self.last_seq {
            return None;
        }
        // The events held are `last_seq - len + 1 ..= last_seq`.
        let missed = usize::try_from(self.last_seq - seq).ok()?;
        let skip = self.events.len().checked_sub(missed)?;
        Some(
            self.events
                .iter()
                .skip(skip)
                .map(|(_, e)| e.clone())
                .collect(),
        )
    }
}

/// Where a client's view of the global events stands: which server run, and
/// the last event it got.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EventCursor {
    pub instance: String,
    pub seq: u64,
}

/// A subscription to the global events, and how it starts.
pub struct WebEventSubscription {
    pub receiver: broadcast::Receiver<WebEvent>,
    /// The server run and its last event: `receiver` brings what follows.
    pub cursor: EventCursor,
    /// What was sent since the cursor asked for, oldest first, to deliver
    /// before `receiver`. `None`: that is not known, the client reloads.
    pub missed: Option<Vec<WebEvent>>,
}

impl Default for WebEventBroadcaster {
    fn default() -> Self {
        Self::new()
    }
}

impl WebEventBroadcaster {
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(4096);
        Self {
            sender,
            instance: uuid::Uuid::new_v4().simple().to_string(),
            recent: Mutex::new(RecentWebEvents::default()),
        }
    }

    /// Number an event, keep it, and hand it to every subscriber. All under
    /// one lock, so numbers arrive in order and a subscription starts exactly
    /// where the kept ones end.
    fn publish(&self, channel: &str, payload: Arc<serde_json::Value>) {
        let mut recent = self.recent.lock().unwrap_or_else(|e| e.into_inner());
        recent.last_seq += 1;
        let event = WebEvent {
            channel: channel.to_string(),
            payload,
            seq: recent.last_seq,
        };
        recent.keep(event.clone());
        // Fails only without subscribers.
        let _ = self.sender.send(event);
    }

    /// Subscribe, with what was sent since `cursor` when that is still known.
    pub fn subscribe_from(&self, cursor: Option<&EventCursor>) -> WebEventSubscription {
        let recent = self.recent.lock().unwrap_or_else(|e| e.into_inner());
        WebEventSubscription {
            receiver: self.sender.subscribe(),
            missed: cursor
                .filter(|cursor| cursor.instance == self.instance)
                .and_then(|cursor| recent.after(cursor.seq)),
            cursor: EventCursor {
                instance: self.instance.clone(),
                seq: recent.last_seq,
            },
        }
    }

    /// Serialize `payload` once and broadcast. Returns the serialized
    /// `Value` so Tauri callers can reuse it without serializing twice.
    pub fn send(&self, channel: &str, payload: &impl Serialize) -> Option<Arc<serde_json::Value>> {
        let value = Arc::new(serde_json::to_value(payload).ok()?);
        self.publish(channel, value.clone());
        Some(value)
    }

    /// Broadcast a pre-serialized `Value` without re-serialization.
    pub fn send_value(&self, channel: &str, payload: Arc<serde_json::Value>) {
        self.publish(channel, payload);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<WebEvent> {
        self.sender.subscribe()
    }
}

/// Abstraction over event emission targets.
///
/// Three concerns layered together:
/// - **Tauri webview** (`Tauri` variant): events delivered to the desktop
///   webview via `app.emit`. Looked-up state (`Arc<WebEventBroadcaster>`,
///   `Arc<InternalEventBus>`) goes through `app.try_state`, registered in
///   `lib.rs::run` setup.
/// - **WS clients** (`WebOnly` variant): standalone server mode. Carries
///   the broadcaster directly because there's no AppHandle to look it up
///   from.
/// - **In-process consumers** (lifecycle / pet / chat-channel): receive
///   typed `Arc<EventEnvelope>` from `InternalEventBus`. Both `Tauri` and
///   `WebOnly` resolve to the same bus (via `acp_event_bus()`).
///
/// `Noop` drops everything — used for legacy non-streaming call paths and
/// in tests that don't observe events.
///
/// # Why `Arc<AppHandle>` and not `AppHandle`
///
/// `tauri::AppHandle` is NOT safe to clone or drop off the main thread, even
/// though the type system says otherwise. Cloning it walks
/// `AppHandle -> WryHandle -> Context<T> -> DispatcherMainThreadContext<T> ->
/// EventLoopWindowTarget<T> -> Rc<EventLoopRunner<T>>`, and that tail is a
/// **non-atomic `Rc`** (`tao`'s `EventLoopRunnerShared`). `tao` deliberately
/// relies on that refcount being touched from the event-loop thread only;
/// `tauri-runtime-wry` nonetheless marks `Context<T>` as `Send + Sync` and
/// derives `Clone` for it, so the "main thread only" invariant goes
/// unenforced.
///
/// Codeg runs each ACP connection on its own `std::thread`, and those threads
/// clone and drop `EventEmitter`s freely. With a bare `AppHandle` in this
/// variant that meant unsynchronised `Rc` refcount traffic racing the main
/// thread: the count could be under- or over-counted, both sides would then
/// believe they owned the last reference, and the second `free` of the same
/// block aborted the process with `0xC0000374`
/// (`STATUS_HEAP_CORRUPTION` / `heap_failure_block_not_busy`).
///
/// Holding the handle behind a process-wide `Arc` moves every cross-thread
/// clone onto an **atomic** refcount. The inner `AppHandle` is cloned exactly
/// once — on the main thread, by [`install_tauri_app_handle`] — and never
/// dropped, so no emitter clone or drop on a worker thread touches
/// `Rc<EventLoopRunner>`. The payload is [`RetainedAppHandle`], whose field is
/// private to this module, so code elsewhere cannot build the variant from a
/// fresh `Arc::new(app.clone())` and must go through [`EventEmitter::from_app`].
#[derive(Clone)]
pub enum EventEmitter {
    #[cfg(feature = "tauri-runtime")]
    Tauri(RetainedAppHandle),
    /// Standalone server runtime. Carries the broadcaster (transport-bound
    /// JSON delivery to WS clients on non-ACP channels) and the internal
    /// bus (typed envelope delivery to in-process subscribers).
    WebOnly {
        broadcaster: Arc<WebEventBroadcaster>,
        bus: Arc<InternalEventBus>,
    },
    /// Silent no-op emitter — drops all events. Used when streaming progress
    /// is not needed (e.g. legacy non-streaming call paths).
    Noop,
}

impl EventEmitter {
    /// Build the desktop emitter from an `AppHandle`, reusing the process-wide
    /// retained handle.
    ///
    /// This is the only way to build the `Tauri` variant. See the
    /// `EventEmitter` doc comment for why cloning a bare `AppHandle` off the
    /// main thread corrupts the heap.
    #[cfg(feature = "tauri-runtime")]
    pub fn from_app(app: &tauri::AppHandle) -> Self {
        EventEmitter::Tauri(retained_app_handle(app).clone())
    }

    /// Convenience constructor for the standalone server runtime path.
    /// Mirrors how `Tauri` resolves the same two pieces of state via
    /// `app.try_state`.
    pub fn web_only(broadcaster: Arc<WebEventBroadcaster>, bus: Arc<InternalEventBus>) -> Self {
        EventEmitter::WebOnly { broadcaster, bus }
    }

    /// Resolve the `InternalEventBus` for ACP-typed event delivery.
    ///
    /// In Tauri mode, looks up `Arc<InternalEventBus>` registered with
    /// `app.manage` during setup. Returns `None` if the bus isn't
    /// registered (only happens in degraded test setups) — the caller
    /// treats this as "no in-process consumers wired".
    pub fn acp_event_bus(&self) -> Option<Arc<InternalEventBus>> {
        match self {
            #[cfg(feature = "tauri-runtime")]
            EventEmitter::Tauri(app) => {
                use tauri::Manager;
                app.try_state::<Arc<InternalEventBus>>()
                    .map(|s| Arc::clone(&s))
            }
            EventEmitter::WebOnly { bus, .. } => Some(Arc::clone(bus)),
            EventEmitter::Noop => None,
        }
    }

    /// Resolve the `EventBusMetrics` handle. Same lookup rules as
    /// `acp_event_bus()`.
    pub fn metrics(&self) -> Option<Arc<EventBusMetrics>> {
        self.acp_event_bus().map(|bus| Arc::clone(bus.metrics()))
    }

    /// Test-only convenience: build a `WebOnly` emitter with a fresh,
    /// orphan `InternalEventBus`. Tests that assert against the
    /// broadcaster don't need to wire the bus through their own setup.
    #[cfg(any(test, feature = "test-utils"))]
    pub fn test_web_only(broadcaster: Arc<WebEventBroadcaster>) -> Self {
        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        EventEmitter::WebOnly { broadcaster, bus }
    }
}

/// The process-wide `AppHandle`, shared behind an atomic `Arc`.
///
/// See the `EventEmitter` doc comment for the full rationale: cloning or
/// dropping a bare `AppHandle` off the main thread races on `tao`'s
/// non-atomic `Rc<EventLoopRunner>`, which aborts the process. Cloning this
/// wrapper only touches the `Arc` count. The field is private so the only
/// instance is the one [`retained_app_handle`] keeps in a static for the
/// life of the process — `AppHandle::clone` runs once and `AppHandle::drop`
/// never runs.
#[cfg(feature = "tauri-runtime")]
#[derive(Clone)]
pub struct RetainedAppHandle(Arc<tauri::AppHandle>);

#[cfg(feature = "tauri-runtime")]
impl std::ops::Deref for RetainedAppHandle {
    type Target = tauri::AppHandle;

    fn deref(&self) -> &tauri::AppHandle {
        &self.0
    }
}

#[cfg(feature = "tauri-runtime")]
static RETAINED_APP_HANDLE: std::sync::OnceLock<RetainedAppHandle> = std::sync::OnceLock::new();

/// The retained handle, cloning `app` into it on first use.
///
/// `lib.rs::setup` calls [`install_tauri_app_handle`] first thing on the main
/// thread, so every later call — including from worker threads — finds the
/// slot filled and never clones `app`.
#[cfg(feature = "tauri-runtime")]
fn retained_app_handle(app: &tauri::AppHandle) -> &'static RetainedAppHandle {
    RETAINED_APP_HANDLE.get_or_init(|| RetainedAppHandle(Arc::new(app.clone())))
}

/// Retain `app` for the life of the process. Must be called on the main
/// thread before anything builds an `EventEmitter`; later calls are no-ops.
#[cfg(feature = "tauri-runtime")]
pub fn install_tauri_app_handle(app: &tauri::AppHandle) {
    retained_app_handle(app);
}

/// Global side-channel for cross-client conversation list/status sync.
pub const CONVERSATION_CHANGED_EVENT: &str = "conversation://changed";

/// "You may have missed events: refetch." A client answers it exactly as it
/// answers a reconnect (its resync pass). Sent to every client when the server
/// could not announce a change it made, and to one client by its WebSocket
/// when that client fell behind the broadcast and events were skipped. Keep in
/// sync with `WS_RESYNC_CHANNEL` in `src/lib/transport/constants.ts`.
pub const RESYNC_EVENT: &str = "__resync__";

/// Payload of [`RESYNC_EVENT`].
#[derive(Debug, Clone, Serialize)]
pub struct ResyncHint {
    /// What was missed, for logs.
    pub reason: &'static str,
}

/// Global side-channel for "this session is waiting on the user" (a parked
/// permission, a blocking question, a plan approval) and its clearing. Emitted
/// centrally from [`emit_with_state_gated`] whenever an event changes a
/// session's [`AttentionKind`], so every client's sidebar can flag the session
/// — including clients that have it in no tab at all, which are the ones that
/// most need telling.
///
/// Deliberately its own channel rather than a new `conversation://changed`
/// kind: a client built before it would read an unknown kind as a status
/// change and blank the row's status (its handler's fallback branch), and a
/// mixed-version fleet — a desktop app talking to a newer remote server — is
/// the normal state during a rollout.
pub const CONVERSATION_ATTENTION_EVENT: &str = "conversation://attention";

/// Payload for [`CONVERSATION_ATTENTION_EVENT`]. `id` is the conversation the
/// connection is bound to, which for a delegation sub-agent is the (hidden)
/// child row; clients resolve it to the visible root through the
/// `list_conversation_attention` snapshot. `kind: None` clears.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConversationAttentionChange {
    pub id: i32,
    pub kind: Option<AttentionKind>,
}

/// Global side-channel for a session's background activity — background tasks
/// still running, the agent working on a turn codeg didn't send, a turn held
/// open only for background work — and its clearing. Payload:
/// [`crate::acp::background_status::ConversationBackgroundChange`]
/// (`background: null` clears). Emitted from [`emit_with_state_gated`]
/// whenever an event changes what a connection announces, and from
/// [`refresh_background_broadcast`] for changes no event causes. The snapshot
/// half is `list_conversation_background`.
///
/// Its own channel for the reason [`CONVERSATION_ATTENTION_EVENT`] is: an
/// older client reads an unknown `conversation://changed` kind as a status
/// change.
pub const CONVERSATION_BACKGROUND_EVENT: &str = "conversation://background";

/// Global side-channel announcing a live-feedback enable/disable. The settings
/// UI runs in a SEPARATE window (`openSettingsWindow`), so the conversation
/// feedback bar can't learn about a save through any frontend-only cache — it
/// relies on this backend broadcast to converge across every window / WS client,
/// exactly like [`CONVERSATION_CHANGED_EVENT`]. Payload: `FeedbackSettings`
/// (`{ "enabled": bool }`).
pub const FEEDBACK_SETTINGS_CHANGED_EVENT: &str = "feedback-settings://changed";

/// Global side-channel announcing an ask-user-question enable/disable. Same
/// cross-window rationale as [`FEEDBACK_SETTINGS_CHANGED_EVENT`]: the settings UI
/// runs in a separate window, so a conversation view learns the flag flipped
/// only via this backend broadcast. Payload: `QuestionSettings` (`{ "enabled":
/// bool }`).
pub const QUESTION_SETTINGS_CHANGED_EVENT: &str = "question-settings://changed";

/// Global side-channel announcing a `get_session_info` enable/disable. Same
/// cross-window rationale as [`QUESTION_SETTINGS_CHANGED_EVENT`]: the settings UI
/// runs in a separate window, so other views learn the flag flipped only via this
/// backend broadcast. Payload: `SessionInfoSettings` (`{ "enabled": bool }`).
pub const SESSION_INFO_SETTINGS_CHANGED_EVENT: &str = "session-info-settings://changed";

/// Global side-channel announcing a browser-tools enable/disable
/// (`browser_list_tabs` / `browser_snapshot`). Same cross-window rationale as
/// [`SESSION_INFO_SETTINGS_CHANGED_EVENT`]. Payload: `BrowserToolsSettings`
/// (`{ "enabled": bool }`).
pub const BROWSER_TOOLS_SETTINGS_CHANGED_EVENT: &str = "browser-tools-settings://changed";

/// Global side-channel announcing a change to the computer-use settings (the
/// group switch, the grant timeout, the blocklist). Same cross-window
/// rationale as [`SESSION_INFO_SETTINGS_CHANGED_EVENT`]. Payload:
/// `ComputerToolsSettings`. Carries no window titles or anything else about
/// the screen, so it is safe on the web broadcaster too.
pub const COMPUTER_TOOLS_SETTINGS_CHANGED_EVENT: &str = "computer-tools-settings://changed";

/// Global side-channel announcing a chat-authoring enable/disable
/// (`create_automation` / `create_work_task`). Same cross-window rationale as
/// [`SESSION_INFO_SETTINGS_CHANGED_EVENT`]. Payload: `ChatAuthoringSettings`
/// (`{ "automations_enabled": bool, "work_tasks_enabled": bool }`).
pub const CHAT_AUTHORING_SETTINGS_CHANGED_EVENT: &str = "chat-authoring-settings://changed";

/// Announces that the desktop web service started or stopped, from whichever
/// surface did it — the Settings window, the status-bar toggle, or auto-start
/// at launch. Every window (each workspace's status bar, an open Settings
/// page) follows it by re-reading `get_web_server_status`. Payload is
/// [`WebServiceStatusChanged`] and deliberately nothing more: like every side
/// channel it also reaches the web broadcaster, and the status itself carries
/// the access token.
pub const WEB_SERVICE_STATUS_CHANGED_EVENT: &str = "web-service://status-changed";

/// Payload for [`WEB_SERVICE_STATUS_CHANGED_EVENT`].
#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebServiceStatusChanged {
    pub running: bool,
}

/// Announces a delegation-settings write. Same cross-window rationale as
/// [`CHAT_AUTHORING_SETTINGS_CHANGED_EVENT`], and load-bearing for the same
/// reason: the record has two editors — the settings form, which writes all
/// four keys, and the status-bar codeg-mcp popover, which writes only
/// `enabled` — so a form left open across a popover toggle would revert it on
/// the next save. Payload: `DelegationSettings`.
pub const DELEGATION_SETTINGS_CHANGED_EVENT: &str = "delegation-settings://changed";

/// Payload for the global [`CONVERSATION_CHANGED_EVENT`] side-channel. Drives
/// cross-client sidebar sync (membership + status) independent of the
/// per-connection ACP attach protocol, so clients that are NOT attached to a
/// conversation's connection still see it appear / update / disappear / change
/// state.
///
/// Delivered via [`emit_event`], so in desktop mode a single emit reaches both
/// the Tauri webview (`app.emit`) and every WebSocket browser
/// (`WebEventBroadcaster`); in standalone server mode it reaches all browsers.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConversationChange {
    /// Insert-or-replace by id. Covers create and field updates (e.g. title).
    /// Carries the full summary so the frontend renders without a re-fetch.
    /// Root conversations omit `parent_id` (serde skips `None`); delegation
    /// children carry it and the frontend filters them out of the sidebar.
    ///
    /// Boxed so this variant doesn't bloat the whole enum (the summary is by far
    /// the largest payload); serde serializes `Box<T>` transparently, so the wire
    /// shape — `{ "kind": "upsert", "summary": { … } }` — is unchanged.
    Upsert {
        summary: Box<crate::models::DbConversationSummary>,
    },
    /// Remove by id (soft delete).
    Deleted { id: i32 },
    /// Lightweight running-state change. Emitted centrally from
    /// [`emit_with_state`] whenever a `ConversationStatusChanged` ACP event
    /// flows through, so the sidebar's status reaches every client (not just
    /// those attached to the connection).
    Status { id: i32, status: String },
}

/// Global side-channel for cross-client folder list sync. Mirrors
/// [`CONVERSATION_CHANGED_EVENT`]: a single [`emit_event`] reaches the Tauri
/// webview and every WebSocket client. A folder created headlessly (e.g. the
/// automation engine minting a per-run worktree) is otherwise invisible to every
/// client until the next full `fetchFolders` — so without this broadcast a
/// conversation produced in that worktree can't be placed in the sidebar
/// (grouping renders rows only under known/open folders).
///
/// Distinct from [`"folder://open-in-workspace"`] (the project launcher's
/// hand-off, whose listener also opens + focuses a new conversation tab): this
/// channel ONLY upserts the folder into the workspace list, so a background
/// emitter never steals the user's focus.
pub const FOLDER_CHANGED_EVENT: &str = "folder://changed";

/// Payload for [`FOLDER_CHANGED_EVENT`]. The full [`FolderDetail`] rides on the
/// event so clients apply it without a re-fetch (matching
/// [`ConversationChange::Upsert`]). `folder` is boxed to keep the enum small
/// next to the id-only `Deleted`.
///
/// [`FolderDetail`]: crate::models::FolderDetail
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FolderChange {
    /// Insert-or-replace by id (create / reopen / field update).
    Upsert {
        folder: Box<crate::models::FolderDetail>,
    },
    /// Drop by id: the folder row is soft-deleted and will never come back
    /// (today: a work task's worktree folder, once the worktree is off disk).
    /// The mirror image of `Upsert` — without it a vanished worktree keeps
    /// rendering in every client's sidebar until the next full `fetchFolders`.
    ///
    /// Deliberately NOT emitted when a folder is merely closed
    /// (`remove_folder_from_workspace`): that row stays alive in
    /// `list_all_folder_details` for by-id cwd lookups.
    Deleted { id: i32 },
}

/// Global side-channel for sidebar folder-group sync, alongside
/// [`FOLDER_CHANGED_EVENT`]. Groups are edited in one window but rendered in
/// every client, so a rename / recolor / delete has to reach them all.
pub const FOLDER_GROUP_CHANGED_EVENT: &str = "folder-group://changed";

/// Payload for [`FOLDER_GROUP_CHANGED_EVENT`].
///
/// Group CRUD carries its detail so clients apply it without a re-fetch, but a
/// LAYOUT change deliberately carries nothing: one drag rewrites `group_id` /
/// `sort_order` on every visible folder, and per-row `folder://changed` upserts
/// would turn a single gesture into a burst of events that must then be applied
/// in order to land on the right layout. A single "go re-read both lists" nudge
/// is smaller, order-independent and self-healing.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FolderGroupChange {
    /// Insert-or-replace by id (create / rename / recolor).
    Upsert {
        group: crate::models::FolderGroupDetail,
    },
    /// The group is gone. Its member folders are NOT deleted — they returned to
    /// the top level, which the accompanying `Layout` refetch picks up.
    Deleted { id: i32 },
    /// Folder membership and/or ordering changed; re-fetch the folder and group
    /// lists.
    Layout,
}

/// Global side-channel for conversation-tag DEFINITIONS (name, colour, order),
/// and for the branch tag setting that is drawn alongside them. Tags are
/// defined in one window but drawn on conversations in every window and
/// client. Which tags a conversation carries travels on
/// [`CONVERSATION_CHANGED_EVENT`] instead, inside the summary's `tag_ids`, so
/// it shares that channel's ordering and reconnect refetch.
pub const CONVERSATION_TAG_CHANGED_EVENT: &str = "conversation-tag://changed";

/// Payload for [`CONVERSATION_TAG_CHANGED_EVENT`].
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConversationTagChange {
    /// Insert-or-replace by id (create / rename / recolour).
    Upsert {
        tag: crate::models::ConversationTagDetail,
    },
    /// The tag is gone, and with it every link to it. No per-conversation
    /// upserts follow: clients drop the id themselves, and any summary still
    /// naming it renders as if it did not (an unknown id is never drawn).
    Deleted { id: i32 },
    /// Positions changed across a whole scope; re-fetch the tag list. A nudge
    /// rather than N upserts for the same reason as [`FolderGroupChange::Layout`].
    Reordered,
    /// The branch tag setting as just saved, whole.
    BranchTag {
        setting: crate::models::ConversationBranchTag,
    },
}

/// A conversation's prepared prompts changed (added, edited, deleted,
/// reordered, sent, or all of them gone with the conversation). Every window
/// showing that conversation's Prompts tab re-reads its list; the others
/// ignore it. A nudge rather than the rows, so a client never has to merge.
pub const PREPARED_PROMPTS_CHANGED_EVENT: &str = "prepared-prompt://changed";

/// Payload for [`PREPARED_PROMPTS_CHANGED_EVENT`].
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedPromptsChange {
    pub conversation_id: i32,
}

/// A conversation's shared composer draft changed (a client saved what the
/// user is typing, or a send cleared it). The payload is the whole draft
/// (`ConversationDraftInfo`): every client showing that conversation applies
/// it, unless it came from itself (`clientId`) or the user has unsaved edits
/// there, in which case it asks first. The others ignore it.
pub const CONVERSATION_DRAFT_CHANGED_EVENT: &str = "conversation-draft://changed";

/// Global side-channel for assistant definitions. Assistants are edited in the
/// settings window but drawn in every window and client — the mention panel,
/// delegation cards, sub-session rows.
pub const ASSISTANT_CHANGED_EVENT: &str = "assistant://changed";

/// Payload for [`ASSISTANT_CHANGED_EVENT`].
///
/// Always WHOLE rows, never a partial update: a client keeps a row only when
/// it carries a higher `revision` than the copy it holds, and one revision
/// always names one content. A nudge carrying only the changed fields would
/// break that — it would advance a stale copy's revision past the broadcast
/// that carried the content it missed.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssistantChange {
    /// Insert-or-replace by id: create, edit, enable/disable, and delete (the
    /// row then carries `deleted_at`).
    Upsert {
        assistant: Box<crate::models::AssistantInfo>,
    },
    /// The rows whose position changed in a reorder, whole.
    Reordered {
        assistants: Vec<crate::models::AssistantInfo>,
    },
    /// Rows changed without a per-row broadcast (a config snapshot applied
    /// here): re-fetch the whole list.
    Resync,
}

/// Per-agent progress of the import picker's local-session scan. Emitted by
/// `scan_importable_sessions` once per parser so the picker window can render
/// a live checklist while the (potentially seconds-long) filesystem walk runs.
/// Broadcast like every other side-channel — windows not in the `scanning`
/// phase simply ignore it.
pub const IMPORT_SCAN_PROGRESS_EVENT: &str = "import-scan://progress";

/// Payload for [`IMPORT_SCAN_PROGRESS_EVENT`].
#[derive(Debug, Clone, Serialize)]
pub struct ImportScanProgress {
    pub agent_type: crate::models::AgentType,
    /// Parsers completed so far (1-based, monotonic).
    pub done: u32,
    pub total: u32,
    /// Importable root sessions this parser contributed.
    pub session_count: u32,
}

/// One-shot "a batch import finished" nudge. Deliberately a NEW channel rather
/// than a [`ConversationChange`] variant: the frontend's `conversation://changed`
/// handler routes any unknown `kind` into its status branch (clobbering state
/// with `undefined`s on stale clients), whereas an unknown channel simply has no
/// subscriber. Carries ids only — clients respond with a single full refetch,
/// which also covers the per-row title refreshes, so a large batch never floods
/// the bus with thousands of upserts (created folders still broadcast
/// individually on [`FOLDER_CHANGED_EVENT`]).
pub const CONVERSATIONS_BULK_CHANGED_EVENT: &str = "conversations://bulk-changed";

/// Payload for [`CONVERSATIONS_BULK_CHANGED_EVENT`].
#[derive(Debug, Clone, Serialize)]
pub struct ConversationsBulkChanged {
    pub imported: u32,
    pub updated: u32,
    pub folder_ids: Vec<i32>,
}

/// Global side-channel for cross-client open-tab sync. Mirrors
/// [`CONVERSATION_CHANGED_EVENT`]: a single [`emit_event`] reaches the Tauri
/// webview and every WebSocket client.
pub const TABS_CHANGED_EVENT: &str = "tabs://changed";

/// Payload for the [`TABS_CHANGED_EVENT`] side-channel. Carries the full
/// conversation-bound tab set (a snapshot, not a delta) so every client
/// converges idempotently — matching the full-replacement save semantics.
///
/// - `version` — workspace-global logical clock; clients drop events at or
///   below their last-applied version (except `origin == "server"`).
/// - `origin` — the originating client's id, echoed back so the originator can
///   ignore its own broadcast; the sentinel `"server"` marks cascade-originated
///   changes (folder removal, conversation deletion) that every client applies.
/// - `tabs` — the canonical persisted set; `is_active` marks the focused tab,
///   which is mirrored across clients.
#[derive(Debug, Clone, Serialize)]
pub struct TabsChanged {
    pub version: i64,
    pub origin: String,
    pub tabs: Vec<crate::models::OpenedTab>,
}

/// Global side-channel carrying the whole list of spaces after any space is
/// created, edited, reordered or deleted. A snapshot, so the last one received
/// is the truth.
pub const SPACES_CHANGED_EVENT: &str = "spaces://changed";

/// Payload for [`SPACES_CHANGED_EVENT`]: every space, in bar order.
#[derive(Debug, Clone, Serialize)]
pub struct SpacesChanged {
    pub spaces: Vec<crate::models::SpaceInfo>,
}

/// Global side-channel for the tab sets of the spaces OTHER than Default.
/// The Default space's set stays on [`TABS_CHANGED_EVENT`], which clients that
/// predate spaces read as their whole tab set, so a named space's tabs must
/// never reach that channel.
pub const SPACE_TABS_CHANGED_EVENT: &str = "space-tabs://changed";

/// Payload for [`SPACE_TABS_CHANGED_EVENT`]: [`TabsChanged`] plus the space it
/// belongs to. `version` is that space's own clock.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceTabsChanged {
    pub space_id: i32,
    pub version: i64,
    pub origin: String,
    pub tabs: Vec<crate::models::OpenedTab>,
}

/// Global side-channel for cross-client automation list + run sync. Mirrors
/// [`CONVERSATION_CHANGED_EVENT`]: a single [`emit_event`] reaches the Tauri
/// webview and every WebSocket client. The scheduler runs headless (no window),
/// so this broadcast is the only way an open automations view learns a run
/// started or settled.
pub const AUTOMATION_CHANGED_EVENT: &str = "automation://changed";

/// Payload for [`AUTOMATION_CHANGED_EVENT`]. Carries only ids — clients refetch
/// the affected automation / its runs. All variants are small, so no boxing is
/// needed (unlike [`ConversationChange`]).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AutomationChange {
    /// Insert-or-replace by id (create, edit, enable/disable, last-run update).
    Upsert { id: i32 },
    /// Soft-deleted by id.
    Deleted { id: i32 },
    /// A run was claimed and launched.
    RunStarted { automation_id: i32, run_id: i32 },
    /// A run reached a terminal state (succeeded / failed / cancelled / skipped).
    RunSettled {
        automation_id: i32,
        run_id: i32,
        status: String,
    },
}

/// Global side-channel for cross-client work-task board sync. Mirrors
/// [`AUTOMATION_CHANGED_EVENT`]: the task engine runs headless, so this
/// broadcast is the only way an open tasks view (or the sidebar badge) learns a
/// task advanced. Payload is id-only — clients refetch.
pub const WORK_TASK_CHANGED_EVENT: &str = "task://changed";

/// Payload for [`WORK_TASK_CHANGED_EVENT`]. Ids only — clients respond with a
/// refetch of the task list (and badge count).
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WorkTaskChange {
    /// Insert-or-replace by id (create, edit, any status transition).
    Upsert { id: i32 },
    /// Soft-deleted by id.
    Deleted { id: i32 },
    /// Something the folder's tasks INHERIT changed: its task settings, or the
    /// folder's own default agent (the layer below them). Either can change
    /// what an inheriting task runs — and reports — without touching a row.
    Settings { folder_id: i32 },
    /// Bulk change (e.g. boot reconcile) — refetch everything.
    Refresh,
}

/// Progress of a token-usage sync, emitted while the dashboard's materialized
/// facts are rebuilt from the agents' transcripts. Throttled by the emitter
/// (see `commands::token_usage`), so a multi-thousand-conversation pass sends
/// tens of messages rather than thousands. Payload is
/// [`crate::models::token_usage::TokenUsageSyncProgress`]; the final tick
/// carries the completed result. Like every other side channel this is
/// broadcast — clients not showing the dashboard simply ignore it.
pub const TOKEN_USAGE_SYNC_PROGRESS_EVENT: &str = "token-usage-sync://progress";

/// A live agent reported new subscription-limit numbers (today: Claude Code's
/// rate-limit info riding an ACP `usage_update`). The limits are account-wide,
/// so this is broadcast rather than scoped to the connection that saw it.
/// Payload is the merged [`crate::commands::plan_usage::PlanUsageSnapshot`]
/// for that agent; clients replace their copy of it in place.
pub const PLAN_USAGE_CHANGED_EVENT: &str = "plan-usage://changed";

/// A new reading of the local account pool the agent's requests go through
/// (see `commands::usage_pool`), sent on every poll while a pool is
/// configured and once more, as `null`, when it goes away. Payload is
/// `Option<`[`crate::commands::usage_pool::PlanUsagePool`]`>`; clients
/// replace the report's `pool` with it.
pub const PLAN_USAGE_POOL_CHANGED_EVENT: &str = "plan-usage://pool-changed";

/// Unified event emission: serializes the payload exactly once and dispatches
/// the shared `Arc<Value>` to both the Tauri webview and the web broadcaster.
pub fn emit_event(emitter: &EventEmitter, event: &str, payload: impl Serialize) {
    match emitter {
        #[cfg(feature = "tauri-runtime")]
        EventEmitter::Tauri(app) => {
            use tauri::{Emitter, Manager};
            let Ok(value) = serde_json::to_value(&payload) else {
                return;
            };
            let shared = Arc::new(value);
            // `&Value` is Copy, so Tauri's `Clone` bound is satisfied without
            // copying the payload — Tauri serializes through the reference.
            let _ = app.emit(event, shared.as_ref());
            if let Some(web) = app.try_state::<Arc<WebEventBroadcaster>>() {
                web.send_value(event, shared);
            }
        }
        EventEmitter::WebOnly { broadcaster, .. } => {
            let _ = broadcaster.send(event, &payload);
        }
        EventEmitter::Noop => {}
    }
}

/// 统一 ACP 事件发射入口。
///
/// 流程：
/// 1. 写锁拿到 `SessionState`
/// 2. `apply_event` 把事件应用到 state（也更新 `last_activity_at`）
/// 3. `event_seq += 1`
/// 4. 用新 seq 构造 `EventEnvelope`，推入 ring buffer，记录淘汰计数
/// 5. 释放写锁
/// 6. 分发到三条路径：
///    - 每连接 `ConnectionEventStream`（WS attach 协议主路径）
///    - 进程内 `InternalEventBus`（lifecycle / pet / chat-channel 订阅者）
///    - Tauri 模式下额外 `app.emit("acp://event", ...)` 给 webview
///
/// 不再向 `WebEventBroadcaster` 上的 `acp://event` 频道广播——所有 ACP
/// 事件消费者要么走 per-connection stream（WS 客户端），要么走
/// InternalEventBus（进程内订阅者），要么走 Tauri `app.emit`（桌面 webview）。
/// 删除该全局广播是 Phase 5 架构清理的核心：它消除了 WS 客户端 receiver-side
/// 去重 (`attachManagedConnectionIdsRef`) 的必要性。
pub async fn emit_with_state(
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
    payload: AcpEvent,
) {
    emit_with_state_gated(state, emitter, payload, |_| true).await;
}

/// Like [`emit_with_state`], but a `gate` predicate — evaluated under the SAME
/// write lock, BEFORE `apply_event` — can veto the emit: returning `false`
/// aborts with no mutation, no seq bump, no broadcast, and returns `false`.
///
/// The point is atomicity: the gate, the state mutation, and the seq assignment
/// all happen in one critical section, so no other event can interleave between
/// "decide to accept" and "apply + sequence". Used by feedback submit to gate on
/// `turn_in_flight` together with the append (a `TurnComplete`/`UserMessage`
/// can't slip in between to strand or re-add the note), and to assign the
/// `FeedbackSubmitted` seq atomically with the append.
pub async fn emit_with_state_gated<F>(
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
    payload: AcpEvent,
    gate: F,
) -> bool
where
    F: FnOnce(&SessionState) -> bool,
{
    emit_with_state_built(state, emitter, |s| gate(&*s).then_some(payload)).await
}

/// Like [`emit_with_state_gated`], but the payload itself is BUILT under the
/// same write lock, from the state it is about to be applied to: `None` aborts
/// with no event, no seq bump and no broadcast, and returns `false`.
///
/// For a read-modify-emit that another task can write in the middle of. Built
/// from a copy read under an earlier lock, the event would re-emit whatever it
/// read and undo the other writer's change. A Grok model picker is the case:
/// Grok's model catalog broadcast refreshes it from the connection's dispatch
/// task while the conversation loop applies the user's own picks to it.
///
/// `build` may also update backend-internal fields the event's reducer does not
/// own, and those updates stand even when it returns `None`.
pub async fn emit_with_state_built<F>(
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
    build: F,
) -> bool
where
    F: FnOnce(&mut SessionState) -> Option<AcpEvent>,
{
    let (envelope_arc, stream, evicted, attention_change, background_changes, turn_file_jobs) = {
        let mut s = state.write().await;
        let Some(payload) = build(&mut s) else {
            return false;
        };
        // Sampled around `apply_event`, under the same lock, so the change is
        // exactly this event's effect: a request, its resolution, the turn end
        // that clears every pending card, or the disconnect that ends them.
        let attention_before = (s.conversation_id, s.attention_kind());
        s.apply_event(&payload);
        let attention_after = (s.conversation_id, s.attention_kind());
        // Compared against what was last announced (not sampled around this
        // event), under the same lock, so concurrent emits can't announce the
        // same change twice or out of order.
        let background_changes = s.take_background_changes(chrono::Utc::now());
        s.event_seq += 1;
        let envelope = Arc::new(EventEnvelope {
            seq: s.event_seq,
            connection_id: s.connection_id.clone(),
            payload,
        });
        let evicted = s.push_recent_event(Arc::clone(&envelope));
        let turn_file_jobs = std::mem::take(&mut s.turn_file_jobs);
        (
            envelope,
            s.event_stream(),
            evicted,
            attention_transition(attention_before, attention_after),
            background_changes,
            turn_file_jobs,
        )
    };

    // Office auto-preview: confirm the files this turn's tool calls named.
    // Filesystem work, so off the session lock and off the async workers.
    if !turn_file_jobs.is_empty() {
        let emitter = emitter.clone();
        let run = move || {
            for job in turn_file_jobs {
                crate::agent_turn_files::run_job(job, &emitter);
            }
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn_blocking(run);
            }
            // Not reachable from the async callers today; never drop the work.
            Err(_) => run(),
        }
    }

    // Per-connection broadcaster — primary delivery path for web/remote-
    // desktop transports (they use Subscribe-with-Snapshot attach for ACP
    // events).
    stream.send(Arc::clone(&envelope_arc));

    // In-process consumers (lifecycle, pet, chat-channel). Typed envelope —
    // no JSON parse on the receiver side. Plus surface ring-buffer pressure
    // and bus emit-rate via metrics so operators can see when things drift.
    match emitter {
        #[cfg(feature = "tauri-runtime")]
        EventEmitter::Tauri(app) => {
            use tauri::{Emitter, Manager};
            // Tauri webview listener is the desktop frontend's only ACP path
            // (it subscribes via `app.listen`, not the WS attach protocol).
            let _ = app.emit("acp://event", envelope_arc.as_ref());
            if let Some(bus) = app.try_state::<Arc<InternalEventBus>>() {
                bus.send(Arc::clone(&envelope_arc));
                if evicted > 0 {
                    bus.metrics()
                        .ring_buffer_evict_count
                        .fetch_add(evicted as u64, Ordering::Relaxed);
                }
            }
        }
        EventEmitter::WebOnly { bus, .. } => {
            bus.send(Arc::clone(&envelope_arc));
            if evicted > 0 {
                bus.metrics()
                    .ring_buffer_evict_count
                    .fetch_add(evicted as u64, Ordering::Relaxed);
            }
        }
        EventEmitter::Noop => {}
    }

    // Bridge conversation status transitions onto the global
    // `conversation://changed` side-channel so clients NOT attached to this
    // connection (only showing the sidebar, or a different browser entirely)
    // still observe running-state changes live — the per-connection delivery
    // above only reaches attached clients. One central hook here covers every
    // `ConversationStatusChanged` emit site (manager + lifecycle). `status`
    // serializes to the same snake_case string the DB stores (e.g.
    // "in_progress"), matching `DbConversationSummary.status`.
    if let AcpEvent::ConversationStatusChanged {
        conversation_id,
        status,
    } = &envelope_arc.payload
    {
        if let Ok(serde_json::Value::String(status_str)) = serde_json::to_value(status) {
            emit_event(
                emitter,
                CONVERSATION_CHANGED_EVENT,
                ConversationChange::Status {
                    id: *conversation_id,
                    status: status_str,
                },
            );
        }
    }

    // Same idea for "waiting on the user": the per-connection stream above only
    // reaches clients attached to this connection, and a blocked session is
    // precisely the one nobody is looking at.
    if let Some(change) = attention_change {
        emit_event(emitter, CONVERSATION_ATTENTION_EVENT, change);
    }
    // And for background work: every session list needs it, attached or not.
    // The row records it too, so a restart knows what it stopped.
    if !background_changes.is_empty() {
        crate::acp::background_snapshot::note_changed();
    }
    for change in background_changes {
        emit_event(emitter, CONVERSATION_BACKGROUND_EVENT, change);
    }
    // A session's request raised or answered: every client's activity panel
    // reads its rows again (7.5) — the per-connection stream above reaches
    // only clients attached to this one.
    if matches!(
        &envelope_arc.payload,
        AcpEvent::PermissionRequest { .. }
            | AcpEvent::PermissionResolved { .. }
            | AcpEvent::QuestionRequest { .. }
            | AcpEvent::QuestionResolved { .. }
            | AcpEvent::PlanApprovalRequest { .. }
            | AcpEvent::PlanApprovalResolved { .. }
    ) {
        emit_event(
            emitter,
            ACTIVITY_ASKS_EVENT,
            serde_json::json!({ "connection_id": envelope_arc.connection_id }),
        );
    }
    true
}

/// The global side-channel telling every client a session's request was
/// raised or answered: what the activity panel reads its asks again on.
pub const ACTIVITY_ASKS_EVENT: &str = "activity://asks";

/// Announce a background-status change that no event caused: an async-task
/// row aging out of the keep-alive window is the case in practice. Called on
/// a timer (the transcript watcher's poll, the idle sweep). A read lock first,
/// so a connection with nothing to announce costs one comparison.
pub async fn refresh_background_broadcast(
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
) {
    let now = chrono::Utc::now();
    if !state.read().await.background_change_pending(now) {
        return;
    }
    let changes = state.write().await.take_background_changes(now);
    if !changes.is_empty() {
        crate::acp::background_snapshot::note_changed();
    }
    for change in changes {
        emit_event(emitter, CONVERSATION_BACKGROUND_EVENT, change);
    }
}

/// The attention broadcast owed by one event, given the session's
/// `(conversation_id, attention)` before and after it. `None` when nothing a
/// sidebar shows changed.
///
/// Rebinding counts as a change when it matters: a session linked to its row
/// while already blocked (a request can arrive before the link on a fresh
/// chat) has to announce itself under the new id, since no later event on it
/// will. An unbound session has no row to flag, so it never emits.
fn attention_transition(
    before: (Option<i32>, Option<AttentionKind>),
    after: (Option<i32>, Option<AttentionKind>),
) -> Option<ConversationAttentionChange> {
    let (Some(id), kind) = after else {
        return None;
    };
    let changed = before.1 != kind || (before.0 != Some(id) && kind.is_some());
    changed.then_some(ConversationAttentionChange { id, kind })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attention_transition_emits_only_on_a_visible_change() {
        use AttentionKind::*;
        let t = attention_transition;
        // Request and resolution on a bound session.
        assert_eq!(
            t((Some(7), None), (Some(7), Some(Permission))),
            Some(ConversationAttentionChange {
                id: 7,
                kind: Some(Permission)
            })
        );
        assert_eq!(
            t((Some(7), Some(Permission)), (Some(7), None)),
            Some(ConversationAttentionChange { id: 7, kind: None })
        );
        // Escalation between kinds is a change.
        assert_eq!(
            t((Some(7), Some(Question)), (Some(7), Some(Permission))),
            Some(ConversationAttentionChange {
                id: 7,
                kind: Some(Permission)
            })
        );
        // Every other event on the session is not.
        assert_eq!(t((Some(7), None), (Some(7), None)), None);
        assert_eq!(
            t((Some(7), Some(Question)), (Some(7), Some(Question))),
            None
        );
        // Unbound sessions have no row to flag.
        assert_eq!(t((None, None), (None, Some(Permission))), None);
        // Linked while already blocked: announce under the new id.
        assert_eq!(
            t((None, Some(Permission)), (Some(9), Some(Permission))),
            Some(ConversationAttentionChange {
                id: 9,
                kind: Some(Permission)
            })
        );
        // Linked while idle: nothing to say.
        assert_eq!(t((None, None), (Some(9), None)), None);
    }
    use crate::db::entities::conversation::ConversationStatus;
    use crate::models::AgentType;

    /// The desktop variant must carry the shared [`RetainedAppHandle`], never a
    /// bare `tauri::AppHandle`: cloning or dropping a bare handle on an ACP
    /// connection thread races `tao`'s non-atomic `Rc<EventLoopRunner>` and
    /// aborts the process. A real `AppHandle<Wry>` cannot be built in a unit
    /// test, so this pins the payload type at compile time — changing the
    /// variant back to `Tauri(tauri::AppHandle)` stops this test compiling.
    #[cfg(feature = "tauri-runtime")]
    #[test]
    fn tauri_variant_carries_the_retained_handle() {
        fn payload(emitter: &EventEmitter) -> Option<&RetainedAppHandle> {
            match emitter {
                EventEmitter::Tauri(handle) => Some(handle),
                _ => None,
            }
        }
        assert!(payload(&EventEmitter::Noop).is_none());
    }

    fn fresh_state() -> Arc<RwLock<SessionState>> {
        Arc::new(RwLock::new(SessionState::new(
            "conn-test".to_string(),
            AgentType::ClaudeCode,
            None,
            "win-test".to_string(),
            None,
        )))
    }

    #[tokio::test]
    async fn emit_with_state_bridges_status_change_to_global_channel() {
        // A ConversationStatusChanged ACP event must ALSO surface on the global
        // `conversation://changed` channel so clients NOT attached to this
        // connection (e.g. only viewing the sidebar) still observe the flip.
        let state = fresh_state();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_with_state(
            &state,
            &emitter,
            AcpEvent::ConversationStatusChanged {
                conversation_id: 7,
                status: ConversationStatus::PendingReview,
            },
        )
        .await;

        let evt = rx
            .try_recv()
            .expect("status change should bridge to the global channel");
        let p = &*evt.payload;
        assert_eq!(evt.channel, CONVERSATION_CHANGED_EVENT);
        assert_eq!(p["kind"], "status");
        assert_eq!(p["id"], 7);
        assert_eq!(p["status"], "pending_review");
    }

    fn background_event(
        tasks: Vec<crate::acp::background_status::BackgroundTaskBrief>,
        out_of_turn: bool,
    ) -> AcpEvent {
        AcpEvent::BackgroundActivity {
            session_id: "sess".into(),
            turns: Vec::new(),
            outstanding: tasks.len() as u32,
            settled: Vec::new(),
            watermark: 0,
            tasks,
            out_of_turn,
            activity_at: None,
            outstanding_tasks: vec![],
        }
    }

    fn drain(rx: &mut broadcast::Receiver<WebEvent>, channel: &str) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        while let Ok(evt) = rx.try_recv() {
            if evt.channel == channel {
                out.push((*evt.payload).clone());
            }
        }
        out
    }

    #[tokio::test]
    async fn background_changes_broadcast_on_their_own_channel() {
        use crate::acp::background_status::BackgroundTaskBrief;
        let state = fresh_state();
        {
            let mut s = state.write().await;
            s.conversation_id = Some(144);
            s.status = crate::acp::types::ConnectionStatus::Connected;
        }
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        // A background shell starts: one announcement with the task.
        let shell = BackgroundTaskBrief::new("bm227ltpx", "shell", "Wait for runs");
        emit_with_state(
            &state,
            &emitter,
            background_event(vec![shell.clone()], false),
        )
        .await;
        let sent = drain(&mut rx, CONVERSATION_BACKGROUND_EVENT);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["id"], 144);
        assert_eq!(sent[0]["background"]["task_count"], 1);
        assert_eq!(sent[0]["background"]["tasks"][0]["label"], "Wait for runs");
        assert_eq!(sent[0]["background"]["out_of_turn"], false);

        // The same state again (a watcher tick with overlay turns only) says
        // nothing new.
        emit_with_state(
            &state,
            &emitter,
            background_event(vec![shell.clone()], false),
        )
        .await;
        assert!(drain(&mut rx, CONVERSATION_BACKGROUND_EVENT).is_empty());

        // The agent wakes up out of turn, then finishes.
        emit_with_state(
            &state,
            &emitter,
            background_event(vec![shell.clone()], true),
        )
        .await;
        let sent = drain(&mut rx, CONVERSATION_BACKGROUND_EVENT);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["background"]["out_of_turn"], true);
        emit_with_state(&state, &emitter, background_event(vec![shell], false)).await;
        assert_eq!(
            drain(&mut rx, CONVERSATION_BACKGROUND_EVENT)[0]["background"]["out_of_turn"],
            false
        );

        // The connection closes: cleared, even with the task still listed.
        emit_with_state(
            &state,
            &emitter,
            AcpEvent::StatusChanged {
                status: crate::acp::types::ConnectionStatus::Disconnected,
            },
        )
        .await;
        let sent = drain(&mut rx, CONVERSATION_BACKGROUND_EVENT);
        assert_eq!(
            sent,
            vec![serde_json::json!({"id": 144, "background": null})]
        );
    }

    #[tokio::test]
    async fn refresh_announces_a_change_no_event_caused() {
        let state = fresh_state();
        {
            let mut s = state.write().await;
            s.conversation_id = Some(5);
            s.status = crate::acp::types::ConnectionStatus::Connected;
            // Announced as busy, but the state has since moved on without an
            // event (an async-task row aging out is the real case).
            s.background_announced = (
                Some(5),
                Some(crate::acp::background_status::ConversationBackground {
                    task_count: 1,
                    tasks: Vec::new(),
                    out_of_turn: false,
                    held_open: false,
                }),
            );
        }
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());
        refresh_background_broadcast(&state, &emitter).await;
        assert_eq!(
            drain(&mut rx, CONVERSATION_BACKGROUND_EVENT),
            vec![serde_json::json!({"id": 5, "background": null})]
        );
        // Nothing left to say.
        refresh_background_broadcast(&state, &emitter).await;
        assert!(drain(&mut rx, CONVERSATION_BACKGROUND_EVENT).is_empty());
    }

    #[tokio::test]
    async fn emit_with_state_non_status_event_does_not_touch_global_channel() {
        // High-frequency stream events (deltas, etc.) must NOT spam the global
        // sidebar channel — only status transitions bridge.
        let state = fresh_state();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_with_state(
            &state,
            &emitter,
            AcpEvent::ContentDelta {
                text: "hello".to_string(),
                parent_tool_use_id: None,
            },
        )
        .await;

        assert!(
            rx.try_recv().is_err(),
            "non-status ACP events must not emit on conversation://changed"
        );
    }

    #[test]
    fn web_service_status_changed_carries_only_the_running_flag() {
        let wire = serde_json::to_value(WebServiceStatusChanged { running: true }).unwrap();
        assert_eq!(wire, serde_json::json!({ "running": true }));
    }

    #[test]
    fn emit_event_broadcasts_tabs_changed_snapshot() {
        // The open-tab set syncs via the same global side-channel as the
        // sidebar: one `emit_event` on `tabs://changed` reaches every client,
        // carrying version + origin (for echo suppression) + the full set.
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_event(
            &emitter,
            TABS_CHANGED_EVENT,
            TabsChanged {
                version: 6,
                origin: "win-abc".to_string(),
                tabs: vec![],
            },
        );

        let evt = rx.try_recv().expect("tabs change should broadcast");
        let p = &*evt.payload;
        assert_eq!(evt.channel, TABS_CHANGED_EVENT);
        assert_eq!(p["version"], 6);
        assert_eq!(p["origin"], "win-abc");
        assert!(p["tabs"].is_array(), "tabs must serialize as an array");
    }

    #[test]
    fn emit_event_broadcasts_folder_change_upsert() {
        // A headlessly-created folder (e.g. an automation worktree) reaches every
        // client via `folder://changed`, carrying the full detail so clients apply
        // it without a re-fetch. The boxed `folder` serializes transparently — the
        // wire shape is `{ "kind": "upsert", "folder": { … } }`.
        use crate::db::entities::folder::FolderKind;
        use crate::models::FolderDetail;

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_event(
            &emitter,
            FOLDER_CHANGED_EVENT,
            FolderChange::Upsert {
                folder: Box::new(FolderDetail {
                    id: 42,
                    name: "repo".to_string(),
                    path: "/home/me/repo".to_string(),
                    git_branch: Some("main".to_string()),
                    default_agent_type: None,
                    last_opened_at: chrono::Utc::now(),
                    sort_order: 0,
                    color: "inherit".to_string(),
                    parent_id: Some(7),
                    kind: FolderKind::Regular,
                    alias: None,
                    group_id: None,
                    archived: false,
                }),
            },
        );

        let evt = rx.try_recv().expect("folder change should broadcast");
        let p = &*evt.payload;
        assert_eq!(evt.channel, FOLDER_CHANGED_EVENT);
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["folder"]["id"], 42);
        assert_eq!(p["folder"]["parent_id"], 7);
        assert_eq!(p["folder"]["kind"], "regular");
    }

    #[test]
    fn emit_event_broadcasts_folder_change_deleted() {
        // A removed task worktree rides the SAME channel as its creation, so a
        // client that learned about the folder from an upsert also hears it go.
        // Wire shape is id-only: `{ "kind": "deleted", "id": 42 }`.
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_event(
            &emitter,
            FOLDER_CHANGED_EVENT,
            FolderChange::Deleted { id: 42 },
        );

        let evt = rx.try_recv().expect("folder delete should broadcast");
        let p = &*evt.payload;
        assert_eq!(evt.channel, FOLDER_CHANGED_EVENT);
        assert_eq!(p["kind"], "deleted");
        assert_eq!(p["id"], 42);
        assert!(p["folder"].is_null(), "delete carries no folder detail");
    }

    #[test]
    fn emit_event_broadcasts_folder_group_change_wire_shapes() {
        // The three shapes the sidebar switches on. `layout` in particular must
        // serialize as a bare tagged variant with no body — the client treats it
        // as "re-read both lists", so any payload there would be dead weight the
        // sender is tempted to start trusting.
        use crate::models::FolderGroupDetail;

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_event(
            &emitter,
            FOLDER_GROUP_CHANGED_EVENT,
            FolderGroupChange::Upsert {
                group: FolderGroupDetail {
                    id: 3,
                    name: "Work".to_string(),
                    color: "blue".to_string(),
                    sort_order: 2,
                    archived: false,
                },
            },
        );
        let evt = rx.try_recv().expect("group upsert should broadcast");
        assert_eq!(evt.channel, FOLDER_GROUP_CHANGED_EVENT);
        let p = &*evt.payload;
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["group"]["id"], 3);
        assert_eq!(p["group"]["name"], "Work");
        assert_eq!(p["group"]["color"], "blue");
        assert_eq!(p["group"]["sort_order"], 2);

        emit_event(
            &emitter,
            FOLDER_GROUP_CHANGED_EVENT,
            FolderGroupChange::Deleted { id: 3 },
        );
        let evt = rx.try_recv().expect("group delete should broadcast");
        let p = &*evt.payload;
        assert_eq!(p["kind"], "deleted");
        assert_eq!(p["id"], 3);

        emit_event(
            &emitter,
            FOLDER_GROUP_CHANGED_EVENT,
            FolderGroupChange::Layout,
        );
        let evt = rx.try_recv().expect("layout nudge should broadcast");
        let p = &*evt.payload;
        assert_eq!(p["kind"], "layout");
        assert!(p["group"].is_null(), "the layout nudge carries no payload");
        assert!(p["id"].is_null(), "the layout nudge carries no payload");
    }

    #[test]
    fn emit_event_broadcasts_assistant_change_wire_shapes() {
        // The shapes the assistant store switches on: whole rows under
        // `assistant` / `assistants`, and a bare `resync` nudge.
        use crate::models::assistant::selection;
        use crate::models::{AgentType, AssistantAvatar, AssistantInfo, AssistantLabelSnapshot};

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());
        let now = chrono::Utc::now();
        let row = AssistantInfo {
            id: 3,
            uid: "u-3".to_string(),
            name: "Reviewer".to_string(),
            description: String::new(),
            avatar: AssistantAvatar::Monogram {
                color: "teal".to_string(),
            },
            agent_type: AgentType::Codex,
            agent_options: selection(None, &[]),
            label_snapshot: AssistantLabelSnapshot::default(),
            instructions: String::new(),
            enabled: true,
            sort_order: 1,
            revision: 2,
            created_at: now,
            updated_at: now,
            deleted_at: None,
        };

        emit_event(
            &emitter,
            ASSISTANT_CHANGED_EVENT,
            AssistantChange::Upsert {
                assistant: Box::new(row.clone()),
            },
        );
        let evt = rx.try_recv().expect("assistant upsert should broadcast");
        assert_eq!(evt.channel, ASSISTANT_CHANGED_EVENT);
        let p = &*evt.payload;
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["assistant"]["id"], 3);
        assert_eq!(p["assistant"]["revision"], 2);
        assert!(p["assistant"]
            .get("deleted_at")
            .is_some_and(|v| v.is_null()));

        emit_event(
            &emitter,
            ASSISTANT_CHANGED_EVENT,
            AssistantChange::Reordered {
                assistants: vec![row],
            },
        );
        let evt = rx.try_recv().expect("assistant reorder should broadcast");
        let p = &*evt.payload;
        assert_eq!(p["kind"], "reordered");
        assert_eq!(p["assistants"][0]["name"], "Reviewer");

        emit_event(&emitter, ASSISTANT_CHANGED_EVENT, AssistantChange::Resync);
        let evt = rx.try_recv().expect("assistant resync should broadcast");
        let p = &*evt.payload;
        assert_eq!(p["kind"], "resync");
        assert!(p["assistant"].is_null(), "the resync nudge carries no rows");
    }

    #[test]
    fn emit_event_broadcasts_conversation_tag_change_wire_shapes() {
        // The shapes the tag store switches on. A global tag's scope must reach
        // the client as an explicit `null`, not a missing key: the frontend
        // reads `folder_id === null` as "global".
        use crate::models::ConversationTagDetail;

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_event(
            &emitter,
            CONVERSATION_TAG_CHANGED_EVENT,
            ConversationTagChange::Upsert {
                tag: ConversationTagDetail {
                    id: 7,
                    folder_id: None,
                    name: "Bug".to_string(),
                    color: "#d73a4a".to_string(),
                    sort_order: 1,
                },
            },
        );
        let evt = rx.try_recv().expect("tag upsert should broadcast");
        assert_eq!(evt.channel, CONVERSATION_TAG_CHANGED_EVENT);
        let p = &*evt.payload;
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["tag"]["id"], 7);
        assert!(p["tag"].get("folder_id").is_some_and(|v| v.is_null()));
        assert_eq!(p["tag"]["name"], "Bug");
        assert_eq!(p["tag"]["color"], "#d73a4a");
        assert_eq!(p["tag"]["sort_order"], 1);

        emit_event(
            &emitter,
            CONVERSATION_TAG_CHANGED_EVENT,
            ConversationTagChange::Deleted { id: 7 },
        );
        let evt = rx.try_recv().expect("tag delete should broadcast");
        let p = &*evt.payload;
        assert_eq!(p["kind"], "deleted");
        assert_eq!(p["id"], 7);

        emit_event(
            &emitter,
            CONVERSATION_TAG_CHANGED_EVENT,
            ConversationTagChange::Reordered,
        );
        let evt = rx.try_recv().expect("reorder nudge should broadcast");
        let p = &*evt.payload;
        assert_eq!(p["kind"], "reordered");
        assert!(p["tag"].is_null(), "the reorder nudge carries no payload");

        emit_event(
            &emitter,
            CONVERSATION_TAG_CHANGED_EVENT,
            ConversationTagChange::BranchTag {
                setting: crate::models::ConversationBranchTag {
                    enabled: true,
                    color: "#6e7781".to_string(),
                },
            },
        );
        let evt = rx.try_recv().expect("branch tag change should broadcast");
        let p = &*evt.payload;
        assert_eq!(p["kind"], "branch_tag");
        assert_eq!(p["setting"]["enabled"], true);
        assert_eq!(p["setting"]["color"], "#6e7781");
    }
}
