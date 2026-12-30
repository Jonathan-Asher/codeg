//! Remote-workspace IPC proxy.
//!
//! When a desktop window is opened against a remote codeg-server, every API
//! call and WebSocket event for that connection is funnelled through Rust
//! commands defined here. The webview never opens an HTTP/WS connection to
//! the remote host directly — that path is blocked by the Tauri webview's
//! secure-context mixed-content rules whenever the remote URL is plain
//! `http://`. Routing through Rust (reqwest + tokio-tungstenite) bypasses
//! those rules and gives us a single place to manage auth, reconnect, and
//! per-window event isolation.
//!
//! ## Isolation contract
//!
//! - Different `connection_id`s use distinct Tauri event channels and
//!   distinct background WS tasks.
//! - Within one `connection_id`, multiple webviews (main + remote-settings
//!   child window, etc.) share **one** underlying WS connection. Each
//!   subscriber label has its own event name (`remote-ws-event-{id}-{label}`)
//!   and target, and the JS transport listens on that name from its own
//!   webview. We never `app.emit(...)` globally, and since no two windows
//!   share an event name, each window receives each frame exactly once.
//! - When the last subscriber for a connection unsubscribes (or its window
//!   is destroyed), the WS task shuts down and the entry is removed from
//!   the proxy state.
//!
//! The whole module is gated to `feature = "tauri-runtime"` via `mod.rs`;
//! the inner-attribute form here would duplicate the predicate.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use axum::body::Bytes;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use futures_util::stream::FuturesUnordered;
use futures_util::{SinkExt, Stream, StreamExt};
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::rt::TokioIo;
use sea_orm::DatabaseConnection;
use serde_json::Value;
use tauri::{AppHandle, Emitter, EventTarget, Manager, State, WebviewWindow};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, watch, Mutex, Notify, RwLock};
use tokio::time::Instant;
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    error::UrlError,
    handshake::client::{Request, Response},
    http::{HeaderMap, HeaderValue, Uri},
    protocol::WebSocketConfig,
    Error as WsError, Message,
};
use tokio_tungstenite::MaybeTlsStream;
use tokio_util::sync::CancellationToken;
use tower_service::Service;

/// Outbound mpsc capacity per remote WS. Bounded so a runaway frontend
/// cannot exhaust memory by piling client-→-server messages, but generous
/// enough to absorb a brief handshake burst (multiple attaches firing at
/// the same moment when the user opens several conversation tabs).
const OUTBOUND_CAPACITY: usize = 64;

/// Maximum time `remote_ws_send_text` will wait for the outbound mpsc to
/// accept a frame before failing. Under sustained backpressure we'd rather
/// surface the failure to the JS side (which can reissue attaches) than
/// silently drop or block the Tauri command worker indefinitely.
const OUTBOUND_SEND_TIMEOUT: Duration = Duration::from_secs(2);

use crate::app_error::{
    AppCommandError, AppErrorCode, UPLOAD_I18N_KEY_NOT_A_FILE, UPLOAD_I18N_KEY_TOO_LARGE,
};
use crate::commands::clipboard;
use crate::db::service::remote_workspace_connection_service;
use crate::db::AppDatabase;
use crate::models::{RemoteWorkspaceConnectionInfo, ToHeaderMap};
use crate::web::event_bridge::EventCursor;
use crate::web::ws::RESUME_PROTOCOL_PREFIX;
use crate::web::ws_frame_cap::{self, DEFLATE_PROTOCOL, MAX_FRAME_PROTOCOL_PREFIX};
use crate::workspace_transfer::{
    TransferDirection, TransferState, WorkspaceTransferManager, WorkspaceTransferProgress,
    WORKSPACE_TRANSFER_PROGRESS_EVENT,
};

/// Default HTTP request timeout. Long enough to survive remote ACP prompts
/// (which can stream for a while) but bounded so a hung remote can't lock a
/// webview indefinitely. Matches the JS-side `WEB_CALL_TIMEOUT_MS` ceiling
/// for unannotated requests. Callers that need more (e.g. the 60s ACP
/// `acp_describe_agent_options` probe) pass an explicit `timeout_ms` to
/// `remote_http_call`, which then uses `RequestBuilder::timeout` to override
/// this default for that single request.
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);

/// Upper bound on per-request timeout overrides. Caps how much a caller can
/// extend the default — protects against a buggy / malicious JS caller
/// supplying a huge value and locking a Tauri command worker on a hung
/// remote. 10 minutes is comfortably above every existing override (the
/// longest today is 70s for `describeAgentOptions`).
const HTTP_TIMEOUT_MAX: Duration = Duration::from_secs(600);

/// Bound on writing one frame (an outbound frame, a pong, a close) to the
/// event socket. A socket whose buffer is wedged must not stall the read
/// loop: a write that does not complete in time costs the socket.
const WS_SEND_TIMEOUT: Duration = Duration::from_secs(4);

/// How soon after one dial the next one starts while there is no socket: by
/// how long that has been so. Dials overlap ([`WS_MAX_DIALS`]) and the first to
/// open wins, so a line that comes back is taken within about this time.
/// Before, one dial at a time waited up to 10 s for an answer and then paused
/// for up to 30 s, and a line back right after a dial had begun was often found
/// half a minute later.
const WS_DIAL_GAPS: [(Duration, Duration); 2] = [
    (Duration::from_secs(60), Duration::from_millis(1500)),
    (Duration::from_secs(5 * 60), Duration::from_secs(5)),
];
/// The gap after the last of those: a server that is off, a laptop left alone.
const WS_DIAL_GAP_LATE: Duration = Duration::from_secs(15);
/// Dials in flight at once. Three or four cover a dial's whole timeout, so a
/// first packet goes out every gap however long the others take to fail.
const WS_MAX_DIALS: usize = 4;
/// Shortest gap between the starts of two dials, whatever asks for one: a
/// refused connection fails in no time, and so does a socket that a restarting
/// server closes as soon as it is open.
const WS_MIN_DIAL_GAP: Duration = Duration::from_secs(1);
/// A socket that lived this long ends the outage before it: the next one
/// starts with the short gaps again.
const WS_SETTLED: Duration = Duration::from_secs(10);
/// A socket that was lost is not announced for this long. Most are replaced
/// within it, and the windows then only catch up.
const WS_QUIET_SWITCH: Duration = Duration::from_millis(1200);

/// Most idle connections the proxy's HTTP pool keeps per remote. HTTP/1.1
/// carries one request at a time per connection and reqwest sets no
/// per-host cap, so a window's startup burst opens one connection for every
/// request in flight — about 70 against the box after an app restart. With
/// no cap on the idle pool they all stayed open until its idle timeout, and
/// any the client lost meanwhile (sleep, a network change) stayed open on
/// the server for good. Past this many, a connection is closed as soon as
/// its request is done.
const HTTP_POOL_MAX_IDLE_PER_HOST: usize = 8;
/// An idle pooled connection is closed by this side well before the
/// server's own idle timeout (120 s, `web::serve`), so a request never
/// races the server closing the very connection it picked.
const HTTP_POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(30);
/// TCP keepalive on the proxy's connections, for a long call whose answer
/// has not started: the server vanishing is noticed by the probes.
const HTTP_TCP_KEEPALIVE: Duration = Duration::from_secs(60);
/// A remote that does not even answer the TCP handshake (asleep, off the
/// tailnet) fails a call fast instead of after the whole request timeout.
const HTTP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// Heartbeat for the proxied WS. A socket that died while the laptop slept
/// (lid closed) never produces a read error or a close frame by itself:
/// the kernel only learns the peer is gone when something is written and
/// the retransmits time out, and this task writes nothing unless the
/// frontend sends a frame. So it would sit in the read loop indefinitely
/// while the remote server streams a whole turn into the void — the
/// "stale transcript after wake" bug. The heartbeat pings after
/// `WS_HEARTBEAT_INTERVAL` of silence (any inbound byte is proof of life,
/// so a busy stream never pays for it). The remote axum server answers
/// protocol-level pings on its own.
///
/// A ping without an answer does not cost the socket. It opens a second line
/// next to it (`HeartbeatAction::Suspect`), and whichever speaks first is
/// kept. That is what makes the short deadlines below safe: a slow server
/// answers on the first line and the second is dropped. And it is what helps
/// with a connection that is stuck rather than dead. After packet loss TCP
/// waits longer and longer between retries, so an open connection can stay
/// silent for a minute while a new one is answered at once; seen on a line to
/// another continent, where a health check passed in 300 ms and the socket it
/// was meant to vouch for stayed silent for up to 84 s.
const WS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(8);
/// The same while a turn streams on screen in a subscribed window
/// (`remote_ws_set_streaming`): silence mid-turn is suspicious sooner.
const WS_STREAM_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(3);
/// How long a ping may go unanswered before the second line is opened: twice
/// the usual round trip, within these.
const WS_PATIENCE_MIN: Duration = Duration::from_millis(1500);
const WS_PATIENCE_MAX: Duration = Duration::from_secs(4);
/// The same for a check the frontend asks for (`remote_ws_probe`, sent on
/// tab-visible / lid-open): the user is looking at the screen, and the socket
/// has probably slept.
const WS_WAKE_PATIENCE_MIN: Duration = Duration::from_millis(700);
const WS_WAKE_PATIENCE_MAX: Duration = Duration::from_secs(2);
/// How long after that neither line may answer before the socket is given up
/// and the windows are told.
const WS_GIVE_UP: Duration = Duration::from_secs(5);
/// Round-trip samples the heartbeat keeps.
const WS_RTT_SAMPLES: usize = 16;
/// Bound on one handshake attempt (TCP + TLS + upgrade). A connect toward a
/// host that silently drops packets — a laptop that just woke, a VPN still
/// re-establishing — otherwise waits out the OS's own connect timeout, which
/// can take minutes. Timing out is a transient failure like any other network
/// error, and other dials run meanwhile (`WS_DIAL_GAPS`).
const WS_CONNECT_TIMEOUT: Duration = Duration::from_secs(8);
/// Bound on writing a heartbeat ping. A dead socket normally accepts the
/// write into the kernel buffer (the missing pong is what catches it), but a
/// socket whose buffer is wedged must not stall the read loop either.
const WS_PING_SEND_TIMEOUT: Duration = Duration::from_secs(2);

/// MUST match the values in `src/web/auth.rs` (this crate) and
/// `src/lib/transport/ws-auth.ts`. The server's auth middleware reads the
/// `sec-websocket-protocol` header looking for `codeg-token.{base64url}`.
const WS_EVENT_PROTOCOL: &str = "codeg-events";
const WS_TOKEN_PROTOCOL_PREFIX: &str = "codeg-token.";
const WS_EVENTS_PATH: &str = "/ws/events";

/// The largest event frame this proxy asks a server for, offered as
/// `codeg-max-frame.<bytes>` (see [`crate::web::ws_frame_cap`]). A server that
/// knows the offer shrinks a larger frame, and the frontend reloads what was
/// left out over HTTP.
///
/// One socket carries every session of a server, so a frame it cannot take
/// silences all of them: a 21-hour turn with 5,197 tool calls attached as a
/// single 30 MB snapshot, past tungstenite's default 16 MiB frame limit, and
/// the socket died and was redialed every two seconds. The offer is well below
/// what the socket accepts because a remote link can be slow, and no other
/// event or pong gets through while one frame is on its way.
const WS_ANNOUNCED_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// The largest frame the socket accepts, for a server too old to know the
/// offer above and for a frame it could not shrink far enough. Tungstenite's
/// own default for a whole message; its default for one frame is 16 MiB, and
/// servers send each message as one frame.
const WS_ACCEPTED_FRAME_BYTES: usize = 64 * 1024 * 1024;

/// Internal Tauri-event channels emitted by this proxy. The frontend
/// `RemoteDesktopTransport` reserves these names. MUST match the
/// equivalents in `src/lib/transport/constants.ts` and the
/// `__disconnected__` / `__unauthorized__` literals in
/// `src/lib/transport/remote-desktop-transport.ts`.
const WS_READY_CHANNEL: &str = "__ready__";
const WS_DISCONNECTED_CHANNEL: &str = "__disconnected__";
const WS_UNAUTHORIZED_CHANNEL: &str = "__unauthorized__";

/// One entry per active remote `connection_id` with at least one webview
/// subscribed.
struct WsTaskEntry {
    /// subscription_id (opaque string generated by the JS transport) →
    /// subscriber metadata. Using an opaque ID as the key means two concurrent
    /// transports for the same label never collide: each has its own key, so a
    /// stale unsubscribe from an old transport only removes its own entry and
    /// cannot affect a new transport that reused the same label.
    /// Fan-out deduplicates labels so a label shared by two subscriptions
    /// (shouldn't happen in practice) still receives only one copy per frame.
    subscribers: Mutex<HashMap<String, WsSubscriber>>,
    /// True only after the current underlying WebSocket has emitted `__ready__`.
    ready: RwLock<bool>,
    /// Signals the background WS task to exit.
    shutdown_tx: watch::Sender<bool>,
    /// Outbound text messages to forward over the WS to the remote server.
    /// Used by the attach protocol (Phase 4a) so a Tauri frontend can send
    /// `attach`/`detach`/`ping` frames through the proxy without owning the
    /// WS itself. Frames are dropped (with a warning log) when the WS is
    /// not currently OPEN — the JS-side `RemoteEventStream` re-issues
    /// attach frames on every `__ready__` so a transient WS gap is recovered
    /// automatically.
    outbound_tx: mpsc::Sender<String>,
    /// Wake-time liveness probe requested by the frontend
    /// (`remote_ws_probe`): the WS task pings at once under the short
    /// `WS_PROBE_PONG_TIMEOUT` instead of waiting for the next quiet
    /// interval — or, while it is between reconnect attempts, skips the rest
    /// of the backoff wait. A `Notify` so a request landing between two loop
    /// iterations is kept as a permit, not lost.
    probe: Notify,
    /// Subscriptions whose window has a turn streaming on screen
    /// (`remote_ws_set_streaming`). While any does, the heartbeat watches the
    /// socket more closely; `streaming_changed` tells the read loop.
    streaming: std::sync::Mutex<HashSet<String>>,
    streaming_changed: Notify,
}

impl WsTaskEntry {
    fn is_streaming(&self) -> bool {
        self.streaming
            .lock()
            .map(|subs| !subs.is_empty())
            .unwrap_or(false)
    }

    fn set_subscription_streaming(&self, subscription_id: &str, streaming: bool) {
        let changed = match self.streaming.lock() {
            Ok(mut subs) if streaming => subs.insert(subscription_id.to_string()),
            Ok(mut subs) => subs.remove(subscription_id),
            Err(_) => false,
        };
        if changed {
            self.streaming_changed.notify_one();
        }
    }

    /// Drop the streaming flags of subscriptions that are gone.
    fn forget_streaming<'a>(&self, subscription_ids: impl IntoIterator<Item = &'a String>) {
        let mut changed = false;
        if let Ok(mut subs) = self.streaming.lock() {
            // Every id is removed: no short-circuit.
            for id in subscription_ids {
                changed |= subs.remove(id);
            }
        }
        if changed {
            self.streaming_changed.notify_one();
        }
    }
}

#[derive(Clone)]
struct WsSubscriber {
    label: String,
    window_instance_id: String,
}

/// Matches `reqwest`'s own default redirect bound.
const MAX_REMOTE_REDIRECTS: usize = 10;

/// Two URLs reach the same server over the same kind of channel.
///
/// Scheme, host and port — a true origin, one notch stricter than the host-and-
/// port test `reqwest` uses to decide whether to strip `Authorization`. The
/// extra notch is the point: on a connection configured as `https://box:8443`,
/// a hop to `http://box:8443` keeps reqwest's host and port identical, so its
/// rule would allow it and put the connection's credentials on the wire in
/// plaintext. Refusing a scheme change costs only the `http` → `https` upgrade
/// on an identical explicit port, which is a URL the user can simply configure.
fn same_remote_origin(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// `host:port` for an error message. The port is not decoration: two ports on
/// one host are two origins here, and "refused a redirect off 127.0.0.1 to
/// 127.0.0.1" would read as a bug.
fn origin_label(url: &reqwest::Url) -> String {
    match (url.host_str(), url.port_or_known_default()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_string(),
        _ => url.as_str().to_string(),
    }
}

/// Redirect policy for every request that carries a connection's credentials.
///
/// `reqwest` already drops `Authorization` once a redirect crosses to another
/// host, so such a hop could only ever have come back 401 anyway. What it does
/// not know to drop is the connection's custom headers, which are credentials
/// of exactly the same kind — a Cloudflare Access service token, a proxy
/// secret. Refusing the hop keeps them on the host the user configured, and
/// turns what would have been a confusing 401 into a message that names the
/// problem. Same-host redirects still follow, under reqwest's own bound.
pub(crate) fn connection_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let Some(previous) = attempt.previous().last() else {
            return attempt.follow();
        };
        if !same_remote_origin(previous, attempt.url()) {
            let message = format!(
                "refused a redirect off {} to {}: it would hand the connection's \
                 custom headers to another host",
                origin_label(previous),
                origin_label(attempt.url()),
            );
            return attempt.error(message);
        }
        // `>` not `>=`, to land on the same count `Policy::limited` allows.
        if attempt.previous().len() > MAX_REMOTE_REDIRECTS {
            return attempt.error(format!("more than {MAX_REMOTE_REDIRECTS} redirects"));
        }
        attempt.follow()
    })
}

/// Flatten a failed request into a detail string worth showing.
///
/// `reqwest`'s own `Display` stops at the outermost layer — "error following
/// redirect for url (…)", "error sending request for url (…)" — which is
/// precisely the layer that carries no reason. Everything worth reading is in
/// the source chain: the redirect refusal above, the connect error, the TLS
/// failure. Without this the host-pinning error reaches the user as a bare
/// "error following redirect" and looks like a bug rather than a decision.
pub(crate) fn request_error_detail(err: &reqwest::Error) -> String {
    let mut detail = err.to_string();
    let mut source: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(err);
    while let Some(cause) = source {
        detail.push_str(": ");
        detail.push_str(&cause.to_string());
        source = cause.source();
    }
    detail
}

/// Tauri-managed singleton.
pub struct RemoteProxyState {
    tasks: Mutex<HashMap<i32, Arc<WsTaskEntry>>>,
    destroyed_window_instances: Mutex<HashSet<String>>,
    /// Replaced after a lost line ([`RemoteProxyState::renew_http`]).
    http: std::sync::RwLock<reqwest::Client>,
    workspace_http: reqwest::Client,
}

/// The builder both of the proxy's long-lived HTTP clients start from: one
/// shared pool per client, bounded (see `HTTP_POOL_MAX_IDLE_PER_HOST`).
fn proxy_http_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(connection_redirect_policy())
        .pool_max_idle_per_host(HTTP_POOL_MAX_IDLE_PER_HOST)
        .pool_idle_timeout(HTTP_POOL_IDLE_TIMEOUT)
        .tcp_keepalive(HTTP_TCP_KEEPALIVE)
        .connect_timeout(HTTP_CONNECT_TIMEOUT)
}

/// The client API calls go through.
fn api_http_client() -> reqwest::Result<reqwest::Client> {
    proxy_http_client_builder().timeout(HTTP_TIMEOUT).build()
}

impl RemoteProxyState {
    /// The proxy's API client (pooled, with the proxy's timeouts), for a call
    /// to a remote server. Take it for each call: it is replaced when a line
    /// was lost.
    pub(crate) fn http_client(&self) -> reqwest::Client {
        self.http.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Start over with no pooled connections. What cut an event socket off
    /// (sleep, another network, lost packets) did the same to the idle ones in
    /// the pool, and a call that picked one of those would wait for its whole
    /// timeout. Calls under way finish on the client they started with.
    fn renew_http(&self) {
        if let Ok(client) = api_http_client() {
            *self.http.write().unwrap_or_else(|e| e.into_inner()) = client;
        }
    }

    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(HashMap::new()),
            destroyed_window_instances: Mutex::new(HashSet::new()),
            http: std::sync::RwLock::new(
                api_http_client().expect("failed to build reqwest client for remote proxy"),
            ),
            workspace_http: proxy_http_client_builder()
                .build()
                .expect("failed to build reqwest workspace client for remote proxy"),
        }
    }

    /// The untimed client used for workspace transfers — also the video
    /// preview's range forwarder (`commands::workspace_media`), which sets a
    /// per-request timeout of its own.
    pub(crate) fn workspace_http(&self) -> &reqwest::Client {
        &self.workspace_http
    }

    /// Register a forced-close cleanup hook for a concrete Tauri webview
    /// instance. This runs from window creation time, before frontend code can
    /// issue `remote_ws_subscribe`, so even a window destroyed while the
    /// subscribe invoke is still queued gets a tombstone before any late
    /// subscription insert can land.
    pub fn register_window_instance_cleanup(
        self: &Arc<Self>,
        window: &WebviewWindow,
        window_instance_id: String,
    ) {
        let proxy = self.clone();
        let label = window.label().to_string();
        window.on_window_event(move |event| {
            if !matches!(event, tauri::WindowEvent::Destroyed) {
                return;
            }
            let proxy = proxy.clone();
            let label = label.clone();
            let window_instance_id = window_instance_id.clone();
            tauri::async_runtime::spawn(async move {
                proxy
                    .mark_window_instance_destroyed(&label, &window_instance_id)
                    .await;
            });
        });
    }

    /// Remove one subscription by its opaque ID. Shuts down the WS task if
    /// no subscribers remain. A stale unsubscribe from a destroyed transport
    /// only removes its own ID and cannot affect any other transport.
    async fn remove_subscription(self: &Arc<Self>, connection_id: i32, subscription_id: &str) {
        let shutdown_tx = {
            let mut tasks = self.tasks.lock().await;
            let entry = match tasks.get(&connection_id) {
                Some(e) => e.clone(),
                None => return,
            };
            let mut subs = entry.subscribers.lock().await;
            subs.remove(subscription_id);
            entry.forget_streaming([&subscription_id.to_string()]);
            if subs.is_empty() {
                tasks.remove(&connection_id);
                Some(entry.shutdown_tx.clone())
            } else {
                None
            }
        };
        if let Some(tx) = shutdown_tx {
            let _ = tx.send(true);
        }
    }

    /// Remove all subscriptions owned by the destroyed window instance. This
    /// is the forced-close fallback when the JS transport cannot call
    /// `remote_ws_unsubscribe`. The instance ID is generated before the window
    /// loads and carried through the URL, so a new window that reuses the same
    /// label has a different ID and is never touched by stale cleanup.
    async fn mark_window_instance_destroyed(
        self: &Arc<Self>,
        label: &str,
        window_instance_id: &str,
    ) {
        let shutdown_txs = {
            let mut destroyed = self.destroyed_window_instances.lock().await;
            destroyed.insert(window_instance_id.to_string());
            let mut tasks = self.tasks.lock().await;
            let connection_ids: Vec<i32> = tasks.keys().copied().collect();
            let mut shutdown_txs = Vec::new();

            for connection_id in connection_ids {
                let entry = match tasks.get(&connection_id) {
                    Some(e) => e.clone(),
                    None => continue,
                };
                let mut subs = entry.subscribers.lock().await;
                let gone: Vec<String> = subs
                    .iter()
                    .filter(|(_, sub)| {
                        sub.label == label && sub.window_instance_id == window_instance_id
                    })
                    .map(|(id, _)| id.clone())
                    .collect();
                for id in &gone {
                    subs.remove(id);
                }
                entry.forget_streaming(&gone);
                let is_empty = subs.is_empty();
                drop(subs);
                if is_empty {
                    if let Some(stored) = tasks.get(&connection_id) {
                        if Arc::ptr_eq(stored, &entry) {
                            tasks.remove(&connection_id);
                            shutdown_txs.push(entry.shutdown_tx.clone());
                        }
                    }
                }
            }
            shutdown_txs
        };
        for tx in shutdown_txs {
            let _ = tx.send(true);
        }
    }
}

impl Default for RemoteProxyState {
    fn default() -> Self {
        Self::new()
    }
}

// ─── HTTP proxy command ────────────────────────────────────────────────

