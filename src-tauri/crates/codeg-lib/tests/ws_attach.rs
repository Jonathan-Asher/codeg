//! WebSocket `/ws/events` attach-protocol integration tests.
//!
//! Mounts the real router via `web::router::build_router`, drives the
//! `axum-test` HTTP transport (required for WS upgrade), and exercises the
//! attach handshake end-to-end: auth, cold snapshot, live event delivery,
//! re-attach replay, and the ConnectionGone detach reason. Phase 4 in the
//! test rollout plan.

use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::sync::Arc;
use std::time::Duration;

use axum_test::TestServer;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use codeg_lib::acp::session_state::ToolCallState;
use codeg_lib::acp::types::{AcpEvent, AsyncTaskRecord, EventEnvelope};
use codeg_lib::app_state::AppState;
use codeg_lib::db::test_helpers::fresh_in_memory_db;
use codeg_lib::models::agent::AgentType;
use codeg_lib::web::event_bridge::emit_with_state;
use codeg_lib::web::router::build_router;
use codeg_lib::web::shutdown::ShutdownSignal;
use serde_json::{json, Value};

const SEC_WEBSOCKET_PROTOCOL: &str = "sec-websocket-protocol";

const TEST_TOKEN: &str = "ws-test-token";

/// Builds an HTTP-transport TestServer wired to the real router, plus a live
/// `Arc<AppState>` for tests that need to manipulate the connection manager.
/// Both tempdirs are returned so they outlive the server.
async fn build_ws_server() -> (
    TestServer,
    Arc<AppState>,
    tempfile::TempDir,
    tempfile::TempDir,
) {
    let data_dir = tempfile::tempdir().expect("data dir");
    let static_dir = tempfile::tempdir().expect("static dir");

    let db = fresh_in_memory_db().await;
    let state = Arc::new(AppState::new_for_test(db, data_dir.path().to_path_buf()));
    let shutdown = Arc::new(ShutdownSignal::new());

    let router = build_router(
        Arc::clone(&state),
        TEST_TOKEN.to_string(),
        static_dir.path().to_path_buf(),
        shutdown,
    );

    let server = TestServer::builder()
        .http_transport()
        .build(router)
        .expect("test server");
    (server, state, data_dir, static_dir)
}

fn ws_auth_protocol(token: &str) -> String {
    let encoded = URL_SAFE_NO_PAD.encode(token);
    format!("codeg-events, codeg-token.{encoded}")
}

/// Receive the next text frame, with a hard timeout so a missing frame fails
/// the test fast instead of hanging.
async fn next_text(ws: &mut axum_test::TestWebSocket) -> String {
    tokio::time::timeout(Duration::from_secs(3), ws.receive_text())
        .await
        .expect("ws frame within 3s")
}

async fn next_json(ws: &mut axum_test::TestWebSocket) -> Value {
    let text = next_text(ws).await;
    serde_json::from_str(&text).expect("frame is valid json")
}

// ───────────────────────────────────────────────────────────────────────────
// 1. Unauthenticated upgrade is rejected.
// ───────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn ws_upgrade_without_token_is_rejected() {
    let (server, _state, _d, _s) = build_ws_server().await;
    // No Sec-WebSocket-Protocol containing the token, no Authorization header.
    let resp = server.get_websocket("/ws/events").await;
    // Auth middleware returns 401 before the upgrade handshake completes.
    assert_eq!(
        resp.status_code(),
        401,
        "expected 401 without token, got {}",
        resp.status_code()
    );
}

// ───────────────────────────────────────────────────────────────────────────
// 2. Authenticated upgrade delivers the legacy __ready__ handshake frame.
// ───────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn ws_authenticated_receives_ready_frame() {
    let (server, _state, _d, _s) = build_ws_server().await;
    let mut ws = server
        .get_websocket("/ws/events")
        .add_header(SEC_WEBSOCKET_PROTOCOL, ws_auth_protocol(TEST_TOKEN))
        .await
        .into_websocket()
        .await;

    let frame = next_json(&mut ws).await;
    assert_eq!(frame["channel"], "__ready__");
}

