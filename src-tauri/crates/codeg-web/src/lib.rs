//! codeg's HTTP service layer: Axum router, HTTP handlers, WebSocket hub,
//! browser port bridge, image previews, compression, and the standalone
//! `codeg-server` executable.
//!
//! Separated from `codeg-lib` so changes to HTTP handlers, routing, WebSocket
//! framing, or `codeg-server` recompile this crate alone without touching
//! `codeg-lib`.

#![cfg_attr(all(test, debug_assertions), allow(linker_messages))]

pub mod browser_bridge;
pub mod client_keepalive;
pub mod compression;
pub mod handlers;
pub mod image_previews;
pub mod live_images;
pub mod router;
pub mod serve;
pub mod ws;
pub mod ws_attach;
pub mod ws_frame_cap;

// Re-export the shared web primitives that stay in `codeg-lib::web` (because
// core subsystems like `acp`, `browser`, `cli_run`, `commands`, and `srn`
// depend on them) so handlers and callers see one unified web namespace.
pub use codeg_lib::web::{
    addresses_for_bind, advertise_host, auth, browser_tunnel, do_get_web_server_status,
    do_probe_web_service_port, do_start_web_server_with_state, do_stop_web_server, event_bridge,
    find_static_dir_fallback, find_static_dir_standalone, generate_random_token,
    get_local_addresses, load_web_service_config, port_probe, proxy_auth,
    resolve_persisted_server_token, shutdown, socket_inherit, update_web_service_config_core,
    ws_liveness, PortState, WebServerInfo, WebServerState, WebServiceConfig, WebServicePortProbe,
    DEFAULT_WEB_SERVICE_HOST, DEFAULT_WEB_SERVICE_PORT, WEB_SERVICE_HOST_CANDIDATES,
};

use std::path::PathBuf;
use std::sync::Arc;

use codeg_lib::app_state::AppState;
use codeg_lib::web::shutdown::ShutdownSignal;

/// What the startup log says when no bridge is configured. Both switches can
/// be the reason: either turns it off, and an unreadable value in either does
/// too rather than fall back to a default the operator did not write.
pub const BRIDGE_OFF: &str = "off (CODEG_BRIDGE_PORTS / CODEG_BRIDGE_HOST_PATTERN)";

/// How the bridge puts a dev server in front of the browser, for the log.
pub fn describe_bridge(config: &browser_bridge::BridgeConfig) -> String {
    match &config.host_pattern {
        Some(pattern) => format!(
            "hostnames {} on this port (CODEG_BRIDGE_HOST_PATTERN)",
            pattern.to_text()
        ),
        None => format!(
            "ports {} (CODEG_BRIDGE_PORTS)",
            describe_ports(&config.ports)
        ),
    }
}

/// `3081-3090` for a contiguous pool, the list otherwise, `any free port` for `0`.
pub fn describe_ports(ports: &[u16]) -> String {
    if ports == [0] {
        return "any free port".to_string();
    }
    let contiguous = ports.windows(2).all(|w| w[1] == w[0] + 1);
    match (ports.first(), ports.last()) {
        (Some(first), Some(last)) if contiguous && ports.len() > 2 => format!("{first}-{last}"),
        _ => ports
            .iter()
            .map(|p| p.to_string())
            .collect::<Vec<_>>()
            .join(", "),
    }
}

/// Configure the dev-server port bridge for a started web service.
pub fn configure_browser_bridge(bind_host: &str, port: u16) {
    let config = browser_bridge::BridgeConfig::from_env(bind_host, port);
    match &config {
        Some(config) => tracing::info!(
            "[WEB] Port bridge for dev servers: {}",
            describe_bridge(config)
        ),
        None => tracing::info!("[WEB] Port bridge for dev servers: {}", BRIDGE_OFF),
    }
    browser_bridge::configure(config);
}

#[allow(clippy::too_many_arguments)]
fn spawn_web_server(
    listener: tokio::net::TcpListener,
    app_state: Arc<AppState>,
    token: String,
    static_dir: PathBuf,
    shutdown_signal: Arc<ShutdownSignal>,
    advertised_host: String,
    actual_port: u16,
    shutdown_rx: tokio::sync::oneshot::Receiver<()>,
) -> tokio::task::JoinHandle<()> {
    let router = router::build_router(app_state, token, static_dir, shutdown_signal);
    configure_browser_bridge(&advertised_host, actual_port);
    tokio::spawn(async move {
        serve::serve(listener, router, async move {
            let _ = shutdown_rx.await;
        })
        .await;
    })
}

fn clear_browser_bridge() {
    browser_bridge::configure(None);
}

/// Register the Axum router + serve loop + browser bridge callbacks with
/// `codeg-lib::web` so the desktop app's embedded web server commands can
/// start and stop the web service without `codeg-lib` depending on `codeg-web`.
pub fn install_web_server_runtime() {
    codeg_lib::web::register_web_server_runtime(codeg_lib::web::WebServerRuntime {
        spawn_server: spawn_web_server,
        clear_bridge: clear_browser_bridge,
        clear_resumable_uploads: handlers::resumable_upload::clear_live,
    });
}