/// Forward an HTTP API call to the remote codeg-server identified by
/// `connection_id`. The frontend's `RemoteDesktopTransport.call(cmd, args)`
/// delegates to this; it never opens a fetch from the webview. Errors are
/// mapped as `send_remote_api_call` describes.
#[tauri::command]
pub async fn remote_http_call(
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    command: String,
    args: Option<Value>,
    timeout_ms: Option<u64>,
) -> Result<Value, AppCommandError> {
    let conn = remote_workspace_connection_service::get(&db.conn, connection_id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    let url = format!(
        "{}/api/{}",
        conn.base_url.trim_end_matches('/'),
        command.trim_start_matches('/')
    );

    let body = args.unwrap_or(Value::Object(serde_json::Map::new()));
    // Per-request override beats the client-wide 30s default. Used by the
    // ACP probe path (`describeAgentOptions`) whose backend deadline is
    // longer than 30s — without this override, reqwest would abort here
    // before the backend can return its structured `ProbeTimedOut`.
    let timeout = timeout_ms.map(|ms| Duration::from_millis(ms).min(HTTP_TIMEOUT_MAX));

    send_remote_api_call(&command, || {
        let request = proxy
            .http_client()
            .post(&url)
            .bearer_auth(conn.token.trim())
            .headers(conn.headers.to_header_map())
            .json(&body);
        match timeout {
            Some(timeout) => request.timeout(timeout),
            None => request,
        }
    })
    .await
}

/// `message` of a remote call whose answer stopped arriving part-way: the
/// server sent its status and headers, then the body was cut off (the server
/// restarted, the link dropped) or stalled past the request's deadline. It is
/// a link failure like a failed send, and the frontend treats the two alike
/// (`isRemoteUnreachable` in `src/lib/transport/remote-desktop-transport.ts`
/// matches this text — keep them in sync).
const REMOTE_RESPONSE_INTERRUPTED: &str = "Remote response was interrupted";

/// Remote API commands that only read, so sending one twice changes nothing.
/// Every `list_*` / `get_*` handler on codeg-server is a plain read; anything
/// else may change state and is never resent.
fn is_read_only_command(command: &str) -> bool {
    let name = command.trim_start_matches('/');
    name.starts_with("list_") || name.starts_with("get_")
}

/// The error for a response body that could not be read to its end.
///
/// reqwest reports every such failure, a timeout and a connection closed
/// mid-body alike, as the bare "error decoding response body": the reason is
/// only in the source chain, so it goes into `detail` whole.
fn body_read_error(err: &reqwest::Error) -> AppCommandError {
    AppCommandError::network(REMOTE_RESPONSE_INTERRUPTED).with_detail(request_error_detail(err))
}

/// Parse a body that arrived whole. Failing here means the remote sent
/// something that is not the JSON it should have, not that the link broke.
fn parse_json_body<T: serde::de::DeserializeOwned>(
    body: &[u8],
    message: &str,
) -> Result<T, AppCommandError> {
    serde_json::from_slice(body).map_err(|e| {
        AppCommandError::network(message).with_detail(format!("{e} ({} bytes)", body.len()))
    })
}

/// Send one remote API call and read its JSON answer. `build` makes the
/// request; a read-only command (`is_read_only_command`) whose body is cut off
/// mid-read gets ONE fresh resend, so a blip during a server restart does not
/// surface as an error. A body that timed out is not resent: the deadline
/// already spent is the caller's to spend, not ours to double.
///
/// Error mapping:
///
/// - HTTP 401 → `AppErrorCode::AuthenticationFailed` ("token expired"). The
///   frontend recognises this code and surfaces the connection-expired UI
///   in just the calling window — by design we don't broadcast to siblings.
/// - Other non-2xx with a structured `AppCommandError` body → forwarded
///   verbatim so the original `code` / `message` / `i18n_key` /
///   `i18n_params` reach the caller intact. This preserves the i18n
///   pipeline across the proxy boundary.
/// - Other non-2xx without a structured body → wrapped as
///   `NetworkError` with the raw body in `detail`.
/// - Connect / send errors → `NetworkError` "Remote HTTP request failed";
///   a body cut off or stalled → `NetworkError` `REMOTE_RESPONSE_INTERRUPTED`;
///   both with the full cause chain in `detail`.
async fn send_remote_api_call<F>(command: &str, build: F) -> Result<Value, AppCommandError>
where
    F: Fn() -> reqwest::RequestBuilder,
{
    let resend_cut_body = is_read_only_command(command);
    let mut resent = false;
    loop {
        let response = build().send().await.map_err(|e| {
            AppCommandError::network("Remote HTTP request failed")
                .with_detail(request_error_detail(&e))
        })?;

        let status = response.status();

        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(AppCommandError::authentication_failed(
                "Remote Workspace token is invalid",
            ));
        }

        if !status.is_success() {
            let raw_body = response.text().await.unwrap_or_default();
            // The remote codeg-server always returns `Json(AppCommandError)`
            // on errors (see `web/handlers/error.rs::IntoResponse`). Try to
            // deserialize so the caller sees the original code + i18n hint.
            if let Ok(structured) = serde_json::from_str::<AppCommandError>(&raw_body) {
                return Err(structured);
            }
            return Err(
                AppCommandError::network(format!("Remote returned HTTP {status}")).with_detail(
                    if raw_body.is_empty() {
                        status.canonical_reason().unwrap_or("error").to_string()
                    } else {
                        raw_body
                    },
                ),
            );
        }

        match response.bytes().await {
            Ok(body) => return parse_json_body(&body, "Failed to parse remote response"),
            Err(e) if resend_cut_body && !resent && !e.is_timeout() => {
                tracing::warn!(
                    "[RemoteProxy] {command}: response cut off ({}); sending it again",
                    request_error_detail(&e)
                );
                resent = true;
            }
            Err(e) => return Err(body_read_error(&e)),
        }
    }
}

/// Cache a previously issued forge image locally. The image URL is a narrow,
/// capability-bearing resource path, never a caller-supplied host or file.
#[tauri::command]
pub async fn remote_cache_forge_image(
    db: State<'_, AppDatabase>,
    connection_id: i32,
    url: String,
) -> Result<crate::forge::ForgeImage, AppCommandError> {
    use crate::forge::{image_cache, ForgeError};

    if !image_cache::valid_image_url(&url) {
        return Err(AppCommandError::invalid_input(
            "Invalid cached forge image URL",
        ));
    }
    let conn = remote_workspace_connection_service::get(&db.conn, connection_id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| AppCommandError::not_found("Remote connection not found"))?;
    let endpoint = format!("{}{}", conn.base_url.trim_end_matches('/'), url);
    let key = image_cache::cache_key(&[
        "codeg-server",
        &connection_id.to_string(),
        &conn.base_url,
        &conn.token,
        &url,
    ]);
    let client = crate::forge::http_client()?;
    let image = image_cache::get_or_download(
        &crate::paths::codeg_forge_images_root(),
        key,
        image_cache::IMAGE_MAX_BYTES,
        || async {
            let response = client
                .get(endpoint)
                .bearer_auth(conn.token.trim())
                .headers(conn.headers.to_header_map())
                .header("X-Requested-With", "XMLHttpRequest")
                .send()
                .await
                .map_err(|error| ForgeError::Network(request_error_detail(&error.without_url())))?;
            match response.status().as_u16() {
                200 => Ok(response),
                401 => Err(ForgeError::Auth(
                    "Remote workspace token was rejected".into(),
                )),
                status => Err(ForgeError::Api {
                    status,
                    message: "Remote image download failed".into(),
                }),
            }
        },
    )
    .await
    .map_err(|error| match error {
        ForgeError::Auth(message) => AppCommandError::authentication_failed(message),
        error => error.into(),
    })?;
    Ok(image_cache::local_image_url(image).await?)
}

// ─── Multipart upload proxy ───────────────────────────────────────────

/// Hard ceiling for `read_local_file_for_upload`. Mirrors the server-side
/// `UPLOAD_MAX_BYTES` in `web/handlers/files.rs`; kept here as a local
/// constant so this command can reject oversize reads *before* incurring
/// the file I/O cost — the remote `/api/upload_attachment` enforces the
/// same cap regardless, but a 100 MB read followed by a base64 encode and
/// an IPC trip would be a noticeable waste compared to early rejection.
const UPLOAD_MAX_BYTES: u64 = 20 * 1024 * 1024;

/// Maximum tolerated base64 payload length, pre-decode. Exactly
/// `ceil(UPLOAD_MAX_BYTES / 3) * 4` — that formula already accounts for
/// padding to the nearest 4-byte boundary, so a legitimate envelope of
/// exactly `UPLOAD_MAX_BYTES` raw bytes always fits. The current
/// frontend encoders (`btoa` for Web, `STANDARD.encode` for the Rust
/// `read_local_file_for_upload` side) emit clean base64 with no embedded
/// whitespace, so in practice the formula is exact. The `+ 4` slack is
/// one extra padded quad of headroom for a hypothetical future encoder
/// that appends a trailing `=`/`\n` (RFC 4648 explicitly permits
/// optional trailing CRLF). It is *not* load-bearing for any current
/// caller — the post-decode `bytes.len() > UPLOAD_MAX_BYTES` check
/// downstream is the authoritative guard, this constant only exists to
/// reject obviously oversized envelopes before allocating a `Vec<u8>`
/// the size of the base64 string. Used as a fast guard before
/// `STANDARD.decode` allocates.
const REMOTE_UPLOAD_MAX_BASE64_LEN: usize = {
    let raw = UPLOAD_MAX_BYTES as usize;
    raw.div_ceil(3) * 4 + 4
};

fn upload_i18n_params<const N: usize>(pairs: [(&str, String); N]) -> BTreeMap<String, String> {
    pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

/// Strip multipart-hostile bytes from a filename before handing it to
/// `reqwest::multipart::Part::file_name`. reqwest does not sanitize, and
/// a name containing CR/LF/`"`/`\` can inject extra `Content-Disposition`
/// headers (or simply corrupt the part boundary). Mirrors the server-side
/// `sanitize_upload_filename` in spirit but stays defensive — the server
/// will sanitize again when it stores the bytes, this layer just keeps
/// our outgoing multipart frame well-formed.
fn sanitize_upload_file_name(raw: &str) -> String {
    // Order matters: filter control chars first (which already covers
    // NUL, CR, LF, tab and the C1 range), then map the remaining
    // multipart-hostile punctuation. The mapped set is intentionally
    // small — we want to preserve user-visible filename content while
    // keeping the multipart frame parseable.
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| match c {
            '"' | '\\' | '/' => '_',
            other => other,
        })
        .collect();
    let trimmed: String = cleaned.trim_matches(|c: char| c.is_whitespace()).into();
    let limited: String = trimmed.chars().take(255).collect();
    if limited.is_empty() {
        "file".to_string()
    } else {
        limited
    }
}

/// Stream a local file into a base64-wrapped JSON envelope ready to be
/// passed to `remote_upload_attachment`. Two callers need this today: the
/// Tauri-native drag-drop path (which receives OS paths from the webview
/// drag handler) and a future "attach this local path" command palette.
///
/// Rejects anything larger than `UPLOAD_MAX_BYTES` with a structured
/// `IoError` carrying the limit in `detail` so the frontend can format an
/// `attachUploadTooLarge` toast without round-tripping through the actual
/// upload endpoint.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileForUpload {
    pub file_name: String,
    pub mime_type: Option<String>,
    pub size: u64,
    pub data_base64: String,
}

#[tauri::command]
pub async fn read_local_file_for_upload(
    path: String,
) -> Result<LocalFileForUpload, AppCommandError> {
    let path_buf = std::path::PathBuf::from(&path);
    // Use symlink_metadata + explicit `is_file()` so a webview-driven
    // invoke can't follow a `/tmp/symlink → /etc/shadow` into reading
    // anything outside the user's intent. The same guard rejects FIFOs
    // and device nodes — `tokio::fs::read` would otherwise block on a
    // FIFO until the writing side closes, hanging this command (and the
    // calling webview's drag-drop handler) indefinitely.
    let metadata = tokio::fs::symlink_metadata(&path_buf).await.map_err(|e| {
        AppCommandError::io_error("Failed to stat local file for upload")
            .with_detail(format!("{}: {e}", path_buf.display()))
    })?;
    if !metadata.file_type().is_file() {
        return Err(AppCommandError::io_error("Not a regular file")
            .with_detail(path_buf.display().to_string())
            .with_i18n(UPLOAD_I18N_KEY_NOT_A_FILE, BTreeMap::new()));
    }
    let size = metadata.len();
    if size > UPLOAD_MAX_BYTES {
        return Err(
            AppCommandError::io_error("Local file exceeds the upload size limit")
                .with_detail(format!("size={size} limit={UPLOAD_MAX_BYTES}"))
                .with_i18n(
                    UPLOAD_I18N_KEY_TOO_LARGE,
                    upload_i18n_params([
                        ("size", size.to_string()),
                        ("limit", UPLOAD_MAX_BYTES.to_string()),
                    ]),
                ),
        );
    }
    let bytes = tokio::fs::read(&path_buf).await.map_err(|e| {
        AppCommandError::io_error("Failed to read local file for upload")
            .with_detail(format!("{}: {e}", path_buf.display()))
    })?;
    let file_name = path_buf
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let mime_type = guess_mime_from_path(&path_buf);
    Ok(LocalFileForUpload {
        file_name: sanitize_upload_file_name(&file_name),
        mime_type,
        size,
        data_base64: STANDARD.encode(&bytes),
    })
}

/// Forward a multipart upload (file bytes + optional session bucket) to the
/// remote codeg-server identified by `connection_id`. Sibling of
/// `remote_http_call`, but multipart-shaped — the JSON proxy can't carry
/// binary bodies, and webview `fetch` to a plain `http://` remote is
/// blocked by mixed-content rules, so we cannot have the frontend hit
/// `/api/upload_attachment` directly when running inside a Tauri webview.
///
/// Error mapping mirrors `remote_http_call`: 401 → `AuthenticationFailed`,
/// other non-2xx prefers a structured `AppCommandError` body (preserving
/// `i18n_key` for the user toast), else wraps in `NetworkError`.
#[tauri::command]
pub async fn remote_upload_attachment(
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    file_name: String,
    mime_type: Option<String>,
    session_id: Option<String>,
    data_base64: String,
) -> Result<Value, AppCommandError> {
    let conn = remote_workspace_connection_service::get(&db.conn, connection_id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    // Reject oversized payloads BEFORE allocating. The remote server
    // enforces the same cap on the decoded bytes, but a malicious /
    // buggy webview hitting this command directly would otherwise force
    // a `Vec<u8>` allocation roughly equal to the base64 length before
    // the cap fires server-side. Cap at `ceil(UPLOAD_MAX_BYTES * 4/3) +
    // padding slack` so a legitimate maximum-sized file (which encodes
    // to exactly `ceil(UPLOAD_MAX_BYTES / 3) * 4` bytes) always passes.
    if data_base64.len() > REMOTE_UPLOAD_MAX_BASE64_LEN {
        return Err(
            AppCommandError::io_error("Upload payload exceeds the size limit")
                .with_detail(format!(
                    "size={} limit={REMOTE_UPLOAD_MAX_BASE64_LEN}",
                    data_base64.len()
                ))
                .with_i18n(
                    UPLOAD_I18N_KEY_TOO_LARGE,
                    upload_i18n_params([
                        ("size", data_base64.len().to_string()),
                        ("limit", UPLOAD_MAX_BYTES.to_string()),
                    ]),
                ),
        );
    }
    let bytes = STANDARD.decode(data_base64.as_bytes()).map_err(|e| {
        AppCommandError::io_error("Failed to decode upload payload").with_detail(e.to_string())
    })?;
    // Belt-and-suspenders: decoded length must still respect the cap.
    // The base64 check above is a fast pre-filter; this guarantees that
    // any padding quirks can't squeeze through.
    if bytes.len() as u64 > UPLOAD_MAX_BYTES {
        return Err(
            AppCommandError::io_error("Upload payload exceeds the size limit")
                .with_detail(format!("size={} limit={UPLOAD_MAX_BYTES}", bytes.len()))
                .with_i18n(
                    UPLOAD_I18N_KEY_TOO_LARGE,
                    upload_i18n_params([
                        ("size", bytes.len().to_string()),
                        ("limit", UPLOAD_MAX_BYTES.to_string()),
                    ]),
                ),
        );
    }

    let mime = mime_type.unwrap_or_else(|| "application/octet-stream".to_string());
    // `reqwest::multipart::Part::file_name` does NOT strip CR/LF or
    // quote-escape — a name like `bad\r\nX-Auth: leak.txt` would inject
    // additional headers into the `Content-Disposition` line. Sanitize
    // ourselves before handing the value to reqwest. (The MIME string
    // goes through `mime_str`, which already rejects non-token chars.)
    //
    // Defense-in-depth: this is deliberately a second sanitize pass.
    // `read_local_file_for_upload` already sanitized `file_name` before
    // it returned, but this command is reachable from other JS callers
    // (e.g. the web `uploadAttachment` path packs an arbitrary
    // `file.name` straight through). Re-running the filter here means
    // every multipart frame leaving this process is uniformly clean,
    // regardless of upstream — and the extra cost is a single pass over
    // ≤255 chars, which is negligible compared to the upload itself.
    let safe_name = sanitize_upload_file_name(&file_name);
    let part = reqwest::multipart::Part::bytes(bytes)
        .file_name(safe_name)
        .mime_str(&mime)
        .map_err(|e| {
            AppCommandError::io_error("Invalid MIME type for upload").with_detail(e.to_string())
        })?;
    let mut form = reqwest::multipart::Form::new().part("file", part);
    if let Some(sid) = session_id {
        if !sid.is_empty() {
            form = form.text("session_id", sid);
        }
    }

    let url = format!(
        "{}/api/upload_attachment",
        conn.base_url.trim_end_matches('/'),
    );
    let response = proxy
        .http_client()
        .post(&url)
        .bearer_auth(conn.token.trim())
        .headers(conn.headers.to_header_map())
        .multipart(form)
        .send()
        .await
        .map_err(|e| {
            AppCommandError::network("Remote upload request failed")
                .with_detail(request_error_detail(&e))
        })?;

    let status = response.status();

    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(AppCommandError::authentication_failed(
            "Remote Workspace token is invalid",
        ));
    }

    if !status.is_success() {
        let raw_body = response.text().await.unwrap_or_default();
        if let Ok(structured) = serde_json::from_str::<AppCommandError>(&raw_body) {
            return Err(structured);
        }
        return Err(
            AppCommandError::network(format!("Remote returned HTTP {status}")).with_detail(
                if raw_body.is_empty() {
                    status.canonical_reason().unwrap_or("error").to_string()
                } else {
                    raw_body
                },
            ),
        );
    }

    // Not resent when cut off, unlike `send_remote_api_call`'s reads: the
    // upload may already have landed.
    let body = response.bytes().await.map_err(|e| body_read_error(&e))?;
    parse_json_body(&body, "Failed to parse remote upload response")
}

/// Best-effort MIME guess by extension. Mirrors the frontend's
/// `MIME_BY_EXT` so a file uploaded via the desktop drag-drop path carries
/// the same `content-type` it would have if picked through the browser
/// `<input type=file>`. Falls back to `None` so the upload caller can
/// substitute `application/octet-stream`.
fn guess_mime_from_path(path: &std::path::Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "txt" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "yaml" | "yml" => "application/yaml",
        "csv" => "text/csv",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" | "cjs" => "text/javascript",
        "ts" => "text/typescript",
        "tsx" => "text/tsx",
        "jsx" => "text/jsx",
        "py" => "text/x-python",
        "rs" => "text/rust",
        "go" => "text/x-go",
        "java" => "text/x-java-source",
        "xml" => "application/xml",
        "toml" => "application/toml",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return None,
    };
    Some(mime.to_string())
}

// ─── Workspace file upload / download proxy ───────────────────────────
//
// Issue #179 follow-up: a Tauri client bound to a remote codeg-server
// previously had no path to upload/download workspace files. The web
// build hits `/api/upload_workspace_file` etc. directly, but a webview
// against a plain `http://` remote is blocked by mixed-content rules
// (same reason `remote_upload_attachment` exists). These three commands
// proxy the workspace endpoints over reqwest.
//
// Workspace file transfers intentionally have no application-level size
// limit. These bytes move between the user's own machine/browser and their
// workspace; OS disk space, network throughput, and the remote server are
// the natural boundaries.

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceUploadPathEntry {
    pub local_path: String,
    pub relative_path: Option<String>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceUploadPathResult {
    pub transfer_id: String,
    pub files: Vec<RemoteWorkspaceUploadedFile>,
    pub bytes: u64,
}

#[derive(Debug, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceUploadedFile {
    pub path: String,
    pub name: String,
    pub size: u64,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceDownloadTicket {
    url: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteWorkspaceDownloadResult {
    pub transfer_id: String,
    pub bytes: u64,
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_upload_workspace_paths(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    root_path: String,
    target_path: String,
    entries: Vec<RemoteWorkspaceUploadPathEntry>,
) -> Result<RemoteWorkspaceUploadPathResult, AppCommandError> {
    if entries.is_empty() {
        return Err(AppCommandError::invalid_input(
            "No local paths were provided for upload",
        ));
    }

    let conn = remote_workspace_connection_service::get(&db.conn, connection_id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    let custom_headers = conn.headers.to_header_map();
    let (transfer_id, cancel_token) = transfers.register_transfer().await;
    let result = async {
        let _permit = transfers
            .remote_upload_semaphore
            .acquire()
            .await
            .map_err(|_| {
                AppCommandError::task_execution_failed(
                    "Remote workspace upload semaphore is closed",
                )
            })?;

        let mut uploaded = Vec::new();
        let mut total_bytes = 0u64;

        for entry in entries {
            if cancel_token.is_cancelled() {
                return Err(workspace_transfer_cancelled());
            }
            let local_path = PathBuf::from(&entry.local_path);
            let metadata = tokio::fs::symlink_metadata(&local_path)
                .await
                .map_err(|e| {
                    AppCommandError::io_error("Failed to stat local upload path")
                        .with_detail(format!("{}: {e}", local_path.display()))
                })?;
            if metadata.file_type().is_symlink() {
                return Err(AppCommandError::invalid_input(
                    "Local upload path is a symlink; refuse to follow it",
                ));
            }
            if metadata.is_dir() {
                let base_prefix = entry
                    .relative_path
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .or_else(|| {
                        local_path
                            .file_name()
                            .map(|s| s.to_string_lossy().to_string())
                    })
                    .unwrap_or_default();
                for walked in walkdir::WalkDir::new(&local_path).follow_links(false) {
                    if cancel_token.is_cancelled() {
                        return Err(workspace_transfer_cancelled());
                    }
                    let walked = walked.map_err(|e| {
                        AppCommandError::io_error("Failed to walk local upload directory")
                            .with_detail(e.to_string())
                    })?;
                    if walked.file_type().is_symlink() || !walked.file_type().is_file() {
                        continue;
                    }
                    let nested = walked.path().strip_prefix(&local_path).map_err(|_| {
                        AppCommandError::io_error("Failed to calculate local relative path")
                    })?;
                    let relative_path = join_upload_relative(&base_prefix, nested);
                    let file_result = upload_one_workspace_path(
                        &app,
                        &proxy,
                        &conn.base_url,
                        conn.token.trim(),
                        &custom_headers,
                        &transfer_id,
                        cancel_token.clone(),
                        &root_path,
                        &target_path,
                        walked.path(),
                        Some(relative_path),
                    )
                    .await?;
                    total_bytes = total_bytes.saturating_add(file_result.size);
                    uploaded.push(file_result);
                }
            } else if metadata.is_file() {
                let file_result = upload_one_workspace_path(
                    &app,
                    &proxy,
                    &conn.base_url,
                    conn.token.trim(),
                    &custom_headers,
                    &transfer_id,
                    cancel_token.clone(),
                    &root_path,
                    &target_path,
                    &local_path,
                    entry.relative_path.filter(|s| !s.is_empty()),
                )
                .await?;
                total_bytes = total_bytes.saturating_add(file_result.size);
                uploaded.push(file_result);
            } else {
                return Err(AppCommandError::invalid_input(
                    "Local upload path is not a regular file or directory",
                ));
            }
        }

        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Upload,
                loaded: total_bytes,
                total: Some(total_bytes),
                state: TransferState::Done,
                path: None,
                error: None,
            },
        );

        Ok(RemoteWorkspaceUploadPathResult {
            transfer_id: transfer_id.clone(),
            files: uploaded,
            bytes: total_bytes,
        })
    }
    .await;

    if let Err(err) = &result {
        let state = if cancel_token.is_cancelled() {
            TransferState::Cancelled
        } else {
            TransferState::Error
        };
        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Upload,
                loaded: 0,
                total: None,
                state,
                path: None,
                error: Some(err.message.clone()),
            },
        );
    }
    transfers.finish_transfer(&transfer_id).await;
    result
}

