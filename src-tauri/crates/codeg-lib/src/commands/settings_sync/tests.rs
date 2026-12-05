use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use axum::routing::post;
use axum::{Extension, Json, Router};
use axum_test::TestServer;
use serde_json::{json, Value};

use super::*;
use crate::app_state::AppState;
use crate::db::test_helpers::fresh_in_memory_db;
use crate::dictation_refine::RefineProvider;
use crate::talk::{TalkAddress, TalkLanguage};
use crate::web::shutdown::ShutdownSignal;

const KEY: &str = "gsk_test_never_logged_0123456789";
const TOKEN: &str = "settings-sync-test-token";

// ── Fakes ──

#[derive(Default)]
struct MemoryKeys {
    keys: Mutex<HashMap<RefineProvider, String>>,
    broken: bool,
}

impl KeyStore for MemoryKeys {
    fn get(&self, provider: RefineProvider) -> Result<Option<String>, String> {
        if self.broken {
            return Err("keychain locked".into());
        }
        Ok(self.keys.lock().unwrap().get(&provider).cloned())
    }
    fn set(&self, provider: RefineProvider, key: &str) -> Result<(), String> {
        if self.broken {
            return Err("keychain locked".into());
        }
        self.keys.lock().unwrap().insert(provider, key.to_string());
        Ok(())
    }
    fn delete(&self, provider: RefineProvider) -> Result<(), String> {
        self.keys.lock().unwrap().remove(&provider);
        Ok(())
    }
}

struct Runtime {
    feedback: FeedbackRuntimeConfig,
    question: QuestionRuntimeConfig,
    session_info: SessionInfoRuntimeConfig,
}

impl Runtime {
    fn new() -> Self {
        Self {
            feedback: FeedbackRuntimeConfig::new(),
            question: QuestionRuntimeConfig::new(),
            session_info: SessionInfoRuntimeConfig::new(),
        }
    }

    fn targets<'a>(
        &'a self,
        conn: &'a DatabaseConnection,
        keys: &'a dyn KeyStore,
    ) -> SyncApplyTargets<'a> {
        SyncApplyTargets {
            conn,
            emitter: &EventEmitter::Noop,
            feedback: &self.feedback,
            question: &self.question,
            session_info: &self.session_info,
            keys,
        }
    }
}

fn sections(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        other => panic!("not an object: {other}"),
    }
}

/// Everything a full synced save carries, the key included.
fn full_save() -> Map<String, Value> {
    sections(json!({
        "feedback": { "enabled": true },
        "question": { "enabled": false },
        "session_info": { "enabled": false },
        "prompt_suggestions": { "enabled": false },
        "talk": { "language": "he", "address": "masculine" },
        "dictation": {
            "provider": "openai",
            "model": "gpt-test",
            "endpoint": "",
            "targetLanguage": "German",
            "refine": false,
            "translate": true,
            "instructions": "Keep it short",
            "apiKey": KEY
        }
    }))
}

// ── Applying ──

#[tokio::test]
async fn a_synced_save_writes_each_section_like_its_own_endpoint() {
    let db = fresh_in_memory_db().await;
    let runtime = Runtime::new();
    let keys = MemoryKeys::default();

    let result = apply_synced_settings_core(&runtime.targets(&db.conn, &keys), full_save()).await;

    let mut applied = result.applied.clone();
    applied.sort();
    let mut expected: Vec<String> = SYNC_SECTIONS.iter().map(|s| s.to_string()).collect();
    expected.sort();
    assert_eq!(applied, expected);
    assert!(result.unsupported.is_empty() && result.failed.is_empty());
    assert_eq!(result.version, SETTINGS_SYNC_VERSION);

    assert!(load_feedback_settings(&db.conn).await.enabled);
    assert!(!load_question_settings(&db.conn).await.enabled);
    assert!(!load_session_info_settings(&db.conn).await.enabled);
    assert!(!prompt_suggestions::load_settings(&db.conn).await.enabled);
    let talk = load_talk_settings(&db.conn).await;
    assert_eq!(talk.language, TalkLanguage::He);
    assert_eq!(talk.address, TalkAddress::Masculine);
    let dictation = dictation_refine::load_settings(&db.conn).await;
    assert_eq!(dictation.provider, RefineProvider::Openai);
    assert_eq!(dictation.model, "gpt-test");
    assert_eq!(dictation.target_language, "German");
    assert!(!dictation.refine);
    assert_eq!(dictation.instructions, "Keep it short");
    // The key went where a local save puts it: the key store, for the
    // provider the save selected.
    assert_eq!(
        keys.get(RefineProvider::Openai).unwrap().as_deref(),
        Some(KEY)
    );

    // The runtime switches the agent tools read were re-applied, as their own
    // endpoints do.
    assert!(runtime.feedback.is_enabled().await);
    assert!(!runtime.question.is_enabled().await);
    assert!(!runtime.session_info.is_enabled().await);
}

