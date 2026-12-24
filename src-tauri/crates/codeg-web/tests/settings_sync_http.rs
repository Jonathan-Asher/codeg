#![cfg(feature = "test-utils")]

use std::sync::Arc;

use axum::http::StatusCode;
use axum::routing::post;
use axum::{Extension, Json, Router};
use axum_test::TestServer;
use serde_json::{json, Map, Value};

use codeg_lib::app_state::AppState;
use codeg_lib::commands::feedback::load_feedback_settings;
use codeg_lib::commands::prompt_suggestions;
use codeg_lib::commands::settings_sync::{push_sections, SyncHttpReply, SyncPushStatus};
use codeg_lib::commands::talk::load_talk_settings;
use codeg_lib::db::test_helpers::fresh_in_memory_db;
use codeg_lib::dictation_refine::{self, RefineProvider};
use codeg_lib::talk::{TalkAddress, TalkLanguage};
use codeg_lib::web::shutdown::ShutdownSignal;

type BoxedReply<'a> =
    std::pin::Pin<Box<dyn std::future::Future<Output = Result<SyncHttpReply, String>> + 'a>>;

const TOKEN: &str = "settings-sync-test-token";

fn sections(value: Value) -> Map<String, Value> {
    value.as_object().cloned().unwrap()
}

// ── End to end, through the HTTP API ──

async fn test_server_state() -> (Arc<AppState>, tempfile::TempDir) {
    let data_dir = tempfile::tempdir().unwrap();
    let db = fresh_in_memory_db().await;
    (
        Arc::new(AppState::new_for_test(db, data_dir.path().to_path_buf())),
        data_dir,
    )
}

/// The real API router, as codeg-server and the desktop's web service serve it.
fn current_server(state: &Arc<AppState>, static_dir: &tempfile::TempDir) -> TestServer {
    let router = codeg_web::router::build_router(
        state.clone(),
        TOKEN.to_string(),
        static_dir.path().to_path_buf(),
        Arc::new(ShutdownSignal::new()),
    );
    TestServer::new(router).unwrap()
}

/// `send` over a test server, with the token a saved connection carries.
fn over_http(server: &TestServer) -> impl Fn(&'static str, Value) -> BoxedReply<'_> + '_ {
    move |command: &'static str, body: Value| {
        let request = server
            .post(&format!("/api/{command}"))
            .add_header("authorization", format!("Bearer {TOKEN}"))
            .json(&body);
        Box::pin(async move {
            let response = request.await;
            Ok(SyncHttpReply {
                status: response.status_code().as_u16(),
                body: response.as_bytes().to_vec(),
            })
        })
    }
}

/// No key in these: the real endpoint stores one in the OS key store.
fn keyless_save() -> Map<String, Value> {
    sections(json!({
        "feedback": { "enabled": true },
        "prompt_suggestions": { "enabled": false },
        "talk": { "language": "en", "address": "feminine" },
        "dictation": { "provider": "cerebras", "targetLanguage": "French", "refine": false }
    }))
}

#[tokio::test]
async fn the_endpoint_saves_a_push_like_the_settings_pages_do() {
    let (state, _dir) = test_server_state().await;
    let static_dir = tempfile::tempdir().unwrap();
    let server = current_server(&state, &static_dir);

    let outcome = push_sections(over_http(&server), keyless_save()).await;

    assert_eq!(outcome.status, SyncPushStatus::Ok, "{outcome:?}");
    assert!(!outcome.legacy);
    let conn = &state.db.conn;
    assert!(load_feedback_settings(conn).await.enabled);
    assert!(state.feedback_config.is_enabled().await);
    assert!(!prompt_suggestions::load_settings(conn).await.enabled);
    assert_eq!(
        load_talk_settings(conn).await.address,
        TalkAddress::Feminine
    );
    let dictation = dictation_refine::load_settings(conn).await;
    assert_eq!(dictation.provider, RefineProvider::Cerebras);
    assert_eq!(dictation.target_language, "French");

    // The settings endpoints read back what the push wrote.
    let read = server
        .post("/api/get_feedback_settings")
        .add_header("authorization", format!("Bearer {TOKEN}"))
        .json(&json!({}))
        .await;
    assert_eq!(read.json::<Value>(), json!({ "enabled": true }));
}

#[tokio::test]
async fn the_endpoint_wants_the_token() {
    let (state, _dir) = test_server_state().await;
    let static_dir = tempfile::tempdir().unwrap();
    let server = current_server(&state, &static_dir);

    let response = server
        .post("/api/apply_synced_settings")
        .json(&json!({ "sections": { "feedback": { "enabled": true } } }))
        .await;

    assert_eq!(response.status_code(), StatusCode::UNAUTHORIZED);
    assert!(!load_feedback_settings(&state.db.conn).await.enabled);
}

#[tokio::test]
async fn an_older_server_is_still_reached_through_its_own_endpoints() {
    // A server from before `apply_synced_settings`: the same settings
    // handlers, and codeg's 501 for anything else.
    let (state, _dir) = test_server_state().await;
    let older = Router::new()
        .route(
            "/api/set_feedback_settings",
            post(codeg_web::handlers::feedback::set_feedback_settings),
        )
        .route(
            "/api/update_talk_settings",
            post(codeg_web::handlers::talk::update_talk_settings),
        )
        .route(
            "/api/update_dictation_refine_settings",
            post(codeg_web::handlers::dictation_refine::update_dictation_refine_settings),
        )
        .fallback(|| async {
            (
                StatusCode::NOT_IMPLEMENTED,
                Json(json!({ "code": "not_implemented", "message": "not here" })),
            )
        })
        .layer(Extension(state.clone()));
    let server = TestServer::new(older).unwrap();

    let outcome = push_sections(over_http(&server), keyless_save()).await;

    // Prompt suggestions had no endpoint of their own yet: the rest landed.
    assert_eq!(outcome.status, SyncPushStatus::Partial, "{outcome:?}");
    assert!(outcome.legacy);
    assert_eq!(outcome.unsupported, vec!["prompt_suggestions".to_string()]);
    let conn = &state.db.conn;
    assert!(load_feedback_settings(conn).await.enabled);
    assert_eq!(load_talk_settings(conn).await.language, TalkLanguage::En);
    assert_eq!(
        dictation_refine::load_settings(conn).await.provider,
        RefineProvider::Cerebras
    );
}