#[allow(clippy::too_many_arguments)]
async fn upload_one_workspace_path(
    app: &AppHandle,
    proxy: &RemoteProxyState,
    base_url: &str,
    token: &str,
    custom_headers: &HeaderMap,
    transfer_id: &str,
    cancel_token: CancellationToken,
    root_path: &str,
    target_path: &str,
    local_path: &Path,
    relative_path: Option<String>,
) -> Result<RemoteWorkspaceUploadedFile, AppCommandError> {
    let metadata = tokio::fs::symlink_metadata(local_path)
        .await
        .map_err(AppCommandError::io)?;
    if !metadata.file_type().is_file() {
        return Err(AppCommandError::invalid_input(
            "Local upload path is not a regular file",
        ));
    }
    let size = metadata.len();
    let file = tokio::fs::File::open(local_path)
        .await
        .map_err(AppCommandError::io)?;
    let file_name = local_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "file".to_string());
    let safe_name = sanitize_upload_file_name(&file_name);
    let display_path = relative_path.clone().unwrap_or_else(|| safe_name.clone());

    emit_workspace_transfer_progress(
        app,
        WorkspaceTransferProgress {
            transfer_id: transfer_id.to_string(),
            direction: TransferDirection::Upload,
            loaded: 0,
            total: Some(size),
            state: TransferState::Running,
            path: Some(display_path.clone()),
            error: None,
        },
    );

    let stream = file_upload_stream(
        app.clone(),
        transfer_id.to_string(),
        cancel_token.clone(),
        file,
        size,
        display_path.clone(),
    );
    let body = reqwest::Body::wrap_stream(stream);
    let part = reqwest::multipart::Part::stream_with_length(body, size).file_name(safe_name);
    let mut form = reqwest::multipart::Form::new()
        .text("root_path", root_path.to_string())
        .text("target_path", target_path.to_string());
    if let Some(rp) = relative_path {
        form = form.text("relative_path", rp);
    }
    form = form.part("file", part);

    let url = format!(
        "{}/api/upload_workspace_file",
        base_url.trim_end_matches('/'),
    );
    let response = proxy
        .workspace_http
        .post(&url)
        .bearer_auth(token)
        .headers(custom_headers.clone())
        .multipart(form)
        .send()
        .await
        .map_err(|e| {
            if cancel_token.is_cancelled() {
                return workspace_transfer_cancelled();
            }
            AppCommandError::network("Remote workspace upload failed")
                .with_detail(request_error_detail(&e))
        })?;

    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err(AppCommandError::authentication_failed(
            "Remote Workspace token is invalid",
        ));
    }
    if !status.is_success() {
        let raw_body = response.text().await.unwrap_or_default();
        if let Ok(structured) = serde_json::from_str::<AppCommandError>(&raw_body) {
            return Err(structured);
        }
        return Err(
            AppCommandError::network(format!("Remote returned HTTP {status}")).with_detail(
                if raw_body.is_empty() {
                    status.canonical_reason().unwrap_or("error").to_string()
                } else {
                    raw_body
                },
            ),
        );
    }

    let body = response.bytes().await.map_err(|e| body_read_error(&e))?;
    let uploaded: RemoteWorkspaceUploadedFile =
        parse_json_body(&body, "Failed to parse remote upload response")?;
    emit_workspace_transfer_progress(
        app,
        WorkspaceTransferProgress {
            transfer_id: transfer_id.to_string(),
            direction: TransferDirection::Upload,
            loaded: size,
            total: Some(size),
            state: TransferState::Running,
            path: Some(display_path),
            error: None,
        },
    );
    Ok(uploaded)
}

fn file_upload_stream(
    app: AppHandle,
    transfer_id: String,
    cancel_token: CancellationToken,
    file: tokio::fs::File,
    total: u64,
    path: String,
) -> impl Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static {
    futures::stream::try_unfold((file, 0u64), move |(mut file, loaded)| {
        let app = app.clone();
        let transfer_id = transfer_id.clone();
        let cancel_token = cancel_token.clone();
        let path = path.clone();
        async move {
            if cancel_token.is_cancelled() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Interrupted,
                    "Workspace transfer cancelled",
                ));
            }
            let mut buf = vec![0u8; 64 * 1024];
            use tokio::io::AsyncReadExt;
            let n = file.read(&mut buf).await?;
            if n == 0 {
                return Ok(None);
            }
            buf.truncate(n);
            let loaded = loaded.saturating_add(n as u64);
            emit_workspace_transfer_progress(
                &app,
                WorkspaceTransferProgress {
                    transfer_id,
                    direction: TransferDirection::Upload,
                    loaded,
                    total: Some(total),
                    state: TransferState::Running,
                    path: Some(path),
                    error: None,
                },
            );
            Ok(Some((Bytes::from(buf), (file, loaded))))
        }
    })
}

fn join_upload_relative(base: &str, nested: &Path) -> String {
    let nested = nested.to_string_lossy().replace('\\', "/");
    if base.is_empty() {
        nested
    } else if nested.is_empty() {
        base.to_string()
    } else {
        format!("{}/{nested}", base.trim_end_matches('/'))
    }
}

fn workspace_transfer_cancelled() -> AppCommandError {
    AppCommandError::task_execution_failed("Workspace transfer cancelled")
}

fn emit_workspace_transfer_progress(app: &AppHandle, progress: WorkspaceTransferProgress) {
    let _ = app.emit(WORKSPACE_TRANSFER_PROGRESS_EVENT, progress);
}

#[tauri::command]
pub async fn remote_cancel_workspace_transfer(
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    transfer_id: String,
) -> Result<bool, AppCommandError> {
    Ok(transfers.cancel(&transfer_id).await)
}

/// `transfer_id` is optional and client-chosen: the frontend registers its
/// progress row under it before invoking, so the row (and its Cancel button)
/// exist from the first moment rather than from the first progress event.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_download_workspace_file(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    root_path: String,
    path: String,
    save_path: String,
    transfer_id: Option<String>,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    remote_workspace_download_stream(
        app,
        db,
        proxy,
        transfers,
        connection_id,
        "file",
        root_path,
        path,
        save_path,
        transfer_id,
        None,
    )
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_download_workspace_dir(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    root_path: String,
    path: String,
    save_path: String,
    transfer_id: Option<String>,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    remote_workspace_download_stream(
        app,
        db,
        proxy,
        transfers,
        connection_id,
        "dir",
        root_path,
        path,
        save_path,
        transfer_id,
        None,
    )
    .await
}

/// Download one file for the app itself, into its cache (`commands::kept_media`):
/// the same path as a user's download, refusing more than `max_bytes`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn remote_download_to(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    root_path: String,
    path: String,
    save_path: String,
    max_bytes: u64,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    remote_workspace_download_stream(
        app,
        db,
        proxy,
        transfers,
        connection_id,
        "file",
        root_path,
        path,
        save_path,
        None,
        Some(max_bytes),
    )
    .await
}

/// Minimum spacing between two `Running` progress events for one download.
/// Chunks arrive every few KiB, and a multi-GB file would otherwise cross the
/// IPC bridge hundreds of thousands of times for a bar that repaints ~5×/s.
const DOWNLOAD_PROGRESS_INTERVAL: Duration = Duration::from_millis(200);

/// Resolve `fut` unless the transfer is cancelled first. Only for the phases
/// before bytes hit the disk — the write loop watches the token itself so it
/// can remove its partial file.
async fn unless_cancelled<T>(
    cancel: &CancellationToken,
    fut: impl std::future::Future<Output = Result<T, AppCommandError>>,
) -> Result<T, AppCommandError> {
    tokio::select! {
        _ = cancel.cancelled() => Err(workspace_transfer_cancelled()),
        result = fut => result,
    }
}

#[allow(clippy::too_many_arguments)]
async fn remote_workspace_download_stream(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    kind: &str,
    root_path: String,
    path: String,
    save_path: String,
    requested_transfer_id: Option<String>,
    max_bytes: Option<u64>,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    let conn = remote_workspace_connection_service::get(&db.conn, connection_id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    let custom_headers = conn.headers.to_header_map();
    let (transfer_id, cancel_token) = transfers
        .register_transfer_with_id(requested_transfer_id)
        .await;
    let idle_timeout = transfers.idle_timeout;
    let result = async {
        let _permit = unless_cancelled(&cancel_token, async {
            transfers
                .remote_download_semaphore
                .acquire()
                .await
                .map_err(|_| {
                    AppCommandError::task_execution_failed(
                        "Remote workspace download semaphore is closed",
                    )
                })
        })
        .await?;

        let ticket_url = format!(
            "{}/api/workspace_download_ticket",
            conn.base_url.trim_end_matches('/')
        );
        let ticket_response = unless_cancelled(&cancel_token, async {
            proxy
                .workspace_http
                .post(ticket_url)
                .bearer_auth(conn.token.trim())
                .headers(custom_headers.clone())
                .timeout(HTTP_TIMEOUT)
                .json(&serde_json::json!({
                    "rootPath": root_path,
                    "path": path,
                    "kind": kind,
                }))
                .send()
                .await
                .map_err(|e| {
                    AppCommandError::network("Remote workspace download ticket failed")
                        .with_detail(request_error_detail(&e))
                })
        })
        .await?;
        let status = ticket_response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err(AppCommandError::authentication_failed(
                "Remote Workspace token is invalid",
            ));
        }
        if !status.is_success() {
            return remote_error_from_response(status, ticket_response).await;
        }
        let ticket = ticket_response
            .json::<WorkspaceDownloadTicket>()
            .await
            .map_err(|e| {
                AppCommandError::network("Failed to parse remote download ticket")
                    .with_detail(e.to_string())
            })?;
        let download_url = absolute_remote_ticket_url(&conn.base_url, &ticket.url)?;
        let response = unless_cancelled(&cancel_token, async {
            proxy
                .workspace_http
                .get(download_url)
                .headers(custom_headers.clone())
                .send()
                .await
                .map_err(|e| {
                    AppCommandError::network("Remote workspace download failed")
                        .with_detail(request_error_detail(&e))
                })
        })
        .await?;

        let status = response.status();
        if !status.is_success() {
            return remote_error_from_response(status, response).await;
        }
        let total = response.content_length();
        // A capped download says no before a byte is written when the remote
        // announces the size; `cap_download_stream` below catches one that
        // does not.
        if let (Some(limit), Some(size)) = (max_bytes, total) {
            if size > limit {
                return Err(clipboard_copy_too_large(Some(size), limit));
            }
        }
        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Download,
                loaded: 0,
                total,
                state: TransferState::Running,
                path: Some(save_path.clone()),
                error: None,
            },
        );
        let stream = response.bytes_stream().map(|chunk| {
            chunk.map_err(|e| {
                AppCommandError::network("Failed to read remote download stream")
                    .with_detail(e.to_string())
            })
        });
        let stream = cap_download_stream(stream, max_bytes);
        let mut last_emit = Instant::now();
        let bytes = write_response_stream_to_partial(
            stream,
            &save_path,
            &transfer_id,
            cancel_token.clone(),
            idle_timeout,
            |loaded| {
                let now = Instant::now();
                if now.duration_since(last_emit) < DOWNLOAD_PROGRESS_INTERVAL {
                    return;
                }
                last_emit = now;
                emit_workspace_transfer_progress(
                    &app,
                    WorkspaceTransferProgress {
                        transfer_id: transfer_id.clone(),
                        direction: TransferDirection::Download,
                        loaded,
                        total,
                        state: TransferState::Running,
                        path: Some(save_path.clone()),
                        error: None,
                    },
                );
            },
        )
        .await?;

        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Download,
                loaded: bytes,
                total,
                state: TransferState::Done,
                path: Some(save_path.clone()),
                error: None,
            },
        );
        Ok(RemoteWorkspaceDownloadResult {
            transfer_id: transfer_id.clone(),
            bytes,
        })
    }
    .await;

    if let Err(err) = &result {
        let state = if cancel_token.is_cancelled() {
            TransferState::Cancelled
        } else {
            TransferState::Error
        };
        emit_workspace_transfer_progress(
            &app,
            WorkspaceTransferProgress {
                transfer_id: transfer_id.clone(),
                direction: TransferDirection::Download,
                loaded: 0,
                total: None,
                state,
                path: Some(save_path),
                error: Some(err.message.clone()),
            },
        );
    }
    transfers.finish_transfer(&transfer_id).await;
    result
}

/// Error key stamped on a clipboard copy refused for its size. Params:
/// `limit`, and `size` when the remote announced it. MUST match
/// `CLIPBOARD_COPY_I18N_KEY_TOO_LARGE` in `src/lib/api.ts`, which branches on
/// it to ask before copying anyway.
pub const CLIPBOARD_COPY_I18N_KEY_TOO_LARGE: &str = "errors.clipboardCopy.tooLarge";

fn clipboard_copy_too_large(size: Option<u64>, limit: u64) -> AppCommandError {
    let mut params = BTreeMap::from([("limit".to_string(), limit.to_string())]);
    if let Some(size) = size {
        params.insert("size".to_string(), size.to_string());
    }
    AppCommandError::invalid_input("The file is too large to copy to the clipboard")
        .with_detail(match size {
            Some(size) => format!("{size} bytes, limit {limit} bytes"),
            None => format!("more than {limit} bytes"),
        })
        .with_i18n(CLIPBOARD_COPY_I18N_KEY_TOO_LARGE, params)
}

/// Fail a download once more than `limit` bytes have arrived — the check for
/// a remote that sent no `Content-Length` to refuse on up front. Without a
/// limit the stream passes through untouched.
fn cap_download_stream<S>(
    stream: S,
    limit: Option<u64>,
) -> impl Stream<Item = Result<Bytes, AppCommandError>> + Unpin
where
    S: Stream<Item = Result<Bytes, AppCommandError>> + Unpin,
{
    let mut received: u64 = 0;
    stream.map(move |chunk| {
        let chunk = chunk?;
        received = received.saturating_add(chunk.len() as u64);
        match limit {
            Some(limit) if received > limit => Err(clipboard_copy_too_large(None, limit)),
            _ => Ok(chunk),
        }
    })
}

/// What a remote file copied onto this machine's clipboard came to.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteClipboardCopyResult {
    pub transfer_id: String,
    pub bytes: u64,
    /// The local copy the clipboard points at.
    pub local_path: String,
}

/// "Copy file" in a remote-desktop window: the file lives on the remote, the
/// clipboard on this machine. So the file is downloaded first — through the
/// same ticketed, progress-reporting, cancellable path as a download — into
/// a fresh folder of this machine's app cache, under its real name
/// (`<cache>/clipboard/<unique>/<name>`), and that local copy goes on the
/// clipboard. A paste in Finder, Mail or a chat app then takes the file.
///
/// Staged copies older than a day are removed on the way in. `max_bytes`
/// refuses a larger file with `CLIPBOARD_COPY_I18N_KEY_TOO_LARGE` before
/// anything is written; the frontend asks and comes back without it. Files
/// only: the remote serves a folder as a ZIP, which is not the folder.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn remote_copy_workspace_file_to_clipboard(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    transfers: State<'_, Arc<WorkspaceTransferManager>>,
    connection_id: i32,
    root_path: String,
    path: String,
    transfer_id: Option<String>,
    max_bytes: Option<u64>,
) -> Result<RemoteClipboardCopyResult, AppCommandError> {
    let name = clipboard::clipboard_staging_file_name(&path)?;
    let staging_root = app
        .path()
        .app_cache_dir()
        .map_err(|e| {
            AppCommandError::io_error("Failed to locate the app cache folder")
                .with_detail(e.to_string())
        })?
        .join(clipboard::CLIPBOARD_STAGING_DIR);
    let dir = tokio::task::spawn_blocking(move || {
        clipboard::prune_clipboard_staging(
            &staging_root,
            std::time::SystemTime::now(),
            clipboard::CLIPBOARD_STAGING_MAX_AGE,
        );
        clipboard::create_clipboard_staging_dir(&staging_root)
    })
    .await
    .map_err(|e| {
        AppCommandError::task_execution_failed("Failed to prepare the clipboard copy")
            .with_detail(e.to_string())
    })??;
    let local_path = dir.join(&name);
    let save_path = local_path.to_string_lossy().into_owned();

    let downloaded = remote_workspace_download_stream(
        app.clone(),
        db,
        proxy,
        transfers,
        connection_id,
        "file",
        root_path,
        path,
        save_path.clone(),
        transfer_id,
        max_bytes,
    )
    .await;
    let result = downloaded.and_then(|downloaded| {
        clipboard::write_files_to_clipboard(&app, vec![local_path])?;
        Ok(RemoteClipboardCopyResult {
            transfer_id: downloaded.transfer_id,
            bytes: downloaded.bytes,
            local_path: save_path,
        })
    });
    if result.is_err() {
        // Nothing points at the copy: don't leave it for the day-old sweep.
        let _ = tokio::fs::remove_dir_all(&dir).await;
    }
    result
}

async fn remote_error_from_response(
    status: reqwest::StatusCode,
    response: reqwest::Response,
) -> Result<RemoteWorkspaceDownloadResult, AppCommandError> {
    let raw_body = response.text().await.unwrap_or_default();
    if let Ok(structured) = serde_json::from_str::<AppCommandError>(&raw_body) {
        return Err(structured);
    }
    Err(
        AppCommandError::network(format!("Remote returned HTTP {status}")).with_detail(
            if raw_body.is_empty() {
                status.canonical_reason().unwrap_or("error").to_string()
            } else {
                raw_body
            },
        ),
    )
}

/// Resolve the download URL the remote handed back, and refuse one that leaves
/// the connection's origin.
///
/// `codeg-server` always answers with a path (`create_download_ticket` builds
/// `/api/workspace_download/<ticket>`), so the absolute branch only ever fires
/// for a remote that went off-script. It matters because this is the one
/// request that carries the connection's custom headers with no bearer token
/// gating them: a remote free to name any host is a remote free to choose who
/// receives those credentials.
fn absolute_remote_ticket_url(base_url: &str, ticket_url: &str) -> Result<String, AppCommandError> {
    let resolved = if ticket_url.starts_with("http://") || ticket_url.starts_with("https://") {
        ticket_url.to_string()
    } else if ticket_url.starts_with('/') {
        format!("{}{}", base_url.trim_end_matches('/'), ticket_url)
    } else {
        format!("{}/{}", base_url.trim_end_matches('/'), ticket_url)
    };
    let same_origin = match (
        reqwest::Url::parse(base_url),
        reqwest::Url::parse(&resolved),
    ) {
        (Ok(base), Ok(target)) => same_remote_origin(&base, &target),
        _ => false,
    };
    if !same_origin {
        return Err(AppCommandError::network(
            "Remote download ticket points outside the connection",
        )
        .with_detail(format!("ticket url: {ticket_url}")));
    }
    Ok(resolved)
}

fn partial_download_path(save_path: &str, transfer_id: &str) -> String {
    format!("{save_path}.codeg-download-{transfer_id}.part")
}

/// Stream a download into a sibling `.part` file and rename it into place once
/// complete. `idle_timeout` bounds the wait for any single chunk, so a remote
/// that stops sending mid-file surfaces as an error instead of a progress bar
/// frozen forever.
async fn write_response_stream_to_partial<S, F>(
    mut stream: S,
    save_path: &str,
    transfer_id: &str,
    cancel: CancellationToken,
    idle_timeout: Duration,
    mut on_progress: F,
) -> Result<u64, AppCommandError>
where
    S: Stream<Item = Result<Bytes, AppCommandError>> + Unpin,
    F: FnMut(u64),
{
    use tokio::io::AsyncWriteExt;

    let partial_path = partial_download_path(save_path, transfer_id);
    let mut file = tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&partial_path)
        .await
        .map_err(|e| {
            AppCommandError::io_error("Failed to create local download file")
                .with_detail(format!("{partial_path}: {e}"))
        })?;

    let result: Result<u64, AppCommandError> = async {
        let mut total: u64 = 0;
        loop {
            let next = tokio::select! {
                _ = cancel.cancelled() => return Err(workspace_transfer_cancelled()),
                next = tokio::time::timeout(idle_timeout, stream.next()) => match next {
                    Ok(next) => next,
                    Err(_) => {
                        return Err(AppCommandError::network(format!(
                            "Remote download stalled: no data received for {}s",
                            idle_timeout.as_secs()
                        )))
                    }
                },
            };
            let Some(chunk) = next else {
                break;
            };
            let chunk = chunk?;
            total = total.saturating_add(chunk.len() as u64);
            file.write_all(&chunk).await.map_err(|e| {
                AppCommandError::io_error("Failed to write download to disk")
                    .with_detail(e.to_string())
            })?;
            on_progress(total);
        }
        file.flush().await.map_err(|e| {
            AppCommandError::io_error("Failed to flush downloaded file").with_detail(e.to_string())
        })?;
        file.sync_all().await.map_err(|e| {
            AppCommandError::io_error("Failed to sync downloaded file").with_detail(e.to_string())
        })?;
        Ok(total)
    }
    .await;

    drop(file);
    if result.is_err() {
        let _ = tokio::fs::remove_file(&partial_path).await;
        return result;
    }

    if tokio::fs::try_exists(save_path).await.unwrap_or(false) {
        if let Err(e) = tokio::fs::remove_file(save_path).await {
            let _ = tokio::fs::remove_file(&partial_path).await;
            return Err(
                AppCommandError::io_error("Failed to replace existing download")
                    .with_detail(format!("{save_path}: {e}")),
            );
        }
    }
    tokio::fs::rename(&partial_path, save_path)
        .await
        .map_err(|e| {
            let _ = std::fs::remove_file(&partial_path);
            AppCommandError::io_error("Failed to finalize download")
                .with_detail(format!("{partial_path} -> {save_path}: {e}"))
        })?;

    result
}

// ─── WebSocket proxy commands ─────────────────────────────────────────

/// Subscribe the calling webview to the remote server's WS event stream.
/// `subscription_id` is an opaque string generated by the JS transport
/// (UUID). Using a caller-supplied ID means the JS side can issue an
/// unsubscribe even if the subscribe invoke hasn't returned yet — it already
/// knows the ID. Two concurrent transports for the same window label never
/// collide because each has a distinct subscription_id.
#[tauri::command]
pub async fn remote_ws_subscribe(
    app: AppHandle,
    db: State<'_, AppDatabase>,
    proxy: State<'_, Arc<RemoteProxyState>>,
    window: WebviewWindow,
    connection_id: i32,
    subscription_id: String,
    window_instance_id: String,
) -> Result<(), AppCommandError> {
    let label = window.label().to_string();
    let proxy_arc: Arc<RemoteProxyState> = (*proxy).clone();
    let subscriber = WsSubscriber {
        label: label.clone(),
        window_instance_id,
    };

    // Fast path: existing entry — insert this subscription_id.
    // Hold the destroyed-instance lock while inserting into `subscribers`, in
    // the same lock order as `mark_window_instance_destroyed`. This prevents a
    // window destroy event from slipping between the tombstone check and the
    // subscription insert.
    let existing_entry = {
        let destroyed = proxy_arc.destroyed_window_instances.lock().await;
        if destroyed.contains(&subscriber.window_instance_id) {
            return Ok(());
        }
        let tasks = proxy_arc.tasks.lock().await;
        match tasks.get(&connection_id) {
            Some(entry) => {
                let mut subs = entry.subscribers.lock().await;
                subs.insert(subscription_id.clone(), subscriber.clone());
                drop(subs);
                Some(entry.clone())
            }
            None => None,
        }
    };

    if let Some(entry) = existing_entry {
        acknowledge_ready_subscriber(&app, &entry, connection_id, &label).await;
        return Ok(());
    }

    // Slow path: load credentials, create entry, spawn WS task.
    let conn = remote_workspace_connection_service::get(&db.conn, connection_id)
        .await
        .map_err(AppCommandError::db)?
        .ok_or_else(|| {
            AppCommandError::not_found(format!("Remote connection {connection_id} not found"))
        })?;

    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let (outbound_tx, outbound_rx) = mpsc::channel::<String>(OUTBOUND_CAPACITY);
    let entry = Arc::new(WsTaskEntry {
        subscribers: Mutex::new({
            let mut map = HashMap::new();
            map.insert(subscription_id.clone(), subscriber.clone());
            map
        }),
        ready: RwLock::new(false),
        shutdown_tx,
        outbound_tx,
        probe: Notify::new(),
        streaming: std::sync::Mutex::new(HashSet::new()),
        streaming_changed: Notify::new(),
    });

    // Insert under the proxy lock. If a concurrent subscribe raced us, fold
    // our subscription into the existing entry and abort our task spawn.
    let raced_entry = {
        let destroyed = proxy_arc.destroyed_window_instances.lock().await;
        if destroyed.contains(&subscriber.window_instance_id) {
            return Ok(());
        }
        let mut tasks = proxy_arc.tasks.lock().await;
        if let Some(existing) = tasks.get(&connection_id) {
            existing
                .subscribers
                .lock()
                .await
                .insert(subscription_id, subscriber);
            Some(existing.clone())
        } else {
            tasks.insert(connection_id, entry.clone());
            None
        }
    };
    if let Some(existing) = raced_entry {
        acknowledge_ready_subscriber(&app, &existing, connection_id, &label).await;
        return Ok(());
    }

    let task_app = app.clone();
    let task_proxy = proxy_arc.clone();
    let task_db = db.conn.clone();
    let target = WsTarget::of(&conn);
    let task_entry = entry.clone();

    tauri::async_runtime::spawn(async move {
        run_ws_task(
            task_app,
            task_proxy,
            task_db,
            connection_id,
            target,
            task_entry,
            shutdown_rx,
            outbound_rx,
        )
        .await;
    });

    Ok(())
}

/// Send an arbitrary text frame over the existing WS to the remote server.
/// Used by the JS-side `RemoteEventStream` to forward `attach` / `detach` /
/// `ping` messages without owning the WS itself.
///
/// Returns `Err(NetworkError)` when the proxy has no entry for this
/// `connection_id`, when the outbound channel is closed, or when the queue
/// stays full for `OUTBOUND_SEND_TIMEOUT`. The JS side uses the failure
/// as a signal to reissue active attach frames; previously we returned
/// `Ok(())` on drop and the stream could stick on a missing snapshot until
/// the next reconnect.
///
/// The Tauri command is a thin wrapper around `remote_ws_send_text_core`
/// so the failure-mode logic is unit-testable without a Tauri runtime.
#[tauri::command]
pub async fn remote_ws_send_text(
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    text: String,
) -> Result<(), AppCommandError> {
    let proxy_arc: Arc<RemoteProxyState> = (*proxy).clone();
    remote_ws_send_text_core(&proxy_arc, connection_id, text).await
}