// ───────────────────────────────────────────────────────────────────────────
// 3. Attach to an unknown connection_id detaches with ConnectionGone.
// ───────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn ws_attach_unknown_connection_detaches() {
    let (server, _state, _d, _s) = build_ws_server().await;
    let mut ws = server
        .get_websocket("/ws/events")
        .add_header(SEC_WEBSOCKET_PROTOCOL, ws_auth_protocol(TEST_TOKEN))
        .await
        .into_websocket()
        .await;

    // Drain the legacy ready frame first.
    let _ready = next_json(&mut ws).await;

    ws.send_json(&json!({
        "action": "attach",
        "subscription_id": "sub-1",
        "connection_id": "does-not-exist",
        "since_seq": null
    }))
    .await;

    let resp = next_json(&mut ws).await;
    assert_eq!(resp["type"], "detached");
    assert_eq!(resp["subscription_id"], "sub-1");
    assert_eq!(resp["reason"], "connection_gone");
}

// ───────────────────────────────────────────────────────────────────────────
// 4. Cold attach to a live connection returns snapshot, then live events
//    flow through as `event` frames.
// ───────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn ws_cold_attach_receives_snapshot_then_live_events() {
    let (server, state, _d, _s) = build_ws_server().await;

    // Pre-register a synthetic connection bound to the same emitter the
    // router serves from, so events emitted via `emit_with_state` reach the
    // per-connection broadcaster the WS attach handler subscribes to.
    let conn_id = "test-conn-1";
    state
        .connection_manager
        .insert_test_connection(conn_id, AgentType::ClaudeCode, None, state.emitter.clone())
        .await;

    let mut ws = server
        .get_websocket("/ws/events")
        .add_header(SEC_WEBSOCKET_PROTOCOL, ws_auth_protocol(TEST_TOKEN))
        .await
        .into_websocket()
        .await;
    let _ready = next_json(&mut ws).await;

    ws.send_json(&json!({
        "action": "attach",
        "subscription_id": "sub-cold",
        "connection_id": conn_id,
        "since_seq": null
    }))
    .await;

    let snapshot = next_json(&mut ws).await;
    assert_eq!(snapshot["type"], "snapshot");
    assert_eq!(snapshot["subscription_id"], "sub-cold");
    assert_eq!(snapshot["connection_id"], conn_id);
    assert_eq!(snapshot["event_seq"], 0, "fresh state has seq 0");

    // Drive a real event through the same path production uses. This
    // increments event_seq under the SessionState write lock, pushes to
    // the recent_events buffer, and broadcasts to the per-connection
    // broadcaster — which the WS attach forwarder reads from.
    let state_arc = state
        .connection_manager
        .get_state(conn_id)
        .await
        .expect("registered connection");
    emit_with_state(
        &state_arc,
        &state.emitter,
        AcpEvent::ContentDelta {
            text: "hello-world".into(),
            parent_tool_use_id: None,
        },
    )
    .await;

    let live = next_json(&mut ws).await;
    assert_eq!(live["type"], "event");
    assert_eq!(live["subscription_id"], "sub-cold");
    let envelope = &live["envelope"];
    assert_eq!(envelope["connection_id"], conn_id);
    assert_eq!(envelope["seq"], 1, "first event has seq 1");
    assert_eq!(envelope["type"], "content_delta");
    assert_eq!(envelope["text"], "hello-world");
}

