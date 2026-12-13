//! Who is looking at codeg right now.
//!
//! Every client window reports its own presence: whether it is visible,
//! whether it has the focus, how long since the user last touched it, and
//! which session it shows. Event WebSockets report over the socket
//! (`{"action":"presence", ...}`, see `web::ws`), the desktop app's own
//! windows through the `report_client_presence` command.
//!
//! The rule the alerts are built on: a client counts as **looking** only
//! while its latest report is fresh, says visible AND focused, and the user
//! touched it recently. An open socket by itself means nothing — a phone in a
//! pocket, a laptop asleep with its socket half-open, a browser tab left in
//! the background all hold one. Before this rule, any open socket suppressed
//! the critical alerts' chat-channel fallback.
//!
//! * **anyone looking** (the opposite of "away"): some desktop or web window
//!   is looking. iOS clients never count here — a phone is where the alert
//!   goes when the user is away, not a sign that they are at their desk.
//!   An iOS socket declares itself with the extra `codeg-client.ios`
//!   WebSocket subprotocol.
//! * **looking at a session**: some client, iOS included, is looking and
//!   shows that session. Nothing is pushed about it.
//! * **talking to a session**: the phone holds a Talk-mode voice conversation
//!   with it (`talking`, see `crate::talk`), screen locked or not. While that
//!   report is fresh the session counts as looked at — nothing is pushed or
//!   reminded about it — and its critical alerts hold off. A phone that dies
//!   stops reporting, and [`STALE_AFTER`] later everything comes back.
//! * **shown on an iPhone lately**: an iOS client showed that session (or
//!   talked with it) in the last [`IOS_SHOWN_WINDOW`], whatever it does now.
//!   A phone that reads replies in the background is sent a finished turn of
//!   such a session even when no alert goes to it (`crate::push::fanout`):
//!   it is the session the user left the app on.

use std::collections::{HashMap, HashSet};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

/// Extra WebSocket subprotocol an iOS client offers next to `codeg-events`.
pub const IOS_CLIENT_PROTOCOL: &str = "codeg-client.ios";

/// A report older than this says nothing (the client sends one at least
/// every 30 s while it lives; a sleeping machine sends none).
pub const STALE_AFTER: Duration = Duration::from_secs(90);

/// A focused window nobody touched for this long is not being looked at.
pub const IDLE_AWAY: Duration = Duration::from_secs(10 * 60);

/// How long after an iOS client last showed a session it still counts as
/// shown on an iPhone lately ([`PresenceRegistry::shown_on_ios`]): long
/// enough for the agent's longer turns to finish.
pub const IOS_SHOWN_WINDOW: Duration = Duration::from_secs(3 * 60 * 60);

/// What kind of client holds a presence entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientKind {
    /// A desktop window (local or remote) or a browser tab.
    Window,
    /// The iOS app.
    Ios,
}

impl ClientKind {
    /// The kind a WebSocket declares in its `Sec-WebSocket-Protocol` list.
    pub fn from_ws_protocols(header: Option<&str>) -> Self {
        let ios = header.is_some_and(|value| {
            value
                .split(',')
                .any(|protocol| protocol.trim() == IOS_CLIENT_PROTOCOL)
        });
        if ios {
            ClientKind::Ios
        } else {
            ClientKind::Window
        }
    }
}

/// One presence report, as a client sends it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct PresenceReport {
    /// The page is visible (`document.visibilityState == "visible"`; on iOS,
    /// the scene is active).
    pub visible: bool,
    /// The window has the keyboard focus (`document.hasFocus()`).
    pub focused: bool,
    /// Seconds since the user last touched the window, when reported.
    pub idle_secs: u64,
    /// The sessions the window shows (the active tab's conversation).
    pub conversation_ids: Vec<i32>,
    /// The client holds a Talk-mode voice conversation with the sessions in
    /// `conversation_ids` (the iPhone, often with its screen locked). Counts
    /// whatever `visible`, `focused` and `idle_secs` say.
    pub talking: bool,
}

