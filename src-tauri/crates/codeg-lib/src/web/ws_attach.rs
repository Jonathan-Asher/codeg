//! WS attach protocol — Phase 1 of the Subscribe-with-Snapshot redesign.
//!
//! Replaces the legacy "subscribe to a global firehose + fetch HTTP snapshot
//! separately" flow. A client expressing interest in a specific connection
//! sends an `attach` message; the server atomically (under the SessionState
//! read lock) decides between a `snapshot` or `replay` response and
//! registers a per-connection broadcast receiver. After the response, live
//! events from that connection are delivered as `event` frames over the
//! same WebSocket.
//!
//! The legacy global `acp://event` channel remains active during Phase 1-3
//! for backward compatibility; Phase 4 retires it.

use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::acp::event_stream::estimate_envelope_size;
use crate::acp::internal_bus::EventBusMetrics;
use crate::acp::manager::ConnectionManager;
use crate::acp::session_state::LiveSessionSnapshot;
use crate::acp::types::{AcpEvent, EventEnvelope};

/// Maximum number of events delivered in a single `replay` response. Larger
/// gaps fall through to a `snapshot` even when the ring buffer can satisfy
/// them — past this many events, snapshot serialization is comparable in
/// size and avoids forcing the client to apply the events one-by-one.
pub const REPLAY_BATCH_THRESHOLD: usize = 32;

/// The same for a client that catches up (`catch_up`): it takes a replay of any
/// length, so its size decides. A turn's snapshot is most of a megabyte after
/// minutes of work, and a client on a slow line that loses its connection now
/// and then used to download it again every time.
pub const CATCH_UP_MAX_BYTES: usize = 256 * 1024;