async fn remote_ws_send_text_core(
    proxy: &Arc<RemoteProxyState>,
    connection_id: i32,
    text: String,
) -> Result<(), AppCommandError> {
    let entry = {
        let tasks = proxy.tasks.lock().await;
        tasks.get(&connection_id).cloned()
    };
    let Some(entry) = entry else {
        return Err(AppCommandError::new(
            AppErrorCode::NetworkError,
            format!("remote ws task not active for connection {connection_id}"),
        ));
    };
    // Bounded backpressure: prefer waiting briefly for the outbound queue
    // to drain over silently dropping. Control frames (attach/detach) MUST
    // surface failure so the JS side can reissue, and input frames benefit
    // from backpressure too. The 2s ceiling protects the Tauri command
    // worker from a permanently stuck WS.
    match tokio::time::timeout(OUTBOUND_SEND_TIMEOUT, entry.outbound_tx.send(text)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => Err(AppCommandError::new(
            AppErrorCode::NetworkError,
            format!("remote ws outbound channel closed for connection {connection_id}"),
        )),
        Err(_) => Err(AppCommandError::new(
            AppErrorCode::NetworkError,
            format!(
                "remote ws send timed out after {}s for connection {connection_id} (outbound queue full)",
                OUTBOUND_SEND_TIMEOUT.as_secs()
            ),
        )),
    }
}

/// Unsubscribe one subscription by its opaque ID. Only removes the entry
/// matching `subscription_id`; a stale call from a destroyed transport is
/// always a safe no-op for any other transport.
#[tauri::command]
pub async fn remote_ws_unsubscribe(
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    subscription_id: String,
) -> Result<(), AppCommandError> {
    let proxy_arc: Arc<RemoteProxyState> = (*proxy).clone();
    proxy_arc
        .remove_subscription(connection_id, &subscription_id)
        .await;
    Ok(())
}

/// Ask the WS task for `connection_id` to verify its socket is alive right
/// now (see `Heartbeat::on_probe`), or — while it has none — to dial at once.
/// The frontend calls this on wake-up signals (tab visible, lid open, network
/// back) and from the "Reconnect now" button, so a socket that died during
/// sleep is replaced within seconds instead of after the next quiet-interval
/// ping. No entry
/// (nothing subscribed, or already torn down) is not an error: there is no
/// socket to check.
#[tauri::command]
pub async fn remote_ws_probe(
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
) -> Result<(), AppCommandError> {
    let entry = {
        let tasks = proxy.tasks.lock().await;
        tasks.get(&connection_id).cloned()
    };
    if let Some(entry) = entry {
        entry.probe.notify_one();
    }
    Ok(())
}

/// Tell the WS task for `connection_id` whether a turn streams on screen in
/// the window behind `subscription_id`. While any subscribed window has one,
/// the heartbeat pings after `WS_STREAM_HEARTBEAT_INTERVAL` of silence (see
/// `Heartbeat`), so a link that died mid-turn is noticed in seconds. No entry:
/// nothing to watch.
#[tauri::command]
pub async fn remote_ws_set_streaming(
    proxy: State<'_, Arc<RemoteProxyState>>,
    connection_id: i32,
    subscription_id: String,
    streaming: bool,
) -> Result<(), AppCommandError> {
    let entry = {
        let tasks = proxy.tasks.lock().await;
        tasks.get(&connection_id).cloned()
    };
    if let Some(entry) = entry {
        entry.set_subscription_streaming(&subscription_id, streaming);
    }
    Ok(())
}

// ─── Heartbeat ────────────────────────────────────────────────────────

/// What the heartbeat wants done when its deadline fires.
#[derive(Debug, PartialEq, Eq)]
enum HeartbeatAction {
    /// Quiet for a full interval: send a ping.
    Ping,
    /// The outstanding ping's pong is overdue: open a second line. This one is
    /// kept until the other has opened.
    Suspect,
    /// Neither line answered: give this one up.
    Dead,
    /// Deadline moved (a frame arrived meanwhile); keep waiting.
    Wait,
}

/// Rolling window of round-trip samples (pong delays), newest last. Kept
/// across reconnects, so a socket that replaces one lost to a slow server
/// starts out patient with it.
#[derive(Debug, Default)]
struct RttWindow {
    samples: std::collections::VecDeque<Duration>,
}

impl RttWindow {
    fn add(&mut self, sample: Duration) {
        self.samples.push_back(sample);
        while self.samples.len() > WS_RTT_SAMPLES {
            self.samples.pop_front();
        }
    }

    /// 95th percentile by nearest rank, or `None` with no samples yet.
    fn p95(&self) -> Option<Duration> {
        if self.samples.is_empty() {
            return None;
        }
        let mut sorted: Vec<Duration> = self.samples.iter().copied().collect();
        sorted.sort();
        let rank = (sorted.len() * 95).div_ceil(100).max(1) - 1;
        Some(sorted[rank])
    }

    /// Twice the usual round trip, within `min` and `max`; `min` with no
    /// samples.
    fn patience(&self, min: Duration, max: Duration) -> Duration {
        match self.p95() {
            None => min,
            Some(p95) => p95.saturating_mul(2).clamp(min, max),
        }
    }
}

/// The ping waiting for its pong.
#[derive(Debug)]
struct PendingPing {
    sent_at: Instant,
    /// When its silence means something: a second line, then the end.
    due: Instant,
    /// The second line was asked for.
    suspected: bool,
}

/// Pure liveness state machine for the proxied socket:
///
/// - ping after `WS_HEARTBEAT_INTERVAL` of silence (`WS_STREAM_HEARTBEAT_INTERVAL`
///   while a turn streams on screen in a subscribed window); any inbound
///   frame is proof of life, so a busy stream never pays for it;
/// - so are the bytes of a frame still on its way (`on_bytes`). No pong gets
///   past it: on a slow line a large one takes longer than any deadline here,
///   and each reconnect would only start it over;
/// - a ping unanswered for twice the usual round trip asks for a second line
///   (`Suspect`); any sign of life of this one calls it off again;
/// - `WS_GIVE_UP` later, with neither answering, this one is `Dead`.
///
/// Free of I/O so the timing rules are unit-testable; `run_ws_connection`
/// feeds it `Instant`s and acts on what it returns.
#[derive(Debug)]
struct Heartbeat {
    last_inbound: Instant,
    ping: Option<PendingPing>,
    rtt: RttWindow,
    streaming: bool,
}

impl Heartbeat {
    fn new(now: Instant) -> Self {
        Self {
            last_inbound: now,
            ping: None,
            rtt: RttWindow::default(),
            streaming: false,
        }
    }

    /// A fresh socket: restart the clock, keep the round-trip history.
    fn reset(&mut self, now: Instant) {
        self.last_inbound = now;
        self.ping = None;
    }

    fn set_streaming(&mut self, streaming: bool) {
        self.streaming = streaming;
    }

    fn quiet_interval(&self) -> Duration {
        if self.streaming {
            WS_STREAM_HEARTBEAT_INTERVAL
        } else {
            WS_HEARTBEAT_INTERVAL
        }
    }

    fn patience(&self) -> Duration {
        self.rtt.patience(WS_PATIENCE_MIN, WS_PATIENCE_MAX)
    }

    /// Whether a second line is wanted.
    fn suspects(&self) -> bool {
        self.ping.as_ref().is_some_and(|ping| ping.suspected)
    }

    /// Any inbound frame — text, pong, even a ping from the server — proves
    /// the link is alive and settles an outstanding ping. A pong is also a
    /// round-trip sample.
    fn on_inbound(&mut self, now: Instant, is_pong: bool) {
        if is_pong {
            if let Some(ping) = &self.ping {
                self.rtt.add(now.saturating_duration_since(ping.sent_at));
            }
        }
        self.last_inbound = now;
        self.ping = None;
    }

    /// The socket last received a byte at `at`, whole frame or not. Newer than
    /// the last sign of life, it is one: an outstanding ping gets its full
    /// deadline again from there, and a second line is not wanted any more. A
    /// socket whose bytes stop is judged from the last one, no later than a
    /// silent one is from its ping.
    fn on_bytes(&mut self, at: Instant) {
        if at <= self.last_inbound {
            return;
        }
        self.last_inbound = at;
        let patience = self.patience();
        if let Some(ping) = &mut self.ping {
            ping.due = at + patience;
            ping.suspected = false;
        }
    }

    /// The next moment `on_deadline` should be consulted.
    fn next_deadline(&self) -> Instant {
        match &self.ping {
            None => self.last_inbound + self.quiet_interval(),
            Some(ping) => ping.due,
        }
    }

    fn on_deadline(&mut self, now: Instant) -> HeartbeatAction {
        if let Some(ping) = &mut self.ping {
            if now < ping.due {
                return HeartbeatAction::Wait;
            }
            if ping.suspected {
                return HeartbeatAction::Dead;
            }
            ping.suspected = true;
            ping.due = now + WS_GIVE_UP;
            return HeartbeatAction::Suspect;
        }
        if now >= self.last_inbound + self.quiet_interval() {
            self.ping = Some(PendingPing {
                sent_at: now,
                due: now + self.patience(),
                suspected: false,
            });
            HeartbeatAction::Ping
        } else {
            HeartbeatAction::Wait
        }
    }

    /// Frontend-requested check (tab visible, lid open, network back): answer
    /// within the wake patience or get a second line. Returns whether a ping
    /// must go out. A recent outstanding ping is not resent, its deadline is
    /// just pulled in (never pushed out); an older one — sent before a sleep —
    /// is replaced, since a write is what makes a dead connection fail fast.
    /// With a second line already on its way there is nothing to add.
    fn on_probe(&mut self, now: Instant) -> bool {
        let patience = self
            .rtt
            .patience(WS_WAKE_PATIENCE_MIN, WS_WAKE_PATIENCE_MAX);
        if let Some(ping) = &mut self.ping {
            if ping.suspected {
                return false;
            }
            if now.saturating_duration_since(ping.sent_at) < patience {
                ping.due = ping.due.min(now + patience);
                return false;
            }
        }
        self.ping = Some(PendingPing {
            sent_at: now,
            due: now + patience,
            suspected: false,
        });
        true
    }
}

/// Send a protocol-level ping, bounded by `WS_PING_SEND_TIMEOUT`. Any
/// failure means the socket is unusable: the caller lets it go.
async fn send_heartbeat_ping(socket: &mut RemoteWsSocket) -> Result<(), String> {
    match tokio::time::timeout(
        WS_PING_SEND_TIMEOUT,
        socket.send(Message::Ping(Bytes::new())),
    )
    .await
    {
        Ok(Ok(())) => Ok(()),
        Ok(Err(err)) => Err(err.to_string()),
        Err(_) => Err(format!(
            "send did not complete within {}s",
            WS_PING_SEND_TIMEOUT.as_secs()
        )),
    }
}

// ─── Dialing ──────────────────────────────────────────────────────────

/// The gap to the next dial, `down` into an outage (see [`WS_DIAL_GAPS`]),
/// spread by up to a fifth either way with `jitter` (a draw from `[0, 1)`), so
/// clients that lost the server together do not knock in the same instant.
fn dial_gap(down: Duration, jitter: f64) -> Duration {
    WS_DIAL_GAPS
        .iter()
        .find(|(until, _)| down < *until)
        .map_or(WS_DIAL_GAP_LATE, |(_, gap)| *gap)
        .mul_f64(0.8 + 0.4 * jitter.clamp(0.0, 1.0))
}

type Dial = Pin<Box<dyn Future<Output = Result<RemoteWsSocket, WsConnectError>> + Send>>;

/// Overlapping attempts at one new socket. Exists while there is no socket, or
/// next to one that has gone silent.
struct Dialer {
    dials: FuturesUnordered<Dial>,
    next_start: Instant,
    /// Attempts started and failed, for the log.
    started: u32,
    failed: u32,
    began: Instant,
}

impl Dialer {
    /// The first dial goes out at once, but not within [`WS_MIN_DIAL_GAP`] of
    /// `last`, the start of the one before it.
    fn new(now: Instant, last: Option<Instant>) -> Self {
        Self {
            dials: FuturesUnordered::new(),
            next_start: last.map_or(now, |last| now.max(last + WS_MIN_DIAL_GAP)),
            started: 0,
            failed: 0,
            began: now,
        }
    }

    /// When the next dial should start; `None` while enough are under way.
    fn next_start(&self) -> Option<Instant> {
        (self.dials.len() < WS_MAX_DIALS).then_some(self.next_start)
    }

    fn start(&mut self, dial: Dial, now: Instant, gap: Duration) {
        self.dials.push(dial);
        self.started = self.started.saturating_add(1);
        self.next_start = now + gap.max(WS_MIN_DIAL_GAP);
    }

    /// The network may be back: dial now. Those under way were sent into the
    /// old one, so they only make room when there is none.
    fn hurry(&mut self, now: Instant, last: Option<Instant>) {
        if self.dials.len() >= WS_MAX_DIALS {
            self.dials.clear();
        }
        let soonest = last.map_or(now, |last| now.max(last + WS_MIN_DIAL_GAP));
        self.next_start = self.next_start.min(soonest);
    }
}

/// The next dial to finish; never, while none is under way, so it can sit in a
/// `select!` unconditionally.
async fn next_dialed(dialer: &mut Option<Dialer>) -> Result<RemoteWsSocket, WsConnectError> {
    if let Some(dialer) = dialer {
        if let Some(dialed) = dialer.dials.next().await {
            return dialed;
        }
    }
    std::future::pending().await
}

/// Sleep until `at`; forever with none.
async fn sleep_until_some(at: Option<Instant>) {
    match at {
        Some(at) => tokio::time::sleep_until(at).await,
        None => std::future::pending().await,
    }
}

/// An open socket, and when it last received a byte.
struct Link {
    socket: RemoteWsSocket,
    received: LastReceived,
    /// When the server said ready on it.
    ready_at: Option<Instant>,
}

/// The next message of `link`; never, while there is none.
async fn next_message(link: &mut Option<Link>) -> Option<Result<Message, WsError>> {
    match link {
        Some(link) => link.socket.next().await,
        None => std::future::pending().await,
    }
}

/// Close a socket that was replaced, without waiting for it: it is one that
/// did not answer.
fn retire(link: Link) {
    let mut socket = link.socket;
    tokio::spawn(async move {
        let _ = tokio::time::timeout(WS_PING_SEND_TIMEOUT, socket.close(None)).await;
    });
}

// ─── WS background task ───────────────────────────────────────────────

/// Long-running task that maintains one WebSocket per `connection_id`.
/// Lifecycle:
///   1. Connect (with subprotocol-auth header).
///   2. Forward the server's `__ready__` once its receiver is subscribed.
///   3. Forward legacy envelopes and attach-protocol snapshot/replay/events,
///      each frame to every subscribed window once.
///   4. On network failure — a remote close, a read error, or silence — dial
///      until a new one is open, several dials overlapping (`Dialer`), each to
///      the connection as it is stored then. The windows are told
///      (`__disconnected__`) only when that takes longer than a moment. A drop
///      says nothing about the token: only an HTTP 401 on the handshake emits
///      `__unauthorized__` and exits; so does a deleted connection, quietly.
///   5. The heartbeat (`Heartbeat`) finds sockets that died in sleep or got
///      stuck after lost packets, and has a second one opened next to them
///      before they are given up; a frontend check (`remote_ws_probe`) does so
///      at once, or starts the next dial.
///   6. The global events missed meanwhile are asked for in the handshake.
///   7. Shutdown cancels everything.
///
/// On exit (any path), the task removes its entry from `proxy.tasks` —
/// but only if the entry still matches its own `Arc`, so a racy
/// resubscribe that already replaced the entry isn't clobbered.
// `app`/`proxy`/`db`/`connection_id`/`target`/`entry`/`shutdown_rx`/
// `outbound_rx` are all distinct concerns the task needs; bundling into a
// single struct would just spread the field definitions to a different
// place without improving readability.
#[allow(clippy::too_many_arguments)]
async fn run_ws_task(
    app: AppHandle,
    proxy: Arc<RemoteProxyState>,
    db: DatabaseConnection,
    connection_id: i32,
    target: WsTarget,
    entry: Arc<WsTaskEntry>,
    mut shutdown_rx: watch::Receiver<bool>,
    mut outbound_rx: mpsc::Receiver<String>,
) {
    let mut had_a_line = false;
    run_ws_connection(
        target,
        |last_known| stored_ws_target(db.clone(), connection_id, last_known),
        &entry,
        &mut shutdown_rx,
        &mut outbound_rx,
        |frame| {
            if frame.get("channel").and_then(Value::as_str) == Some(WS_READY_CHANNEL) {
                // Before the windows hear of it: what they ask for next must
                // not go out on a connection that died with the last line.
                if had_a_line {
                    proxy.renew_http();
                }
                had_a_line = true;
            }
            // The server's pending list, for the menu-bar icon and the Dock
            // badge: fresher than their poll while this window is open.
            crate::attention_tray::observe_remote_frame(connection_id, &frame);
            forward_frame(&app, &entry, connection_id, frame)
        },
    )
    .await;

    *entry.ready.write().await = false;
    crate::attention_tray::note_remote_socket_closed(connection_id);

    // A stale task must not remove a newer subscription's replacement entry.
    let mut tasks = proxy.tasks.lock().await;
    if tasks
        .get(&connection_id)
        .is_some_and(|stored| Arc::ptr_eq(stored, &entry))
    {
        tasks.remove(&connection_id);
    }
}

/// Where the event WebSocket connects, and the credentials it presents.
#[derive(Clone)]
struct WsTarget {
    url: String,
    token: String,
    headers: HeaderMap,
}

impl WsTarget {
    fn of(connection: &RemoteWorkspaceConnectionInfo) -> Self {
        Self {
            url: http_url_to_ws_url(&connection.base_url, WS_EVENTS_PATH),
            token: connection.token.clone(),
            headers: connection.headers.to_header_map(),
        }
    }
}

/// The target a retry dials: the connection as stored now. HTTP calls read
/// the connection per request, so an edited address or token reaches them at
/// once; without this, a socket retrying an address that has since been
/// edited away would retry it until its window closed. `None` once the
/// connection has been deleted. A failed lookup keeps `last_known`.
async fn stored_ws_target(
    db: DatabaseConnection,
    connection_id: i32,
    last_known: WsTarget,
) -> Option<WsTarget> {
    match remote_workspace_connection_service::get(&db, connection_id).await {
        Ok(Some(connection)) => Some(WsTarget::of(&connection)),
        Ok(None) => {
            tracing::info!(
                "[RemoteProxy] remote connection {connection_id} was deleted; its event socket stops"
            );
            None
        }
        Err(err) => {
            tracing::warn!(
                "[RemoteProxy] could not reload remote connection {connection_id}, retrying its last address: {err}"
            );
            Some(last_known)
        }
    }
}

/// Network lifecycle separated from Tauri delivery so tests exercise actual
/// sockets, failures and recovery without constructing native webviews.
/// `target` is dialed first; every later dial goes to what `refresh_target`
/// returns for the target before it, and the loop ends when it returns `None`.
///
/// What `emit` gets besides the server's frames:
/// - `__ready__` when a socket is up, with `resumed` (the global events missed
///   meanwhile follow; without it the window reloads) and `switched` (the
///   window was never told that the one before was lost, so it only has to
///   attach its sessions again);
/// - `__disconnected__` once per outage that lasts longer than
///   [`WS_QUIET_SWITCH`];
/// - `__unauthorized__`, after which the loop ends.
async fn run_ws_connection<R, RFut, F, Fut>(
    mut target: WsTarget,
    mut refresh_target: R,
    entry: &WsTaskEntry,
    shutdown_rx: &mut watch::Receiver<bool>,
    outbound_rx: &mut mpsc::Receiver<String>,
    mut emit: F,
) where
    R: FnMut(WsTarget) -> RFut,
    RFut: Future<Output = Option<WsTarget>>,
    F: FnMut(Value) -> Fut,
    Fut: Future<Output = ()>,
{
    // One heartbeat for the loop's life: its round-trip history outlives a
    // socket, so the one that replaces a socket lost to a slow server starts
    // out patient with it.
    let mut heartbeat = Heartbeat::new(Instant::now());
    let mut link: Option<Link> = None;
    let mut dialer = Some(Dialer::new(Instant::now(), None));
    let mut last_dial: Option<Instant> = None;
    // Since when dials have been in vain: sets their pace.
    let mut outage_began = Instant::now();
    // The last global event the windows got, and of which server run.
    let mut cursor: Option<EventCursor> = None;
    // What the windows believe: up (`__ready__` was the last word), and when
    // to tell them otherwise.
    let mut told_ready = false;
    let mut told_down = false;
    let mut tell_down_at: Option<Instant> = None;

    loop {
        if *shutdown_rx.borrow() {
            break;
        }
        // Why the socket has to go, if it has.
        let mut lost: Option<String> = None;
        let next_dial = dialer.as_ref().and_then(Dialer::next_start);
        let next_beat = link.is_some().then(|| heartbeat.next_deadline());
        tokio::select! {
            biased;
            changed = shutdown_rx.changed() => {
                if changed.is_err() || *shutdown_rx.borrow() {
                    if let Some(link) = &mut link {
                        let _ = send_ws_message(&mut link.socket, Message::Close(None)).await;
                    }
                    break;
                }
            }
            outbound = outbound_rx.recv(), if link.is_some() => match (outbound, &mut link) {
                (Some(text), Some(link)) => {
                    if !send_ws_message(&mut link.socket, Message::Text(text.into())).await {
                        lost = Some("a write did not go through".into());
                    }
                }
                // Sender side dropped — only happens at proxy state
                // teardown; treat as graceful exit.
                (None, link) => {
                    if let Some(link) = link {
                        let _ = send_ws_message(&mut link.socket, Message::Close(None)).await;
                    }
                    break;
                }
                (Some(_), None) => {}
            },
            // Polled before the dials and the heartbeat: a frame that has
            // already arrived must count as proof of life before the other
            // line is taken or an overdue deadline is judged.
            message = next_message(&mut link) => {
                if let Some(Ok(frame)) = &message {
                    heartbeat.on_inbound(Instant::now(), matches!(frame, Message::Pong(_)));
                    // It speaks: the second line is not needed.
                    dialer = None;
                }
                match message {
                    Some(Ok(message @ (Message::Text(_) | Message::Binary(_)))) => {
                        match json_frame(&message) {
                            Some(mut frame) => {
                                if frame.get("channel").and_then(Value::as_str)
                                    == Some(WS_READY_CHANNEL)
                                {
                                    let resumed = take_ready(&mut frame, &mut cursor, told_ready);
                                    if let Some(link) = &mut link {
                                        link.ready_at = Some(Instant::now());
                                    }
                                    tracing::debug!(
                                        "[RemoteProxy] event socket ready (resumed: {resumed}, \
                                         switched: {told_ready})"
                                    );
                                    *entry.ready.write().await = true;
                                    told_ready = true;
                                    told_down = false;
                                    tell_down_at = None;
                                } else if let Some(seq) = global_event_seq(&frame) {
                                    if let Some(cursor) = &mut cursor {
                                        cursor.seq = seq;
                                    }
                                }
                                emit(frame).await;
                            }
                            None => tracing::warn!("[RemoteProxy] invalid WS JSON frame"),
                        }
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if let Some(link) = &mut link {
                            if !send_ws_message(&mut link.socket, Message::Pong(payload)).await {
                                lost = Some("a pong did not go through".into());
                            }
                        }
                    }
                    Some(Ok(Message::Pong(_))) | Some(Ok(Message::Frame(_))) => {}
                    Some(Ok(Message::Close(_))) | None => {
                        lost = Some("the server closed it".into());
                    }
                    Some(Err(err)) => lost = Some(format!("read error: {err}")),
                }
            }
            dialed = next_dialed(&mut dialer) => match dialed {
                Ok(socket) => {
                    if let Some(link) = &link {
                        // The bytes of a large frame came in while it dialed:
                        // the first line is alive, only busy.
                        heartbeat.on_bytes(link.received.at());
                        if !heartbeat.suspects() {
                            dialer = None;
                            continue;
                        }
                    }
                    if let Some(dialer) = dialer.take() {
                        if link.is_some() || dialer.failed > 0 {
                            tracing::info!(
                                "[RemoteProxy] event socket {} after {}ms, dial {}",
                                if link.is_some() { "replaced a silent one" } else { "is back" },
                                dialer.began.elapsed().as_millis(),
                                dialer.started,
                            );
                        }
                    }
                    if let Some(old) = link.take() {
                        *entry.ready.write().await = false;
                        retire(old);
                    }
                    // We do not emit `__ready__` here; the remote server emits
                    // the real one only after it has subscribed to its
                    // broadcaster, and that is the readiness contract the
                    // frontend relies on.
                    //
                    // Frames queued before belonged to the old socket. The
                    // next ready reissues attaches with the current cursor;
                    // stale detach frames must not cancel those renewed
                    // subscriptions.
                    while outbound_rx.try_recv().is_ok() {}
                    heartbeat.reset(Instant::now());
                    heartbeat.set_streaming(entry.is_streaming());
                    link = Some(Link {
                        received: last_received(&socket),
                        socket,
                        ready_at: None,
                    });
                    // One that opens but never says ready is no replacement.
                    if told_ready {
                        tell_down_at.get_or_insert(Instant::now() + WS_GIVE_UP);
                    }
                }
                Err(WsConnectError::Unauthorized) => {
                    *entry.ready.write().await = false;
                    emit(lifecycle_frame(WS_UNAUTHORIZED_CHANNEL)).await;
                    break;
                }
                Err(err) => {
                    if let Some(dialer) = &mut dialer {
                        dialer.failed = dialer.failed.saturating_add(1);
                        // Diagnostics deliberately exclude handshake
                        // headers/body, which can contain echoed tokens or
                        // custom credentials.
                        if dialer.failed == 1 || dialer.failed.is_multiple_of(20) {
                            tracing::warn!(
                                "[RemoteProxy] WS connect failed ({} so far): {err}",
                                dialer.failed
                            );
                        }
                    }
                    // Before the first ready there is nothing to be quiet about.
                    if link.is_none() && !told_ready && !told_down {
                        told_down = true;
                        emit(lifecycle_frame(WS_DISCONNECTED_CHANNEL)).await;
                    }
                }
            },
            // Frontend-requested check (tab visible / lid open / "Reconnect
            // now"): ping now under the short deadline, or dial now.
            _ = entry.probe.notified() => {
                let now = Instant::now();
                if let Some(link) = &mut link {
                    if heartbeat.on_probe(now) {
                        if let Err(err) = send_heartbeat_ping(&mut link.socket).await {
                            lost = Some(format!("probe ping failed: {err}"));
                        }
                    }
                } else {
                    outage_began = now;
                }
                if let Some(dialer) = &mut dialer {
                    dialer.hurry(now, last_dial);
                }
            }
            _ = entry.streaming_changed.notified() => {
                heartbeat.set_streaming(entry.is_streaming());
            }
            _ = sleep_until_some(next_dial) => {
                if let Some(link) = &link {
                    heartbeat.on_bytes(link.received.at());
                    if !heartbeat.suspects() {
                        dialer = None;
                        continue;
                    }
                }
                // The first dial goes where the subscribe has just read; every
                // later one to the connection as it is stored now.
                if last_dial.is_some() {
                    match refresh_target(target.clone()).await {
                        Some(current) => target = current,
                        None => {
                            // Deleted: there will be no other, so the windows
                            // are told that the last one is gone.
                            if told_ready {
                                emit(lifecycle_frame(WS_DISCONNECTED_CHANNEL)).await;
                            }
                            break;
                        }
                    }
                }
                let now = Instant::now();
                last_dial = Some(now);
                if let Some(dialer) = &mut dialer {
                    let gap = dial_gap(
                        now.saturating_duration_since(outage_began),
                        rand::random::<f64>(),
                    );
                    dialer.start(
                        Box::pin(dial_event_socket(target.clone(), cursor.clone())),
                        now,
                        gap,
                    );
                }
            }
            _ = sleep_until_some(tell_down_at) => {
                tell_down_at = None;
                told_ready = false;
                told_down = true;
                emit(lifecycle_frame(WS_DISCONNECTED_CHANNEL)).await;
            }
            _ = sleep_until_some(next_beat) => {
                if let Some(link) = &mut link {
                    heartbeat.on_bytes(link.received.at());
                    let now = Instant::now();
                    match heartbeat.on_deadline(now) {
                        HeartbeatAction::Ping => {
                            if let Err(err) = send_heartbeat_ping(&mut link.socket).await {
                                lost = Some(format!("heartbeat ping failed: {err}"));
                            }
                        }
                        HeartbeatAction::Suspect => {
                            outage_began = now;
                            dialer.get_or_insert_with(|| Dialer::new(now, last_dial));
                        }
                        HeartbeatAction::Dead => {
                            lost = Some("it went silent, and no other could be opened".into());
                            // This took long enough: the windows are told now.
                            if told_ready {
                                tell_down_at = Some(now);
                            }
                        }
                        HeartbeatAction::Wait => {}
                    }
                }
            }
        }

        if let Some(why) = lost {
            let now = Instant::now();
            *entry.ready.write().await = false;
            if let Some(link) = link.take() {
                tracing::warn!("[RemoteProxy] event socket lost, dialing: {why}");
                // One that a restarting server drops right away continues the
                // outage before it.
                if link
                    .ready_at
                    .is_some_and(|at| now.saturating_duration_since(at) >= WS_SETTLED)
                {
                    outage_began = now;
                }
                retire(link);
            }
            // A drop is never evidence the token expired — only the next
            // handshake can tell.
            if told_ready {
                tell_down_at.get_or_insert(now + WS_QUIET_SWITCH);
            }
            match &mut dialer {
                Some(dialer) => dialer.hurry(now, last_dial),
                None => dialer = Some(Dialer::new(now, last_dial)),
            }
        }
    }

    *entry.ready.write().await = false;
}