#[tokio::test]
async fn a_section_this_server_does_not_know_is_reported_not_refused() {
    let db = fresh_in_memory_db().await;
    let runtime = Runtime::new();
    let keys = MemoryKeys::default();

    let result = apply_synced_settings_core(
        &runtime.targets(&db.conn, &keys),
        sections(json!({
            "feedback": { "enabled": true },
            "from_a_newer_client": { "anything": 1 }
        })),
    )
    .await;

    assert_eq!(result.applied, vec!["feedback".to_string()]);
    assert_eq!(result.unsupported, vec!["from_a_newer_client".to_string()]);
    assert!(load_feedback_settings(&db.conn).await.enabled);
}

#[tokio::test]
async fn a_section_that_cannot_be_read_fails_alone_without_quoting_it() {
    let db = fresh_in_memory_db().await;
    let runtime = Runtime::new();
    let keys = MemoryKeys::default();

    let result = apply_synced_settings_core(
        &runtime.targets(&db.conn, &keys),
        sections(json!({
            "dictation": { "provider": "groq", "apiKey": 42, "refine": KEY },
            "talk": { "language": "en", "address": "feminine" }
        })),
    )
    .await;

    assert_eq!(result.applied, vec!["talk".to_string()]);
    assert_eq!(result.failed.len(), 1);
    assert_eq!(result.failed[0].section, "dictation");
    assert!(!result.failed[0].message.contains(KEY));
    assert!(!format!("{result:?}").contains(KEY));
    assert_eq!(keys.get(RefineProvider::Groq).unwrap(), None);
}

#[tokio::test]
async fn a_key_store_that_will_not_open_fails_the_section_without_the_key() {
    let db = fresh_in_memory_db().await;
    let runtime = Runtime::new();
    let keys = MemoryKeys {
        broken: true,
        ..Default::default()
    };

    let result = apply_synced_settings_core(
        &runtime.targets(&db.conn, &keys),
        sections(json!({ "dictation": { "provider": "groq", "apiKey": KEY } })),
    )
    .await;

    assert!(result.applied.is_empty());
    assert_eq!(result.failed[0].section, "dictation");
    assert!(
        result.failed[0].message.contains("Groq"),
        "{}",
        result.failed[0].message
    );
    assert!(!format!("{result:?}").contains(KEY));
}

#[test]
fn a_request_never_prints_its_values() {
    let request: ApplySyncedSettingsRequest =
        serde_json::from_value(json!({ "sections": full_save() })).unwrap();
    let printed = format!("{request:?}");
    assert!(printed.contains("dictation"));
    assert!(!printed.contains(KEY));
}

// ── Reading this machine's values for a push ──

async fn stored_locally(keys: &MemoryKeys) -> crate::db::AppDatabase {
    let db = fresh_in_memory_db().await;
    let runtime = Runtime::new();
    apply_synced_settings_core(&runtime.targets(&db.conn, keys), full_save()).await;
    db
}

