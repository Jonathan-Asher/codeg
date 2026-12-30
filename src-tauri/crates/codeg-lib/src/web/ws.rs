use std::collections::HashMap;
use std::sync::Arc;

use axum::extract::ws::{Message, WebSocket};
use axum::{
    extract::{Extension, WebSocketUpgrade},
    http::HeaderMap,
    response::IntoResponse,
};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use super::event_bridge::{EventCursor, WebEventSubscription};
use super::live_images;
use super::shutdown::ShutdownSignal;
use super::ws_attach::{self, ClientMsg, DetachReason, ServerMsg, OUTBOUND_CAPACITY};
use super::ws_frame_cap::{self, Frame, FrameBudget, SNAPSHOT_HEAD_ABOVE};
use super::ws_liveness::{self, send_bounded, PeerLiveness, SendFailed, Tick};
use crate::app_state::AppState;
use crate::logging::throttle::{LagLogThrottle, LeadingEdgeThrottle, LAG_LOG_WINDOW};
use crate::presence::{ClientKind, PresenceReport, SocketPresence};

/// One entry per live attach subscription. The `epoch` is the per-WS-session
/// monotonic counter assigned at spawn time; it threads through the cleanup
/// channel so a stale exit signal from a now-replaced handle cannot
/// accidentally remove the fresh handle. See the `cleanup_tx` comment in
/// `handle_ws_connection` for full rationale.
struct ActiveSubscription {
    handle: JoinHandle<()>,
    epoch: u64,
}

/// Apply a forwarder self-cleanup signal: remove the handle for `sub_id`
/// only if the stored epoch matches `signal_epoch`. Extracted from the
/// select! branch so the epoch-matching invariant has a unit test.
fn apply_cleanup_signal(
    subscriptions: &mut HashMap<String, ActiveSubscription>,
    sub_id: &str,
    signal_epoch: u64,
) {
    if let Some(sub) = subscriptions.get(sub_id) {
        if sub.epoch == signal_epoch {
            subscriptions.remove(sub_id);
        }
    }
}

// MUST match `WS_READY_CHANNEL` in `src/lib/transport/constants.ts`.
// Drift between the two values silently breaks the handshake (the client
// keeps waiting and falls back to the timeout warning path after 5 s).
//
// Phase 1: kept active in parallel with the new attach protocol so existing
// clients (web / remote desktop) continue to work while transports migrate.
// Phase 4 will retire this channel.
const WS_READY_CHANNEL: &str = "__ready__";

/// Offered by a client that comes back: `codeg-resume.<instance>.<seq>`, the
/// server run and the last global event it got, as the `__ready__` frame and
/// the events after it named them. Its own `__ready__` then says whether what
/// it missed follows (`resumed`) or is not known any more, in which case the
/// client reloads.
pub(crate) const RESUME_PROTOCOL_PREFIX: &str = "codeg-resume.";

/// The cursor among these offered subprotocols.
fn resume_cursor(protocols: Option<&str>) -> Option<EventCursor> {
    let offer = protocols?
        .split(',')
        .find_map(|p| p.trim().strip_prefix(RESUME_PROTOCOL_PREFIX))?;
    let (instance, seq) = offer.rsplit_once('.')?;
    Some(EventCursor {
        instance: instance.to_string(),
        seq: seq.parse().ok()?,
    })
}

pub async fn ws_handler(
    ws: WebSocketUpgrade,
    headers: HeaderMap,
    Extension(state): Extension<Arc<AppState>>,
    Extension(shutdown_signal): Extension<Arc<ShutdownSignal>>,
) -> impl IntoResponse {
    // The client kind and its frame limit ride as extra offered subprotocols
    // (`codeg-client.ios`, `codeg-max-frame.<bytes>`); the server still selects
    // only `codeg-events`.
    let offered = headers
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok());
    let kind = ClientKind::from_ws_protocols(offered);
    let budget = FrameBudget::for_client(offered);
    let deflate = ws_frame_cap::takes_deflate(offered);
    let resume = resume_cursor(offered);
    ws.protocols([super::auth::WS_EVENT_PROTOCOL])
        .on_upgrade(move |socket| {
            handle_ws_connection(
                socket,
                state,
                shutdown_signal,
                kind,
                budget,
                deflate,
                resume,
            )
        })
}