/// Capacity of the per-WS-connection outbound mpsc channel. Backpressure
/// from a slow WS write naturally throttles per-subscription forwarders;
/// 64 in-flight messages is enough for short bursts without making
/// memory blow up if the client stops reading.
pub const OUTBOUND_CAPACITY: usize = 64;

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ClientMsg {
    /// Subscribe this WebSocket to a specific connection's event stream.
    /// `since_seq` allows incremental catch-up after a brief disconnect;
    /// `None` requests a full snapshot.
    Attach {
        subscription_id: String,
        connection_id: String,
        #[serde(default)]
        since_seq: Option<u64>,
        /// The client knows `snapshot_head`: send one before a snapshot that
        /// takes a slow line a while. A server that predates it ignores the
        /// field and sends its one snapshot, as it always did.
        #[serde(default)]
        head_first: bool,
        /// The client takes a `replay` for whatever it missed since
        /// `since_seq`: one with no events when that is nothing, and a long one
        /// with neighbouring text deltas joined. Without it, nothing missed and
        /// more than [`REPLAY_BATCH_THRESHOLD`] events both bring a snapshot.
        #[serde(default)]
        catch_up: bool,
    },
    /// Cancel a prior `attach` by `subscription_id`.
    Detach { subscription_id: String },
    /// Liveness check. Server replies with `pong`.
    Ping,
    /// The client's presence: whether the user is looking at it, and at
    /// which session (see `crate::presence`). Sent on connect, on every
    /// change, and at least every 30 s; no reply. A socket that never sends
    /// one never counts as someone looking.
    Presence {
        #[serde(default)]
        visible: bool,
        #[serde(default)]
        focused: bool,
        #[serde(default)]
        idle_secs: u64,
        #[serde(default)]
        conversation_ids: Vec<i32>,
        /// The client holds a Talk-mode voice conversation with those
        /// sessions (see `crate::presence`).
        #[serde(default)]
        talking: bool,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMsg {
    /// Initial state for `attach` (cold start, large gap, or cursor invalid).
    /// `event_seq` is the high-water mark; subsequent `event` frames carry
    /// `seq > event_seq`. The snapshot is `Box`'d so the enum variant size
    /// doesn't dominate every other (small) variant.
    Snapshot {
        subscription_id: String,
        connection_id: String,
        snapshot: Box<LiveSessionSnapshot>,
        event_seq: u64,
        /// What goes before it as a `SnapshotHead`, if the client asked for
        /// one (`head_first`) and the snapshot turns out large enough.
        #[serde(skip)]
        head: Option<Box<LiveSessionSnapshot>>,
    },
    /// What waits for the user, ahead of the `Snapshot` it belongs to, which
    /// follows on the same socket and is as of the same `event_seq`: a
    /// snapshot with the parts that can be long left empty
    /// (`SessionState::to_snapshot_head`). A client leaves what it has of those
    /// alone, and does not take `event_seq` as reached.
    SnapshotHead {
        subscription_id: String,
        connection_id: String,
        snapshot: Box<LiveSessionSnapshot>,
        event_seq: u64,
    },
    /// Batched catch-up for a small gap. `high_water_seq` is the largest
    /// seq in `events`; subsequent `event` frames carry `seq > high_water_seq`.
    Replay {
        subscription_id: String,
        connection_id: String,
        events: Vec<Arc<EventEnvelope>>,
        high_water_seq: u64,
    },
    /// Live event delivered after the initial Snapshot/Replay frame.
    Event {
        subscription_id: String,
        envelope: Arc<EventEnvelope>,
    },
    /// Subscription was terminated by the server. `reason` is a stable code
    /// the client maps to UX (re-attach vs. drop the conversation).
    Detached {
        subscription_id: String,
        reason: DetachReason,
    },
    /// Liveness response.
    Pong,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DetachReason {
    /// `connection_id` is unknown to the manager (possibly GC'd, possibly
    /// never existed). Client should treat this as a terminal state for
    /// the conversation.
    ConnectionGone,
    /// The per-connection broadcast channel dropped events because this
    /// subscriber couldn't keep up. Client must re-attach with its
    /// `lastAppliedSeq` to resync.
    Lagged,
    /// Server is shutting down. Reconnect after the next handshake.
    ServerShutdown,
}

impl ServerMsg {
    /// The head to send before this message, taken out of it.
    pub fn take_head(&mut self) -> Option<ServerMsg> {
        let ServerMsg::Snapshot {
            subscription_id,
            connection_id,
            event_seq,
            head,
            ..
        } = self
        else {
            return None;
        };
        Some(ServerMsg::SnapshotHead {
            subscription_id: subscription_id.clone(),
            connection_id: connection_id.clone(),
            snapshot: head.take()?,
            event_seq: *event_seq,
        })
    }
}

/// Decision returned by the attach handler describing what frame to send
/// back to the client and which `broadcast::Receiver` to forward live
/// events from.
pub struct AttachOutcome {
    pub initial_msg: ServerMsg,
    pub receiver: tokio::sync::broadcast::Receiver<Arc<EventEnvelope>>,
}

/// Decide-and-subscribe under a single `SessionState` read lock. The
/// returned receiver is registered before the lock releases, so any event
/// fired after this function returns is delivered (no race against
/// `emit_with_state`'s write lock).
///
/// `metrics` records which response shape was returned (cold snapshot vs.
/// resumed replay vs. snapshot fallback) so operators can spot when the
/// `REPLAY_BATCH_THRESHOLD` / ring-buffer caps need tuning.
pub async fn handle_attach(
    manager: &ConnectionManager,
    metrics: &EventBusMetrics,
    subscription_id: String,
    connection_id: String,
    since_seq: Option<u64>,
    head_first: bool,
    catch_up: bool,
) -> Result<AttachOutcome, DetachReason> {
    let state_arc = manager
        .get_state(&connection_id)
        .await
        .ok_or(DetachReason::ConnectionGone)?;

    let s = state_arc.read().await;

    // Decide response shape. Order of checks matters:
    //   - explicit None → snapshot (fresh attach; client has no state yet)
    //   - cursor at or past head → snapshot anyway, defends against client
    //     bugs where lastAppliedSeq was advanced past an event we never
    //     actually broadcast (not currently possible, but cheap to guard)
    //   - cursor in ring buffer with small gap → replay
    //   - cursor in ring buffer with large gap → snapshot (cheaper)
    //   - cursor older than ring buffer → snapshot (only choice)
    let snapshot_msg = || ServerMsg::Snapshot {
        subscription_id: subscription_id.clone(),
        connection_id: connection_id.clone(),
        snapshot: Box::new(s.to_snapshot()),
        event_seq: s.event_seq,
        head: head_first.then(|| Box::new(s.to_snapshot_head())),
    };

    let replay_msg = |events: Vec<Arc<EventEnvelope>>, high_water_seq: u64| {
        metrics.replay_count.fetch_add(1, Ordering::Relaxed);
        metrics
            .replay_event_total
            .fetch_add(events.len() as u64, Ordering::Relaxed);
        ServerMsg::Replay {
            subscription_id: subscription_id.clone(),
            connection_id: connection_id.clone(),
            events,
            high_water_seq,
        }
    };

    let initial_msg = match since_seq {
        None => {
            metrics.snapshot_cold_count.fetch_add(1, Ordering::Relaxed);
            snapshot_msg()
        }
        // Nothing was missed: say just that. Not at 0, where a client may never
        // have had a snapshot; and a cursor past the head is a client's
        // mistake and gets the snapshot below.
        Some(cursor) if catch_up && cursor > 0 && cursor == s.event_seq => {
            replay_msg(Vec::new(), cursor)
        }
        Some(cursor) if cursor >= s.event_seq => {
            // Cursor at-or-past head — treat as fresh attach. Doesn't bump
            // `snapshot_fallback_count` because there's no gap-too-large
            // semantic; this is just a defensive equivalent of cold start.
            metrics.snapshot_cold_count.fetch_add(1, Ordering::Relaxed);
            snapshot_msg()
        }
        Some(cursor) => match s.recent_events_after(cursor) {
            Some(events) if catch_up && !events.is_empty() => {
                let high_water_seq = events.last().expect("non-empty checked above").seq;
                // Joined first: a reply is thousands of events and a few
                // kilobytes of text.
                let events = join_text(events);
                if fits_a_catch_up(&events) {
                    replay_msg(events, high_water_seq)
                } else {
                    metrics
                        .snapshot_fallback_count
                        .fetch_add(1, Ordering::Relaxed);
                    snapshot_msg()
                }
            }
            Some(events) if events.len() <= REPLAY_BATCH_THRESHOLD && !events.is_empty() => {
                let high_water_seq = events.last().expect("non-empty checked above").seq;
                replay_msg(events, high_water_seq)
            }
            // Either too many to batch, or buffer doesn't cover the cursor.
            _ => {
                metrics
                    .snapshot_fallback_count
                    .fetch_add(1, Ordering::Relaxed);
                snapshot_msg()
            }
        },
    };

    let receiver = s.event_stream().subscribe();
    drop(s);

    // Attaching over WebSocket (phone, web, or remote desktop) is a live
    // client touch: keep the session warm for the client-warm window so phone
    // users do not cold-resume between turns.
    manager.note_client_interaction(&connection_id).await;

    Ok(AttachOutcome {
        initial_msg,
        receiver,
    })
}

/// Whether these events are small enough to send in place of a snapshot.
fn fits_a_catch_up(events: &[Arc<EventEnvelope>]) -> bool {
    let mut bytes = 0usize;
    events.iter().all(|event| {
        bytes = bytes.saturating_add(estimate_envelope_size(event));
        bytes <= CATCH_UP_MAX_BYTES
    })
}

/// The text of a delta, whether it is a thought, and whose it is.
fn text_delta(event: &EventEnvelope) -> Option<(&str, bool, Option<&str>)> {
    match &event.payload {
        AcpEvent::ContentDelta {
            text,
            parent_tool_use_id,
        } => Some((text, false, parent_tool_use_id.as_deref())),
        AcpEvent::Thinking {
            text,
            parent_tool_use_id,
        } => Some((text, true, parent_tool_use_id.as_deref())),
        _ => None,
    }
}

/// `events` with each run of text deltas of one kind and one author as a
/// single one, under the last one's `seq`: a reply streams a few words per
/// event, and a client that catches up needs the text, not its pace.
fn join_text(events: Vec<Arc<EventEnvelope>>) -> Vec<Arc<EventEnvelope>> {
    let mut joined = Vec::with_capacity(events.len());
    let mut rest = events.as_slice();
    while let Some(first) = rest.first() {
        let run = match text_delta(first) {
            None => 1,
            Some((_, thought, author)) => rest
                .iter()
                .take_while(|event| {
                    text_delta(event).is_some_and(|(_, t, a)| t == thought && a == author)
                })
                .count(),
        };
        let (events, after) = rest.split_at(run);
        rest = after;
        let (Some(last), true) = (events.last(), run > 1) else {
            joined.push(first.clone());
            continue;
        };
        let text: String = events
            .iter()
            .filter_map(|event| text_delta(event))
            .map(|(text, ..)| text)
            .collect();
        joined.push(Arc::new(EventEnvelope {
            seq: last.seq,
            connection_id: last.connection_id.clone(),
            payload: match &last.payload {
                AcpEvent::Thinking {
                    parent_tool_use_id, ..
                } => AcpEvent::Thinking {
                    text,
                    parent_tool_use_id: parent_tool_use_id.clone(),
                },
                AcpEvent::ContentDelta {
                    parent_tool_use_id, ..
                } => AcpEvent::ContentDelta {
                    text,
                    parent_tool_use_id: parent_tool_use_id.clone(),
                },
                other => other.clone(),
            },
        }));
    }
    joined
}

/// Spawn a forwarding task that drains the per-connection broadcast receiver
/// and sends `Event` frames to the shared outbound channel. Exits on
/// receiver close (connection went away) or `Lagged` (slow consumer); in
/// both cases sends a `Detached` frame so the client knows to re-attach.
///
/// `cleanup_tx` carries `(subscription_id, epoch)` back to the WS main loop
/// on every self-exit path so the loop can drop the now-completed
/// `JoinHandle` from its `subscriptions` map. The `epoch` is critical: a
/// stale signal arriving after the client has re-attached (which replaces
/// the handle) would otherwise orphan the fresh forwarder. The main loop
/// only removes when the stored epoch matches the signal's epoch — re-attach
/// stamps a new epoch so old signals become no-ops. Without epoch matching,
/// `JoinHandle::is_finished()` is racy on multi-threaded runtimes (the
/// runtime may not have updated the JoinHandle slot yet when the cleanup
/// signal is consumed).
///
/// Send is `try_send` so a saturated cleanup channel never blocks the
/// exiting task; the socket-close `subscriptions.drain()` is the safety net.
///
/// `metrics` records `Lagged` exits so operators can correlate attach
/// re-attachment storms with per-connection broadcast pressure.
pub fn spawn_forwarder(
    subscription_id: String,
    epoch: u64,
    metrics: Arc<EventBusMetrics>,
    mut receiver: tokio::sync::broadcast::Receiver<Arc<EventEnvelope>>,
    outbound: mpsc::Sender<ServerMsg>,
    cleanup_tx: mpsc::Sender<(String, u64)>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let signal_cleanup = || {
            let _ = cleanup_tx.try_send((subscription_id.clone(), epoch));
        };
        loop {
            match receiver.recv().await {
                Ok(envelope) => {
                    let msg = ServerMsg::Event {
                        subscription_id: subscription_id.clone(),
                        envelope,
                    };
                    if outbound.send(msg).await.is_err() {
                        // WS closed; nothing to forward to. Map cleanup
                        // is handled by the main loop's drain on exit,
                        // but the signal is harmless either way.
                        signal_cleanup();
                        return;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!(
                        "[WS attach] subscription {} lagged ({} events dropped); detaching",
                        subscription_id,
                        n
                    );
                    metrics
                        .forwarder_lagged_count
                        .fetch_add(1, Ordering::Relaxed);
                    let _ = outbound
                        .send(ServerMsg::Detached {
                            subscription_id: subscription_id.clone(),
                            reason: DetachReason::Lagged,
                        })
                        .await;
                    signal_cleanup();
                    return;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    let _ = outbound
                        .send(ServerMsg::Detached {
                            subscription_id: subscription_id.clone(),
                            reason: DetachReason::ConnectionGone,
                        })
                        .await;
                    signal_cleanup();
                    return;
                }
            }
        }
    })
}