#[tokio::test]
async fn a_push_reads_what_this_machine_stored() {
    let keys = MemoryKeys::default();
    let db = stored_locally(&keys).await;
    let all: Vec<String> = SYNC_SECTIONS.iter().map(|s| s.to_string()).collect();

    let values = collect_local_sections(&db.conn, &keys, &all, DictationKeyAction::Skip)
        .await
        .unwrap();

    assert_eq!(values["feedback"], json!({ "enabled": true }));
    assert_eq!(values["question"], json!({ "enabled": false }));
    assert_eq!(values["session_info"], json!({ "enabled": false }));
    assert_eq!(values["prompt_suggestions"], json!({ "enabled": false }));
    assert_eq!(
        values["talk"],
        json!({ "language": "he", "address": "masculine" })
    );
    let dictation = &values["dictation"];
    assert_eq!(dictation["provider"], "openai");
    assert_eq!(dictation["model"], "gpt-test");
    assert_eq!(dictation["targetLanguage"], "German");
    assert_eq!(dictation["instructions"], "Keep it short");
    // Skip: no key, and nothing that would remove one.
    assert!(dictation.get("apiKey").is_none());
    assert!(dictation.get("keyProvider").is_none());
}

#[tokio::test]
async fn the_key_travels_only_when_asked() {
    let keys = MemoryKeys::default();
    let db = stored_locally(&keys).await;
    let dictation = vec!["dictation".to_string()];

    let copy = collect_local_sections(&db.conn, &keys, &dictation, DictationKeyAction::Copy)
        .await
        .unwrap();
    assert_eq!(copy["dictation"]["apiKey"], KEY);
    assert_eq!(copy["dictation"]["keyProvider"], "openai");

    let remove = collect_local_sections(&db.conn, &keys, &dictation, DictationKeyAction::Remove)
        .await
        .unwrap();
    assert_eq!(remove["dictation"]["apiKey"], "");
    assert_eq!(remove["dictation"]["keyProvider"], "openai");

    // Nothing stored for the selected provider: nothing to copy, and the
    // receiving server's own key is left alone.
    let empty = MemoryKeys::default();
    let none = collect_local_sections(&db.conn, &empty, &dictation, DictationKeyAction::Copy)
        .await
        .unwrap();
    assert!(none["dictation"].get("apiKey").is_none());
}

#[tokio::test]
async fn a_key_store_that_will_not_open_stops_a_copy() {
    let keys = MemoryKeys::default();
    let db = stored_locally(&keys).await;
    let broken = MemoryKeys {
        broken: true,
        ..Default::default()
    };

    let err = collect_local_sections(
        &db.conn,
        &broken,
        &["dictation".to_string()],
        DictationKeyAction::Copy,
    )
    .await
    .expect_err("the key could not be read");
    assert!(err.message.contains("OpenAI"), "{}", err.message);
}

#[tokio::test]
async fn an_unknown_section_is_not_pushed() {
    let db = fresh_in_memory_db().await;
    let err = collect_local_sections(
        &db.conn,
        &MemoryKeys::default(),
        &["github_accounts".to_string()],
        DictationKeyAction::Skip,
    )
    .await
    .expect_err("only the synced sections travel");
    assert!(err.message.contains("github_accounts"));
}

// ── Pushing: how a server's answer is read ──

type Sent = Arc<Mutex<Vec<(String, Value)>>>;
/// A scripted answer: a status and a JSON body, or why there was none.
type Answer = Result<(u16, Value), String>;
type Reply = Result<SyncHttpReply, String>;
type BoxedReply<'a> = std::pin::Pin<Box<dyn Future<Output = Reply> + 'a>>;