/// Send one frame, compressed for a client that takes it (`deflate`).
async fn send_frame(socket: &mut WebSocket, text: String, deflate: bool) -> Result<(), SendFailed> {
    let packed = if deflate {
        ws_frame_cap::deflate(&text)
    } else {
        None
    };
    let message = match packed {
        Some(packed) => Message::Binary(packed.into()),
        None => Message::Text(text.into()),
    };
    send_bounded(socket.send(message)).await
}

/// Log a frame that had to be shrunk to fit this client's budget. Sizes and
/// counts only — never content. Throttled per connection: a large out-of-turn
/// turn is re-sent on every watcher tick, and each re-send shrinks the same way.
fn log_cut_frame(
    frame: &Frame,
    kind: &str,
    budget: FrameBudget,
    throttle: &mut LeadingEdgeThrottle,
) {
    let Some(shrunk) = frame.shrunk else {
        return;
    };
    if let Some(summary) = throttle.record(1) {
        tracing::warn!(
            "[WS] {kind} frame of {} bytes shrunk for this client's {}-byte budget; moved {} \
             image(s) out by reference, left out {} finished tool payload(s) and {} older \
             call(s), cut {} string field(s){}; sent {} bytes ({} oversized frame(s) since the \
             last report)",
            shrunk.original_bytes,
            budget.limit().unwrap_or_default(),
            shrunk.images,
            shrunk.tool_payloads,
            shrunk.calls,
            shrunk.fields,
            if shrunk.dropped {
                "; still too large, sent a frame_dropped notice instead"
            } else {
                ""
            },
            shrunk.sent_bytes,
            summary.occurrences,
        );
    }
}