/// Whether one report, `age` old, means the user is looking.
pub fn attentive(report: &PresenceReport, age: Duration) -> bool {
    age <= STALE_AFTER
        && report.visible
        && report.focused
        && Duration::from_secs(report.idle_secs).saturating_add(age) < IDLE_AWAY
}

/// Who is looking, at one instant.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Looking {
    /// A desktop or web window is looking; `false` is "away".
    pub anyone: bool,
    /// Sessions some looking client shows.
    pub conversations: HashSet<i32>,
}

impl Looking {
    pub fn away(&self) -> bool {
        !self.anyone
    }

    pub fn at(&self, conversation_id: i32) -> bool {
        self.conversations.contains(&conversation_id)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum ClientKey {
    Socket(u64),
    Window(String),
}

#[derive(Debug, Clone)]
struct Client {
    kind: ClientKind,
    report: Option<(PresenceReport, Instant)>,
}

/// Every client's latest report. One per process (see [`snapshot`]); tests
/// build their own.
#[derive(Debug, Default)]
pub struct PresenceRegistry {
    next_socket: u64,
    clients: HashMap<ClientKey, Client>,
    /// When an iOS client last showed (or talked with) each session.
    ios_shown: HashMap<i32, Instant>,
}

impl PresenceRegistry {
    pub fn connect_socket(&mut self, kind: ClientKind) -> u64 {
        self.next_socket = self.next_socket.wrapping_add(1);
        let id = self.next_socket;
        self.clients
            .insert(ClientKey::Socket(id), Client { kind, report: None });
        id
    }

    pub fn disconnect_socket(&mut self, id: u64) {
        self.clients.remove(&ClientKey::Socket(id));
    }

    pub fn report_socket(&mut self, id: u64, report: PresenceReport, now: Instant) {
        if let Some(client) = self.clients.get_mut(&ClientKey::Socket(id)) {
            if client.kind == ClientKind::Ios && (report.visible || report.talking) {
                self.ios_shown
                    .retain(|_, at| now.saturating_duration_since(*at) <= IOS_SHOWN_WINDOW);
                for conversation_id in &report.conversation_ids {
                    self.ios_shown.insert(*conversation_id, now);
                }
            }
            client.report = Some((report, now));
        }
    }

    /// Whether an iOS client showed `conversation_id` (on screen with the app
    /// active, or in a Talk) within [`IOS_SHOWN_WINDOW`] before `now`.
    pub fn shown_on_ios(&self, conversation_id: i32, now: Instant) -> bool {
        self.ios_shown
            .get(&conversation_id)
            .is_some_and(|at| now.saturating_duration_since(*at) <= IOS_SHOWN_WINDOW)
    }

    /// A desktop window of this process, by its label.
    pub fn report_window(&mut self, label: &str, report: PresenceReport, now: Instant) {
        self.clients.insert(
            ClientKey::Window(label.to_string()),
            Client {
                kind: ClientKind::Window,
                report: Some((report, now)),
            },
        );
    }

    pub fn forget_window(&mut self, label: &str) {
        self.clients.remove(&ClientKey::Window(label.to_string()));
    }

    pub fn looking(&self, now: Instant) -> Looking {
        let mut looking = Looking::default();
        // Talking to a session is attending to it, from a pocket included.
        looking.conversations.extend(self.talking(now));
        for client in self.clients.values() {
            let Some((report, at)) = &client.report else {
                continue;
            };
            if !attentive(report, now.saturating_duration_since(*at)) {
                continue;
            }
            if client.kind == ClientKind::Window {
                looking.anyone = true;
            }
            looking
                .conversations
                .extend(report.conversation_ids.iter().copied());
        }
        looking
    }

    /// The sessions some client is talking to, by a report less than
    /// [`STALE_AFTER`] old.
    pub fn talking(&self, now: Instant) -> HashSet<i32> {
        self.clients
            .values()
            .filter_map(|client| client.report.as_ref())
            .filter(|(report, at)| {
                report.talking && now.saturating_duration_since(*at) <= STALE_AFTER
            })
            .flat_map(|(report, _)| report.conversation_ids.iter().copied())
            .collect()
    }

    /// The sessions some client's fresh report names, whatever it says about
    /// them (looking, talking, or merely shown on a locked phone).
    pub fn reported(&self, now: Instant) -> HashSet<i32> {
        self.clients
            .values()
            .filter_map(|client| client.report.as_ref())
            .filter(|(_, at)| now.saturating_duration_since(*at) <= STALE_AFTER)
            .flat_map(|(report, _)| report.conversation_ids.iter().copied())
            .collect()
    }

    /// Drop desktop-window entries nobody refreshed in a long time (a closed
    /// window never says goodbye).
    fn prune(&mut self, now: Instant) {
        self.clients.retain(|key, client| match key {
            ClientKey::Socket(_) => true,
            ClientKey::Window(_) => client
                .report
                .as_ref()
                .is_some_and(|(_, at)| now.saturating_duration_since(*at) <= STALE_AFTER * 10),
        });
    }

    pub fn socket_count(&self) -> usize {
        self.clients
            .keys()
            .filter(|key| matches!(key, ClientKey::Socket(_)))
            .count()
    }
}

static REGISTRY: LazyLock<Mutex<PresenceRegistry>> =
    LazyLock::new(|| Mutex::new(PresenceRegistry::default()));

fn with_registry<R>(f: impl FnOnce(&mut PresenceRegistry) -> R) -> R {
    let mut guard = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut guard)
}

/// Who is looking now.
pub fn snapshot() -> Looking {
    let now = Instant::now();
    with_registry(|r| {
        r.prune(now);
        r.looking(now)
    })
}

/// The sessions some client is talking to now (see
/// [`PresenceRegistry::talking`]).
pub fn talking() -> HashSet<i32> {
    let now = Instant::now();
    with_registry(|r| r.talking(now))
}

/// The sessions some client's fresh report names (see
/// [`PresenceRegistry::reported`]).
pub fn reported() -> HashSet<i32> {
    let now = Instant::now();
    with_registry(|r| r.reported(now))
}

/// Whether an iPhone showed `conversation_id` lately (see
/// [`PresenceRegistry::shown_on_ios`]).
pub fn shown_on_ios_recently(conversation_id: i32) -> bool {
    let now = Instant::now();
    with_registry(|r| r.shown_on_ios(conversation_id, now))
}

/// A desktop window of this process reported its presence.
pub fn report_window(label: &str, report: PresenceReport) {
    let now = Instant::now();
    with_registry(|r| r.report_window(label, report, now));
}

/// Drop a desktop window's entry at once (a Talk on this Mac that ended,
/// rather than waiting [`STALE_AFTER`] for its report to go stale).
pub fn forget_window(label: &str) {
    with_registry(|r| r.forget_window(label));
}

/// How many event WebSockets are connected (diagnostics).
pub fn socket_count() -> usize {
    with_registry(|r| r.socket_count())
}

/// One live event WebSocket's presence entry, for as long as it is held.
pub struct SocketPresence {
    id: u64,
    kind: ClientKind,
}

impl SocketPresence {
    pub fn register(kind: ClientKind) -> Self {
        let id = with_registry(|r| r.connect_socket(kind));
        Self { id, kind }
    }