/// A `send` that records each call and answers by command. A server's answer
/// depends on the endpoint, not on the order the sections go out in (which
/// follows the JSON map's order and may differ between builds).
fn routed(
    answers: Vec<(&'static str, Answer)>,
) -> (
    Sent,
    impl Fn(&'static str, Value) -> std::future::Ready<Reply>,
) {
    let sent: Sent = Arc::default();
    let answers: HashMap<&'static str, Answer> = answers.into_iter().collect();
    let seen = sent.clone();
    let send = move |command: &'static str, body: Value| {
        seen.lock().unwrap().push((command.to_string(), body));
        let answer = answers
            .get(command)
            .cloned()
            .unwrap_or_else(|| panic!("no answer for {command}"));
        std::future::ready(answer.map(|(status, body)| SyncHttpReply {
            status,
            body: body.to_string().into_bytes(),
        }))
    };
    (sent, send)
}

fn sent_to<'a>(sent: &'a [(String, Value)], command: &str) -> &'a Value {
    &sent
        .iter()
        .find(|(c, _)| c == command)
        .unwrap_or_else(|| panic!("nothing sent to {command}"))
        .1
}

fn two_sections() -> Map<String, Value> {
    sections(json!({
        "feedback": { "enabled": true },
        "dictation": { "provider": "groq", "apiKey": KEY }
    }))
}

fn not_implemented() -> Answer {
    Ok((
        501,
        json!({ "code": "not_implemented", "message": "API endpoint is not available" }),
    ))
}

#[tokio::test]
async fn a_current_server_takes_the_whole_save_in_one_call() {
    let (sent, send) = routed(vec![(
        APPLY_COMMAND,
        Ok((
            200,
            json!({ "version": 1, "applied": ["dictation", "feedback"], "unsupported": [], "failed": [] }),
        )),
    )]);

    let outcome = push_sections(send, two_sections()).await;

    assert_eq!(outcome.status, SyncPushStatus::Ok);
    assert!(!outcome.legacy);
    let sent = sent.lock().unwrap();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0].0, "apply_synced_settings");
    assert_eq!(sent[0].1["sections"], Value::Object(two_sections()));
}

#[tokio::test]
async fn an_older_server_gets_each_section_through_its_own_endpoint() {
    let (sent, send) = routed(vec![
        (APPLY_COMMAND, not_implemented()),
        (
            "update_dictation_refine_settings",
            Ok((200, json!({ "provider": "groq" }))),
        ),
        (
            "set_feedback_settings",
            Ok((200, json!({ "enabled": true }))),
        ),
    ]);

    let outcome = push_sections(send, two_sections()).await;

    assert_eq!(outcome.status, SyncPushStatus::Ok);
    assert!(outcome.legacy);
    let sent = sent.lock().unwrap();
    assert_eq!(sent.len(), 3);
    assert_eq!(sent[0].0, "apply_synced_settings");
    // The bodies the settings pages send: dictation's fields flat, the
    // others wrapped in `settings`.
    assert_eq!(
        sent_to(&sent, "update_dictation_refine_settings")["apiKey"],
        KEY
    );
    assert_eq!(
        sent_to(&sent, "set_feedback_settings"),
        &json!({ "settings": { "enabled": true } })
    );
}

#[tokio::test]
async fn a_server_with_none_of_the_endpoints_is_outdated() {
    let (_sent, send) = routed(vec![
        (APPLY_COMMAND, not_implemented()),
        (
            "update_dictation_refine_settings",
            Ok((404, json!("no route"))),
        ),
        ("set_feedback_settings", not_implemented()),
    ]);

    let outcome = push_sections(send, two_sections()).await;

    assert_eq!(outcome.status, SyncPushStatus::Outdated);
    assert!(outcome.applied.is_empty());
    assert_eq!(outcome.unsupported.len(), 2);
}

#[tokio::test]
async fn a_server_missing_one_endpoint_took_the_rest() {
    let (_sent, send) = routed(vec![
        (APPLY_COMMAND, not_implemented()),
        ("update_dictation_refine_settings", not_implemented()),
        (
            "set_feedback_settings",
            Ok((200, json!({ "enabled": true }))),
        ),
    ]);

    let outcome = push_sections(send, two_sections()).await;

    assert_eq!(outcome.status, SyncPushStatus::Partial);
    assert_eq!(outcome.applied, vec!["feedback".to_string()]);
    assert_eq!(outcome.unsupported, vec!["dictation".to_string()]);
}