/// Read the server's `__ready__`: where its global events stand, and whether
/// the ones missed follow. Its payload becomes what the windows need to know
/// (see [`run_ws_connection`]). A server that says nothing about its events
/// (before they were numbered) resumes nothing.
fn take_ready(frame: &mut Value, cursor: &mut Option<EventCursor>, switched: bool) -> bool {
    let payload = &frame["payload"];
    let resumed = payload["resumed"].as_bool().unwrap_or(false);
    if !resumed {
        *cursor = match (payload["instance"].as_str(), payload["seq"].as_u64()) {
            (Some(instance), Some(seq)) => Some(EventCursor {
                instance: instance.to_string(),
                seq,
            }),
            _ => None,
        };
    }
    frame["payload"] = serde_json::json!({ "resumed": resumed, "switched": switched });
    resumed
}

/// The number of a global event; `None` for the attach protocol's frames.
fn global_event_seq(frame: &Value) -> Option<u64> {
    frame.get("channel")?;
    frame.get("seq")?.as_u64()
}

/// Dial the event socket, offering to resume the global events after `cursor`.
async fn dial_event_socket(
    target: WsTarget,
    cursor: Option<EventCursor>,
) -> Result<RemoteWsSocket, WsConnectError> {
    connect_with_subprotocol_auth(
        &target.url,
        WS_EVENT_PROTOCOL,
        &target.token,
        &target.headers,
        cursor.as_ref(),
    )
    .await
}

pub(crate) type RemoteWsSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<MeteredStream>>;

/// When a connection last received a byte. The WebSocket layer only speaks up
/// once a frame is complete; this is how the heartbeat sees one arriving.
#[derive(Clone, Debug)]
struct LastReceived(Arc<std::sync::Mutex<Instant>>);

impl LastReceived {
    fn now() -> Self {
        Self(Arc::new(std::sync::Mutex::new(Instant::now())))
    }

    fn at(&self) -> Instant {
        *self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn note(&self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }
}

/// The TCP connection under a [`RemoteWsSocket`], noting when bytes come in.
#[derive(Debug)]
pub(crate) struct MeteredStream {
    tcp: TcpStream,
    received: LastReceived,
}

impl AsyncRead for MeteredStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let polled = Pin::new(&mut self.tcp).poll_read(cx, buf);
        if buf.filled().len() > before {
            self.received.note();
        }
        polled
    }
}

impl AsyncWrite for MeteredStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.tcp).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.tcp).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.tcp).poll_shutdown(cx)
    }
}

/// When `socket` last received a byte, kept current as it is read.
fn last_received(socket: &RemoteWsSocket) -> LastReceived {
    match socket.get_ref() {
        MaybeTlsStream::Plain(stream) => stream.received.clone(),
        MaybeTlsStream::NativeTls(tls) => tls.get_ref().get_ref().get_ref().received.clone(),
        // No other kind is built in; the heartbeat then goes by whole frames.
        _ => LastReceived::now(),
    }
}

/// The JSON of one message: text as it is, or compressed ([`DEFLATE_PROTOCOL`]).
fn json_frame(message: &Message) -> Option<Value> {
    match message {
        Message::Text(text) => serde_json::from_str(text).ok(),
        Message::Binary(packed) => {
            let text = ws_frame_cap::inflate(packed, WS_ACCEPTED_FRAME_BYTES).ok()?;
            serde_json::from_str(&text).ok()
        }
        _ => None,
    }
}

/// Write one frame, bounded by `WS_SEND_TIMEOUT`. `false` means the socket
/// is unusable: the caller leaves the read loop and reconnects.
async fn send_ws_message(socket: &mut RemoteWsSocket, message: Message) -> bool {
    matches!(
        tokio::time::timeout(WS_SEND_TIMEOUT, socket.send(message)).await,
        Ok(Ok(()))
    )
}

/// Forward a text frame from the remote WS to all current subscribers of
/// this connection. The remote codeg-server's `ws.rs` emits frames shaped
/// `{ "channel": "...", "payload": ... }` (see `WebEventBroadcaster`).
/// Re-emit the payload as-is to the subscribed webviews.
async fn forward_frame(
    app: &AppHandle,
    entry: &Arc<WsTaskEntry>,
    connection_id: i32,
    envelope: Value,
) {
    for label in snapshot_subscribers(entry).await {
        emit_frame_to_label(app, connection_id, &label, &envelope);
    }
}

/// Build one of the internal lifecycle envelopes (`__ready__`,
/// `__disconnected__`, `__unauthorized__`).
fn lifecycle_frame(channel: &'static str) -> Value {
    serde_json::json!({ "channel": channel, "payload": Value::Null })
}

/// Tauri event name for one subscriber webview of one connection. Must match
/// the name `RemoteDesktopTransport.startWs` listens on. Webview labels only
/// use characters Tauri also allows in event names, so this is always valid.
///
/// One name per window, not one per connection: Tauri hands a targeted emit
/// to every listener of that name whose own target is `Any`, in every webview
/// (`match_any_or_filter` in tauri's `event/listener.rs`), and evaluates the
/// event script in each webview listening on the name even when the filter
/// leaves it no recipient. With a shared name, N subscribed windows meant a
/// remote terminal printing every byte N times.
fn remote_ws_event_name(connection_id: i32, label: &str) -> String {
    format!("remote-ws-event-{connection_id}-{label}")
}

fn emit_frame_to_label(app: &AppHandle, connection_id: i32, label: &str, envelope: &Value) {
    let event_name = remote_ws_event_name(connection_id, label);
    if let Err(e) = app.emit_to(EventTarget::webview(label), &event_name, envelope) {
        tracing::error!("[RemoteProxy] emit_to {label} for {event_name} failed: {e}");
    }
}

async fn acknowledge_ready_subscriber(
    app: &AppHandle,
    entry: &WsTaskEntry,
    connection_id: i32,
    label: &str,
) {
    // Hold readiness through the acknowledgement so it cannot overtake a
    // disconnect notification. Also used after the slow-path insert race.
    let ready = entry.ready.read().await;
    if *ready {
        emit_frame_to_label(
            app,
            connection_id,
            label,
            &lifecycle_frame(WS_READY_CHANNEL),
        );
    }
}

/// Collect the unique labels to fan-out to. Deduplicates because two
/// subscription IDs could theoretically map to the same label.
async fn snapshot_subscribers(entry: &Arc<WsTaskEntry>) -> Vec<String> {
    let subs = entry.subscribers.lock().await;
    let mut labels: Vec<String> = subs.values().map(|sub| sub.label.clone()).collect();
    labels.sort_unstable();
    labels.dedup();
    labels
}

// ─── Helpers ──────────────────────────────────────────────────────────

/// Connect to a remote WebSocket with subprotocol-based token auth, speaking
/// `protocol` (`codeg-events`, or the browser tunnel's). The remote server's
/// auth middleware (see `web/auth.rs`) accepts either `Authorization: Bearer …`
/// or a subprotocol entry shaped `codeg-token.{base64url(token)}`. The latter
/// is what browser WebSocket clients use because browsers cannot set arbitrary
/// headers on WS handshakes; we follow the same convention here so both
/// transports share one server-side codepath.
async fn connect_with_subprotocol_auth(
    ws_url: &str,
    protocol: &str,
    token: &str,
    custom_headers: &HeaderMap,
    resume: Option<&EventCursor>,
) -> Result<RemoteWsSocket, WsConnectError> {
    let mut request = ws_request_with_subprotocol_auth(ws_url, protocol, token, custom_headers)
        .map_err(|_| WsConnectError::Retryable("invalid WebSocket request".into()))?;
    if let Some(EventCursor { instance, seq }) = resume {
        offer_protocol(
            &mut request,
            &format!("{RESUME_PROTOCOL_PREFIX}{instance}.{seq}"),
        );
    }
    let (stream, _resp) = tokio::time::timeout(WS_CONNECT_TIMEOUT, connect_remote_ws(request))
        .await
        .map_err(|_| WsConnectError::Retryable("WebSocket connect timed out".into()))?
        .map_err(WsConnectError::from)?;
    Ok(stream)
}

/// Add one more subprotocol to those `request` offers. One that a header
/// cannot carry (an odd name from the server) is left out.
fn offer_protocol(request: &mut Request, protocol: &str) {
    let headers = request.headers_mut();
    let offered = headers
        .get("sec-websocket-protocol")
        .and_then(|value| value.to_str().ok())
        .map(|offered| format!("{offered}, {protocol}"));
    if let Some(value) = offered.and_then(|offered| HeaderValue::from_str(&offered).ok()) {
        headers.insert("sec-websocket-protocol", value);
    }
}

#[derive(Debug, thiserror::Error)]
enum WsConnectError {
    #[error("the remote server refused the token")]
    Unauthorized,
    #[error("{0}")]
    Retryable(String),
}

impl From<WsError> for WsConnectError {
    fn from(err: WsError) -> Self {
        match err {
            WsError::Http(response) if response.status().as_u16() == 401 => Self::Unauthorized,
            WsError::Http(response) => {
                Self::Retryable(format!("remote server answered HTTP {}", response.status()))
            }
            WsError::Io(err) => Self::Retryable(format!("WebSocket I/O error ({})", err.kind())),
            _ => Self::Retryable("WebSocket handshake failed".into()),
        }
    }
}

/// The handshake request `connect_with_subprotocol_auth` sends, for a caller
/// that needs tungstenite's own error back (the HTTP status of a refused
/// upgrade says what the server is).
pub(crate) fn ws_request_with_subprotocol_auth(
    ws_url: &str,
    protocol: &str,
    token: &str,
    custom_headers: &HeaderMap,
) -> Result<Request, String> {
    let mut request: Request = ws_url
        .into_client_request()
        .map_err(|e| format!("invalid WS URL: {e}"))?;

    let encoded_token = URL_SAFE_NO_PAD.encode(token.trim().as_bytes());
    let mut protocols_value = format!("{protocol}, {WS_TOKEN_PROTOCOL_PREFIX}{encoded_token}");
    // Only the event socket's frames are budgeted, and compressed.
    if protocol == WS_EVENT_PROTOCOL {
        protocols_value.push_str(&format!(
            ", {MAX_FRAME_PROTOCOL_PREFIX}{WS_ANNOUNCED_FRAME_BYTES}, {DEFLATE_PROTOCOL}"
        ));
    }
    request.headers_mut().insert(
        "sec-websocket-protocol",
        HeaderValue::from_str(&protocols_value)
            .map_err(|e| format!("invalid subprotocol value: {e}"))?,
    );
    request.headers_mut().extend(custom_headers.clone());
    Ok(request)
}

/// Open the WebSocket `request` names on a remote server: the event socket
/// ([`connect_with_subprotocol_auth`]) and the built-in browser's tunnel
/// (`browser::egress`).
///
/// `tokio_tungstenite::connect_async` would dial the host's addresses strictly
/// one after another, so one that never answers keeps the attempt until our
/// connect timeout cancels it, and the next is never tried. Windows resolves
/// `localhost` to `::1` before `127.0.0.1`, and WSL's mirrored networking
/// leaves a SYN from Windows to `::1` unanswered: a connection to a
/// codeg-server in WSL at `http://localhost:…` served every HTTP call while
/// its event socket timed out on every retry (#930). Those HTTP calls, like
/// any browser, give the first address family a head start and then race the
/// other one (Happy Eyeballs), so this dials through the same connector
/// reqwest does, then runs the TLS and handshake `connect_async` would have.
// `result_large_err`: this is `connect_async`'s own result type, tungstenite's
// error included, and the tunnel matches on its `Http` variant.
#[allow(clippy::result_large_err)]
pub(crate) async fn connect_remote_ws(
    request: Request,
) -> Result<(RemoteWsSocket, Response), WsError> {
    connect_remote_ws_via(HttpConnector::new(), request).await
}

/// [`connect_remote_ws`] over a given connector, so a test can choose what the
/// host resolves to.
#[allow(clippy::result_large_err)]
async fn connect_remote_ws_via<C>(
    mut connector: C,
    request: Request,
) -> Result<(RemoteWsSocket, Response), WsError>
where
    C: Service<Uri, Response = TokioIo<TcpStream>>,
    C::Error: std::error::Error,
{
    let uri = request.uri();
    let default_port = match uri.scheme_str() {
        Some("ws") => 80,
        Some("wss") => 443,
        _ => return Err(WsError::Url(UrlError::UnsupportedUrlScheme)),
    };
    let host = uri.host().ok_or(WsError::Url(UrlError::NoHostName))?;
    let port = uri.port_u16().unwrap_or(default_port);
    // `host` keeps an IPv6 literal's brackets, which an authority needs.
    let address: Uri = format!("http://{host}:{port}")
        .parse()
        .map_err(|_| WsError::Url(UrlError::NoHostName))?;
    std::future::poll_fn(|cx| connector.poll_ready(cx))
        .await
        .map_err(dial_error)?;
    let stream = MeteredStream {
        tcp: connector
            .call(address)
            .await
            .map_err(dial_error)?
            .into_inner(),
        received: LastReceived::now(),
    };
    let config = WebSocketConfig::default()
        .max_message_size(Some(WS_ACCEPTED_FRAME_BYTES))
        .max_frame_size(Some(WS_ACCEPTED_FRAME_BYTES));
    tokio_tungstenite::client_async_tls_with_config(request, stream, Some(config), None).await
}

/// A failed dial as the I/O error `connect_async` would have returned. The
/// connector's own message is just a label ("tcp connect error"); the kind —
/// refused, unreachable, … — is on the error it wraps.
fn dial_error(err: impl std::error::Error) -> WsError {
    let cause = err.source();
    let kind = cause
        .and_then(|cause| cause.downcast_ref::<std::io::Error>())
        .map_or(std::io::ErrorKind::Other, std::io::Error::kind);
    let detail = match cause {
        Some(cause) => format!("{err}: {cause}"),
        None => err.to_string(),
    };
    WsError::Io(std::io::Error::new(kind, detail))
}