async fn handle_ws_connection(
    mut socket: WebSocket,
    state: Arc<AppState>,
    shutdown_signal: Arc<ShutdownSignal>,
    kind: ClientKind,
    budget: FrameBudget,
    deflate: bool,
    resume: Option<EventCursor>,
) {
    // Late handshake guard: if shutdown already fired before this task
    // even started, exit before subscribing to anything else.
    if shutdown_signal.is_triggered() {
        let _ = socket.send(Message::Close(None)).await;
        return;
    }
    // This socket's presence: it counts as someone looking only once it
    // reports visible and focused (see `crate::presence`), never for merely
    // being open.
    let presence = SocketPresence::register(kind);

    // Legacy global firehose subscriber. Removed in Phase 4 once all
    // transports use the attach protocol.
    let WebEventSubscription {
        receiver: mut global_rx,
        cursor,
        missed,
    } = state.event_broadcaster.subscribe_from(resume.as_ref());

    // Outbound channel funnels every server-→-client frame through one
    // sender so the WS write side has a single owner. Per-attach forwarder
    // tasks push `Event`/`Detached` frames here; the main loop pushes
    // `Snapshot`/`Replay`/`Pong` directly.
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<ServerMsg>(OUTBOUND_CAPACITY);

    // Cleanup channel: forwarders signal `(subscription_id, epoch)` here
    // when they self-exit (lagged / channel closed) so the main loop drops
    // the now-completed `JoinHandle` from `subscriptions`. Without this,
    // dead handles would sit in the map until socket close. Sized at
    // OUTBOUND_CAPACITY which comfortably covers a burst of simultaneous
    // forwarder exits; on overflow the forwarder's `try_send` no-ops and
    // the socket-close drain still reaps everything.
    //
    // The epoch is what makes the cleanup race-free. `JoinHandle::is_finished()`
    // looked tempting but is racy on multi-threaded Tokio — the cleanup
    // signal can land before the runtime has marked the JoinHandle's slot
    // finished. Instead, each Attach allocates a fresh u64 epoch (monotonic
    // per WS session) and stores it alongside the handle. The cleanup
    // branch only removes when the stored epoch matches the signal's
    // epoch — re-attaching with the same subscription_id stamps a new
    // epoch so any stale signal from the previous handle becomes a no-op.
    let (cleanup_tx, mut cleanup_rx) = mpsc::channel::<(String, u64)>(OUTBOUND_CAPACITY);

    // Track active attach subscriptions on this socket so a `detach`
    // message can abort the matching forwarder task and so we can clean
    // them all up on socket close. Each entry stores the forwarder's
    // epoch (see cleanup channel above) alongside the JoinHandle.
    let mut subscriptions: HashMap<String, ActiveSubscription> = HashMap::new();
    let mut next_epoch: u64 = 0;

    // Server→client ready handshake (legacy `__ready__` frame). Phase 1
    // keeps this so unmigrated transports still gate `acp_connect` on the
    // server-side receiver being subscribed. New attach-protocol clients
    // ignore this frame (channel name doesn't match any attach payload).
    let ready_payload = serde_json::json!({
        "channel": WS_READY_CHANNEL,
        "payload": {
            "instance": cursor.instance,
            "seq": cursor.seq,
            "resumed": missed.is_some(),
        },
    });
    match serde_json::to_string(&ready_payload) {
        Ok(text) => {
            if send_bounded(socket.send(Message::Text(text.into())))
                .await
                .is_err()
            {
                tracing::warn!("[WS][WARN] failed to send __ready__ frame");
                return;
            }
        }
        Err(e) => {
            tracing::warn!("[WS][WARN] failed to serialize __ready__ frame: {e}");
            return;
        }
    }

    // Throttles the per-connection global-firehose lag WARN so a slow client
    // reading behind a steady side-channel stream can't trickle near-duplicate
    // lines. Task-local: one instance per WS connection.
    let mut lag_throttle = LagLogThrottle::new(LAG_LOG_WINDOW);
    // Same idea for frames cut to fit the frame cap.
    let mut cut_throttle = LeadingEdgeThrottle::new(LAG_LOG_WINDOW);

    // What a client that came back has missed, before anything new.
    for event in missed.into_iter().flatten() {
        let Ok(frame) = ws_frame_cap::to_frame_text(&event, budget, live_images::store()) else {
            continue;
        };
        if send_frame(&mut socket, frame.text, deflate).await.is_err() {
            return;
        }
    }

    // Server-side heartbeat (see `ws_liveness`): a client that vanished
    // without closing is let go after two silent ping intervals instead of
    // pinning this task, its subscriptions and its descriptor forever.
    let mut liveness = PeerLiveness::new(tokio::time::Instant::now());
    let mut ping_ticker = ws_liveness::ping_ticker();

    loop {
        tokio::select! {
            // Server-initiated shutdown: notify any active attach
            // subscriptions before closing so the client can decide
            // whether to retry on the next reconnect.
            _ = shutdown_signal.wait() => {
                for sub_id in subscriptions.keys() {
                    let frame = ServerMsg::Detached {
                        subscription_id: sub_id.clone(),
                        reason: DetachReason::ServerShutdown,
                    };
                    if let Ok(text) = serde_json::to_string(&frame) {
                        if send_bounded(socket.send(Message::Text(text.into()))).await.is_err() {
                            break;
                        }
                    }
                }
                let _ = send_bounded(socket.send(Message::Close(None))).await;
                break;
            }

            _ = ping_ticker.tick() => {
                let now = tokio::time::Instant::now();
                match liveness.on_tick(now) {
                    Tick::Dead => {
                        tracing::info!(
                            "[WS] closing a {kind:?} socket that has been silent for {}s \
                             (peer gone without closing)",
                            liveness.silent_for(now).as_secs()
                        );
                        break;
                    }
                    Tick::Ping => {
                        if send_bounded(socket.send(Message::Ping(Default::default())))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }

            // Forwarder self-cleanup: a per-attach task that exited (Lagged
            // or broadcast Closed) reports `(sub_id, epoch)` so we can
            // drop the dead JoinHandle. The epoch match guarantees we
            // only remove the handle the signal was actually for —
            // a re-attach between the dead forwarder's exit and this
            // recv would have stamped a new epoch, making the stale
            // signal a no-op.
            cleanup = cleanup_rx.recv() => {
                if let Some((sub_id, signal_epoch)) = cleanup {
                    apply_cleanup_signal(&mut subscriptions, &sub_id, signal_epoch);
                }
            }

            // Outbound queue (per-attach forwarders + main-loop direct sends).
            outgoing = outbound_rx.recv() => {
                match outgoing {
                    Some(mut msg) => {
                        let head = msg.take_head();
                        // Budgeted: snapshots, replays and live events can carry
                        // whole transcript turns, and a client with a message
                        // limit loses its stream on the first frame past it.
                        // A client without one gets every frame as serialized.
                        match ws_frame_cap::to_attach_text(&msg, budget, live_images::store()) {
                            Ok(frame) => {
                                log_cut_frame(&frame, "attach", budget, &mut cut_throttle);
                                // What waits for the user must not wait behind
                                // a snapshot a slow line takes a while for.
                                if let Some(Ok(head)) = head
                                    .filter(|_| frame.text.len() > SNAPSHOT_HEAD_ABOVE)
                                    .map(|head| {
                                        ws_frame_cap::to_frame_text(
                                            &head,
                                            budget,
                                            live_images::store(),
                                        )
                                    })
                                {
                                    if send_frame(&mut socket, head.text, deflate).await.is_err() {
                                        break;
                                    }
                                }
                                if send_frame(&mut socket, frame.text, deflate).await.is_err() {
                                    break;
                                }
                            }
                            Err(e) => {
                                tracing::warn!("[WS][WARN] failed to serialize ServerMsg: {e}");
                            }
                        }
                    }
                    // Channel closed only when all senders dropped — i.e. this
                    // task itself dropped `outbound_tx` AND every spawned
                    // forwarder exited. Won't happen while the loop runs.
                    None => break,
                }
            }

            // Legacy global firehose. Forwarded as-is (uses the old
            // `WebEvent { channel, payload }` shape, not the attach
            // protocol's `ServerMsg`).
            result = global_rx.recv() => {
                match result {
                    Ok(event) => {
                        if let Ok(frame) =
                            ws_frame_cap::to_frame_text(&event, budget, live_images::store())
                        {
                            log_cut_frame(&frame, "broadcast", budget, &mut cut_throttle);
                            if send_frame(&mut socket, frame.text, deflate).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                        if let Some(s) = lag_throttle.record(n) {
                            tracing::warn!(
                                "[WS][WARN] global receiver lagged: skipped {} events across \
                                 {} occurrence(s) in the last {}s",
                                s.dropped,
                                s.occurrences,
                                LAG_LOG_WINDOW.as_secs()
                            );
                        }
                        // The skipped events are gone (a status change among
                        // them would leave this client showing the session as
                        // it was): tell it to resync, as after a reconnect.
                        let resync = serde_json::json!({
                            "channel": crate::web::event_bridge::RESYNC_EVENT,
                            "payload": { "reason": "lagged", "skipped": n },
                        });
                        if send_bounded(socket.send(Message::Text(resync.to_string().into())))
                            .await
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        break;
                    }
                }
            }

            // Client-→-server messages. Text frames are parsed as
            // `ClientMsg`; everything else is ignored (binary, ping/pong
            // are handled by axum, close is handled by the None match arm).
            // Every frame, pongs and pings included, is proof of life.
            msg = socket.recv() => {
                if let Some(Ok(_)) = &msg {
                    liveness.on_inbound(tokio::time::Instant::now());
                }
                match msg {
                    Some(Ok(Message::Text(text))) => {
                        match serde_json::from_str::<ClientMsg>(&text) {
                            Ok(cmsg) => {
                                handle_client_msg(
                                    cmsg,
                                    &presence,
                                    &state,
                                    &outbound_tx,
                                    &cleanup_tx,
                                    &mut subscriptions,
                                    &mut next_epoch,
                                ).await;
                            }
                            Err(e) => {
                                tracing::warn!("[WS][WARN] malformed client message: {e}");
                            }
                        }
                    }
                    Some(Ok(_)) => {
                        // Binary / ping / pong: ignore.
                    }
                    _ => break,
                }
            }
        }
    }

    // Cleanup: abort all active forwarder tasks. Their broadcast receivers
    // will be dropped, freeing the per-connection broadcaster slot.
    for (_, sub) in subscriptions.drain() {
        sub.handle.abort();
    }
}

async fn handle_client_msg(
    msg: ClientMsg,
    presence: &SocketPresence,
    state: &Arc<AppState>,
    outbound_tx: &mpsc::Sender<ServerMsg>,
    cleanup_tx: &mpsc::Sender<(String, u64)>,
    subscriptions: &mut HashMap<String, ActiveSubscription>,
    next_epoch: &mut u64,
) {
    match msg {
        ClientMsg::Attach {
            subscription_id,
            connection_id,
            since_seq,
            head_first,
            catch_up,
        } => {
            // Re-attach with the same subscription_id replaces the prior
            // forwarder. Abort the old one first so its receiver drops
            // and we don't leak a broadcaster slot.
            if let Some(old) = subscriptions.remove(&subscription_id) {
                old.handle.abort();
            }

            match ws_attach::handle_attach(
                &state.connection_manager,
                state.acp_event_bus.metrics(),
                subscription_id.clone(),
                connection_id,
                since_seq,
                head_first,
                catch_up,
            )
            .await
            {
                Ok(outcome) => {
                    // Send the initial frame (snapshot or replay) BEFORE
                    // spawning the forwarder so the client sees state
                    // before the first live event.
                    if outbound_tx.send(outcome.initial_msg).await.is_err() {
                        return;
                    }
                    // Allocate a fresh epoch for this spawn. wrapping_add is
                    // defensive — u64 overflow per WS session is impossible
                    // in practice (would require ~10^19 attaches on one
                    // socket) but the wrap behavior is well-defined and
                    // matches our epoch-equality semantics.
                    *next_epoch = next_epoch.wrapping_add(1);
                    let epoch = *next_epoch;
                    let handle = ws_attach::spawn_forwarder(
                        subscription_id.clone(),
                        epoch,
                        state.acp_event_bus.metrics().clone(),
                        outcome.receiver,
                        outbound_tx.clone(),
                        cleanup_tx.clone(),
                    );
                    subscriptions.insert(subscription_id, ActiveSubscription { handle, epoch });
                }
                Err(reason) => {
                    let _ = outbound_tx
                        .send(ServerMsg::Detached {
                            subscription_id,
                            reason,
                        })
                        .await;
                }
            }
        }
        ClientMsg::Detach { subscription_id } => {
            if let Some(sub) = subscriptions.remove(&subscription_id) {
                sub.handle.abort();
            }
        }
        ClientMsg::Ping => {
            let _ = outbound_tx.send(ServerMsg::Pong).await;
        }
        ClientMsg::Presence {
            visible,
            focused,
            idle_secs,
            conversation_ids,
            talking,
        } => {
            if visible && focused && idle_secs < 120 {
                for &conv_id in &conversation_ids {
                    state
                        .connection_manager
                        .note_client_interaction_by_conversation(conv_id)
                        .await;
                }
            }
            presence.report(PresenceReport {
                visible,
                focused,
                idle_secs,
                conversation_ids,
                talking,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build an ActiveSubscription wrapping a no-op spawned task. The
    /// JoinHandle is real so abort() in cleanup paths is realistic.
    async fn dummy_sub(epoch: u64) -> ActiveSubscription {
        let handle = tokio::spawn(async {
            // Park forever; aborted by cleanup paths or dropped at test end.
            std::future::pending::<()>().await;
        });
        ActiveSubscription { handle, epoch }
    }

    #[tokio::test]
    async fn cleanup_signal_with_matching_epoch_removes_entry() {
        let mut subs = HashMap::new();
        subs.insert("sub-A".to_string(), dummy_sub(1).await);

        apply_cleanup_signal(&mut subs, "sub-A", 1);

        assert!(!subs.contains_key("sub-A"));
    }

    #[tokio::test]
    async fn cleanup_signal_with_stale_epoch_keeps_fresh_handle() {
        // Simulate the race: old forwarder exited with epoch=1; client
        // re-attached and a new forwarder was spawned with epoch=2 in the
        // same map slot. The old cleanup signal must NOT remove the fresh
        // handle, otherwise the new forwarder is orphaned.
        let mut subs = HashMap::new();
        let fresh = dummy_sub(2).await;
        subs.insert("sub-A".to_string(), fresh);

        apply_cleanup_signal(&mut subs, "sub-A", 1);

        assert!(
            subs.contains_key("sub-A"),
            "stale cleanup must not evict the freshly re-attached handle"
        );
        assert_eq!(subs.get("sub-A").unwrap().epoch, 2);
    }

    #[tokio::test]
    async fn cleanup_signal_for_unknown_sub_id_is_noop() {
        let mut subs = HashMap::new();
        subs.insert("other".to_string(), dummy_sub(1).await);

        apply_cleanup_signal(&mut subs, "missing", 1);

        assert!(subs.contains_key("other"));
    }
}