#[tokio::test]
async fn a_server_that_does_not_answer_is_unreachable() {
    let (_sent, send) = routed(vec![(
        APPLY_COMMAND,
        Err("error sending request: connection refused".into()),
    )]);

    let outcome = push_sections(send, two_sections()).await;

    assert_eq!(outcome.status, SyncPushStatus::Unreachable);
    assert!(outcome.message.unwrap().contains("connection refused"));
}

#[tokio::test]
async fn a_tunnel_without_codeg_behind_it_is_unreachable() {
    let (_sent, send) = routed(vec![(
        APPLY_COMMAND,
        Ok((502, json!("<html>Bad gateway</html>"))),
    )]);
    let outcome = push_sections(send, two_sections()).await;
    assert_eq!(outcome.status, SyncPushStatus::Unreachable);
}

#[tokio::test]
async fn a_refused_token_is_its_own_answer() {
    let (_sent, send) = routed(vec![(APPLY_COMMAND, Ok((401, json!("unauthorized"))))]);
    let outcome = push_sections(send, two_sections()).await;
    assert_eq!(outcome.status, SyncPushStatus::Unauthorized);
}

#[tokio::test]
async fn an_error_from_codeg_keeps_its_message() {
    let (_sent, send) = routed(vec![(
        APPLY_COMMAND,
        Ok((
            500,
            json!({ "code": "database_error", "message": "database is locked" }),
        )),
    )]);
    let outcome = push_sections(send, two_sections()).await;
    assert_eq!(outcome.status, SyncPushStatus::Failed);
    assert_eq!(outcome.message.as_deref(), Some("database is locked"));
}

#[tokio::test]
async fn a_server_that_knew_only_some_sections_is_partial() {
    let (_sent, send) = routed(vec![(
        APPLY_COMMAND,
        Ok((
            200,
            json!({ "version": 1, "applied": ["feedback"], "unsupported": ["dictation"], "failed": [] }),
        )),
    )]);
    let outcome = push_sections(send, two_sections()).await;
    assert_eq!(outcome.status, SyncPushStatus::Partial);
    assert_eq!(outcome.unsupported, vec!["dictation".to_string()]);
}

#[tokio::test]
async fn an_older_server_that_goes_away_part_way_is_unreachable() {
    let (_sent, send) = routed(vec![
        (APPLY_COMMAND, not_implemented()),
        ("update_dictation_refine_settings", Ok((200, json!({})))),
        ("set_feedback_settings", Err("connection reset".into())),
    ]);
    let outcome = push_sections(send, two_sections()).await;
    assert_eq!(outcome.status, SyncPushStatus::Unreachable);
    assert!(outcome.legacy);
    // Whatever went out before the link dropped stays applied.
    assert!(outcome.applied.iter().all(|section| section == "dictation"));
}

#[test]
fn the_outcome_is_what_the_settings_page_reads() {
    let outcome = SyncPushOutcome::from_parts(
        vec!["feedback".into()],
        vec!["talk".into()],
        Vec::new(),
        true,
    );
    assert_eq!(
        serde_json::to_value(&outcome).unwrap(),
        json!({
            "status": "partial",
            "applied": ["feedback"],
            "unsupported": ["talk"],
            "failed": [],
            "legacy": true,
            "message": null
        })
    );
    let action: DictationKeyAction = serde_json::from_value(json!("copy")).unwrap();
    assert_eq!(action, DictationKeyAction::Copy);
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
    let router = crate::web::router::build_router(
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
            post(crate::web::handlers::feedback::set_feedback_settings),
        )
        .route(
            "/api/update_talk_settings",
            post(crate::web::handlers::talk::update_talk_settings),
        )
        .route(
            "/api/update_dictation_refine_settings",
            post(crate::web::handlers::dictation_refine::update_dictation_refine_settings),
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