/// Convert an `http://…` or `https://…` base URL into the corresponding
/// WebSocket URL ending in `path` (`/ws/events`, …). Anything else is passed
/// through untouched so tungstenite can surface a clean parse error.
pub(crate) fn http_url_to_ws_url(base_url: &str, path: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}{path}")
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}{path}")
    } else {
        format!("{trimmed}{path}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscriber(label: &str, window_instance_id: &str) -> WsSubscriber {
        WsSubscriber {
            label: label.to_string(),
            window_instance_id: window_instance_id.to_string(),
        }
    }

    fn test_entry(subscribers: HashMap<String, WsSubscriber>) -> Arc<WsTaskEntry> {
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (outbound_tx, _outbound_rx) = mpsc::channel::<String>(8);
        Arc::new(WsTaskEntry {
            subscribers: Mutex::new(subscribers),
            ready: RwLock::new(false),
            shutdown_tx,
            outbound_tx,
            probe: Notify::new(),
            streaming: std::sync::Mutex::new(HashSet::new()),
            streaming_changed: Notify::new(),
        })
    }

    // ─── Fan-out ────────────────────────────────────────────────────────

    #[tokio::test]
    async fn each_subscribed_window_gets_its_own_event_once() {
        // The workspace window and the hidden Quick Ask window on one
        // connection, the workspace subscribed twice (a reloaded page).
        let entry = test_entry(HashMap::from([
            ("a".to_string(), subscriber("remote-workspace-1", "rw-1")),
            ("b".to_string(), subscriber("remote-workspace-1", "rw-1")),
            ("c".to_string(), subscriber("quick-ask", "rw-q")),
        ]));
        let labels = snapshot_subscribers(&entry).await;
        assert_eq!(labels, ["quick-ask", "remote-workspace-1"]);
        let names: Vec<String> = labels
            .iter()
            .map(|label| remote_ws_event_name(1, label))
            .collect();
        assert_eq!(
            names,
            [
                "remote-ws-event-1-quick-ask",
                "remote-ws-event-1-remote-workspace-1"
            ]
        );
    }

    // ─── Heartbeat (when a second line is opened) ───────────────────────

    fn secs(n: u64) -> Duration {
        Duration::from_secs(n)
    }

    /// Drive a fresh heartbeat to its first ping; returns when it went out.
    fn pinged(hb: &mut Heartbeat, t0: Instant) -> Instant {
        let sent = t0 + hb.quiet_interval();
        assert_eq!(hb.on_deadline(sent), HeartbeatAction::Ping);
        sent
    }

    #[test]
    fn a_ping_without_an_answer_asks_for_a_second_line_and_only_then_ends() {
        let t0 = Instant::now();
        let mut hb = Heartbeat::new(t0);
        assert_eq!(hb.next_deadline(), t0 + WS_HEARTBEAT_INTERVAL);
        // Consulted early (spurious wake): nothing to do yet.
        assert_eq!(hb.on_deadline(t0 + secs(1)), HeartbeatAction::Wait);
        let sent = pinged(&mut hb, t0);
        assert!(!hb.suspects());
        let due = sent + WS_PATIENCE_MIN;
        assert_eq!(hb.next_deadline(), due);
        assert_eq!(hb.on_deadline(sent + secs(1)), HeartbeatAction::Wait);
        assert_eq!(hb.on_deadline(due), HeartbeatAction::Suspect);
        assert!(hb.suspects());
        assert_eq!(hb.next_deadline(), due + WS_GIVE_UP);
        assert_eq!(hb.on_deadline(due + WS_GIVE_UP), HeartbeatAction::Dead);
    }

    #[test]
    fn a_late_answer_calls_the_second_line_off_and_earns_more_patience() {
        let t0 = Instant::now();
        let mut hb = Heartbeat::new(t0);
        let sent = pinged(&mut hb, t0);
        assert_eq!(
            hb.on_deadline(sent + WS_PATIENCE_MIN),
            HeartbeatAction::Suspect
        );
        let pong = sent + Duration::from_millis(1800);
        hb.on_inbound(pong, true);
        assert!(!hb.suspects());
        assert_eq!(hb.next_deadline(), pong + WS_HEARTBEAT_INTERVAL);
        // Twice the round trip just seen, and no more than the most.
        let sent = pong + WS_HEARTBEAT_INTERVAL;
        assert_eq!(hb.on_deadline(sent), HeartbeatAction::Ping);
        assert_eq!(hb.next_deadline(), sent + Duration::from_millis(3600));
        hb.on_inbound(sent + secs(9), true);
        let sent = sent + secs(9) + WS_HEARTBEAT_INTERVAL;
        assert_eq!(hb.on_deadline(sent), HeartbeatAction::Ping);
        assert_eq!(hb.next_deadline(), sent + WS_PATIENCE_MAX);
    }

    #[test]
    fn bytes_of_a_frame_on_its_way_keep_the_socket_and_their_end_starts_the_clock() {
        let t0 = Instant::now();
        let mut hb = Heartbeat::new(t0);
        // A large frame has begun: no ping while its bytes keep coming.
        hb.on_bytes(t0 + secs(7));
        assert_eq!(
            hb.on_deadline(t0 + WS_HEARTBEAT_INTERVAL),
            HeartbeatAction::Wait
        );
        assert_eq!(hb.next_deadline(), t0 + secs(7) + WS_HEARTBEAT_INTERVAL);

        // Pinged in a lull; its pong waits behind the rest of the frame.
        let sent = t0 + secs(7) + WS_HEARTBEAT_INTERVAL;
        assert_eq!(hb.on_deadline(sent), HeartbeatAction::Ping);
        hb.on_bytes(sent + secs(1));
        let due = sent + secs(1) + WS_PATIENCE_MIN;
        assert_eq!(
            hb.on_deadline(sent + WS_PATIENCE_MIN),
            HeartbeatAction::Wait
        );
        assert_eq!(hb.next_deadline(), due);

        // Nothing for that long: a second line. More bytes call it off.
        assert_eq!(hb.on_deadline(due), HeartbeatAction::Suspect);
        hb.on_bytes(due + secs(1));
        assert!(!hb.suspects());

        // The bytes stop for good. From the last one on it is a silent socket
        // with a ping out.
        let last = due + secs(1);
        assert_eq!(hb.next_deadline(), last + WS_PATIENCE_MIN);
        assert_eq!(
            hb.on_deadline(last + WS_PATIENCE_MIN),
            HeartbeatAction::Suspect
        );
        assert_eq!(
            hb.on_deadline(last + WS_PATIENCE_MIN + WS_GIVE_UP),
            HeartbeatAction::Dead
        );
    }

    #[test]
    fn heartbeat_treats_any_inbound_frame_as_proof_of_life() {
        let t0 = Instant::now();
        let mut hb = Heartbeat::new(t0);
        // A busy stream is never pinged: each frame restarts the quiet interval.
        for i in 1..=5 {
            let now = t0 + secs(7 * i);
            hb.on_inbound(now, false);
            assert_eq!(hb.next_deadline(), now + WS_HEARTBEAT_INTERVAL);
            assert_eq!(hb.on_deadline(now + secs(5)), HeartbeatAction::Wait);
        }
        // An outstanding ping is settled by whatever arrives — no pong needed,
        // but only a pong is a round-trip sample.
        let quiet = t0 + secs(35) + WS_HEARTBEAT_INTERVAL;
        assert_eq!(hb.on_deadline(quiet), HeartbeatAction::Ping);
        hb.on_inbound(quiet + secs(1), false);
        assert_eq!(hb.rtt.p95(), None);
        assert_eq!(
            hb.on_deadline(quiet + WS_PATIENCE_MIN),
            HeartbeatAction::Wait
        );
    }

    #[test]
    fn heartbeat_watches_closer_while_a_turn_streams_on_screen() {
        let t0 = Instant::now();
        let mut hb = Heartbeat::new(t0);
        hb.set_streaming(true);
        assert_eq!(hb.next_deadline(), t0 + WS_STREAM_HEARTBEAT_INTERVAL);
        let sent = pinged(&mut hb, t0);
        assert_eq!(sent, t0 + WS_STREAM_HEARTBEAT_INTERVAL);
        assert_eq!(hb.next_deadline(), sent + WS_PATIENCE_MIN);
    }

    #[test]
    fn a_check_from_the_window_pings_at_once_with_less_patience() {
        let t0 = Instant::now();
        let mut hb = Heartbeat::new(t0);
        let now = t0 + secs(3);
        assert!(hb.on_probe(now), "no ping outstanding: one must go out");
        assert_eq!(hb.next_deadline(), now + WS_WAKE_PATIENCE_MIN);

        // Right after a ping: it is not resent, its deadline is pulled in.
        let mut hb = Heartbeat::new(t0);
        let sent = pinged(&mut hb, t0);
        let check = sent + Duration::from_millis(200);
        assert!(!hb.on_probe(check));
        assert_eq!(hb.next_deadline(), check + WS_WAKE_PATIENCE_MIN);

        // A ping sent before a sleep is replaced, since a write is what makes a
        // dead socket fail fast.
        let mut hb = Heartbeat::new(t0);
        let sent = pinged(&mut hb, t0);
        let late = sent + Duration::from_millis(1400);
        assert!(hb.on_probe(late));
        assert_eq!(
            hb.on_deadline(late + WS_WAKE_PATIENCE_MIN),
            HeartbeatAction::Suspect
        );
        // With the second line on its way there is nothing to add.
        assert!(!hb.on_probe(late + secs(1)));
    }

    #[test]
    fn rtt_window_reports_the_nearest_rank_95th_percentile() {
        let mut window = RttWindow::default();
        assert_eq!(window.p95(), None);
        assert_eq!(window.patience(secs(1), secs(4)), secs(1));
        for ms in 1..=20u64 {
            window.add(Duration::from_millis(ms * 100));
        }
        // 16 kept (500..=2000 ms); rank ceil(0.95 × 16) = 16 → the largest.
        assert_eq!(window.p95(), Some(secs(2)));
        assert_eq!(window.patience(secs(1), secs(10)), secs(4));
        assert_eq!(window.patience(secs(5), secs(10)), secs(5));
        assert_eq!(window.patience(secs(1), secs(3)), secs(3));
    }

    // ─── Dialing: how soon a line that comes back is taken ──────────────

    #[test]
    fn dials_start_close_together_at_first_and_further_apart_later() {
        let ms = |down: u64, jitter: f64| dial_gap(secs(down), jitter).as_millis();
        assert_eq!(ms(0, 0.5), 1_500);
        assert_eq!(ms(59, 0.5), 1_500);
        assert_eq!(ms(60, 0.5), 5_000);
        assert_eq!(ms(299, 0.5), 5_000);
        assert_eq!(ms(300, 0.5), 15_000);
        assert_eq!(ms(86_400, 0.5), 15_000);
        // Up to a fifth either way, and a draw outside [0, 1) is clamped.
        assert_eq!(ms(0, 0.0), 1_200);
        assert_eq!(ms(0, 1.0), 1_800);
        assert_eq!(ms(0, -3.0), 1_200);
        assert_eq!(ms(0, 7.0), 1_800);
    }

    /// When dials start over an outage in which every packet is lost: each
    /// takes its whole timeout to fail.
    fn dial_starts(outage: Duration) -> Vec<Duration> {
        let t0 = Instant::now();
        let mut starts = vec![];
        let mut ends: Vec<Instant> = vec![];
        let mut next = t0;
        while next < t0 + outage {
            ends.retain(|end| *end > next);
            if ends.len() >= WS_MAX_DIALS {
                next = *ends.iter().min().unwrap();
                continue;
            }
            starts.push(next - t0);
            ends.push(next + WS_CONNECT_TIMEOUT);
            next += dial_gap(next - t0, 0.5).max(WS_MIN_DIAL_GAP);
        }
        starts
    }

    #[test]
    fn a_line_that_comes_back_never_waits_long_for_a_dial() {
        let longest_gap = |outage: u64| {
            dial_starts(secs(outage))
                .windows(2)
                .map(|pair| pair[1] - pair[0])
                .max()
                .unwrap()
        };
        // In the first minute, and in the first five.
        assert!(
            longest_gap(60) <= Duration::from_millis(3_600),
            "{:?}",
            longest_gap(60)
        );
        assert!(longest_gap(300) <= secs(5));
        assert!(longest_gap(3_600) <= secs(15));
    }

    #[tokio::test(start_paused = true)]
    async fn a_check_from_the_window_starts_a_dial_but_not_a_tight_loop() {
        let t0 = Instant::now();
        // The first one goes out at once, or a moment after the last one.
        assert_eq!(Dialer::new(t0, None).next_start(), Some(t0));
        assert_eq!(
            Dialer::new(t0, Some(t0)).next_start(),
            Some(t0 + WS_MIN_DIAL_GAP)
        );
        let mut dialer = Dialer::new(t0, None);
        dialer.start(Box::pin(std::future::pending()), t0, secs(15));
        assert_eq!(dialer.next_start(), Some(t0 + secs(15)));
        // Asked for as fast as calls can fail (a server that is down once had
        // ten attempts a second): still one a second.
        for ms in [1, 20, 300] {
            dialer.hurry(t0 + Duration::from_millis(ms), Some(t0));
            assert_eq!(dialer.next_start(), Some(t0 + WS_MIN_DIAL_GAP));
        }
        // With all under way, they were sent into the network that is gone.
        for _ in 1..WS_MAX_DIALS {
            dialer.start(Box::pin(std::future::pending()), t0, secs(1));
        }
        assert_eq!(dialer.next_start(), None);
        dialer.hurry(t0 + secs(3), Some(t0));
        assert_eq!(dialer.next_start(), Some(t0 + secs(1)));
        assert!(dialer.dials.is_empty());
    }

    // ─── Handshake failure classification ───────────────────────────────

    #[test]
    fn only_a_401_on_the_upgrade_ends_the_retries() {
        use tokio_tungstenite::tungstenite::{http, Error};
        let http_err =
            |status: u16| Error::Http(http::Response::builder().status(status).body(None).unwrap());
        assert!(matches!(
            WsConnectError::from(http_err(401)),
            WsConnectError::Unauthorized
        ));
        // A refusal that says nothing about this token, a proxy, or a server
        // mid-restart: try again.
        for status in [403, 502, 404] {
            assert!(matches!(
                WsConnectError::from(http_err(status)),
                WsConnectError::Retryable(_)
            ));
        }
        // Below HTTP nothing is known about the token (Wi-Fi still coming
        // back after wake, server down for an upgrade).
        let io = Error::Io(std::io::Error::new(
            std::io::ErrorKind::ConnectionRefused,
            "refused",
        ));
        assert!(matches!(
            WsConnectError::from(io),
            WsConnectError::Retryable(_)
        ));
    }

    #[test]
    fn ws_event_name_is_scoped_to_connection_and_webview() {
        // Same literal the transport tests pin on the listening side.
        assert_eq!(
            remote_ws_event_name(17, "main-webview"),
            "remote-ws-event-17-main-webview"
        );
        assert_ne!(
            remote_ws_event_name(7, "remote-webview-a"),
            remote_ws_event_name(7, "remote-webview-b")
        );
    }

    // ─── Host pinning for credential-carrying requests ──────────────────
    //
    // Both of these guard the same thing from two directions: the custom
    // headers on a remote connection are credentials, and neither the remote
    // nor a redirect it issues gets to choose which host receives them.

    #[test]
    fn ticket_url_resolves_a_path_against_the_connection() {
        // The only shape `codeg-server` actually returns.
        assert_eq!(
            absolute_remote_ticket_url("https://box.example", "/api/workspace_download/t1")
                .unwrap(),
            "https://box.example/api/workspace_download/t1"
        );
        // A base with a path prefix keeps it — this is why the resolution is
        // string concatenation and not `Url::join`, which would drop `/codeg`.
        assert_eq!(
            absolute_remote_ticket_url("https://box.example/codeg", "/api/workspace_download/t1")
                .unwrap(),
            "https://box.example/codeg/api/workspace_download/t1"
        );
        assert_eq!(
            absolute_remote_ticket_url("https://box.example/", "api/workspace_download/t1")
                .unwrap(),
            "https://box.example/api/workspace_download/t1"
        );
        // Absolute, but still the connection's own host: allowed.
        assert_eq!(
            absolute_remote_ticket_url("https://box.example", "https://box.example/dl/t1").unwrap(),
            "https://box.example/dl/t1"
        );
    }

    #[test]
    fn ticket_url_refuses_a_host_the_connection_did_not_name() {
        for ticket in [
            "https://evil.example/dl/t1",
            // Same host, different port — a different server.
            "https://box.example:8443/dl/t1",
            // Same host, downgraded scheme.
            "http://box.example/dl/t1",
        ] {
            let err = absolute_remote_ticket_url("https://box.example", ticket)
                .expect_err("ticket url should be refused: {ticket}");
            assert!(
                err.message.contains("outside the connection"),
                "unexpected message for {ticket}: {}",
                err.message
            );
        }

        // The case a host-and-port test alone would wave through: identical
        // explicit port, scheme downgraded, so the credentials would have gone
        // out in plaintext. `reqwest`'s own strip rule has this blind spot.
        assert!(
            absolute_remote_ticket_url("https://box.example:8443", "http://box.example:8443/dl/t1")
                .is_err(),
            "a plaintext downgrade on the same port must be refused"
        );
    }

    /// Accept `responses.len()` connections in order, answering each with the
    /// matching canned response. Returns the raw request text of each, so a
    /// test can assert on the headers that actually arrived.
    async fn serve_sequence(
        listener: tokio::net::TcpListener,
        responses: Vec<String>,
    ) -> Vec<String> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut requests = Vec::with_capacity(responses.len());
        for response in responses {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let n = stream.read(&mut buf).await.unwrap();
            requests.push(String::from_utf8_lossy(&buf[..n]).to_string());
            stream.write_all(response.as_bytes()).await.unwrap();
            stream.flush().await.unwrap();
        }
        requests
    }

    fn redirect_to(location: &str) -> String {
        // `Connection: close` so the follow-up hop opens a fresh connection and
        // lands on the next `accept()` rather than being pipelined onto this one.
        format!(
            "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\n\
             Connection: close\r\n\r\n"
        )
    }

    fn ok_response() -> String {
        "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
    }

    #[tokio::test]
    async fn redirect_to_another_host_never_delivers_the_custom_header() {
        // Two loopback ports are two origins, so this is the cross-host case.
        let hop = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let elsewhere = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hop_addr = hop.local_addr().unwrap();
        let elsewhere_addr = elsewhere.local_addr().unwrap();

        let hop_task = tokio::spawn(serve_sequence(
            hop,
            vec![redirect_to(&format!("http://{elsewhere_addr}/next"))],
        ));
        let elsewhere_task = tokio::spawn(serve_sequence(elsewhere, vec![ok_response()]));

        let client = reqwest::Client::builder()
            .redirect(connection_redirect_policy())
            // Hermetic: this box has HTTP_PROXY set, and reqwest does not
            // bypass loopback for it. Without this the request reaches the
            // proxy instead of the test server, which answers 502 — an error,
            // so the cross-host case would pass for entirely the wrong reason.
            .no_proxy()
            .build()
            .unwrap();
        let err = client
            .get(format!("http://{hop_addr}/start"))
            .header("X-Access-Secret", "s3cret")
            .send()
            .await
            .expect_err("a redirect off the connection host must not be followed");
        assert!(err.is_redirect(), "expected a redirect error, got: {err}");
        // reqwest's own Display is just "error following redirect for url (…)",
        // so this also pins that the reason survives into what the UI renders.
        let detail = request_error_detail(&err);
        assert!(
            detail.contains("refused a redirect off")
                && detail.contains(&elsewhere_addr.to_string()),
            "the refusal reason must reach the caller: {detail}"
        );

        let hop_request = hop_task.await.unwrap().remove(0);
        assert!(
            hop_request.contains("s3cret"),
            "the configured host should still receive the header: {hop_request}"
        );

        // Nothing ever connected to the second host, so its `accept()` is still
        // pending. That, rather than an assertion on headers it never saw, is
        // the proof the credential stayed put.
        elsewhere_task.abort();
        assert!(
            elsewhere_task.await.unwrap_err().is_cancelled(),
            "the redirect target received a request"
        );
    }

    #[tokio::test]
    async fn redirect_within_the_same_host_still_follows_and_keeps_the_header() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_sequence(
            listener,
            vec![redirect_to("/next"), ok_response()],
        ));

        let client = reqwest::Client::builder()
            .redirect(connection_redirect_policy())
            // Hermetic: this box has HTTP_PROXY set, and reqwest does not
            // bypass loopback for it. Without this the request reaches the
            // proxy instead of the test server, which answers 502 — an error,
            // so the cross-host case would pass for entirely the wrong reason.
            .no_proxy()
            .build()
            .unwrap();
        let response = client
            .get(format!("http://{addr}/start"))
            .header("X-Access-Secret", "s3cret")
            .send()
            .await
            .expect("a same-host redirect should still be followed");
        assert!(response.status().is_success());

        let requests = server.await.unwrap();
        assert_eq!(requests.len(), 2, "the redirect should have been followed");
        assert!(requests[1].starts_with("GET /next"), "got: {}", requests[1]);
        assert!(
            requests[1].contains("s3cret"),
            "the header must survive a same-host hop: {}",
            requests[1]
        );
    }

    // ─── Remote API calls whose answer is cut off ──────────────────────

    /// Headers promising an 11-byte body, then only five of its bytes before
    /// the connection closes: a server restarting mid-response.
    fn cut_off_response() -> String {
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\
         Connection: close\r\n\r\n{\"ok\""
            .to_string()
    }

    fn json_response(body: &str) -> String {
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\
             Connection: close\r\n\r\n{body}",
            body.len()
        )
    }

    /// Hermetic: this box has HTTP_PROXY set, and reqwest does not bypass
    /// loopback for it.
    fn loopback_client() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    #[test]
    fn only_list_and_get_commands_count_as_reads() {
        assert!(is_read_only_command("list_all_conversations"));
        assert!(is_read_only_command("/get_conversation"));
        assert!(!is_read_only_command("update_conversation_title"));
        assert!(!is_read_only_command("delete_conversation"));
        assert!(!is_read_only_command("acp_prompt"));
        // A prefix has to start the name, not just appear in it.
        assert!(!is_read_only_command("forget_list_cache"));
    }

    #[tokio::test]
    async fn a_cut_off_answer_says_so_and_keeps_the_reason() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // One connection only: a resend would find the port closed and fail
        // with a different message, so the message below also proves that a
        // command that may change state is never sent twice.
        let server = tokio::spawn(serve_sequence(listener, vec![cut_off_response()]));
        let client = loopback_client();
        let url = format!("http://{addr}/api/delete_conversation");

        let err = send_remote_api_call("delete_conversation", || client.get(&url))
            .await
            .expect_err("half a body is not an answer");

        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert_eq!(err.message, REMOTE_RESPONSE_INTERRUPTED);
        // reqwest's own text for this is the bare "error decoding response
        // body"; the cause chain after it is what says what happened.
        let detail = err.detail.expect("a detail");
        assert!(
            detail.starts_with("error decoding response body: ") && detail.len() > 30,
            "the cause chain must reach the caller: {detail}"
        );
        assert_eq!(server.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_read_cut_off_mid_answer_is_sent_once_more() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_sequence(
            listener,
            vec![cut_off_response(), json_response("{\"ok\":true}")],
        ));
        let client = loopback_client();
        let url = format!("http://{addr}/api/list_all_conversations");

        let value = send_remote_api_call("list_all_conversations", || client.get(&url))
            .await
            .expect("the second answer arrives whole");

        assert_eq!(value, serde_json::json!({ "ok": true }));
        assert_eq!(server.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_read_is_sent_at_most_twice() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // Two cut-off answers, then the port closes: a third send would fail
        // to connect and report "Remote HTTP request failed" instead.
        let server = tokio::spawn(serve_sequence(
            listener,
            vec![cut_off_response(), cut_off_response()],
        ));
        let client = loopback_client();
        let url = format!("http://{addr}/api/get_conversation");

        let err = send_remote_api_call("get_conversation", || client.get(&url))
            .await
            .expect_err("both answers were cut off");

        assert_eq!(err.message, REMOTE_RESPONSE_INTERRUPTED);
        assert_eq!(server.await.unwrap().len(), 2);
    }

    #[tokio::test]
    async fn a_whole_answer_that_is_not_json_is_a_parse_failure() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(serve_sequence(listener, vec![json_response("<html>")]));
        let client = loopback_client();
        let url = format!("http://{addr}/api/list_all_conversations");

        let err = send_remote_api_call("list_all_conversations", || client.get(&url))
            .await
            .expect_err("HTML is not the JSON the call expects");

        // The link worked, so this is not the interrupted case, and it is not
        // resent: the same server would send the same body again.
        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert_eq!(err.message, "Failed to parse remote response");
        let detail = err.detail.expect("a detail");
        assert!(detail.ends_with("(6 bytes)"), "got: {detail}");
        assert_eq!(server.await.unwrap().len(), 1);
    }

    #[test]
    fn http_url_to_ws_url_http() {
        assert_eq!(
            http_url_to_ws_url("http://localhost:8080", "/ws/events"),
            "ws://localhost:8080/ws/events"
        );
    }

    #[test]
    fn http_url_to_ws_url_https_trailing_slash() {
        assert_eq!(
            http_url_to_ws_url("https://example.com/", "/ws/events"),
            "wss://example.com/ws/events"
        );
    }

    #[test]
    fn http_url_to_ws_url_unknown_scheme() {
        // tungstenite will reject this, but our helper passes it through.
        assert_eq!(
            http_url_to_ws_url("ftp://example.com", "/ws/events"),
            "ftp://example.com/ws/events"
        );
    }

    #[test]
    fn partial_download_path_is_unique_sibling() {
        let path = partial_download_path("/tmp/out.zip", "abc");
        assert_eq!(path, "/tmp/out.zip.codeg-download-abc.part");
    }

    #[tokio::test]
    async fn write_response_stream_to_partial_removes_partial_on_error() {
        let dir = tempfile::tempdir().unwrap();
        let save_path = dir.path().join("out.bin");
        let stream = futures::stream::iter([
            Ok(Bytes::from_static(b"partial")),
            Err(AppCommandError::network("simulated stream failure")),
        ]);

        let err = write_response_stream_to_partial(
            stream,
            &save_path.to_string_lossy(),
            "test-transfer",
            CancellationToken::new(),
            Duration::from_secs(30),
            |_| {},
        )
        .await
        .unwrap_err();

        assert!(err.message.contains("simulated"));
        let partial = partial_download_path(&save_path.to_string_lossy(), "test-transfer");
        assert!(!Path::new(&partial).exists());
        assert!(!save_path.exists());
    }

    #[tokio::test]
    async fn write_response_stream_to_partial_reports_progress_and_finalizes() {
        let dir = tempfile::tempdir().unwrap();
        let save_path = dir.path().join("out.bin");
        let stream = futures::stream::iter([
            Ok(Bytes::from_static(b"abc")),
            Ok(Bytes::from_static(b"defg")),
        ]);
        let mut seen = Vec::new();
        let bytes = write_response_stream_to_partial(
            stream,
            &save_path.to_string_lossy(),
            "ok-transfer",
            CancellationToken::new(),
            Duration::from_secs(30),
            |loaded| seen.push(loaded),
        )
        .await
        .unwrap();
        assert_eq!(bytes, 7);
        assert_eq!(seen, vec![3, 7]);
        assert_eq!(std::fs::read(&save_path).unwrap(), b"abcdefg");
    }

    #[tokio::test]
    async fn write_response_stream_to_partial_fails_a_stalled_stream() {
        let dir = tempfile::tempdir().unwrap();
        let save_path = dir.path().join("out.bin");
        let stream = futures::stream::iter([Ok(Bytes::from_static(b"head"))])
            .chain(futures::stream::pending());
        let err = write_response_stream_to_partial(
            Box::pin(stream),
            &save_path.to_string_lossy(),
            "stalled-transfer",
            CancellationToken::new(),
            Duration::from_millis(50),
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(err.message.contains("stalled"));
        let partial = partial_download_path(&save_path.to_string_lossy(), "stalled-transfer");
        assert!(!Path::new(&partial).exists());
        assert!(!save_path.exists());
    }

    #[tokio::test]
    async fn write_response_stream_to_partial_stops_on_cancel() {
        let dir = tempfile::tempdir().unwrap();
        let save_path = dir.path().join("out.bin");
        let cancel = CancellationToken::new();
        cancel.cancel();
        let stream = futures::stream::pending::<Result<Bytes, AppCommandError>>();
        let err = write_response_stream_to_partial(
            Box::pin(stream),
            &save_path.to_string_lossy(),
            "cancelled-transfer",
            cancel,
            Duration::from_secs(30),
            |_| {},
        )
        .await
        .unwrap_err();
        assert!(err.message.contains("cancelled"));
        assert!(!save_path.exists());
    }

    #[tokio::test]
    async fn a_capped_download_stops_once_past_the_limit() {
        // A remote that sent no Content-Length is still held to the cap: the
        // write fails on the chunk that crosses it and leaves nothing behind.
        let dir = tempfile::tempdir().unwrap();
        let save_path = dir.path().join("big.mov");
        let stream = futures::stream::iter([
            Ok::<_, AppCommandError>(Bytes::from_static(b"abcd")),
            Ok(Bytes::from_static(b"efgh")),
            Ok(Bytes::from_static(b"ijkl")),
        ]);
        let err = write_response_stream_to_partial(
            cap_download_stream(stream, Some(6)),
            &save_path.to_string_lossy(),
            "capped-transfer",
            CancellationToken::new(),
            Duration::from_secs(30),
            |_| {},
        )
        .await
        .unwrap_err();
        assert_eq!(
            err.i18n_key.as_deref(),
            Some(CLIPBOARD_COPY_I18N_KEY_TOO_LARGE)
        );
        let params = err.i18n_params.expect("params");
        assert_eq!(params.get("limit").map(String::as_str), Some("6"));
        assert!(!params.contains_key("size"), "the size was never announced");
        assert!(!save_path.exists());
        let partial = partial_download_path(&save_path.to_string_lossy(), "capped-transfer");
        assert!(!Path::new(&partial).exists());
    }

    #[tokio::test]
    async fn a_capped_download_within_the_limit_or_uncapped_passes_through() {
        for limit in [Some(8), None] {
            let dir = tempfile::tempdir().unwrap();
            let save_path = dir.path().join("ok.bin");
            let stream = futures::stream::iter([
                Ok::<_, AppCommandError>(Bytes::from_static(b"abcd")),
                Ok(Bytes::from_static(b"efgh")),
            ]);
            let bytes = write_response_stream_to_partial(
                cap_download_stream(stream, limit),
                &save_path.to_string_lossy(),
                "fits-transfer",
                CancellationToken::new(),
                Duration::from_secs(30),
                |_| {},
            )
            .await
            .unwrap();
            assert_eq!(bytes, 8, "{limit:?}");
            assert_eq!(std::fs::read(&save_path).unwrap(), b"abcdefgh");
        }
    }

    #[test]
    fn a_too_large_copy_names_the_size_and_the_limit() {
        let err = clipboard_copy_too_large(Some(700), 500);
        assert_eq!(
            err.i18n_key.as_deref(),
            Some("errors.clipboardCopy.tooLarge")
        );
        let params = err.i18n_params.as_ref().expect("params");
        assert_eq!(params.get("size").map(String::as_str), Some("700"));
        assert_eq!(params.get("limit").map(String::as_str), Some("500"));
        // The wire shape the frontend parses.
        let wire = serde_json::to_value(&err).unwrap();
        assert_eq!(wire["code"], "invalid_input");
        assert_eq!(wire["i18n_params"]["size"], "700");
    }

    #[tokio::test]
    async fn unless_cancelled_short_circuits_a_pending_phase() {
        let cancel = CancellationToken::new();
        cancel.cancel();
        let result: Result<(), AppCommandError> =
            unless_cancelled(&cancel, std::future::pending()).await;
        assert!(result.unwrap_err().message.contains("cancelled"));

        let live = CancellationToken::new();
        let value = unless_cancelled(&live, async { Ok::<_, AppCommandError>(5) })
            .await
            .unwrap();
        assert_eq!(value, 5);
    }

    #[tokio::test]
    async fn stale_unsubscribe_only_removes_its_own_subscription() {
        let proxy = Arc::new(RemoteProxyState::new());
        let entry = test_entry(HashMap::from([
            (
                "old-sub".to_string(),
                subscriber("remote-workspace-1", "old"),
            ),
            (
                "new-sub".to_string(),
                subscriber("remote-workspace-1", "new"),
            ),
        ]));
        proxy.tasks.lock().await.insert(1, entry.clone());

        proxy.remove_subscription(1, "old-sub").await;

        let subscribers = entry.subscribers.lock().await;
        assert!(!subscribers.contains_key("old-sub"));
        assert!(subscribers.contains_key("new-sub"));
        drop(subscribers);
        assert!(proxy.tasks.lock().await.contains_key(&1));
    }

    #[tokio::test]
    async fn window_instance_cleanup_preserves_reused_label_with_new_instance() {
        let proxy = Arc::new(RemoteProxyState::new());
        let entry = test_entry(HashMap::from([
            (
                "old-sub".to_string(),
                subscriber("remote-workspace-1", "old"),
            ),
            (
                "new-sub".to_string(),
                subscriber("remote-workspace-1", "new"),
            ),
            (
                "other-label".to_string(),
                subscriber("remote-settings-1", "settings"),
            ),
        ]));
        proxy.tasks.lock().await.insert(1, entry.clone());

        proxy
            .mark_window_instance_destroyed("remote-workspace-1", "old")
            .await;

        let subscribers = entry.subscribers.lock().await;
        assert!(!subscribers.contains_key("old-sub"));
        assert!(subscribers.contains_key("new-sub"));
        assert!(subscribers.contains_key("other-label"));
        drop(subscribers);
        assert!(proxy.tasks.lock().await.contains_key(&1));
    }

    #[tokio::test]
    async fn window_instance_cleanup_tombstones_and_shuts_down_empty_task() {
        let proxy = Arc::new(RemoteProxyState::new());
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let (outbound_tx, _outbound_rx) = mpsc::channel::<String>(8);
        let entry = Arc::new(WsTaskEntry {
            subscribers: Mutex::new(HashMap::from([(
                "sub".to_string(),
                subscriber("remote-workspace-1", "dead"),
            )])),
            ready: RwLock::new(false),
            shutdown_tx,
            outbound_tx,
            probe: Notify::new(),
            streaming: std::sync::Mutex::new(HashSet::new()),
            streaming_changed: Notify::new(),
        });
        proxy.tasks.lock().await.insert(1, entry);

        proxy
            .mark_window_instance_destroyed("remote-workspace-1", "dead")
            .await;

        assert!(proxy
            .destroyed_window_instances
            .lock()
            .await
            .contains("dead"));
        assert!(!proxy.tasks.lock().await.contains_key(&1));
        assert!(*shutdown_rx.borrow());
    }

    // ─── remote_ws_send_text failure surfacing ─────────────────────────
    //
    // Pre-fix, this command silently returned Ok(()) on no-entry / queue-
    // full so a dropped attach frame would leave the JS-side subscription
    // stuck waiting for a snapshot that never came. The tests pin the
    // contract that every drop path now surfaces NetworkError so the JS
    // reattach-on-failure loop can recover.
    //
    // For a description of the user-visible failure mode this protects
    // against, see the comment on `remote_ws_send_text` in this file.
    fn entry_with_outbound(capacity: usize) -> (Arc<WsTaskEntry>, mpsc::Receiver<String>) {
        let (shutdown_tx, _shutdown_rx) = watch::channel(false);
        let (outbound_tx, outbound_rx) = mpsc::channel::<String>(capacity);
        let entry = Arc::new(WsTaskEntry {
            subscribers: Mutex::new(HashMap::new()),
            ready: RwLock::new(false),
            shutdown_tx,
            outbound_tx,
            probe: Notify::new(),
            streaming: std::sync::Mutex::new(HashSet::new()),
            streaming_changed: Notify::new(),
        });
        (entry, outbound_rx)
    }

    #[tokio::test]
    async fn send_text_no_entry_returns_network_error() {
        let proxy = Arc::new(RemoteProxyState::new());
        let err = remote_ws_send_text_core(&proxy, 42, "hi".to_string())
            .await
            .expect_err("expected Err when no entry exists");
        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert!(
            err.message.contains("not active"),
            "message should mention 'not active', got: {}",
            err.message
        );
    }

    #[tokio::test]
    async fn send_text_happy_path_delivers_to_receiver() {
        let proxy = Arc::new(RemoteProxyState::new());
        let (entry, mut outbound_rx) = entry_with_outbound(8);
        proxy.tasks.lock().await.insert(7, entry);

        remote_ws_send_text_core(&proxy, 7, "hello".to_string())
            .await
            .expect("send should succeed");

        let received = outbound_rx.recv().await.expect("frame should arrive");
        assert_eq!(received, "hello");
    }

    #[tokio::test]
    async fn send_text_closed_channel_returns_network_error() {
        let proxy = Arc::new(RemoteProxyState::new());
        let (entry, outbound_rx) = entry_with_outbound(8);
        proxy.tasks.lock().await.insert(7, entry);
        // Drop the receiver — outbound_tx.send will fail with SendError
        // once try_send / send observes the closed channel.
        drop(outbound_rx);

        let err = remote_ws_send_text_core(&proxy, 7, "hi".to_string())
            .await
            .expect_err("expected Err when channel closed");
        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert!(
            err.message.contains("closed"),
            "message should mention 'closed', got: {}",
            err.message
        );
    }

    #[tokio::test(start_paused = true)]
    async fn send_text_queue_full_times_out() {
        let proxy = Arc::new(RemoteProxyState::new());
        let (entry, _outbound_rx) = entry_with_outbound(1);
        proxy.tasks.lock().await.insert(7, entry);

        // Fill the single-slot queue so the next send must wait.
        remote_ws_send_text_core(&proxy, 7, "first".to_string())
            .await
            .expect("first send fits the buffer");

        let send_fut = remote_ws_send_text_core(&proxy, 7, "second".to_string());
        // Advance virtual time past OUTBOUND_SEND_TIMEOUT so the inner
        // tokio::time::timeout fires deterministically without the test
        // actually sleeping.
        let advance = OUTBOUND_SEND_TIMEOUT + Duration::from_millis(100);
        let (res, _) = tokio::join!(send_fut, async {
            tokio::time::sleep(advance).await;
        });

        let err = res.expect_err("queue-full second send should time out");
        assert!(matches!(err.code, AppErrorCode::NetworkError));
        assert!(
            err.message.contains("timed out"),
            "message should mention 'timed out', got: {}",
            err.message
        );
    }

    struct TestSocketLoop {
        frames: mpsc::UnboundedReceiver<Value>,
        task: tokio::task::JoinHandle<()>,
        shutdown: watch::Sender<bool>,
        outbound: mpsc::Sender<String>,
        entry: Arc<WsTaskEntry>,
    }

    fn test_ws_target(url: String) -> WsTarget {
        WsTarget {
            url,
            token: "private-token-sentinel".into(),
            headers: HeaderMap::new(),
        }
    }

    /// A loop whose connection is never edited: every retry dials `url`.
    fn start_test_socket_loop(url: String) -> TestSocketLoop {
        start_test_socket_loop_with(test_ws_target(url), |last| std::future::ready(Some(last)))
    }

    fn start_test_socket_loop_with<R, RFut>(target: WsTarget, refresh_target: R) -> TestSocketLoop
    where
        R: FnMut(WsTarget) -> RFut + Send + 'static,
        RFut: Future<Output = Option<WsTarget>> + Send,
    {
        let (entry, mut outbound_rx) = entry_with_outbound(8);
        let outbound = entry.outbound_tx.clone();
        let (shutdown, mut shutdown_rx) = watch::channel(false);
        let (tx, frames) = mpsc::unbounded_channel();
        let loop_entry = entry.clone();
        let task = tokio::spawn(async move {
            run_ws_connection(
                target,
                refresh_target,
                &loop_entry,
                &mut shutdown_rx,
                &mut outbound_rx,
                |frame| {
                    let _ = tx.send(frame);
                    std::future::ready(())
                },
            )
            .await;
        });
        TestSocketLoop {
            frames,
            task,
            shutdown,
            outbound,
            entry,
        }
    }

    async fn next_test_frame(frames: &mut mpsc::UnboundedReceiver<Value>) -> Value {
        tokio::time::timeout(Duration::from_secs(30), frames.recv())
            .await
            .expect("proxy should deliver a frame")
            .expect("proxy must stay alive")
    }

    // tungstenite fixes the handshake callback's error type to an HTTP response.
    #[allow(clippy::result_large_err)]
    async fn accept_test_socket(
        stream: tokio::net::TcpStream,
    ) -> tokio_tungstenite::WebSocketStream<tokio::net::TcpStream> {
        tokio_tungstenite::accept_hdr_async(stream, |_: &Request, mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
            response.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static(WS_EVENT_PROTOCOL));
            Ok(response)
        }).await.unwrap()
    }

    async fn read_test_handshake(stream: &mut tokio::net::TcpStream) {
        use tokio::io::AsyncReadExt;
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            stream.read_exact(&mut byte).await.unwrap();
            request.push(byte[0]);
            assert!(request.len() <= 8192, "test handshake must be bounded");
        }
    }

    #[tokio::test]
    async fn ws_loop_recovers_after_more_than_three_transient_failures() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for attempt in 0..5 {
                let (mut stream, _) = listener.accept().await.unwrap();
                if (1..=3).contains(&attempt) {
                    read_test_handshake(&mut stream).await;
                    stream
                        .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n")
                        .await
                        .unwrap();
                    continue;
                }
                let mut socket = accept_test_socket(stream).await;
                socket
                    .send(Message::Text(
                        lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                    ))
                    .await
                    .unwrap();
                if attempt == 0 {
                    socket.close(None).await.unwrap();
                    continue;
                }
                // A renewed attach must reach the recovered socket, then
                // snapshots and subsequent conversation events flow again.
                let attach = socket.next().await.unwrap().unwrap();
                assert!(matches!(attach, Message::Text(text) if text.contains("session-1")));
                for frame in [
                    serde_json::json!({"type": "replay", "events": [{"seq": 11}]}),
                    serde_json::json!({"type": "event", "envelope": {"seq": 12}}),
                ] {
                    socket
                        .send(Message::Text(frame.to_string().into()))
                        .await
                        .unwrap();
                }
                // Hold the recovered socket until the test shuts down.
                while socket.next().await.is_some() {}
            }
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        // Told once, however many dials fail, and up again after the fourth.
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_DISCONNECTED_CHANNEL
        );
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        client
            .outbound
            .send(r#"{"action":"attach","connection_id":"session-1","since_seq":10}"#.into())
            .await
            .unwrap();
        assert_eq!(next_test_frame(&mut client.frames).await["type"], "replay");
        assert_eq!(
            next_test_frame(&mut client.frames).await["envelope"]["seq"],
            12
        );
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn ws_loop_stops_on_401_and_sanitizes_handshake_diagnostics() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_test_handshake(&mut stream).await;
            stream.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nX-Echo: private-token-sentinel\r\n\r\n").await.unwrap();
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_UNAUTHORIZED_CHANNEL
        );
        client.task.await.unwrap();
        server.await.unwrap();
        assert!(client.frames.recv().await.is_none());

        for status in [401, 403, 503] {
            let response = tokio_tungstenite::tungstenite::http::Response::builder()
                .status(status)
                .header("x-echo", "private-token-sentinel")
                .body(Some(b"private-token-sentinel".to_vec()))
                .unwrap();
            let error = WsConnectError::from(WsError::Http(response));
            assert_eq!(matches!(error, WsConnectError::Unauthorized), status == 401);
            assert!(!error.to_string().contains("private-token-sentinel"));
            assert!(!format!("{error:?}").contains("private-token-sentinel"));
        }
    }

    #[tokio::test]
    async fn ws_loop_gives_up_a_dead_socket_and_stops_dialing_on_shutdown() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            // Keep TCP open while withholding all WS traffic, including pongs.
            std::future::pending::<()>().await;
            drop(socket);
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        tokio::time::pause();
        // Past the quiet interval the heartbeat pings. No pong comes back, and
        // the second line gets no answer either (the server holds its listener
        // without serving it), so the socket is given up.
        tokio::time::advance(WS_HEARTBEAT_INTERVAL).await;
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_DISCONNECTED_CHANNEL
        );
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.abort();
    }

    /// `__ready__` as a server that numbers its global events sends it.
    fn ready(instance: &str, seq: u64, resumed: bool) -> Message {
        let frame = serde_json::json!({
            "channel": WS_READY_CHANNEL,
            "payload": { "instance": instance, "seq": seq, "resumed": resumed },
        });
        Message::Text(frame.to_string().into())
    }

    fn global_event(seq: u64) -> Message {
        let frame = serde_json::json!({ "channel": "app://test", "payload": seq, "seq": seq });
        Message::Text(frame.to_string().into())
    }

    /// Accept one socket and note the subprotocols it offered.
    // tungstenite fixes the handshake callback's error type to an HTTP response.
    #[allow(clippy::result_large_err)]
    async fn accept_noting_offer(
        stream: tokio::net::TcpStream,
    ) -> (
        tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
        String,
    ) {
        let mut offered = String::new();
        let socket = tokio_tungstenite::accept_hdr_async(
            stream,
            |request: &Request,
             mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                offered = request.headers()["sec-websocket-protocol"]
                    .to_str()
                    .unwrap()
                    .to_owned();
                response.headers_mut().insert(
                    "sec-websocket-protocol",
                    HeaderValue::from_static(WS_EVENT_PROTOCOL),
                );
                Ok(response)
            },
        )
        .await
        .unwrap();
        (socket, offered)
    }

    /// A connection that is stuck rather than dead: open, but nothing comes any
    /// more, while a new one is answered at once. It used to be kept for as long
    /// as health checks passed. Now a second line takes over, the windows are
    /// never told that anything was lost, and they get what they missed.
    #[tokio::test]
    async fn ws_loop_replaces_a_stuck_socket_without_the_windows_noticing() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (mut stuck, offered) = accept_noting_offer(stream).await;
            assert!(!offered.contains(RESUME_PROTOCOL_PREFIX), "{offered}");
            stuck.send(ready("run1", 5, false)).await.unwrap();
            stuck.send(global_event(6)).await.unwrap();
            // Not read any more, so not even pings are answered.
            let (stream, _) = listener.accept().await.unwrap();
            let (mut socket, offered) = accept_noting_offer(stream).await;
            assert!(offered.contains("codeg-resume.run1.6"), "{offered}");
            socket.send(ready("run1", 8, true)).await.unwrap();
            for seq in [7, 8, 9] {
                socket.send(global_event(seq)).await.unwrap();
            }
            while let Some(Ok(_)) = socket.next().await {}
            drop(stuck);
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        client.entry.set_subscription_streaming("window", true);
        let first = next_test_frame(&mut client.frames).await;
        assert_eq!(first["channel"], WS_READY_CHANNEL);
        assert_eq!(
            first["payload"],
            serde_json::json!({ "resumed": false, "switched": false })
        );
        assert_eq!(next_test_frame(&mut client.frames).await["seq"], 6);
        let silent_since = Instant::now();

        let second = next_test_frame(&mut client.frames).await;
        assert_eq!(second["channel"], WS_READY_CHANNEL, "{second}");
        assert_eq!(
            second["payload"],
            serde_json::json!({ "resumed": true, "switched": true })
        );
        let took = silent_since.elapsed();
        assert!(
            took <= WS_STREAM_HEARTBEAT_INTERVAL + WS_PATIENCE_MIN + secs(1),
            "{took:?}"
        );
        for seq in [7, 8, 9] {
            assert_eq!(next_test_frame(&mut client.frames).await["seq"], seq);
        }
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    /// A server that is only slow keeps its line: the second one is dropped as
    /// soon as the first speaks again.
    #[tokio::test]
    async fn ws_loop_keeps_a_slow_socket_that_answers_before_the_second_line() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (dialed_tx, dialed) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket.send(ready("run1", 1, false)).await.unwrap();
            // The second line connects and gets no answer to its handshake,
            // as from a server too busy for it.
            let (second, _) = listener.accept().await.unwrap();
            dialed_tx.send(()).unwrap();
            tokio::time::sleep(Duration::from_millis(300)).await;
            socket.send(global_event(2)).await.unwrap();
            tokio::time::sleep(Duration::from_millis(300)).await;
            socket.send(global_event(3)).await.unwrap();
            while let Some(Ok(_)) = socket.next().await {}
            drop(second);
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        client.entry.set_subscription_streaming("window", true);
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        dialed.await.unwrap();
        for seq in [2, 3] {
            assert_eq!(next_test_frame(&mut client.frames).await["seq"], seq);
        }
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    /// A socket the server closes is replaced before the windows are told.
    #[tokio::test]
    async fn ws_loop_says_nothing_of_a_socket_replaced_at_once() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket.send(ready("run1", 1, false)).await.unwrap();
            tokio::time::sleep(WS_MIN_DIAL_GAP).await;
            socket.close(None).await.unwrap();
            // Another server run: nothing to resume.
            let (stream, _) = listener.accept().await.unwrap();
            let (mut socket, offered) = accept_noting_offer(stream).await;
            assert!(offered.contains("codeg-resume.run1.1"), "{offered}");
            socket.send(ready("run2", 0, false)).await.unwrap();
            while let Some(Ok(_)) = socket.next().await {}
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        for switched in [false, true] {
            let frame = next_test_frame(&mut client.frames).await;
            assert_eq!(frame["channel"], WS_READY_CHANNEL, "{frame}");
            assert_eq!(
                frame["payload"],
                serde_json::json!({ "resumed": false, "switched": switched })
            );
        }
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    /// Dials overlap: while the first ones hang (sent into a dead network), a
    /// later one is answered at once. One at a time, it would have waited for
    /// their timeouts.
    #[tokio::test]
    async fn ws_loop_takes_a_line_that_comes_back_while_older_dials_hang() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (back_tx, back) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            // Two dials go unanswered.
            let first = listener.accept().await.unwrap();
            let second = listener.accept().await.unwrap();
            back_tx.send(Instant::now()).unwrap();
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket.send(ready("run1", 1, false)).await.unwrap();
            while let Some(Ok(_)) = socket.next().await {}
            drop((first, second));
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        let took = back.await.unwrap().elapsed();
        assert!(took <= secs(2), "{took:?}");
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    #[test]
    fn a_ready_frame_moves_the_cursor_only_when_the_events_do_not_follow() {
        let frame = |instance: &str, seq: u64, resumed: bool| {
            serde_json::json!({
                "channel": WS_READY_CHANNEL,
                "payload": { "instance": instance, "seq": seq, "resumed": resumed },
            })
        };
        let at = |instance: &str, seq: u64| {
            Some(EventCursor {
                instance: instance.into(),
                seq,
            })
        };
        let mut cursor = None;
        assert!(!take_ready(&mut frame("a", 7, false), &mut cursor, false));
        assert_eq!(cursor, at("a", 7));
        // Resumed: 8 to 12 are on their way, and only they move it.
        assert!(take_ready(&mut frame("a", 12, true), &mut cursor, true));
        assert_eq!(cursor, at("a", 7));
        assert!(!take_ready(&mut frame("b", 3, false), &mut cursor, true));
        assert_eq!(cursor, at("b", 3));
        // A server from before the events were numbered.
        let mut old = lifecycle_frame(WS_READY_CHANNEL);
        assert!(!take_ready(&mut old, &mut cursor, true));
        assert_eq!(cursor, None);
        assert_eq!(old["payload"]["switched"], true);
        // Only global events carry a number of their own.
        assert_eq!(
            global_event_seq(&serde_json::json!({"channel": "x", "seq": 4})),
            Some(4)
        );
        assert_eq!(
            global_event_seq(&serde_json::json!({"type": "event", "seq": 4})),
            None
        );
    }

    /// Greets one event socket, then sends the first `sent` bytes of `frame` at
    /// 100 KB/s. Nothing else is served, so a second line gets no answer, as
    /// over a line this full. Resolves with the connection, still open, once
    /// the bytes are out.
    async fn serve_slow_frame(
        listener: tokio::net::TcpListener,
        frame: String,
        sent: usize,
    ) -> tokio_tungstenite::WebSocketStream<tokio::net::TcpStream> {
        use tokio::io::AsyncWriteExt;
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = accept_test_socket(stream).await;
        socket
            .send(Message::Text(
                lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
            ))
            .await
            .unwrap();
        // One unmasked text frame, written past the WebSocket layer, which
        // would hand it to the kernel whole.
        let tcp = socket.get_mut();
        tcp.write_all(&[0x81, 127]).await.unwrap();
        tcp.write_all(&(frame.len() as u64).to_be_bytes())
            .await
            .unwrap();
        for chunk in frame.as_bytes()[..sent].chunks(10 * 1024) {
            tcp.write_all(chunk).await.unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        socket
    }

    fn padded_frame(bytes: usize) -> String {
        serde_json::json!({"type": "snapshot", "pad": "x".repeat(bytes)}).to_string()
    }

    /// A session's snapshot of several megabytes takes a slow line longer than
    /// any heartbeat deadline, and no pong gets past it. The socket used to be
    /// dropped before it was through, and the reconnect began it anew.
    #[tokio::test]
    async fn ws_loop_waits_for_a_large_frame_on_a_slow_line() {
        for streaming in [false, true] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let address = listener.local_addr().unwrap();
            let frame = padded_frame(6 * 1024 * 1024);
            let all = frame.len();
            let server = tokio::spawn(async move {
                let mut socket = serve_slow_frame(listener, frame, all).await;
                // Then the socket goes on as ever.
                socket
                    .send(Message::Text(r#"{"type":"pong"}"#.into()))
                    .await
                    .unwrap();
                while let Some(Ok(_)) = socket.next().await {}
            });
            let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
            if streaming {
                client.entry.set_subscription_streaming("window", true);
            }
            assert_eq!(
                next_test_frame(&mut client.frames).await["channel"],
                WS_READY_CHANNEL
            );
            tokio::time::pause();
            let began = Instant::now();
            for expected in ["snapshot", "pong"] {
                let frame = tokio::time::timeout(secs(600), client.frames.recv())
                    .await
                    .expect("the frame gets through")
                    .expect("the loop stays alive");
                assert_eq!(frame["type"], expected, "after {:?}", began.elapsed());
            }
            assert!(began.elapsed() > secs(55), "{:?}", began.elapsed());
            client.shutdown.send(true).unwrap();
            client.task.await.unwrap();
            server.abort();
            tokio::time::resume();
        }
    }

    /// A line that dies in the middle of such a frame is noticed as soon as one
    /// that dies between frames: a quiet interval, a ping and a second line
    /// that opens no better, after the last byte.
    #[tokio::test]
    async fn ws_loop_drops_a_socket_whose_frame_stops_arriving() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stopped_tx, stopped) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let socket =
                serve_slow_frame(listener, padded_frame(6 * 1024 * 1024), 1024 * 1024).await;
            // Loopback runs on real time: with nothing else due, a paused clock
            // would leap seconds ahead of the last bytes being read.
            tokio::time::resume();
            tokio::time::sleep(Duration::from_millis(200)).await;
            tokio::time::pause();
            stopped_tx.send(Instant::now()).unwrap();
            std::future::pending::<()>().await;
            drop(socket);
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        tokio::time::pause();
        let frame = tokio::time::timeout(secs(600), client.frames.recv())
            .await
            .expect("the loop notices")
            .unwrap();
        assert_eq!(frame["channel"], WS_DISCONNECTED_CHANNEL);
        let took = stopped.await.unwrap().elapsed();
        let silent = WS_HEARTBEAT_INTERVAL + WS_PATIENCE_MIN + WS_GIVE_UP;
        assert!(took <= silent + secs(1), "{took:?}");
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.abort();
    }

    /// A server that heard `codeg-deflate` sends large frames compressed.
    #[tokio::test]
    async fn ws_loop_unpacks_compressed_frames() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let frame = padded_frame(100_000);
        let expected: Value = serde_json::from_str(&frame).unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            let packed = crate::web::ws_frame_cap::deflate(&frame).unwrap();
            assert!(packed.len() < 1_000);
            // One that is no such thing is skipped, not fatal.
            for message in [vec![1, 2, 3], packed] {
                socket.send(Message::Binary(message.into())).await.unwrap();
            }
            while let Some(Ok(_)) = socket.next().await {}
        });
        let mut client = start_test_socket_loop(format!("ws://{address}/ws/events"));
        assert_eq!(next_test_frame(&mut client.frames).await, expected);
        client.shutdown.send(true).unwrap();
        client.task.await.unwrap();
        server.await.unwrap();
    }

    /// The connection is edited to a new address, token and headers while its
    /// socket is down, then deleted: the retry dials the edited connection,
    /// and the deletion ends the loop without claiming the token expired.
    #[tokio::test]
    async fn ws_loop_retries_follow_the_stored_connection_until_it_is_deleted() {
        /// Accept one socket and say ready, as a server that refuses with 401
        /// any dial not carrying `token` and `x-codeg-target: {target}`; refuse
        /// every later dial; close the socket when told to.
        // tungstenite fixes the handshake callback's error type to an HTTP response.
        #[allow(clippy::result_large_err)]
        async fn serve_once(
            listener: tokio::net::TcpListener,
            token: &'static str,
            target: &'static str,
            close: tokio::sync::oneshot::Receiver<()>,
        ) {
            let (stream, _) = listener.accept().await.unwrap();
            drop(listener);
            let offered = format!(
                "{WS_TOKEN_PROTOCOL_PREFIX}{}",
                URL_SAFE_NO_PAD.encode(token)
            );
            let accepted = tokio_tungstenite::accept_hdr_async(
                stream,
                move |request: &Request,
                      mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    let header = |name: &str| {
                        request
                            .headers()
                            .get(name)
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or_default()
                            .to_owned()
                    };
                    if !header("sec-websocket-protocol").contains(&offered)
                        || header("x-codeg-target") != target
                    {
                        return Err(tokio_tungstenite::tungstenite::http::Response::builder()
                            .status(401)
                            .body(None)
                            .unwrap());
                    }
                    response.headers_mut().insert(
                        "sec-websocket-protocol",
                        HeaderValue::from_static(WS_EVENT_PROTOCOL),
                    );
                    Ok(response)
                },
            )
            .await;
            let Ok(mut socket) = accepted else {
                return;
            };
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            let _ = close.await;
            socket.close(None).await.unwrap();
        }

        fn stored_target(url: String, token: &str, target: &'static str) -> WsTarget {
            let mut headers = HeaderMap::new();
            headers.insert("x-codeg-target", HeaderValue::from_static(target));
            WsTarget {
                url,
                token: token.into(),
                headers,
            }
        }

        let old = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let new = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let old_url = format!("ws://{}/ws/events", old.local_addr().unwrap());
        let new_url = format!("ws://{}/ws/events", new.local_addr().unwrap());
        let (close_old, close_old_rx) = tokio::sync::oneshot::channel();
        let (close_new, close_new_rx) = tokio::sync::oneshot::channel();
        let old_server = tokio::spawn(serve_once(old, "old-token", "old", close_old_rx));
        let new_server = tokio::spawn(serve_once(new, "new-token", "new", close_new_rx));

        // What the database holds: the loop was spawned on the old connection,
        // and the user has since pointed it at a new address with a new token
        // and headers. A retry carrying any old credential gets a 401.
        let stored = Arc::new(std::sync::Mutex::new(Some(stored_target(
            new_url,
            "new-token",
            "new",
        ))));
        let lookup = stored.clone();
        let mut client =
            start_test_socket_loop_with(stored_target(old_url, "old-token", "old"), move |_| {
                std::future::ready(lookup.lock().unwrap().clone())
            });
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_READY_CHANNEL
        );
        close_old.send(()).unwrap();
        // The old address now refuses, so only the edited one can say ready.
        // It does so before the windows are told of the drop.
        let switched = next_test_frame(&mut client.frames).await;
        assert_eq!(switched["channel"], WS_READY_CHANNEL);
        assert_eq!(switched["payload"]["switched"], true);

        *stored.lock().unwrap() = None;
        close_new.send(()).unwrap();
        assert_eq!(
            next_test_frame(&mut client.frames).await["channel"],
            WS_DISCONNECTED_CHANNEL
        );
        tokio::time::timeout(Duration::from_secs(30), client.task)
            .await
            .expect("a deleted connection ends the loop")
            .unwrap();
        // Nothing after that disconnect, in particular no `__unauthorized__`.
        assert!(client.frames.recv().await.is_none());
        old_server.await.unwrap();
        new_server.await.unwrap();
    }

    #[tokio::test]
    async fn a_retry_target_is_the_connection_as_stored_now() {
        let db = crate::db::test_helpers::fresh_in_memory_db().await;
        let created = remote_workspace_connection_service::create(
            &db.conn,
            "box",
            "http://old.example:3080",
            "old-token",
            &[],
        )
        .await
        .unwrap();
        let initial = WsTarget::of(&created);
        assert_eq!(initial.url, "ws://old.example:3080/ws/events");

        remote_workspace_connection_service::update(
            &db.conn,
            created.id,
            "box",
            "https://new.example",
            "new-token",
            &[],
        )
        .await
        .unwrap();
        let current = stored_ws_target(db.conn.clone(), created.id, initial.clone())
            .await
            .expect("a stored connection has a target");
        assert_eq!(current.url, "wss://new.example/ws/events");
        assert_eq!(current.token, "new-token");

        // A lookup that fails keeps dialing the last address it found.
        let closed = crate::db::test_helpers::fresh_in_memory_db().await;
        closed.conn.close_by_ref().await.unwrap();
        let kept = stored_ws_target(closed.conn.clone(), created.id, current.clone())
            .await
            .expect("a failed lookup keeps the last target");
        assert_eq!(kept.url, current.url);

        remote_workspace_connection_service::delete(&db.conn, created.id)
            .await
            .unwrap();
        assert!(stored_ws_target(db.conn.clone(), created.id, current)
            .await
            .is_none());
    }

    // ─── Dialing the remote host ───────────────────────────────────────

    /// Answers every name with these addresses, in this order: the DNS answer
    /// a test needs, where the system resolver gives this machine's own.
    #[derive(Clone)]
    struct FixedResolver(Vec<std::net::SocketAddr>);

    impl Service<hyper_util::client::legacy::connect::dns::Name> for FixedResolver {
        type Response = std::vec::IntoIter<std::net::SocketAddr>;
        type Error = std::io::Error;
        type Future = std::future::Ready<Result<Self::Response, Self::Error>>;

        fn poll_ready(
            &mut self,
            _: &mut std::task::Context<'_>,
        ) -> std::task::Poll<Result<(), Self::Error>> {
            std::task::Poll::Ready(Ok(()))
        }

        fn call(&mut self, _: hyper_util::client::legacy::connect::dns::Name) -> Self::Future {
            std::future::ready(Ok(self.0.clone().into_iter()))
        }
    }

    /// Accepts one event socket, greets it with `__ready__`, holds it open.
    fn serve_ready_socket(listener: tokio::net::TcpListener) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut socket = accept_test_socket(stream).await;
            socket
                .send(Message::Text(
                    lifecycle_frame(WS_READY_CHANNEL).to_string().into(),
                ))
                .await
                .unwrap();
            while socket.next().await.is_some() {}
        })
    }

    async fn expect_ready(socket: &mut RemoteWsSocket) {
        let frame = tokio::time::timeout(Duration::from_secs(30), socket.next())
            .await
            .expect("the server greets the socket")
            .expect("the socket stays open")
            .expect("a frame arrives");
        assert!(matches!(frame, Message::Text(text) if text.contains(WS_READY_CHANNEL)));
    }

    /// Wait for a [`serve_ready_socket`] task once its client has hung up.
    async fn finish(server: tokio::task::JoinHandle<()>) {
        tokio::time::timeout(Duration::from_secs(30), server)
            .await
            .expect("the server sees the client hang up")
            .unwrap();
    }

    /// #930: Windows resolves `localhost` to `::1` first, and WSL's mirrored
    /// networking never answers a SYN from Windows to it. The event socket has
    /// to go on to the address that does answer — as the connection's HTTP
    /// calls always did — instead of spending its whole timeout on the first.
    #[tokio::test]
    async fn an_event_socket_gets_past_an_address_that_never_answers() {
        let Ok(listener) = tokio::net::TcpListener::bind("[::1]:0").await else {
            eprintln!("skipped: no IPv6 loopback to serve the answering address on");
            return;
        };
        let port = listener.local_addr().unwrap().port();
        let server = serve_ready_socket(listener);
        // TEST-NET-1 (RFC 5737) plays `::1`'s part: it is routed nowhere, so a
        // SYN to it normally goes unanswered. A network that rejects it at
        // once lets a dial without the race through as well; this test tells
        // the two apart wherever the SYN is dropped instead.
        let silent = std::net::SocketAddr::from(([192, 0, 2, 1], port));
        // A proxy that takes over all traffic (a TUN adapter) answers every
        // SYN, TEST-NET-1's too: there is no silent address to get past then,
        // only one that accepts and is not the server.
        if let Ok(Ok(_)) = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            tokio::net::TcpStream::connect(silent),
        )
        .await
        {
            eprintln!("skipped: something on this network answers TEST-NET-1");
            return;
        }
        let answering = std::net::SocketAddr::from((std::net::Ipv6Addr::LOCALHOST, port));
        let connector = HttpConnector::new_with_resolver(FixedResolver(vec![silent, answering]));
        let request = ws_request_with_subprotocol_auth(
            &format!("ws://wsl.test:{port}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
        )
        .unwrap();

        let (mut socket, _) = tokio::time::timeout(
            WS_CONNECT_TIMEOUT,
            connect_remote_ws_via(connector, request),
        )
        .await
        .expect("the dial must not spend its whole timeout on the silent address")
        .expect("the answering address accepts the socket");
        expect_ready(&mut socket).await;
        drop(socket);
        finish(server).await;
    }

    /// The dial takes the host as the URL writes it: a name goes to the system
    /// resolver, and an IPv6 literal keeps the brackets its address needs.
    #[tokio::test]
    async fn an_event_socket_dials_a_host_name_and_an_ipv6_literal() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = serve_ready_socket(listener);
        let mut socket = connect_with_subprotocol_auth(
            &format!("ws://localhost:{port}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
            None,
        )
        .await
        .expect("`localhost` reaches a server on 127.0.0.1");
        expect_ready(&mut socket).await;
        drop(socket);
        finish(server).await;

        let Ok(listener) = tokio::net::TcpListener::bind("[::1]:0").await else {
            eprintln!("skipped the IPv6 literal: no IPv6 loopback");
            return;
        };
        let port = listener.local_addr().unwrap().port();
        let server = serve_ready_socket(listener);
        let mut socket = connect_with_subprotocol_auth(
            &format!("ws://[::1]:{port}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
            None,
        )
        .await
        .expect("a bracketed IPv6 literal is dialed as that address");
        expect_ready(&mut socket).await;
        drop(socket);
        finish(server).await;
    }

    /// The connector only labels a failed dial; the log line still names the
    /// I/O error's kind, as it did when tungstenite dialed.
    #[tokio::test]
    async fn a_refused_event_socket_names_its_io_error_kind() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let error = connect_with_subprotocol_auth(
            &format!("ws://{address}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
            None,
        )
        .await
        .expect_err("nothing listens there any more");
        assert_eq!(
            error.to_string(),
            "WebSocket I/O error (connection refused)"
        );
    }

    /// The event socket states its frame limit, so the server's own budget
    /// for it is a real one and fits what the socket accepts. Other sockets
    /// (the browser tunnel) offer nothing.
    #[test]
    fn the_event_socket_announces_a_frame_limit_the_server_honors() {
        let offered = |protocol: &str| {
            let request = ws_request_with_subprotocol_auth(
                "ws://127.0.0.1:1/ws/events",
                protocol,
                "private-token-sentinel",
                &HeaderMap::new(),
            )
            .unwrap();
            request.headers()["sec-websocket-protocol"]
                .to_str()
                .unwrap()
                .to_owned()
        };
        let events = offered(WS_EVENT_PROTOCOL);
        let budget = crate::web::ws_frame_cap::FrameBudget::for_client(Some(&events));
        let limit = budget.limit().expect("the server bounds this socket");
        assert!(limit <= WS_ANNOUNCED_FRAME_BYTES, "{limit}");
        const { assert!(WS_ANNOUNCED_FRAME_BYTES <= WS_ACCEPTED_FRAME_BYTES) };
        assert!(events.starts_with("codeg-events, codeg-token."), "{events}");
        assert!(crate::web::ws_frame_cap::takes_deflate(Some(&events)));

        assert!(!offered(crate::web::browser_tunnel::frame::TUNNEL_PROTOCOL)
            .contains(MAX_FRAME_PROTOCOL_PREFIX));
    }

    /// A server that ignores the announced limit sends its frame whole. The
    /// socket takes it and stays up for the next one, instead of dying on
    /// every redial.
    #[tokio::test]
    async fn an_event_socket_survives_a_frame_past_sixteen_mebibytes() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        const BIG: usize = 31 * 1024 * 1024;
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            // tungstenite fixes the callback's error type to an HTTP response.
            #[allow(clippy::result_large_err)]
            let mut socket = tokio_tungstenite::accept_hdr_async(
                stream,
                |_: &Request,
                 mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    response.headers_mut().insert(
                        "sec-websocket-protocol",
                        HeaderValue::from_static(WS_EVENT_PROTOCOL),
                    );
                    Ok(response)
                },
            )
            .await
            .unwrap();
            for text in ["x".repeat(BIG), "next".to_owned()] {
                socket.send(Message::Text(text.into())).await.unwrap();
            }
        });
        let mut socket = connect_with_subprotocol_auth(
            &format!("ws://127.0.0.1:{port}{WS_EVENTS_PATH}"),
            WS_EVENT_PROTOCOL,
            "private-token-sentinel",
            &HeaderMap::new(),
            None,
        )
        .await
        .unwrap();
        for expected in [BIG, "next".len()] {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => assert_eq!(text.len(), expected),
                other => panic!("expected a {expected}-byte frame, got {other:?}"),
            }
        }
        server.await.unwrap();
    }

    // ─── i18n key wire-format tripwire ─────────────────────────────────
    //
    // The frontend branches on these exact literal strings. If anyone
    // renames the Rust constants without updating the TS side
    // (`UPLOAD_I18N_KEY_*` in `src/lib/api.ts`), the test still passes
    // but runtime degrades silently — that's why we pin the literals
    // here instead of asserting `KEY == KEY`. CI will fail loudly the
    // moment somebody touches one side, forcing the lockstep edit.

    #[test]
    fn upload_i18n_keys_have_expected_values() {
        assert_eq!(UPLOAD_I18N_KEY_TOO_LARGE, "errors.upload.tooLarge");
        assert_eq!(UPLOAD_I18N_KEY_NOT_A_FILE, "errors.upload.notAFile");
    }

    #[test]
    fn app_command_error_with_i18n_roundtrips_through_serde() {
        // Reproduces the end-to-end path: error built in
        // `read_local_file_for_upload` → serialized for IPC → parsed by
        // the frontend's `extractAppCommandError` (which mirrors serde's
        // shape). If serde ever drops `i18n_key` / `i18n_params` from
        // the wire format, the frontend silently demotes to the
        // generic-failure toast — this test pins the contract.
        let err = AppCommandError::io_error("Local file exceeds the upload size limit")
            .with_detail("size=41943040 limit=20971520")
            .with_i18n(
                UPLOAD_I18N_KEY_TOO_LARGE,
                upload_i18n_params([
                    ("size", "41943040".to_string()),
                    ("limit", UPLOAD_MAX_BYTES.to_string()),
                ]),
            );

        let json = serde_json::to_value(&err).expect("serialize");
        assert_eq!(json["i18n_key"], "errors.upload.tooLarge");
        assert_eq!(json["i18n_params"]["size"], "41943040");
        assert_eq!(json["i18n_params"]["limit"], UPLOAD_MAX_BYTES.to_string());
        assert_eq!(json["code"], "io_error");

        let parsed: AppCommandError = serde_json::from_value(json).expect("deserialize");
        assert_eq!(parsed.i18n_key.as_deref(), Some("errors.upload.tooLarge"));
        let params = parsed.i18n_params.expect("params");
        assert_eq!(params.get("size").map(String::as_str), Some("41943040"));
        assert_eq!(
            params.get("limit").map(String::as_str),
            Some(UPLOAD_MAX_BYTES.to_string().as_str())
        );
    }

    #[test]
    fn app_command_error_omits_i18n_when_absent() {
        // The `#[serde(skip_serializing_if = "Option::is_none")]`
        // attribute must hold — otherwise the WS proxy and HTTP API
        // would emit noisy `null` fields on every error. Pin it.
        let err = AppCommandError::io_error("plain error");
        let json = serde_json::to_value(&err).expect("serialize");
        assert!(json.get("i18n_key").is_none());
        assert!(json.get("i18n_params").is_none());
        assert!(json.get("detail").is_none());
    }

    #[test]
    fn upload_i18n_params_helper_builds_map() {
        let params = upload_i18n_params([("a", "1".to_string()), ("b", "two".to_string())]);
        assert_eq!(params.get("a").map(String::as_str), Some("1"));
        assert_eq!(params.get("b").map(String::as_str), Some("two"));
        assert_eq!(params.len(), 2);
    }

    // ─── base64 size cap boundary ──────────────────────────────────────

    #[test]
    fn remote_upload_max_base64_len_admits_exact_limit_payload() {
        // A payload of exactly `UPLOAD_MAX_BYTES` raw bytes encodes to
        // a base64 string that MUST pass the pre-decode guard — anything
        // else means we'd reject a legitimate maximum-sized upload.
        let raw = vec![0u8; UPLOAD_MAX_BYTES as usize];
        let encoded = STANDARD.encode(&raw);
        assert!(
            encoded.len() <= REMOTE_UPLOAD_MAX_BASE64_LEN,
            "max-size base64 ({}) exceeds the constant ({})",
            encoded.len(),
            REMOTE_UPLOAD_MAX_BASE64_LEN
        );
    }

    #[test]
    fn remote_upload_max_base64_len_matches_formula() {
        // Lock the formula: any deviation from `ceil(N/3)*4 + 4` will
        // either tighten the cap (false-negative risk) or widen it
        // (defeats the pre-allocation guard). Both warrant a deliberate
        // commit message rather than silent drift.
        let expected = (UPLOAD_MAX_BYTES as usize).div_ceil(3) * 4 + 4;
        assert_eq!(REMOTE_UPLOAD_MAX_BASE64_LEN, expected);
    }

    // ─── filename sanitization ─────────────────────────────────────────

    #[test]
    fn sanitize_upload_file_name_preserves_plain_names() {
        assert_eq!(sanitize_upload_file_name("notes.md"), "notes.md");
        assert_eq!(
            sanitize_upload_file_name("with spaces 中文.pdf"),
            "with spaces 中文.pdf"
        );
    }

    #[test]
    fn sanitize_upload_file_name_strips_header_injection_chars() {
        // `reqwest::multipart::Part::file_name` does not escape these.
        // A CRLF followed by a header name would inject an extra header
        // line into the Content-Disposition. Control chars (CR, LF,
        // tab, NUL, …) are filtered out entirely, while quote, slash
        // and backslash are mapped to `_` so the visible name still
        // makes sense to the user.
        let evil = "leak.txt\r\nX-Auth: bad";
        assert_eq!(sanitize_upload_file_name(evil), "leak.txtX-Auth: bad");

        let punctuation = "foo\"bar\\baz/qux.txt";
        assert_eq!(
            sanitize_upload_file_name(punctuation),
            "foo_bar_baz_qux.txt"
        );

        // NUL is a control char and gets filtered out — *not* replaced
        // with `_`. Either result kills the header-injection vector;
        // pinning the observed behavior so any future change to
        // `is_control()` semantics or the filter ordering is loud.
        let with_nul = "foo\0bar.txt";
        assert_eq!(sanitize_upload_file_name(with_nul), "foobar.txt");
    }

    #[test]
    fn sanitize_upload_file_name_falls_back_when_empty() {
        assert_eq!(sanitize_upload_file_name(""), "file");
        assert_eq!(sanitize_upload_file_name("   "), "file");
        // Entirely control chars: filtered to empty, then fallback.
        assert_eq!(sanitize_upload_file_name("\r\n\t\0"), "file");
    }

    #[test]
    fn sanitize_upload_file_name_caps_length_at_255_chars() {
        let name = "a".repeat(300);
        let result = sanitize_upload_file_name(&name);
        assert_eq!(result.chars().count(), 255);
    }

    // ─── Proxy HTTP pool ───────────────────────────────────────────────

    /// A bare HTTP/1.1 server that answers every request on a connection
    /// after `delay`, keeping the connection open. Counts the connections
    /// its clients still hold, and every connection it ever accepted.
    async fn counting_server(
        delay: Duration,
    ) -> (
        std::net::SocketAddr,
        Arc<std::sync::atomic::AtomicUsize>,
        Arc<std::sync::atomic::AtomicUsize>,
    ) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let open = Arc::new(AtomicUsize::new(0));
        let accepted = Arc::new(AtomicUsize::new(0));
        let counter = open.clone();
        let total = accepted.clone();
        tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                counter.fetch_add(1, Ordering::SeqCst);
                total.fetch_add(1, Ordering::SeqCst);
                let counter = counter.clone();
                tokio::spawn(async move {
                    let mut pending = Vec::new();
                    let mut buf = [0u8; 4096];
                    'conn: loop {
                        // One request: head, then a Content-Length body.
                        let head_end = loop {
                            if let Some(end) = pending.windows(4).position(|w| w == b"\r\n\r\n") {
                                break end + 4;
                            }
                            match stream.read(&mut buf).await {
                                Ok(0) | Err(_) => break 'conn,
                                Ok(n) => pending.extend_from_slice(&buf[..n]),
                            }
                        };
                        let head = String::from_utf8_lossy(&pending[..head_end]).to_lowercase();
                        let body_len = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse::<usize>().ok())
                            .unwrap_or(0);
                        while pending.len() < head_end + body_len {
                            match stream.read(&mut buf).await {
                                Ok(0) | Err(_) => break 'conn,
                                Ok(n) => pending.extend_from_slice(&buf[..n]),
                            }
                        }
                        pending.drain(..head_end + body_len);
                        tokio::time::sleep(delay).await;
                        let response = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\
                                        content-length: 2\r\n\r\n{}";
                        if stream.write_all(response.as_bytes()).await.is_err() {
                            break;
                        }
                    }
                    counter.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        (addr, open, accepted)
    }

    #[tokio::test]
    async fn a_request_burst_leaves_no_more_than_the_idle_cap_open() {
        use std::sync::atomic::Ordering;

        let (addr, open, accepted) = counting_server(Duration::from_millis(150)).await;
        // The proxy's own settings, minus the system proxy (see above).
        let client = proxy_http_client_builder().no_proxy().build().unwrap();
        let burst = 40;
        let calls = (0..burst).map(|_| {
            let client = client.clone();
            async move {
                client
                    .post(format!("http://{addr}/api/list_all_conversations"))
                    .json(&serde_json::json!({}))
                    .send()
                    .await
                    .unwrap()
                    .bytes()
                    .await
                    .unwrap()
            }
        });
        futures_util::future::join_all(calls).await;
        // HTTP/1.1: one connection per request in flight.
        assert!(accepted.load(Ordering::SeqCst) > HTTP_POOL_MAX_IDLE_PER_HOST);

        // Once the burst is over, every connection past the idle cap is
        // closed by the client right away, not after the pool's idle timeout.
        let deadline = Instant::now() + Duration::from_secs(5);
        while open.load(Ordering::SeqCst) > HTTP_POOL_MAX_IDLE_PER_HOST {
            assert!(
                Instant::now() < deadline,
                "{} connections still open after the burst",
                open.load(Ordering::SeqCst)
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(HTTP_POOL_IDLE_TIMEOUT < crate::web::serve::ConnectionTimeouts::DEFAULT.idle);
    }

    #[tokio::test(start_paused = true)]
    async fn a_handshake_that_never_answers_times_out_as_retryable() {
        // The kernel completes the TCP connect into the listen backlog, but
        // nothing ever answers the upgrade — a host that went quiet mid-way.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}/ws/events", listener.local_addr().unwrap());
        let err = connect_with_subprotocol_auth(
            &url,
            WS_EVENT_PROTOCOL,
            "token",
            &HeaderMap::new(),
            None,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, WsConnectError::Retryable(_)), "got {err}");
    }

    // ─── MIME guess ────────────────────────────────────────────────────

    #[test]
    fn guess_mime_from_path_handles_common_extensions() {
        let cases = [
            ("/tmp/foo.json", Some("application/json")),
            ("/tmp/foo.PDF", Some("application/pdf")), // case-insensitive
            ("/tmp/foo.unknown", None),
            ("/tmp/no-extension", None),
        ];
        for (path, expected) in cases {
            assert_eq!(
                guess_mime_from_path(std::path::Path::new(path)),
                expected.map(str::to_string),
                "case: {path}"
            );
        }
    }
}