// ───────────────────────────────────────────────────────────────────────────
// 5. Hot attach with a cursor older than the head returns a replay frame
//    containing the events the client missed.
// ───────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn ws_hot_attach_with_cursor_receives_replay() {
    let (server, state, _d, _s) = build_ws_server().await;

    let conn_id = "test-conn-replay";
    state
        .connection_manager
        .insert_test_connection(conn_id, AgentType::ClaudeCode, None, state.emitter.clone())
        .await;

    // Emit three events BEFORE the WS even connects. The recent_events
    // ring buffer should hold all three (well under capacity).
    let state_arc = state
        .connection_manager
        .get_state(conn_id)
        .await
        .expect("conn");
    for i in 0..3 {
        emit_with_state(
            &state_arc,
            &state.emitter,
            AcpEvent::ContentDelta {
                text: format!("delta-{i}"),
                parent_tool_use_id: None,
            },
        )
        .await;
    }

    let mut ws = server
        .get_websocket("/ws/events")
        .add_header(SEC_WEBSOCKET_PROTOCOL, ws_auth_protocol(TEST_TOKEN))
        .await
        .into_websocket()
        .await;
    let _ready = next_json(&mut ws).await;

    // since_seq = 1 → client claims to have seen seq 1, wants 2 and 3.
    ws.send_json(&json!({
        "action": "attach",
        "subscription_id": "sub-replay",
        "connection_id": conn_id,
        "since_seq": 1
    }))
    .await;

    let frame = next_json(&mut ws).await;
    assert_eq!(frame["type"], "replay");
    assert_eq!(frame["subscription_id"], "sub-replay");
    assert_eq!(frame["connection_id"], conn_id);
    let events = frame["events"].as_array().expect("events array");
    assert_eq!(
        events.len(),
        2,
        "expected 2 missed events, got {:?}",
        events
    );
    assert_eq!(events[0]["seq"], 2);
    assert_eq!(events[1]["seq"], 3);
    assert_eq!(frame["high_water_seq"], 3);
}

// ───────────────────────────────────────────────────────────────────────────
// 6. A turn open for a day, read over a slow line: what waits for the user is
//    there at once, and the snapshot is a fraction of what the turn holds.
// ───────────────────────────────────────────────────────────────────────────

/// Bytes a 100 KB/s line carries in a second.
const SLOW_LINE: usize = 100 * 1024;

/// What the desktop's event socket offers; the version before compression did
/// not offer the last one.
const DESKTOP: &str = "codeg-max-frame.4194304, codeg-deflate";
const DESKTOP_BEFORE: &str = "codeg-max-frame.4194304";
const IPHONE: &str = "codeg-client.ios, codeg-max-frame.67108864";

/// Text that compresses like text, the same on every run.
struct Words(u64);