    pub fn kind(&self) -> ClientKind {
        self.kind
    }

    pub fn report(&self, report: PresenceReport) {
        let now = Instant::now();
        with_registry(|r| r.report_socket(self.id, report, now));
    }
}

impl Drop for SocketPresence {
    fn drop(&mut self) {
        with_registry(|r| r.disconnect_socket(self.id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn report(visible: bool, focused: bool, idle_secs: u64, ids: &[i32]) -> PresenceReport {
        PresenceReport {
            visible,
            focused,
            idle_secs,
            conversation_ids: ids.to_vec(),
            talking: false,
        }
    }

    #[test]
    fn a_connected_socket_without_a_report_is_not_looking() {
        let mut r = PresenceRegistry::default();
        r.connect_socket(ClientKind::Window);
        let now = Instant::now();
        assert_eq!(r.looking(now), Looking::default());
        assert!(r.looking(now).away());
    }

    #[test]
    fn only_a_visible_focused_recent_window_is_looking() {
        let now = Instant::now();
        let mut r = PresenceRegistry::default();
        let hidden = r.connect_socket(ClientKind::Window);
        let unfocused = r.connect_socket(ClientKind::Window);
        let idle = r.connect_socket(ClientKind::Window);
        r.report_socket(hidden, report(false, true, 0, &[1]), now);
        r.report_socket(unfocused, report(true, false, 0, &[2]), now);
        r.report_socket(idle, report(true, true, 11 * 60, &[3]), now);
        assert!(r.looking(now).away());
        assert!(r.looking(now).conversations.is_empty());

        let focused = r.connect_socket(ClientKind::Window);
        r.report_socket(focused, report(true, true, 5, &[4]), now);
        let looking = r.looking(now);
        assert!(looking.anyone);
        assert!(looking.at(4));
        assert!(!looking.at(1));
    }

    #[test]
    fn a_report_goes_stale_and_idle_time_keeps_counting() {
        let t0 = Instant::now();
        let mut r = PresenceRegistry::default();
        let id = r.connect_socket(ClientKind::Window);
        r.report_socket(id, report(true, true, 0, &[7]), t0);
        assert!(r.looking(t0 + Duration::from_secs(60)).anyone);
        // A sleeping laptop keeps its socket but stops reporting.
        assert!(r.looking(t0 + STALE_AFTER + Duration::from_secs(1)).away());

        // 9.5 minutes idle at report time, plus a minute since: away.
        let t1 = t0 + Duration::from_secs(1000);
        r.report_socket(id, report(true, true, 570, &[7]), t1);
        assert!(r.looking(t1).anyone);
        assert!(r.looking(t1 + Duration::from_secs(60)).away());
    }

    #[test]
    fn an_ios_client_never_makes_the_user_present_but_shows_its_session() {
        let now = Instant::now();
        let mut r = PresenceRegistry::default();
        let phone = r.connect_socket(ClientKind::Ios);
        r.report_socket(phone, report(true, true, 0, &[9]), now);
        let looking = r.looking(now);
        assert!(looking.away(), "a phone in hand is not a desk");
        assert!(looking.at(9), "but the session on its screen is seen");
    }

    #[test]
    fn closing_a_socket_drops_its_presence() {
        let now = Instant::now();
        let mut r = PresenceRegistry::default();
        let id = r.connect_socket(ClientKind::Window);
        r.report_socket(id, report(true, true, 0, &[]), now);
        assert!(r.looking(now).anyone);
        r.disconnect_socket(id);
        assert!(r.looking(now).away());
        assert_eq!(r.socket_count(), 0);
    }

    #[test]
    fn desktop_windows_report_by_label_and_expire() {
        let t0 = Instant::now();
        let mut r = PresenceRegistry::default();
        r.report_window("main", report(true, true, 0, &[5]), t0);
        assert!(r.looking(t0).at(5));
        r.report_window("main", report(true, false, 0, &[5]), t0);
        assert!(r.looking(t0).away(), "the newer report replaces the older");
        r.prune(t0 + STALE_AFTER * 11);
        assert!(r.clients.is_empty());
    }

    #[test]
    fn the_ios_subprotocol_marks_the_client_kind() {
        assert_eq!(
            ClientKind::from_ws_protocols(Some("codeg-events, codeg-client.ios, codeg-token.abc")),
            ClientKind::Ios
        );
        assert_eq!(
            ClientKind::from_ws_protocols(Some("codeg-events, codeg-token.abc")),
            ClientKind::Window
        );
        assert_eq!(ClientKind::from_ws_protocols(None), ClientKind::Window);
    }

    /// The phone talking from a pocket: its scene is in the background, so
    /// it is not looking, but the session it talks to counts as attended
    /// until its reports stop.
    #[test]
    fn talking_attends_its_session_until_the_reports_stop() {
        let t0 = Instant::now();
        let mut r = PresenceRegistry::default();
        let phone = r.connect_socket(ClientKind::Ios);
        r.report_socket(
            phone,
            PresenceReport {
                talking: true,
                ..report(false, false, 0, &[12])
            },
            t0,
        );
        let looking = r.looking(t0);
        assert!(looking.away(), "talking is not sitting at the desk");
        assert!(looking.at(12));
        assert!(!looking.at(13));
        assert_eq!(r.talking(t0), HashSet::from([12]));

        let later = t0 + STALE_AFTER + Duration::from_secs(1);
        assert!(!r.looking(later).at(12), "a dead phone gets alerts again");
        assert!(r.talking(later).is_empty());

        // Talk ended: the same session in hand, but not talked to.
        r.report_socket(phone, report(false, false, 0, &[12]), later);
        assert!(r.talking(later).is_empty());
        assert!(!r.looking(later).at(12));
    }

    #[test]
    fn a_fresh_report_names_its_sessions_whatever_it_says() {
        let mut r = PresenceRegistry::default();
        let t0 = Instant::now();
        let phone = r.connect_socket(ClientKind::Ios);
        // A locked phone showing session 25: not looking, not talking.
        r.report_socket(phone, report(false, false, 0, &[25]), t0);
        assert!(r.looking(t0).conversations.is_empty());
        assert_eq!(r.reported(t0), HashSet::from([25]));
        let later = t0 + STALE_AFTER + Duration::from_secs(1);
        assert!(r.reported(later).is_empty(), "a dead phone names nothing");
    }

    /// Talk on this Mac reports under a window key of its own: the session
    /// counts as attended, nobody counts as at the desk, and the entry goes
    /// as soon as the Talk ends.
    #[test]
    fn a_talk_on_this_mac_attends_its_session_until_forgotten() {
        let mut r = PresenceRegistry::default();
        let t0 = Instant::now();
        r.report_window(
            "talk-voice:3",
            PresenceReport {
                talking: true,
                ..report(false, false, 0, &[21])
            },
            t0,
        );
        let looking = r.looking(t0);
        assert!(looking.away());
        assert!(looking.at(21));
        assert_eq!(r.talking(t0), HashSet::from([21]));
        r.forget_window("talk-voice:3");
        assert!(r.talking(t0).is_empty());
        assert!(!r.looking(t0).at(21));
    }

    #[test]
    fn a_presence_message_parses_with_missing_fields() {
        let parsed: PresenceReport = serde_json::from_str(r#"{"visible":true}"#).unwrap();
        assert_eq!(parsed, report(true, false, 0, &[]));
    }

    /// The session the phone showed (or talked with) counts as shown on an
    /// iPhone for a few hours after, whatever the phone does since: a
    /// desktop window's report, or a phone's hidden one, records nothing.
    #[test]
    fn a_session_an_iphone_showed_counts_as_shown_for_a_few_hours() {
        let t0 = Instant::now();
        let mut r = PresenceRegistry::default();
        let phone = r.connect_socket(ClientKind::Ios);
        let desk = r.connect_socket(ClientKind::Window);
        r.report_socket(desk, report(true, true, 0, &[1]), t0);
        r.report_socket(phone, report(false, false, 0, &[2]), t0);
        assert!(!r.shown_on_ios(1, t0), "a desktop window is not a phone");
        assert!(!r.shown_on_ios(2, t0), "a phone that does not show it");

        r.report_socket(phone, report(true, true, 0, &[3]), t0);
        // Left the app: the report says hidden, the session stays shown.
        r.report_socket(
            phone,
            report(false, false, 0, &[3]),
            t0 + Duration::from_secs(5),
        );
        r.disconnect_socket(phone);
        assert!(r.shown_on_ios(3, t0 + IOS_SHOWN_WINDOW));
        assert!(!r.shown_on_ios(3, t0 + IOS_SHOWN_WINDOW + Duration::from_secs(1)));

        // A Talk with the screen locked shows it too.
        let talk = r.connect_socket(ClientKind::Ios);
        r.report_socket(
            talk,
            PresenceReport {
                talking: true,
                ..report(false, false, 0, &[4])
            },
            t0,
        );
        assert!(r.shown_on_ios(4, t0 + Duration::from_secs(60)));
    }
}