impl Words {
    fn pick(&mut self) -> usize {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) as usize
    }

    fn text(&mut self, bytes: usize) -> String {
        const SYLLABLES: [&str; 24] = [
            "ab", "con", "de", "ex", "form", "gra", "in", "ker", "lo", "man", "ne", "or", "per",
            "qui", "re", "sta", "ter", "un", "ver", "wit", "yes", "zon", "/src/", "--",
        ];
        let mut out = String::with_capacity(bytes + 8);
        while out.len() < bytes {
            for _ in 0..1 + self.pick() % 4 {
                out.push_str(SYLLABLES[self.pick() % SYLLABLES.len()]);
            }
            out.push(' ');
        }
        out
    }

    fn id(&mut self) -> String {
        let id: String = (0..24)
            .map(|_| char::from(b"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[self.pick() % 32]))
            .collect();
        format!("toolu_01{id}")
    }

    fn image(&mut self) -> Value {
        let bytes: Vec<u8> = (0..45_000).map(|_| self.pick() as u8).collect();
        let data = base64::engine::general_purpose::STANDARD.encode(bytes);
        json!({"data": data, "mime_type": "image/png", "uri": null})
    }
}

/// The turn as it was measured on 2026-12-24: 45 sub-agents behind 6,934 of its
/// 7,584 calls, 164 screenshots, 776 stretches of text of which 205 are the
/// agent's own, 26 messages from the user, 198 background tasks, and an
/// approval of a 7 KB command waiting.
async fn fill_with_a_day_long_turn(state: &AppState, conn_id: &str) {
    let mut words = Words(7);
    let mut calls = BTreeMap::new();
    let mut content = Vec::new();
    let mut steers = Vec::new();
    let mut feedback = Vec::new();
    let mut launches: Vec<String> = Vec::new();
    let mut add_call = |words: &mut Words,
                        status: &str,
                        parent: Option<&str>,
                        image: bool,
                        input: Value| {
        let id = words.id();
        let title = words.text(28);
        let mut claude = json!({"toolName": "Bash", "title": title});
        if let Some(parent) = parent {
            claude["parentToolUseId"] = json!(parent);
        }
        let label = words.text(900);
        let call: ToolCallState = serde_json::from_value(json!({
            "id": id, "kind": "execute", "label": label, "status": status, "input": input,
            "output": {"kind": "text", "content": words.text(400)}, "content": null, "locations": null,
            "meta": {"claudeCode": claude, "jetbrains": {"air": {"version": 1, "commandTitle": title}}},
            "images": if image { vec![words.image()] } else { vec![] },
        }))
        .unwrap();
        calls.insert(id.clone(), call);
        json!({"kind": "tool_call_ref", "tool_call_id": id})
    };
    for round in 0..205 {
        content.push(json!({"kind": "text", "text": words.text(700)}));
        if round % 8 == 0 {
            let id = format!("note-{round}");
            steers.push(json!({"id": id, "after": content.len()}));
            feedback.push(json!({
                "id": id, "text": words.text(300), "created_at": "2026-12-24T10:00:00Z",
                "status": "delivered",
            }));
        }
        for own in 0..3 {
            let reference = add_call(
                &mut words,
                "completed",
                None,
                round % 21 == 0 && own == 0,
                json!({"command": "ls"}),
            );
            if launches.len() < 45 && own == 0 {
                launches.push(reference["tool_call_id"].as_str().unwrap().to_owned());
            }
            content.push(reference);
        }
        for step in 0..34 {
            let parent = launches[words.pick() % launches.len()].clone();
            if step % 12 == 0 {
                content.push(json!({
                    "kind": "text", "text": words.text(260), "parent_tool_use_id": parent,
                }));
            }
            let image = step == 33 && round % 4 != 0;
            content.push(add_call(
                &mut words,
                "completed",
                Some(&parent),
                image,
                json!({"command": "ls"}),
            ));
        }
    }
    let command = words.text(7_181);
    let parent = launches[3].clone();
    let waiting = add_call(
        &mut words,
        "pending",
        Some(&parent),
        false,
        json!({"command": command}),
    );
    let running = add_call(
        &mut words,
        "in_progress",
        Some(&parent),
        false,
        json!({"command": words_of(9, 3_000)}),
    );
    let permission = json!({
        "request_id": "request-1", "tool_call_id": waiting["tool_call_id"],
        "tool_call": {
            "toolCallId": waiting["tool_call_id"], "title": command,
            "rawInput": {"command": command, "description": "Run the check"},
            "_meta": {"permission": {"version": 1, "title": command}},
        },
        "options": [{"option_id": "allow-once", "name": "Yes", "kind": "allow_once"}],
        "created_at": "2026-12-24T14:56:08Z", "queued": 0,
    });
    content.extend([waiting, running]);
    let tasks: Vec<AsyncTaskRecord> = (0..198)
        .map(|i| {
            serde_json::from_value(json!({
                "task_id": format!("task-{i}"), "name": words.text(250), "task_type": "shell",
                "description": words.text(250), "show_in_transcript": false, "can_stop": true,
                "state": "completed", "output_file_path": words.text(110),
            }))
            .unwrap()
        })
        .collect();

    let state = state
        .connection_manager
        .get_state(conn_id)
        .await
        .expect("registered");
    let mut s = state.write().await;
    s.status = serde_json::from_value(json!("prompting")).unwrap();
    s.awaiting_background = true;
    s.live_message = Some(
        serde_json::from_value(json!({
            "id": "live-1", "role": "assistant", "content": content,
            "started_at": "2026-12-23T10:10:00Z", "steers": steers,
        }))
        .unwrap(),
    );
    s.active_tool_calls = calls;
    s.pending_permission = Some(serde_json::from_value(permission).unwrap());
    s.feedback = serde_json::from_value(json!(feedback)).unwrap();
    s.available_commands = (0..158)
        .map(|i| {
            serde_json::from_value(json!({
                "name": format!("command-{i}"), "description": words.text(540), "input_hint": null,
            }))
            .unwrap()
        })
        .collect();
    s.async_tasks = tasks
        .into_iter()
        .map(|task| (task.task_id.clone(), task))
        .collect();
}

fn words_of(seed: u64, bytes: usize) -> String {
    Words(seed).text(bytes)
}

/// One frame: its size on the wire, and what it holds.
struct Received {
    wire: usize,
    frame: Value,
}

async fn receive(ws: &mut axum_test::TestWebSocket) -> Received {
    let (wire, text) = loop {
        let message = tokio::time::timeout(Duration::from_secs(60), ws.receive_message())
            .await
            .expect("a frame arrives");
        match message {
            axum_test::WsMessage::Text(text) => break (text.len(), text.to_string()),
            axum_test::WsMessage::Binary(packed) => {
                let mut text = String::new();
                flate2::read::ZlibDecoder::new(&packed[..])
                    .read_to_string(&mut text)
                    .expect("a zlib stream of the JSON text");
                break (packed.len(), text);
            }
            axum_test::WsMessage::Close(_) => panic!("the server closed the socket"),
            _ => {}
        }
    };
    Received {
        wire,
        frame: serde_json::from_str(&text).expect("frame is valid json"),
    }
}

/// Attach the way a client offering `protocols` does. Returns the frames up to
/// and including the snapshot.
async fn attach(
    server: &TestServer,
    conn_id: &str,
    protocols: &str,
    head_first: bool,
) -> Vec<Received> {
    let mut ws = server
        .get_websocket("/ws/events")
        .add_header(
            SEC_WEBSOCKET_PROTOCOL,
            format!("{}, {protocols}", ws_auth_protocol(TEST_TOKEN)),
        )
        .await
        .into_websocket()
        .await;
    assert_eq!(receive(&mut ws).await.frame["channel"], "__ready__");
    let mut message = json!({
        "action": "attach", "subscription_id": "sub", "connection_id": conn_id, "since_seq": null,
    });
    if head_first {
        message["head_first"] = json!(true);
    }
    ws.send_json(&message).await;
    let mut frames = Vec::new();
    loop {
        frames.push(receive(&mut ws).await);
        if frames.last().unwrap().frame["type"] == "snapshot" {
            return frames;
        }
    }
}

fn blocks_of(snapshot: &Value, own_text: bool) -> Vec<&Value> {
    snapshot["live_message"]["content"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|b| (b["kind"] == "text" && b["parent_tool_use_id"].is_null()) == own_text)
        .collect()
}

/// Everything a client must never miss, whatever the snapshot left out.
fn assert_nothing_that_matters_is_lost(snapshot: &Value, whole: &Value) {
    assert_eq!(snapshot["pending_permission"], whole["pending_permission"]);
    assert_eq!(
        snapshot["pending_permission"]["tool_call"]["title"]
            .as_str()
            .unwrap()
            .len(),
        whole["pending_permission"]["tool_call"]["rawInput"]["command"]
            .as_str()
            .unwrap()
            .len(),
    );
    assert_eq!(snapshot["feedback"], whole["feedback"]);
    assert_eq!(snapshot["status"], "prompting");
    assert_eq!(
        blocks_of(snapshot, true),
        blocks_of(whole, true),
        "the agent's own text"
    );
    // What sub-agents said is all there too, in paragraphs of its own where
    // the calls between went.
    let said = |snapshot: &Value| -> Vec<(String, String)> {
        blocks_of(snapshot, false)
            .iter()
            .filter(|b| b["kind"] == "text")
            .map(|b| {
                let text = b["text"].as_str().unwrap().trim_start().to_owned();
                (b["parent_tool_use_id"].to_string(), text)
            })
            .collect()
    };
    assert_eq!(said(snapshot), said(whole), "sub-agents' text");
    let calls = snapshot["active_tool_calls"].as_array().unwrap();
    let whole_calls = whole["active_tool_calls"].as_array().unwrap();
    let unfinished = |calls: &[Value]| -> Vec<Value> {
        calls
            .iter()
            .filter(|c| c["status"] != "completed")
            .cloned()
            .collect()
    };
    assert_eq!(unfinished(calls).len(), 2);
    assert_eq!(
        unfinished(calls),
        unfinished(whole_calls),
        "calls still open"
    );
    // No reference to a call that was not sent.
    let ids: HashSet<&str> = calls.iter().map(|c| c["id"].as_str().unwrap()).collect();
    for block in blocks_of(snapshot, false) {
        if let Some(id) = block["tool_call_id"].as_str() {
            assert!(ids.contains(id), "{id} is referred to but not sent");
        }
    }
    // A message of the user's still follows the text it followed.
    let before = |snapshot: &Value, steer: usize| -> usize {
        let after = snapshot["live_message"]["steers"][steer]["after"]
            .as_u64()
            .unwrap();
        snapshot["live_message"]["content"].as_array().unwrap()[..after as usize]
            .iter()
            .filter(|b| b["kind"] == "text" && b["parent_tool_use_id"].is_null())
            .count()
    };
    for steer in 0..whole["live_message"]["steers"].as_array().unwrap().len() {
        assert_eq!(
            before(snapshot, steer),
            before(whole, steer),
            "message {steer}"
        );
    }
}

#[tokio::test]
async fn a_day_long_turn_opens_within_seconds_on_a_slow_line() {
    let (server, state, _d, _s) = build_ws_server().await;
    let conn_id = "long";
    state
        .connection_manager
        .insert_test_connection(conn_id, AgentType::ClaudeCode, None, state.emitter.clone())
        .await;
    fill_with_a_day_long_turn(&state, conn_id).await;

    // A browser states no limit: it gets the turn whole, which is what the
    // others are held against.
    let browser = attach(&server, conn_id, "codeg-extra", false).await;
    assert_eq!(browser.len(), 1);
    let whole = &browser[0].frame["snapshot"];
    assert!(whole["active_tool_calls"].as_array().unwrap().len() > 7_500);
    assert!(browser[0].frame["frame_cut"].is_null());

    let desktop = attach(&server, conn_id, DESKTOP, true).await;
    let [head, snapshot] = &desktop[..] else {
        panic!(
            "expected a head and a snapshot, got {} frames",
            desktop.len()
        );
    };
    eprintln!(
        "whole {} bytes; head {} bytes; snapshot {} bytes on the wire",
        browser[0].wire, head.wire, snapshot.wire
    );
    assert_eq!(head.frame["type"], "snapshot_head");
    assert_eq!(head.frame["subscription_id"], "sub");
    assert_eq!(head.frame["event_seq"], snapshot.frame["event_seq"]);
    assert!(
        head.wire < SLOW_LINE / 2,
        "{} bytes before the card shows",
        head.wire
    );
    let ahead = &head.frame["snapshot"];
    assert_eq!(ahead["pending_permission"], whole["pending_permission"]);
    assert_eq!(ahead["status"], "prompting");
    assert_eq!(ahead["awaiting_background"], true);
    assert!(ahead["live_message"].is_null());

    assert!(snapshot.wire < 5 * SLOW_LINE, "{} bytes", snapshot.wire);
    assert_eq!(snapshot.frame["frame_cut"], true);
    assert_nothing_that_matters_is_lost(&snapshot.frame["snapshot"], whole);

    // Versions already installed: one frame, in the shape and encoding they
    // know, and a fraction of the 5 and 11 MB they were sent.
    for client in [DESKTOP_BEFORE, IPHONE] {
        let frames = attach(&server, conn_id, client, false).await;
        assert_eq!(frames.len(), 1, "{client}");
        eprintln!("{client}: {} bytes on the wire", frames[0].wire);
        assert!(
            frames[0].wire < 1_200_000,
            "{client}: {} bytes",
            frames[0].wire
        );
        assert_eq!(frames[0].frame["frame_cut"], true);
        assert_nothing_that_matters_is_lost(&frames[0].frame["snapshot"], whole);
    }
}

/// A session at rest, or one whose turn is short, opens on its one snapshot.
#[tokio::test]
async fn a_small_snapshot_comes_alone_and_uncut() {
    let (server, state, _d, _s) = build_ws_server().await;
    state
        .connection_manager
        .insert_test_connection("small", AgentType::ClaudeCode, None, state.emitter.clone())
        .await;
    let frames = attach(&server, "small", DESKTOP, true).await;
    assert_eq!(frames.len(), 1);
    assert_eq!(frames[0].frame["type"], "snapshot");
    assert!(frames[0].frame["frame_cut"].is_null());
}

// ───────────────────────────────────────────────────────────────────────────
// Compile-time sanity: the types we serialize against actually exist and
// the AcpEvent variant we use serializes the way we asserted.
// ───────────────────────────────────────────────────────────────────────────

#[test]
fn content_delta_envelope_serializes_to_expected_shape() {
    let env = EventEnvelope {
        seq: 7,
        connection_id: "c".into(),
        payload: AcpEvent::ContentDelta {
            text: "x".into(),
            parent_tool_use_id: None,
        },
    };
    let v = serde_json::to_value(&env).unwrap();
    assert_eq!(v["seq"], 7);
    assert_eq!(v["connection_id"], "c");
    assert_eq!(v["type"], "content_delta");
    assert_eq!(v["text"], "x");
}

// ───────────────────────────────────────────────────────────────────────────
// Catching up after a dropped connection.
// ───────────────────────────────────────────────────────────────────────────

/// Say `text` in one session, a word per event, as a streaming reply does.
async fn stream_words(state: &AppState, conn_id: &str, words: impl Iterator<Item = AcpEvent>) {
    let session = state.connection_manager.get_state(conn_id).await.unwrap();
    for event in words {
        emit_with_state(&session, &state.emitter, event).await;
    }
}

fn said(text: &str) -> AcpEvent {
    AcpEvent::ContentDelta {
        text: text.into(),
        parent_tool_use_id: None,
    }
}

/// Open a socket offering `extra` too; returns it with its `__ready__` payload.
async fn open(server: &TestServer, extra: &str) -> (axum_test::TestWebSocket, Value) {
    let mut ws = server
        .get_websocket("/ws/events")
        .add_header(
            SEC_WEBSOCKET_PROTOCOL,
            format!("{}{extra}", ws_auth_protocol(TEST_TOKEN)),
        )
        .await
        .into_websocket()
        .await;
    let ready = next_json(&mut ws).await;
    assert_eq!(ready["channel"], "__ready__");
    let payload = ready["payload"].clone();
    (ws, payload)
}

async fn attach_since(
    server: &TestServer,
    since_seq: Option<u64>,
    catch_up: bool,
) -> (Value, usize) {
    let (mut ws, _) = open(server, "").await;
    let mut message = json!({
        "action": "attach",
        "subscription_id": "sub",
        "connection_id": "conn",
        "since_seq": since_seq,
    });
    if catch_up {
        message["catch_up"] = json!(true);
    }
    ws.send_json(&message).await;
    let text = next_text(&mut ws).await;
    (serde_json::from_str(&text).unwrap(), text.len())
}

/// A client that comes back gets what it missed, however little or much, and
/// not the whole turn again.
#[tokio::test]
async fn a_client_that_catches_up_gets_what_it_missed_and_no_more() {
    let (server, state, _d, _s) = build_ws_server().await;
    state
        .connection_manager
        .insert_test_connection("conn", AgentType::ClaudeCode, None, state.emitter.clone())
        .await;
    let words = |from: u64, to: u64| (from..to).map(|n| said(&format!("word{n} ")));
    stream_words(&state, "conn", words(0, 3000)).await;
    let (whole, whole_bytes) = attach_since(&server, None, true).await;
    assert_eq!(whole["type"], "snapshot");
    let head = whole["event_seq"].as_u64().unwrap();

    // Nothing missed. A client that does not ask to catch up still gets the
    // snapshot it relies on.
    let (nothing, bytes) = attach_since(&server, Some(head), true).await;
    assert_eq!(nothing["type"], "replay");
    assert_eq!(nothing["events"], json!([]));
    assert_eq!(nothing["high_water_seq"], head);
    assert!(bytes < 200, "{bytes} bytes, the snapshot has {whole_bytes}");
    let (old, _) = attach_since(&server, Some(head), false).await;
    assert_eq!(old["type"], "snapshot");

    // Two thousand events: the text in one piece, in order, with what is
    // between it, and with the numbers a later attach goes by.
    stream_words(&state, "conn", words(3000, 4000)).await;
    stream_words(
        &state,
        "conn",
        [
            AcpEvent::Thinking {
                text: "let me ".into(),
                parent_tool_use_id: None,
            },
            AcpEvent::Thinking {
                text: "see".into(),
                parent_tool_use_id: None,
            },
            AcpEvent::ContentDelta {
                text: "from a helper".into(),
                parent_tool_use_id: Some("task1".into()),
            },
        ]
        .into_iter(),
    )
    .await;
    stream_words(&state, "conn", words(4000, 5000)).await;
    let (missed, _) = attach_since(&server, Some(head), true).await;
    assert_eq!(missed["type"], "replay");
    let events = missed["events"].as_array().unwrap();
    let texts: Vec<&str> = events.iter().map(|e| e["text"].as_str().unwrap()).collect();
    let run = |from: u64, to: u64| (from..to).map(|n| format!("word{n} ")).collect::<String>();
    assert_eq!(
        texts,
        [
            run(3000, 4000).as_str(),
            "let me see",
            "from a helper",
            run(4000, 5000).as_str()
        ]
    );
    let seqs: Vec<u64> = events.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert_eq!(seqs, [head + 1000, head + 1002, head + 1003, head + 2003]);
    assert_eq!(missed["high_water_seq"], head + 2003);
    let (old, _) = attach_since(&server, Some(head), false).await;
    assert_eq!(
        old["type"], "snapshot",
        "too many events for one that takes them singly"
    );

    // More than is kept: the snapshot after all. Never had one: that too.
    let long = "x".repeat(4000);
    stream_words(&state, "conn", (0..300).map(|_| said(&long))).await;
    for cursor in [head, 0, u64::MAX] {
        let (frame, _) = attach_since(&server, Some(cursor), true).await;
        assert_eq!(frame["type"], "snapshot", "from {cursor}");
    }
}

/// The global events (lists, statuses) sent while a client was away follow its
/// `__ready__`, so it has nothing to reload.
#[tokio::test]
async fn a_client_that_comes_back_gets_the_global_events_it_missed() {
    let (server, state, _d, _s) = build_ws_server().await;
    let events = &state.event_broadcaster;
    events.send("app://test", &json!({"n": 1}));
    let (mut ws, ready) = open(&server, "").await;
    assert_eq!(ready["resumed"], false);
    assert_eq!(ready["seq"], 1);
    let instance = ready["instance"].as_str().unwrap().to_owned();
    events.send("app://test", &json!({"n": 2}));
    let live = next_json(&mut ws).await;
    assert_eq!(
        (&live["seq"], &live["payload"]["n"]),
        (&json!(2), &json!(2))
    );
    drop(ws);

    // Away: nobody is subscribed, and they are kept all the same.
    for n in 3..=40 {
        events.send("app://test", &json!({ "n": n }));
    }
    let (mut ws, ready) = open(&server, &format!(", codeg-resume.{instance}.2")).await;
    assert_eq!(ready["resumed"], true);
    assert_eq!(ready["seq"], 40);
    events.send("app://test", &json!({"n": 41}));
    for n in 3..=41 {
        let event = next_json(&mut ws).await;
        assert_eq!(event["seq"], n);
        assert_eq!(event["payload"]["n"], n);
        assert_eq!(event["channel"], "app://test");
    }

    // Up to date: resumed, and nothing before what comes next.
    let (mut ws, ready) = open(&server, &format!(", codeg-resume.{instance}.41")).await;
    assert_eq!(ready["resumed"], true);
    events.send("app://test", &json!({"n": 42}));
    assert_eq!(next_json(&mut ws).await["seq"], 42);

    // Another run of the server, a number it never gave, more than it keeps,
    // or no number at all: the client reloads.
    for offer in [
        "codeg-resume.other.41".to_owned(),
        format!("codeg-resume.{instance}.99"),
    ] {
        let (_ws, ready) = open(&server, &format!(", {offer}")).await;
        assert_eq!(ready["resumed"], false, "{offer}");
    }
    let (_ws, ready) = open(&server, &format!(", codeg-resume.{instance}.x")).await;
    assert_eq!(ready["resumed"], false);
    events.send("app://test", &json!({ "big": "x".repeat(200_000) }));
    events.send("app://test", &json!({"n": 44}));
    let (_ws, ready) = open(&server, &format!(", codeg-resume.{instance}.42")).await;
    assert_eq!(ready["resumed"], false);
    let (mut ws, ready) = open(&server, &format!(", codeg-resume.{instance}.43")).await;
    assert_eq!(ready["resumed"], true);
    assert_eq!(next_json(&mut ws).await["payload"]["n"], 44);
}
